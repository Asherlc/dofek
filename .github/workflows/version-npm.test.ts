import { describe, it, expect } from "vitest";
import { makeAheadFixture, run, workflowStep } from "./npm-release.test-helpers.ts";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readWorkflow } from "./deploy-publication.test-helpers.ts";

const changedStep = workflowStep(
  ".github/workflows/version-npm.yml",
  "version",
  "changed",
);
const currentStep = workflowStep(
  ".github/workflows/version-npm.yml",
  "version",
  "current",
);

function makeTaggedRepo(names: string[]) {
  const directory = mkdtempSync(join(tmpdir(), "version-tags-"));
  execFileSync("git", ["init", "--initial-branch=main", directory], { stdio: "ignore" });
  execFileSync("git", ["config", "user.name", "Test"], { cwd: directory });
  execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: directory });
  execFileSync("git", ["config", "commit.gpgsign", "false"], { cwd: directory });
  for (const name of names) {
    mkdirSync(join(directory, `packages/${name}`), { recursive: true });
    writeFileSync(join(directory, `packages/${name}/package.json`), JSON.stringify({ name, version: "1.0.0" }));
    writeFileSync(join(directory, `packages/${name}/src.ts`), "export const value = 1;\n");
  }
  execFileSync("git", ["add", "."], { cwd: directory });
  execFileSync("git", ["commit", "-m", "initial packages"], { cwd: directory });
  for (const name of names) execFileSync("git", ["tag", `${name}@1.0.0`], { cwd: directory });
  return directory;
}

function inventory(names: string[]) {
  return JSON.stringify(names.map((name) => ({
    name,
    version: "1.0.0",
    location: `packages/${name}`,
  })));
}

function commitEdit(directory: string, paths: string[], message: string) {
  execFileSync("git", ["add", ...paths], { cwd: directory });
  execFileSync("git", ["commit", "-m", message], { cwd: directory });
}

function discoveryOverrides(packages: string, scopePackages = "[]") {
  return [
    "unset -f git",
    `export PACKAGES='${packages}' SCOPE_PACKAGES='${scopePackages}'`,
    'pnpm() { if [[ "$1 $2" == "exec lerna" ]]; then if [[ " $* " == *" --scope "* ]]; then echo "$SCOPE_PACKAGES"; else echo "$PACKAGES"; fi; else return 9; fi; }',
  ].join("\n");
}

describe("npm version discovery", () => {
  it("allows same-repository release completion on the same main SHA", () => {
    const condition = readWorkflow(".github/workflows/version-npm.yml").jobs.version.if;
    expect(condition).toContain("github.ref == 'refs/heads/main'");
    expect(condition).toContain("github.event.workflow_run.head_repository.full_name == github.repository");
    expect(condition).not.toContain("github.sha != github.event.workflow_run.head_sha");
  });

  it("accepts the tested commit when origin/main only has unrelated newer changes", () => {
    const fixture = makeAheadFixture();
    try {
      const overrides = `unset -f git\nexport TESTED_SHA=${fixture.testedSha}`;
      const result = run(currentStep, overrides, fixture.repo);
      expect(result.status, result.stdout + result.stderr).toBe(0);
      expect(result.stdout).toContain("should_version=true");
      expect(execFileSync("git", ["-C", fixture.repo, "branch", "--show-current"], { encoding: "utf8" }).trim()).toBe("main");
      expect(execFileSync("git", ["-C", fixture.repo, "rev-parse", "HEAD"], { encoding: "utf8" }).trim()).toBe(fixture.testedSha);
    } finally {
      rmSync(fixture.directory, { recursive: true, force: true });
    }
  });

  it("fails when HEAD does not match the tested SHA", () => {
    const fixture = makeAheadFixture();
    try {
      const result = run(currentStep, `unset -f git\nexport TESTED_SHA=deadbeef`, fixture.repo);
      expect(result.status, result.stdout + result.stderr).not.toBe(0);
    } finally {
      rmSync(fixture.directory, { recursive: true, force: true });
    }
  });

  it("defers when newer main contains a package manifest bump", () => {
    const fixture = makeAheadFixture(true);
    try {
      const result = run(currentStep, `unset -f git\nexport TESTED_SHA=${fixture.testedSha}`, fixture.repo);
      expect(result.status, result.stdout + result.stderr).toBe(0);
      expect(result.stdout).toContain("should_version=false");
    } finally {
      rmSync(fixture.directory, { recursive: true, force: true });
    }
  });

  it("finds overlapping production edits across real package tags", () => {
    const directory = makeTaggedRepo(["a", "b"]);
    try {
      writeFileSync(join(directory, "packages/a/src.ts"), "export const value = 2;\n");
      writeFileSync(join(directory, "packages/b/src.ts"), "export const value = 2;\n");
      commitEdit(directory, ["packages/a/src.ts", "packages/b/src.ts"], "edit both packages");
      const result = run(changedStep, discoveryOverrides(inventory(["a", "b"])), directory);
      expect(result.status, result.stdout + result.stderr).toBe(0);
      expect(result.stdout).toContain("packages=a,b");
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("ignores documentation and test-only edits", () => {
    const directory = makeTaggedRepo(["a"]);
    try {
      for (const path of ["README.md", "docs/guide.mdx", "src/a.test.ts", "src/a.spec.ts", "__tests__/a.ts", "Tests/a.swift", "BridgeTests/a.swift", "tests/a.ts", "test/a.ts"]) {
        const file = join(directory, "packages/a", path);
        mkdirSync(join(file, ".."), { recursive: true });
        writeFileSync(file, "test-only edit\n");
      }
      commitEdit(directory, ["."], "documentation and test edits");
      const diff = spawnSync("git", ["diff", "--name-only", "a@1.0.0..HEAD", "--", "packages/a"], {
        cwd: directory,
        encoding: "utf8",
      });
      expect(diff.status, diff.stderr).toBe(0);
      expect(diff.stdout.trim()).not.toBe("");
      const result = run(changedStep, discoveryOverrides(inventory(["a"])), directory);
      expect(result.status, result.stdout + result.stderr).toBe(0);
      expect(result.stdout).toContain("has_changes=false");
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("keeps an unrelated tagged package candidate when another package is untagged", () => {
    const directory = makeTaggedRepo(["a", "b"]);
    try {
      writeFileSync(join(directory, "packages/a/src.ts"), "export const value = 2;\n");
      commitEdit(directory, ["packages/a/src.ts"], "edit tagged package");
      execFileSync("git", ["tag", "-d", "b@1.0.0"], { cwd: directory });
      const names = ["a", "b"];
      const result = run(changedStep, discoveryOverrides(inventory(names), JSON.stringify([{ name: "b" }])), directory);
      expect(result.status, result.stdout + result.stderr).toBe(0);
      expect(result.stdout).toContain("packages=a");
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("excludes changed dependencies of a pending package", () => {
    const directory = makeTaggedRepo(["a", "b"]);
    try {
      writeFileSync(join(directory, "packages/a/src.ts"), "export const value = 2;\n");
      commitEdit(directory, ["packages/a/src.ts"], "edit dependency");
      execFileSync("git", ["tag", "-d", "b@1.0.0"], { cwd: directory });
      const scope = JSON.stringify([{ name: "a" }, { name: "b" }]);
      const result = run(changedStep, discoveryOverrides(inventory(["a", "b"]), scope), directory);
      expect(result.status, result.stdout + result.stderr).toBe(0);
      expect(result.stdout).toContain("has_changes=false");
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("queries Lerna once with a scope for every pending package", () => {
    const directory = makeTaggedRepo(["a", "b", "c"]);
    try {
      writeFileSync(join(directory, "packages/a/src.ts"), "export const value = 2;\n");
      commitEdit(directory, ["packages/a/src.ts"], "edit tagged package");
      execFileSync("git", ["tag", "-d", "b@1.0.0", "c@1.0.0"], { cwd: directory });
      const packages = inventory(["a", "b", "c"]);
      const result = run(changedStep, [
        "unset -f git",
        `export PACKAGES='${packages}' SCOPE_PACKAGES='[]'`,
        'pnpm() { if [[ "$1 $2" == "exec lerna" && " $* " == *" --scope "* ]]; then [ "$*" = "exec lerna list --scope b --scope c --include-dependencies --json --loglevel silent" ] || return 8; echo "$SCOPE_PACKAGES"; else echo "$PACKAGES"; fi; }',
      ].join("\n"), directory);
      expect(result.status, result.stdout + result.stderr).toBe(0);
      expect(result.stdout).toContain("packages=a");
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("fails when lerna list fails", () => {
    const result = run(changedStep, "pnpm() { return 7; }");
    expect(result.status, result.stdout + result.stderr).not.toBe(0);
    expect(result.stdout).not.toContain("has_changes=");
  });

  it("fails on unexpected git error", () => {
    const overrides = [
      "unset -f git",
      'git() { if [[ $1 == diff ]]; then return 2; fi; return 0; }',
      'pnpm() { echo "$PACKAGES"; }',
    ].join("\n");
    const result = run(changedStep, overrides);
    expect(result.status).toBe(2);
    expect(result.stdout).not.toContain("has_changes=");
  });

  it("fails when pending dependency discovery fails", () => {
    const directory = makeTaggedRepo(["a", "b"]);
    try {
      writeFileSync(join(directory, "packages/a/src.ts"), "export const value = 2;\n");
      commitEdit(directory, ["packages/a/src.ts"], "edit dependency");
      execFileSync("git", ["tag", "-d", "b@1.0.0"], { cwd: directory });
      const overrides = [
        "unset -f git",
        `export PACKAGES='${inventory(["a", "b"])}'`,
        'pnpm() { if [[ "$1 $2" == "exec lerna" && " $* " == *" --scope "* ]]; then return 7; fi; echo "$PACKAGES"; }',
      ].join("\n");
      const result = run(changedStep, overrides, directory);
      expect(result.status, result.stdout + result.stderr).toBe(7);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("passes --force-publish with changed packages", () => {
    const versionStep = workflowStep(
      ".github/workflows/version-npm.yml",
      "version",
      "Version package manifests",
    );
    const packages = JSON.stringify([
      { name: "pkg-a", version: "1.0.0", location: "/tmp/pkg-a" },
      { name: "pkg-b", version: "1.0.0", location: "/tmp/pkg-b" },
    ]);
    const overrides = [
      `export PACKAGES='${packages}'`,
      "export CHANGED_PACKAGES=\"pkg-a,pkg-b\"",
      "lerna() { echo \"lerna args: $*\"; }",
      'pnpm() { if [[ $1 == exec && $2 == lerna ]]; then shift 2; lerna "$@"; return 0; fi; return 1; }',
    ].join("\n");
    const result = run(versionStep, overrides);
    expect(result.status, result.stdout + result.stderr).toBe(0);
    expect(result.stdout).toContain("--force-publish=pkg-a,pkg-b");
    expect(result.stdout).toContain("--ignore-changes **");
  });

  it("fails fast when CHANGED_PACKAGES is empty", () => {
    const versionStep = workflowStep(
      ".github/workflows/version-npm.yml",
      "version",
      "Version package manifests",
    );
    const overrides = [
      "export CHANGED_PACKAGES=\"\"",
      'pnpm() { echo "pnpm called"; return 0; }',
    ].join("\n");
    const result = run(versionStep, overrides);
    expect(result.stderr + result.stdout).toContain("Missing changed package names");
    expect(result.stdout).not.toContain("pnpm called");
  });
});
