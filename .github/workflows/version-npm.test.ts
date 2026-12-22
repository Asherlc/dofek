import { describe, it, expect } from "vitest";
import { makeAheadFixture, run, workflowStep } from "./npm-release.test-helpers.ts";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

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

describe("npm version discovery", () => {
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

  it("reports no changes when every package tag is current", () => {
    const overrides = [
      "unset -f git",
      "git() { return 0; }",
      'pnpm() { echo "$PACKAGES"; }',
    ].join("\n");
    const result = run(changedStep, overrides);
    expect(result.status, result.stdout + result.stderr).toBe(0);
    expect(result.stdout).toContain("has_changes=false");
    expect(result.stdout).toContain("No package changes since the last release.");
  });

  it("finds an older package edit when another package has a newer tag", () => {
    const fixture = mkdtempSync(join(tmpdir(), "version-test-"));
    try {
      execFileSync("git", ["init", "--initial-branch=main"], { cwd: fixture, stdio: "ignore" });
      execFileSync("git", ["config", "user.name", "test"], { cwd: fixture, stdio: "ignore" });
      execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: fixture, stdio: "ignore" });
      mkdirSync(join(fixture, "a"));
      mkdirSync(join(fixture, "b"));
      writeFileSync(join(fixture, "a", "a.txt"), "a");
      writeFileSync(join(fixture, "b", "b.txt"), "b");
      execFileSync("git", ["add", "."], { cwd: fixture, stdio: "ignore" });
      execFileSync("git", ["commit", "-m", "init"], { cwd: fixture, stdio: "ignore" });
      execFileSync("git", ["tag", "a@1.0.0"], { cwd: fixture, stdio: "ignore" });
      writeFileSync(join(fixture, "a", "file"), "edited A");
      execFileSync("git", ["add", "a/file"], { cwd: fixture, stdio: "ignore" });
      execFileSync("git", ["commit", "-m", "edit A"], { cwd: fixture, stdio: "ignore" });
      writeFileSync(join(fixture, "b", "file"), "edited B");
      execFileSync("git", ["add", "b/file"], { cwd: fixture, stdio: "ignore" });
      execFileSync("git", ["commit", "-m", "edit B"], { cwd: fixture, stdio: "ignore" });
      execFileSync("git", ["tag", "b@1.0.0"], { cwd: fixture, stdio: "ignore" });
      const packages = JSON.stringify(["a", "b"].map((name) => ({
        name,
        version: "1.0.0",
        location: join(fixture, name),
      })));
      const overrides = [
        "unset -f git",
        `pnpm() { echo '${packages}'; }`,
      ].join("\n");
      const result = run(changedStep, overrides, fixture);
      expect(result.status, result.stdout + result.stderr).toBe(0);
      expect(result.stdout.split("\n")).toContain("packages=a");
    } finally {
      rmSync(fixture, { recursive: true, force: true });
    }
  });

  it("defers the batch when a published package tag is not visible yet", () => {
    const overrides = [
      "unset -f git",
      "git() { return 1; }",
      'pnpm() { echo "$PACKAGES"; }',
    ].join("\n");
    const result = run(changedStep, overrides);
    expect(result.status, result.stdout + result.stderr).toBe(0);
    expect(result.stdout).toContain("has_changes=false");
    expect(result.stdout).toContain("Waiting for published package tag");
    expect(result.stdout.split("\n")).not.toContain("packages=example");
  });

  it("skips versioning while a release is pending (E404)", () => {
    const overrides = [
      `pnpm() { echo "$PACKAGES"; }`,
      "npm() { echo 'E404' >&2; return 1; }",
    ].join("\n");
    const result = run(changedStep, overrides);
    expect(result.status, result.stdout + result.stderr).toBe(0);
    expect(result.stdout).toContain("has_changes=false");
    expect(result.stdout).toContain("A release is already in flight");
    expect(result.stdout).toContain("example@1.0.0");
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
