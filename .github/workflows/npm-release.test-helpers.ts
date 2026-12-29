import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readWorkflow } from "./deploy-publication.test-helpers.ts";

const workspace = process.cwd();

export function git(cwd: string, ...args: string[]) {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_CONFIG_COUNT: "1",
      GIT_CONFIG_KEY_0: "commit.gpgsign",
      GIT_CONFIG_VALUE_0: "false",
    },
  }).trim();
}

export function makeAheadFixture(changeManifest = false) {
  const directory = mkdtempSync(join(tmpdir(), "npm-current-"));
  const repo = join(directory, "repo");
  execFileSync("git", ["init", "--initial-branch=main", repo], { stdio: "ignore" });
  execFileSync("git", ["-C", repo, "config", "user.name", "Test"]);
  execFileSync("git", ["-C", repo, "config", "user.email", "test@example.com"]);
  execFileSync("git", ["-C", repo, "config", "commit.gpgsign", "false"]);
  mkdirSync(join(repo, "packages/example"), { recursive: true });
  writeFileSync(join(repo, "packages/example/package.json"), '{"name":"example","version":"1.0.0"}');
  execFileSync("git", ["-C", repo, "add", "."]);
  execFileSync("git", ["-C", repo, "commit", "-m", "tested"]);
  const testedSha = execFileSync("git", ["-C", repo, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
  if (changeManifest) writeFileSync(join(repo, "packages/example/package.json"), '{"name":"example","version":"2.0.0"}');
  else writeFileSync(join(repo, "unrelated.txt"), "newer unrelated change");
  execFileSync("git", ["-C", repo, "add", "."]);
  execFileSync("git", ["-C", repo, "commit", "-m", "newer main"]);
  execFileSync("git", ["-C", repo, "update-ref", "refs/remotes/origin/main", "HEAD"]);
  execFileSync("git", ["-C", repo, "checkout", "--detach", testedSha], { stdio: "ignore" });
  return { directory, repo, testedSha };
}

// Extract the run script from a workflow step (by id or name)
export function workflowStep(file: string, job: string, idOrName: string): string {
  const workflow = readWorkflow(file);
  const step = workflow.jobs[job]?.steps?.find(
    (entry) => entry.id === idOrName || entry.name === idOrName,
  );
  if (!step?.run) throw new Error(`Missing run script for ${idOrName} in ${file}`);
  return step.run;
}

// Run a bash script with environment and stubs
export function run(script: string, overrides = "", cwd?: string) {
  return spawnSync(
    "bash",
    [
      "-ec",
      [
        "export GITHUB_OUTPUT=\"$(mktemp)\"",
        "trap 'cat \"$GITHUB_OUTPUT\"; rm -f \"$GITHUB_OUTPUT\"' EXIT",
        "npm() { return 0; }",
        'git() { echo "$*" >&2; case $1 in rev-parse) return 1;; log) echo abc123;; esac; }',
        overrides,
        script,
      ].join("\n"),
    ],
    {
      encoding: "utf8",
      timeout: 10_000,
      cwd,
      env: {
        ...process.env,
        GITHUB_WORKSPACE: cwd ?? workspace,
        PACKAGES: JSON.stringify([
          { name: "example", version: "1.0.0", location: (cwd ?? workspace) + "/packages/example" },
        ]),
      },
    },
  );
}
