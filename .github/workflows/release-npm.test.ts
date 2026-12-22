import { describe, expect, it } from "vitest";
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, mkdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { run, workflowStep } from "./npm-release.test-helpers.ts";

const planStep = workflowStep(".github/workflows/release-npm.yml", "plan", "matrix");
const root = process.cwd();
const publisher = join(root, "scripts/publish-npm-package.ts");
const tsx = join(root, "node_modules/tsx/dist/cli.mjs");

function git(cwd: string, ...args: string[]) {
  return execFileSync("git", args, { cwd, encoding: "utf8", env: { ...process.env, GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "commit.gpgsign", GIT_CONFIG_VALUE_0: "false" } }).trim();
}

function planRepo(packages: Array<{ name: string; path: string; tag?: boolean; private?: boolean }>) {
  const directory = mkdtempSync(join(tmpdir(), "npm-plan-"));
  git(directory, "init", "--initial-branch=main");
  git(directory, "config", "user.name", "Test");
  git(directory, "config", "user.email", "test@example.com");
  writeFileSync(join(directory, "lerna.json"), JSON.stringify({ packages: packages.map((pkg) => pkg.path) }));
  for (const pkg of packages) {
    mkdirSync(join(directory, pkg.path), { recursive: true });
    writeFileSync(join(directory, pkg.path, "package.json"), JSON.stringify({ name: pkg.name, version: "1.0.0", private: pkg.private }));
  }
  git(directory, "add", ".");
  git(directory, "commit", "-m", "packages");
  for (const pkg of packages.filter((item) => item.tag)) git(directory, "tag", `${pkg.name}@1.0.0`);
  return directory;
}

function publishFixture(versions: string, publishStatus = "0", dependencyTag = true) {
  const directory = mkdtempSync(join(tmpdir(), "npm-package-publish-"));
  const remote = join(directory, "origin.git");
  const repo = join(directory, "repo");
  const pkg = join(repo, "packages/example");
  const bin = join(directory, "bin");
  mkdirSync(pkg, { recursive: true });
  mkdirSync(bin);
  git(directory, "init", "--bare", remote);
  git(repo, "init", "--initial-branch=main");
  git(repo, "config", "user.name", "Test");
  git(repo, "config", "user.email", "test@example.com");
  writeFileSync(join(pkg, "package.json"), JSON.stringify({ name: "example", version: "0.9.0" }));
  git(repo, "add", "."); git(repo, "commit", "-m", "initial");
  writeFileSync(join(pkg, "package.json"), JSON.stringify({ name: "example", version: "1.0.0" }));
  git(repo, "add", "."); git(repo, "commit", "-m", "version");
  const introduced = git(repo, "rev-parse", "HEAD");
  writeFileSync(join(pkg, "src.ts"), "export const x = 1;\n");
  git(repo, "add", "."); git(repo, "commit", "-m", "source");
  git(repo, "remote", "add", "origin", remote); git(repo, "push", "-u", "origin", "main");
  writeFileSync(join(bin, "pnpm"), `#!/bin/sh\n[ "$1" = "--registry=https://registry.npmjs.org/" ] && shift\ncase "$1" in view) printf '%s\\n' '${versions}';; exec) exit 0;; publish) exit ${publishStatus};; esac\n`);
  chmodSync(join(bin, "pnpm"), 0o755);
  if (!dependencyTag) {
    writeFileSync(join(pkg, "package.json"), JSON.stringify({ name: "example", version: "1.0.0", dependencies: { "@dofek/core": "workspace:*" } }));
    mkdirSync(join(pkg, "node_modules/@dofek/core"), { recursive: true });
    writeFileSync(join(pkg, "node_modules/@dofek/core/package.json"), JSON.stringify({ name: "@dofek/core", version: "1.0.0" }));
  }
  return { directory, repo, pkg, remote, bin, introduced };
}

function publish(fixture: ReturnType<typeof publishFixture>) {
  return spawnSync(process.execPath, [tsx, publisher], {
    cwd: fixture.pkg, encoding: "utf8", timeout: 15_000,
    env: { ...process.env, PATH: `${fixture.bin}:${process.env.PATH}`, GITHUB_WORKSPACE: realpathSync(fixture.repo), GITHUB_SHA: git(fixture.repo, "rev-parse", "HEAD") },
  });
}

describe("npm release selection", () => {
  it("selects only missing tags and omits native lanes when already published", () => {
    const directory = planRepo([
      { name: "example", path: "packages/example" },
      { name: "@dofek/oura-ble", path: "packages/oura-ble", tag: true },
      { name: "@dofek/whoop-ble", path: "packages/mobile/modules/whoop-ble", tag: true },
    ]);
    try {
      const result = run(planStep, "unset -f git", directory);
      expect(result.status, result.stdout + result.stderr).toBe(0);
      expect(result.stdout).toContain('"lane":"typescript","packages":"example"');
      expect(result.stdout).not.toContain('"lane":"oura"');
      expect(result.stdout).not.toContain('"lane":"whoop"');
    } finally { rmSync(directory, { recursive: true, force: true }); }
  });

  it("does not create an empty native lane", () => {
    const directory = planRepo([{ name: "example", path: "packages/example", tag: true }]);
    try {
      const result = run(planStep, "unset -f git", directory);
      expect(result.stdout).toContain('{"include":[]}');
    } finally { rmSync(directory, { recursive: true, force: true }); }
  });

  it("ignores private manifests and fails malformed package inventories", () => {
    const directory = planRepo([{ name: "internal", path: "packages/internal", private: true }]);
    const malformed = mkdtempSync(join(tmpdir(), "npm-plan-invalid-"));
    try {
      const privateResult = run(planStep, "unset -f git", directory);
      expect(privateResult.status, privateResult.stdout + privateResult.stderr).toBe(0);
      expect(privateResult.stdout).toContain('{"include":[]}');
      writeFileSync(join(malformed, "lerna.json"), "not-json");
      expect(run(planStep, "unset -f git", malformed).status).not.toBe(0);
    } finally {
      rmSync(directory, { recursive: true, force: true });
      rmSync(malformed, { recursive: true, force: true });
    }
  });

  it("selects only a missing Oura package for the Oura native lane", () => {
    const directory = planRepo([
      { name: "example", path: "packages/example", tag: true },
      { name: "@dofek/oura-ble", path: "packages/oura-ble" },
      { name: "@dofek/whoop-ble", path: "packages/mobile/modules/whoop-ble", tag: true },
    ]);
    try {
      const result = run(planStep, "unset -f git", directory);
      expect(result.status, result.stdout + result.stderr).toBe(0);
      expect(result.stdout).toContain('"lane":"oura","packages":"@dofek/oura-ble"');
      expect(result.stdout).not.toContain('"lane":"typescript"');
      expect(result.stdout).not.toContain('"lane":"whoop"');
    } finally { rmSync(directory, { recursive: true, force: true }); }
  });

  it("repairs the tag for an already published version at its introducing commit", () => {
    const fixture = publishFixture('["1.0.0"]');
    try {
      const result = publish(fixture);
      expect(result.status, result.stdout + result.stderr).toBe(0);
      expect(git(fixture.remote, "rev-parse", "refs/tags/example@1.0.0^{}")).toBe(fixture.introduced);
    } finally { rmSync(fixture.directory, { recursive: true, force: true }); }
  });

  it("skips a superseded unpublished version", () => {
    const fixture = publishFixture('["2.0.0"]');
    try {
      const result = publish(fixture);
      expect(result.status, result.stdout + result.stderr).toBe(0);
      expect(result.stdout).toContain("superseded");
      expect(git(fixture.repo, "tag", "--list")).toBe("");
    } finally { rmSync(fixture.directory, { recursive: true, force: true }); }
  });

  it("publishes and tags only after publish succeeds", () => {
    const fixture = publishFixture('["0.9.0"]');
    try {
      const result = publish(fixture);
      expect(result.status, result.stdout + result.stderr).toBe(0);
      expect(git(fixture.remote, "rev-parse", "refs/tags/example@1.0.0^{}")).toBe(fixture.introduced);
    } finally { rmSync(fixture.directory, { recursive: true, force: true }); }
  });

  it("fails on registry errors and failed publishes without creating tags", () => {
    const fixture = publishFixture("not-json");
    const failure = publishFixture('["0.9.0"]', "1");
    try {
      expect(publish(fixture).status).not.toBe(0);
      expect(publish(failure).status).not.toBe(0);
      expect(git(failure.repo, "tag", "--list")).toBe("");
    } finally {
      rmSync(fixture.directory, { recursive: true, force: true });
      rmSync(failure.directory, { recursive: true, force: true });
    }
  });

  it("does not publish without tags for direct workspace dependencies", () => {
    const fixture = publishFixture('["0.9.0"]', "0", false);
    try {
      const result = publish(fixture);
      expect(result.status, result.stdout + result.stderr).not.toBe(0);
      expect(result.stderr).toContain("has no published release tag");
      expect(git(fixture.repo, "tag", "--list")).toBe("");
    } finally { rmSync(fixture.directory, { recursive: true, force: true }); }
  });
});
