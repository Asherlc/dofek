import { execFileSync, spawnSync } from "node:child_process";
import {
  chmodSync,
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join, resolve } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { parse } from "yaml";
import { z } from "zod";

const workspace = process.cwd();
const temporaryDirectories: string[] = [];
const mutationStepSchema = z.object({
  id: z.string().optional(),
  name: z.string().optional(),
  uses: z.string().optional(),
  run: z.string().optional(),
  with: z.object({ "fetch-depth": z.number().optional() }).optional(),
});
const mutationJobSchema = z.object({ steps: z.array(mutationStepSchema) });
const mutationJobsSchema = z.object({
  jobs: z.object({
    "mutation-shared-prep": mutationJobSchema.optional(),
    "mutation-prep": mutationJobSchema.optional(),
  }),
});

function mutationSteps(path: string) {
  const jobs = mutationJobsSchema.parse(parse(readFileSync(path, "utf8"))).jobs;
  const job = jobs["mutation-shared-prep"] ?? jobs["mutation-prep"];
  if (job === undefined) throw new Error(`Could not find mutation job in ${path}`);
  return job.steps;
}

function createGitFixture() {
  const directory = mkdtempSync(join(tmpdir(), "release-mutation-selection-"));
  temporaryDirectories.push(directory);
  const git = (...argumentsToPass: string[]) =>
    execFileSync("git", argumentsToPass, { cwd: directory, encoding: "utf8" }).trim();
  git("init", "--initial-branch=main");
  git("config", "user.email", "release-fixture@example.test");
  git("config", "user.name", "Release fixture");
  mkdirSync(join(directory, ".release-tools", "scripts"), { recursive: true });
  copyFileSync(
    resolve(workspace, "scripts/prepare-mutation-shards.ts"),
    join(directory, ".release-tools/scripts/prepare-mutation-shards.ts"),
  );
  mkdirSync(join(directory, "packages/format/src"), { recursive: true });
  mkdirSync(join(directory, "src"), { recursive: true });
  writeFileSync(join(directory, "packages/format/src/value.ts"), "export const value = 1;\n");
  writeFileSync(join(directory, "packages/format/src/value.test.ts"), "export {};\n");
  writeFileSync(join(directory, "src/server-value.ts"), "export const serverValue = 1;\n");
  writeFileSync(join(directory, "src/server-value.test.ts"), "export {};\n");
  git("add", "--all");
  git("commit", "--message", "parent source");
  const parentSha = git("rev-parse", "HEAD");
  writeFileSync(join(directory, "packages/format/src/value.ts"), "export const value = 2;\n");
  writeFileSync(join(directory, "src/server-value.ts"), "export const serverValue = 2;\n");
  git("add", "--all");
  git("commit", "--message", "selected release source");
  return { directory, git, parentSha };
}

function workflowShardStep(path: string): string {
  const step = mutationSteps(path).find(({ id }) => id === "shard");
  if (!step?.run) throw new Error(`Could not find executable mutation selection step in ${path}`);
  return step.run;
}

function workflowBasePreparationStep(path: string): string {
  const step = mutationSteps(path).find(({ name }) => name === "Ensure mutation base is available");
  if (!step?.run) throw new Error(`Could not find mutation base preparation step in ${path}`);
  return step.run;
}

function runBasePreparation(directory: string, path: string, baseSha: string, traceGit = false) {
  return spawnSync("bash", ["-e", "-o", "pipefail", "-c", workflowBasePreparationStep(path)], {
    cwd: directory,
    encoding: "utf8",
    env: {
      ...process.env,
      BASE_SHA: baseSha,
      ...(traceGit ? { GIT_TRACE: "1" } : {}),
    },
  });
}

function shallowCheckout(sourceDirectory: string, workflowPath: string) {
  const depth = mutationSteps(workflowPath).find(({ uses }) =>
    uses?.startsWith("actions/checkout@"),
  )?.with?.["fetch-depth"];
  if (depth === undefined) throw new Error(`Could not find checkout depth in ${workflowPath}`);
  const directory = join(sourceDirectory, "shallow-checkout");
  execFileSync("git", ["clone", `--depth=${depth}`, `file://${sourceDirectory}`, directory], {
    encoding: "utf8",
  });
  const git = (...argumentsToPass: string[]) =>
    execFileSync("git", argumentsToPass, { cwd: directory, encoding: "utf8" }).trim();
  return { depth, directory, git };
}

function runSelection(directory: string, path: string, baseSha: string) {
  const bin = join(directory, "bin");
  mkdirSync(bin);
  const outputPath = join(directory, "output");
  writeFileSync(outputPath, "");
  const tsx = resolve(workspace, "node_modules/.bin/tsx");
  writeFileSync(
    join(bin, "pnpm"),
    `#!/usr/bin/env node
const { spawnSync } = require('node:child_process');
const args = process.argv.slice(2);
const result = spawnSync(${JSON.stringify(tsx)}, [args[2], ...args.slice(3)], { cwd: process.cwd(), encoding: 'utf8', env: process.env });
process.stdout.write(result.stdout || '');
process.stderr.write(result.stderr || '');
process.exit(result.status ?? 1);
`,
  );
  chmodSync(join(bin, "pnpm"), 0o755);
  const result = spawnSync("bash", ["-e", "-o", "pipefail", "-c", workflowShardStep(path)], {
    cwd: directory,
    encoding: "utf8",
    env: {
      ...process.env,
      PATH: `${bin}${delimiter}${process.env.PATH ?? ""}`,
      EVENT_NAME: "workflow_dispatch",
      PR_BASE_SHA: "",
      MUTATION_BASE_SHA: baseSha,
      CONTROL_COMMIT_SHA: "c".repeat(40),
      GITHUB_OUTPUT: outputPath,
    },
  });
  return { output: readFileSync(outputPath, "utf8"), result };
}

afterAll(() => {
  for (const directory of temporaryDirectories) rmSync(directory, { recursive: true, force: true });
});

describe("historical manual release mutation selection", () => {
  it.each([
    [".github/workflows/check-shared.yml", "packages/format/src/value.ts"],
    [".github/workflows/check-server.yml", "src/server-value.ts"],
  ] as const)("selects %s changes relative to the chosen source parent", (workflowPath, file) => {
    const fixture = createGitFixture();
    const { output, result } = runSelection(
      fixture.directory,
      resolve(workspace, workflowPath),
      fixture.parentSha,
    );
    expect(result.status, result.stdout + result.stderr).toBe(0);
    expect(output).toContain(`shards=["${file}:1-1"]`);
  });
});

describe("shared mutation base preparation", () => {
  it("fetches a diverged base and preserves the expected shard at configured depth", () => {
    const source = createGitFixture();
    source.git("checkout", "-b", "mutation-base", source.parentSha);
    writeFileSync(join(source.directory, "base-only.txt"), "base\n");
    source.git("add", "base-only.txt");
    source.git("commit", "--message", "diverged base");
    const baseSha = source.git("rev-parse", "HEAD");
    source.git("checkout", "main");
    source.git("commit", "--allow-empty", "--message", "merge candidate follow-up one");
    source.git("commit", "--allow-empty", "--message", "merge candidate follow-up two");
    const selectedSha = source.git("rev-parse", "HEAD");
    const workflowPath = resolve(workspace, ".github/workflows/check-shared.yml");
    const checkout = shallowCheckout(source.directory, workflowPath);
    expect(checkout.depth).toBe(2);
    expect(checkout.git("rev-list", "--count", "HEAD")).toBe("2");
    const fastPath = runBasePreparation(
      checkout.directory,
      workflowPath,
      checkout.git("rev-parse", "HEAD^1"),
    );
    expect(fastPath.status, fastPath.stdout + fastPath.stderr).toBe(0);
    expect(checkout.git("rev-list", "--count", "HEAD")).toBe("2");
    const result = runBasePreparation(checkout.directory, workflowPath, baseSha);
    expect(result.status, result.stdout + result.stderr).toBe(0);
    expect(checkout.git("merge-base", baseSha, "HEAD")).toBe(source.parentSha);
    expect(checkout.git("rev-parse", "HEAD")).toBe(selectedSha);
    const { output, result: shardResult } = runSelection(checkout.directory, workflowPath, baseSha);
    expect(shardResult.status, shardResult.stdout + shardResult.stderr).toBe(0);
    expect(output).toContain('shards=["packages/format/src/value.ts:1-1"]');
  });

  it("fails for a missing base", () => {
    const fixture = createGitFixture();
    const result = runBasePreparation(
      fixture.directory,
      resolve(workspace, ".github/workflows/check-shared.yml"),
      "",
    );
    expect(result.status).not.toBe(0);
    expect(result.stdout + result.stderr).toContain("mutation base SHA is missing or invalid");
  });

  it("fails when a valid base is absent from origin", () => {
    const source = createGitFixture();
    source.git("commit", "--allow-empty", "--message", "history beyond shallow depth");
    const workflowPath = resolve(workspace, ".github/workflows/check-shared.yml");
    const checkout = shallowCheckout(source.directory, workflowPath);
    expect(checkout.git("rev-list", "--count", "HEAD")).toBe(String(checkout.depth));
    const selectedSha = checkout.git("rev-parse", "HEAD");
    const absentBaseSha = "f".repeat(40);
    const result = runBasePreparation(checkout.directory, workflowPath, absentBaseSha, true);
    expect(result.status).toBeGreaterThan(0);
    expect(
      result.stderr
        .split("\n")
        .some((line) => line.includes("git fetch ") && line.includes(absentBaseSha)),
    ).toBe(true);
    expect(checkout.git("rev-parse", "HEAD")).toBe(selectedSha);
  });
});
