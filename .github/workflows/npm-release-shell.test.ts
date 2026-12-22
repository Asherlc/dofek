import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";

const workspace = process.cwd();

// Extract the run script from a workflow step
function workflowStep(file: string, job: string, idOrName: string): string {
  const workflow = parse(readFileSync(resolve(workspace, file), "utf8")) as {
    jobs: Record<string, { steps?: { id?: string; name?: string; run?: string }[] }>;
  };
  const step = workflow.jobs[job]?.steps?.find(
    (entry) => entry.id === idOrName || entry.name === idOrName,
  );
  if (!step?.run) throw new Error(`Missing run script for ${idOrName} in ${file}`);
  return step.run;
}

// Run a bash script with environment and stubs
function run(script: string, overrides = "") {
  return spawnSync(
    "bash",
    [
      "-ec",
      [
        "export GITHUB_OUTPUT=/dev/stdout",
        "npm() { return 0; }",
        'git() { echo "$*" >&2; case $1 in rev-parse) return 1;; log) echo abc123;; esac; }',
        overrides,
        script,
      ].join("\n"),
    ],
    {
      encoding: "utf8",
      timeout: 10_000,
      env: {
        ...process.env,
        GITHUB_WORKSPACE: workspace,
        PACKAGES: JSON.stringify([
          { name: "example", version: "1.0.0", location: process.cwd() + "/packages/example" },
        ]),
      },
    },
  );
}

const versionStep = workflowStep(".github/workflows/version-npm.yml", "version", "changed");
const releaseStep = workflowStep(
  ".github/workflows/release-npm.yml",
  "publish",
  "Tag published packages",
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

describe("release-npm tag step", () => {
  it("tags and pushes published package versions", () => {
    const result = run(releaseStep, 'pnpm() { echo "$PACKAGES"; }');
    expect(result.status, result.stdout + result.stderr).toBe(0);
    expect(result.stderr).toContain("tag -a example@1.0.0 -m Release example@1.0.0 abc123");
    expect(result.stdout).toContain("Pushed 1 release tag(s).");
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
});
