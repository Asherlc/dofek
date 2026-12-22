import { describe, it, expect } from "vitest";
import { run, workflowStep } from "./npm-release.test-helpers.ts";

const versionStep = workflowStep(
  ".github/workflows/version-npm.yml",
  "version",
  "changed",
);

describe("npm version discovery", () => {
  it("reports no changes when Lerna finds nothing to version", () => {
    const result = run(versionStep, 'pnpm() { echo "[]"; }');
    expect(result.status, result.stdout + result.stderr).toBe(0);
    expect(result.stdout).toContain("has_changes=false");
    expect(result.stdout).toContain("No package changes since the last release.");
  });

  it("reports the changed package on the success path", () => {
    const result = run(versionStep, 'pnpm() { echo "$PACKAGES"; }');
    expect(result.status, result.stdout + result.stderr).toBe(0);
    expect(result.stdout).toContain("has_changes=true");
    expect(result.stdout).toContain("example");
  });

  it("skips versioning while a release is pending (E404)", () => {
    const result = run(
      versionStep,
      ["npm() { echo E404; return 1; }", 'pnpm() { echo "$PACKAGES"; }'].join("\n"),
    );
    expect(result.status, result.stdout + result.stderr).toBe(0);
    expect(result.stdout).toContain("has_changes=false");
    expect(result.stdout).toContain("A release is already in flight");
    expect(result.stdout).toContain("example@1.0.0");
  });

  it("fails when lerna list fails", () => {
    const result = run(versionStep, "pnpm() { return 7; }");
    expect(result.status, result.stdout + result.stderr).not.toBe(0);
    expect(result.stdout).not.toContain("has_changes=");
  });

  it("fails when lerna list --since exits nonzero", () => {
    const result = run(versionStep, 'pnpm() { [[ "$*" != *--since* ]] || return 9; echo "[]"; }');
    expect(result.status, result.stdout + result.stderr).not.toBe(0);
    expect(result.stdout).not.toContain("has_changes=");
  });
});