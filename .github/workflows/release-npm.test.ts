import { describe, it, expect } from "vitest";
import { makeAheadFixture, run, workflowStep } from "./npm-release.test-helpers.ts";
import { execFileSync } from "node:child_process";
import { chmodSync, mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const releaseStep = workflowStep(".github/workflows/release-npm.yml", "publish", "Tag published packages");
const currentStep = workflowStep(".github/workflows/release-npm.yml", "publish", "current");
const versionsStep = workflowStep(".github/workflows/release-npm.yml", "publish", "versions");
const publishStep = workflowStep(".github/workflows/release-npm.yml", "publish", "Publish packages");

function makePnpmViewStub(body: string) {
  const directory = mkdtempSync(join(tmpdir(), "npm-view-stub-"));
  const pnpm = join(directory, "pnpm");
  writeFileSync(pnpm, `#!/bin/sh\n${body}\n`);
  chmodSync(pnpm, 0o755);
  return directory;
}

describe("release-npm tag step", () => {
  it("accepts a tested commit behind an unrelated origin/main update", () => {
    const fixture = makeAheadFixture();
    try {
      const result = run(currentStep,
        `unset -f git\nexport TESTED_SHA=${fixture.testedSha}\nexport NATIVE_SHA=${fixture.testedSha}`, fixture.repo);
      expect(result.status, result.stdout + result.stderr).toBe(0);
    } finally {
      rmSync(fixture.directory, { recursive: true, force: true });
    }
  });

  it("fails when the checked out commit does not match the tested SHA", () => {
    const fixture = makeAheadFixture();
    try {
      const result = run(currentStep,
        `unset -f git\nexport TESTED_SHA=deadbeef\nexport NATIVE_SHA=${fixture.testedSha}`, fixture.repo);
      expect(result.status, result.stdout + result.stderr).not.toBe(0);
    } finally {
      rmSync(fixture.directory, { recursive: true, force: true });
    }
  });

  it("fails when the native artifact SHA does not match the tested SHA", () => {
    const fixture = makeAheadFixture();
    try {
      const result = run(currentStep,
        `unset -f git\nexport TESTED_SHA=${fixture.testedSha}\nexport NATIVE_SHA=deadbeef`, fixture.repo);
      expect(result.status, result.stdout + result.stderr).not.toBe(0);
    } finally {
      rmSync(fixture.directory, { recursive: true, force: true });
    }
  });

  it("fails when the tested SHA is not an ancestor of origin/main", () => {
    const fixture = makeAheadFixture();
    try {
      execFileSync("git", ["-C", fixture.repo, "checkout", "--orphan", "unrelated-main"], { stdio: "ignore" });
      execFileSync("git", ["-C", fixture.repo, "rm", "-rf", "."], { stdio: "ignore" });
      writeFileSync(join(fixture.repo, "other.txt"), "unrelated history");
      execFileSync("git", ["-C", fixture.repo, "add", "."]);
      execFileSync("git", ["-C", fixture.repo, "commit", "-m", "unrelated main"]);
      execFileSync("git", ["-C", fixture.repo, "update-ref", "refs/remotes/origin/main", "HEAD"]);
      execFileSync("git", ["-C", fixture.repo, "checkout", "--detach", fixture.testedSha], { stdio: "ignore" });
      const result = run(currentStep,
        `unset -f git\nexport TESTED_SHA=${fixture.testedSha}\nexport NATIVE_SHA=${fixture.testedSha}`, fixture.repo);
      expect(result.status, result.stdout + result.stderr).not.toBe(0);
    } finally {
      rmSync(fixture.directory, { recursive: true, force: true });
    }
  });

  it("does nothing when no package versions are discovered", () => {
    const result = run(releaseStep, 'pnpm() { echo "[]"; }');
    expect(result.status, result.stdout + result.stderr).toBe(0);
    expect(result.stdout).toContain("All package versions are already tagged.");
    expect(result.stderr).not.toContain("tag -a ");
  });

  it("preserves an existing tag without recreating it", () => {
    const result = run(
      releaseStep,
      [
        'pnpm() { echo "$PACKAGES"; }',
        'git() { echo "$*" >&2; case $1 in rev-parse) return 0;; log) echo abc123;; esac; }',
      ].join("\n"),
    );
    expect(result.status, result.stdout + result.stderr).toBe(0);
    expect(result.stdout).toContain("All package versions are already tagged.");
  });

  it("fails before tagging when jq cannot parse lerna output", () => {
    const result = run(releaseStep, 'pnpm() { echo "not json"; }');
    expect(result.status, result.stdout + result.stderr).not.toBe(0);
    expect(result.stderr).not.toContain("tag -a ");
  });

  it("fails before tagging when Lerna discovery fails", () => {
    const result = run(releaseStep, "pnpm() { return 7; }");
    expect(result.status, result.stdout + result.stderr).not.toBe(0);
    expect(result.stderr).not.toContain("tag -a ");
  });

  it("happy path: creates annotated tag example@1.0.0 on first-parent commit and pushes it", () => {
    const tmp = mkdtempSync(join(tmpdir(), "npm-release-happy-"));
    const originDir = join(tmp, "origin.git");
    const repoDir = join(tmp, "repo");
    try {
      execFileSync("git", ["init", "--bare", originDir], { cwd: tmp, encoding: "utf8" });
      execFileSync("git", ["clone", originDir, repoDir], { cwd: tmp, encoding: "utf8" });
      execFileSync("git", ["config", "user.name", "Test"], { cwd: repoDir, encoding: "utf8" });
      execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: repoDir, encoding: "utf8" });

      // Initial commit v0.9.0 (compact JSON)
      execFileSync("mkdir", ["-p", join(repoDir, "packages/example")], { cwd: repoDir, encoding: "utf8" });
      writeFileSync(join(repoDir, "packages/example/package.json"), '{"name":"example","version":"0.9.0"}');
      execFileSync("git", ["add", "-A"], { cwd: repoDir, encoding: "utf8" });
      execFileSync("git", ["commit", "-m", "initial 0.9.0"], { cwd: repoDir, encoding: "utf8" });

      // Bump to 1.0.0 (compact JSON)
      writeFileSync(join(repoDir, "packages/example/package.json"), '{"name":"example","version":"1.0.0"}');
      execFileSync("git", ["add", "-A"], { cwd: repoDir, encoding: "utf8" });
      execFileSync("git", ["commit", "-am", "bump to 1.0.0"], { cwd: repoDir, encoding: "utf8" });
      const bumpSha = execFileSync("git", ["rev-parse", "HEAD"], { cwd: repoDir, encoding: "utf8" }).trim();

      // Source edit after bump - reformat to pretty JSON (same version, different whitespace)
      writeFileSync(join(repoDir, "packages/example/package.json"), JSON.stringify({ name: "example", version: "1.0.0", config: { version: "1.0.0" } }, null, 2));
      writeFileSync(join(repoDir, "README.md"), "# Updated\n");
      execFileSync("git", ["add", "-A"], { cwd: repoDir, encoding: "utf8" });
      execFileSync("git", ["commit", "-m", "source edit"], { cwd: repoDir, encoding: "utf8" });

      // Run the release step via helper with real git (unset the mock).
      const overrides = 'pnpm() { echo "$PACKAGES"; }\nunset -f git';
      const result = run(releaseStep, overrides, repoDir);
      expect(result.status, result.stdout + result.stderr).toBe(0);
      expect(result.stdout).toContain("Pushed 1 release tag(s).");

      // Verify tag exists in bare origin and points at the bump commit.
      const catResult = execFileSync("git", ["cat-file", "-t", "example@1.0.0"], { cwd: originDir, encoding: "utf8" });
      const revParseResult = execFileSync("git", ["rev-parse", "example@1.0.0^{}"], { cwd: originDir, encoding: "utf8" }).trim();
      expect(catResult).toBe("tag\n");
      expect(revParseResult).toBe(bumpSha);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe("release-npm publication gates", () => {
  it("uses the checked out commit for pnpm provenance", () => {
    const directory = mkdtempSync(join(tmpdir(), "npm-provenance-"));
    const pnpm = join(directory, "pnpm");
    try {
      writeFileSync(pnpm, '#!/bin/sh\nprintf "sha=%s\\nargs=%s\\n" "$GITHUB_SHA" "$*"\n');
      chmodSync(pnpm, 0o755);
      const testedSha = "tested-release-sha";
      const result = run(
        publishStep,
        [
          `export PATH='${directory}':"$PATH"`,
          `export GITHUB_SHA=outer-workflow-sha TESTED_SHA=${testedSha}`,
          'git() { [ "$1 $2" = "rev-parse HEAD" ] && printf "%s\\n" "$TESTED_SHA"; }',
        ].join("\n"),
      );
      expect(result.status, result.stdout + result.stderr).toBe(0);
      expect(result.stdout).toContain(`sha=${testedSha}`);
      expect(result.stdout).toContain("args=release:npm:publish");
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("defers when a package version above the manifest version is published", () => {
    const directory = makePnpmViewStub('[ "$1" = view ] && [ "$2" = "@dofek/example@>1.2.3" ] && [ "$npm_config_registry" = "https://registry.npmjs.org/" ] || exit 9');
    try {
      const result = run(versionsStep, [
        `export PATH='${directory}':"$PATH"`,
        'pnpm() { printf \'[{"name":"@dofek/example","version":"1.2.3"}]\\n\'; }',
      ].join("\n"));
      expect(result.status, result.stdout + result.stderr).toBe(0);
      expect(result.stdout).toContain("superseded=true");
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("continues when the registry has no higher matching version", () => {
    const directory = makePnpmViewStub('echo "[ERR_PNPM_PACKAGE_NOT_FOUND] No matching version found for example@>1.2.3" >&2; exit 1');
    try {
      const result = run(versionsStep, [
        `export PATH='${directory}':"$PATH"`,
        'pnpm() { printf \'[{"name":"example","version":"1.2.3"}]\\n\'; }',
      ].join("\n"));
      expect(result.status, result.stdout + result.stderr).toBe(0);
      expect(result.stdout).not.toContain("superseded=true");
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("fails when an unrelated E404 is returned", () => {
    const directory = makePnpmViewStub('echo "E404 unrelated registry failure" >&2; exit 1');
    try {
      const result = run(versionsStep, [
        `export PATH='${directory}':"$PATH"`,
        'pnpm() { printf \'[{"name":"example","version":"1.2.3"}]\\n\'; }',
      ].join("\n"));
      expect(result.status, result.stdout + result.stderr).not.toBe(0);
      expect(result.stdout).not.toContain("superseded=true");
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("fails when the registry query fails for a reason other than E404", () => {
    const directory = makePnpmViewStub('echo ERR_PNPM_FETCH_500 >&2; exit 1');
    try {
      const result = run(versionsStep, [
        `export PATH='${directory}':"$PATH"`,
        'pnpm() { printf \'[{"name":"example","version":"1.2.3"}]\\n\'; }',
      ].join("\n"));
      expect(result.status, result.stdout + result.stderr).not.toBe(0);
      expect(result.stdout).not.toContain("superseded=true");
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });
});
