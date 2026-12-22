import { spawnSync } from "node:child_process";
import { readWorkflow } from "./deploy-publication.test-helpers.ts";

const workspace = process.cwd();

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