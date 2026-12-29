import { execFileSync, spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runInNewContext } from "node:vm";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import { z } from "zod";

const step = z.object({
  id: z.string().optional(),
  name: z.string().optional(),
  run: z.string().optional(),
});
const workflow = z
  .object({
    jobs: z.object({
      check: z.object({ steps: z.array(step) }),
      archive: z.object({
        env: z.object({ DERIVED_DATA_PATH: z.string() }),
        steps: z.array(step),
      }),
    }),
  })
  .parse(parse(readFileSync(".github/workflows/build-ios-release.yml", "utf8")));

it.each([
  ["push", "refs/heads/main", true],
  ["push", "refs/heads/feature", false],
  ["pull_request", "refs/pull/123/merge", false],
  ["workflow_dispatch", "refs/heads/main", false],
])("selects a signed release archive for %s on %s", (event, ref, selected) => {
  const ci = z
    .object({
      jobs: z.object({
        "build-ios-release": z.object({ if: z.string() }),
      }),
    })
    .parse(parse(readFileSync(".github/workflows/ci.yml", "utf8")));
  const condition = ci.jobs["build-ios-release"].if.replace(
    ".detect-changes",
    "['detect-changes']",
  );
  expect(
    runInNewContext(condition, {
      github: { event_name: event, ref },
      needs: { "detect-changes": { outputs: { mobile: "false" } } },
    }),
  ).toBe(selected);
});

describe("iOS deployment detection", () => {
  it.each([
    ["workflow_dispatch", "github-actions[bot]", false, false],
    ["workflow_dispatch", "Asherlc", false, true],
    ["workflow_run", "Asherlc", false, false],
    ["push", "Asherlc", true, true],
  ])(
    "detects native changes for %s by %s (force input=%s)",
    (event, actor, forceArchive, force) => {
      const script = workflow.jobs.check.steps.find(
        (step) => step.name === "Detect iOS native changes",
      )?.run;
      expect(script).toBeDefined();
      const directory = mkdtempSync(join(tmpdir(), "deploy-ios-detect-"));
      const argsPath = join(directory, "args.json");
      const outputPath = join(directory, "output");
      try {
        writeFileSync(
          join(directory, "pnpm"),
          `#!/usr/bin/env node
require("node:fs").writeFileSync(process.env.TEST_ARGS, JSON.stringify(process.argv.slice(2)));
console.log("false");
`,
        );
        chmodSync(join(directory, "pnpm"), 0o755);
        writeFileSync(outputPath, "");
        const result = spawnSync("bash", ["-e", "-o", "pipefail", "-c", script ?? ""], {
          encoding: "utf8",
          timeout: 10_000,
          env: {
            ...process.env,
            PATH: `${directory}:${process.env.PATH ?? ""}`,
            GITHUB_EVENT_NAME: event,
            GITHUB_ACTOR: actor,
            FORCE_ARCHIVE: String(forceArchive),
            GITHUB_REPOSITORY: "owner/dofek",
            GITHUB_OUTPUT: outputPath,
            SHA: "a".repeat(40),
            TEST_ARGS: argsPath,
          },
        });
        expect(result.status, result.stderr).toBe(0);
        if (forceArchive) {
          expect(existsSync(argsPath)).toBe(false);
        } else {
          expect(JSON.parse(readFileSync(argsPath, "utf8"))).toEqual([
            "tsx",
            "scripts/testflight-deployment-cli.ts",
            "detect",
            "owner/dofek",
            "a".repeat(40),
            ...(force ? ["--force"] : []),
          ]);
        }
        expect(readFileSync(outputPath, "utf8")).toBe(`should_deploy=${forceArchive}\n`);
      } finally {
        rmSync(directory, { recursive: true, force: true });
      }
    },
  );
});

it("generates retry-stable archive versions from the exact commit and its first-parent history", () => {
  const script = workflow.jobs.archive.steps.find((entry) => entry.id === "version")?.run;
  expect(script).toBeDefined();
  const directory = mkdtempSync(join(tmpdir(), "ios-version-"));
  const env = {
    ...process.env,
    GIT_AUTHOR_NAME: "CI Fixture",
    GIT_AUTHOR_EMAIL: "ci@example.test",
    GIT_AUTHOR_DATE: "2026-07-16T00:00:00Z",
    GIT_COMMITTER_NAME: "CI Fixture",
    GIT_COMMITTER_EMAIL: "ci@example.test",
    GIT_COMMITTER_DATE: "2026-07-17T00:00:00Z",
  };
  const git = (...args: string[]) =>
    execFileSync("git", args, { cwd: directory, env, encoding: "utf8" }).trim();
  try {
    git("init", "--quiet");
    const tree = git("write-tree");
    const root = git("commit-tree", tree, "-m", "root");
    const main = git("commit-tree", tree, "-p", root, "-m", "main");
    const topic = git("commit-tree", tree, "-p", root, "-m", "topic");
    const merge = git("commit-tree", tree, "-p", main, "-p", topic, "-m", "merge");
    git("update-ref", "HEAD", merge);
    mkdirSync(join(directory, "packages/mobile/ios"), { recursive: true });
    const output = join(directory, "version");
    for (const _attempt of [1, 2]) {
      writeFileSync(output, "");
      const result = spawnSync(
        "bash",
        ["-e", "-o", "pipefail", "-c", `agvtool() { echo "$*"; }\n${script}`],
        {
          cwd: directory,
          encoding: "utf8",
          timeout: 10_000,
          env: { ...env, GITHUB_OUTPUT: output },
        },
      );
      expect(result.status, result.stderr).toBe(0);
      expect(readFileSync(output, "utf8")).toBe(
        "marketing_version=1.2.3\nbuild_number=1784246400\n",
      );
      expect(result.stdout).toContain("new-marketing-version 1.2.3");
      expect(result.stdout).toContain("new-version -all 1784246400");
    }
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

describe("signed archive invocation", () => {
  it("uses the workspace DerivedData path and reports timing without exposing the environment", () => {
    const script = workflow.jobs.archive.steps.find(
      (entry) => entry.name === "Archive (Release, signed)",
    )?.run;
    expect(script).toBeDefined();
    const invocation = (script ?? "").replace("/usr/libexec/PlistBuddy", "PlistBuddy");
    const derivedDataPath = workflow.jobs.archive.env.DERIVED_DATA_PATH.replace(
      "${{ github.workspace }}",
      "/synthetic/workspace with spaces",
    );
    const bashScript = `
PlistBuddy() { printf 'TEAM123\\n'; }
ccache() { :; }
xcodebuild() { printf '%s\\n' "$@"; return 23; }
${invocation}
`;
    const result = spawnSync(
      "bash",
      ["-e", "-o", "pipefail", "-c", bashScript],
      {
        encoding: "utf8",
        env: {
          PATH: process.env.PATH,
          HOME: "/synthetic/home",
          RUNNER_TEMP: "/synthetic/runner temp",
          DERIVED_DATA_PATH: derivedDataPath,
          APP_STORE_CONNECT_KEY_ID: "synthetic-key-id",
          APP_STORE_CONNECT_ISSUER_ID: "synthetic-issuer-id",
          MARKETING_VERSION: "1.2.3",
          BUILD_NUMBER: "123",
          UNRELATED_MARKER: "must-not-appear",
        },
      },
    );
    const output = result.stdout + result.stderr;
    expect(result.status).toBe(23);
    expect(output).toContain("-hideShellScriptEnvironment\n");
    expect(output).toContain("-showBuildTimingSummary\n");
    expect(output).toContain(
      "-derivedDataPath\n/synthetic/workspace with spaces/DerivedData\n",
    );
    expect(output).not.toContain("must-not-appear");
  });
});
