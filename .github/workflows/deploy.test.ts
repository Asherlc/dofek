import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { workflowStep } from "./deploy-publication.test-helpers.ts";

const workflow = ".github/workflows/deploy.yml";

it("recognizes only full-history pre-split image sources for historical repository checks", () => {
  const script = workflowStep(workflow, "resolve-source", "historical_single_root");
  const cwd = mkdtempSync(join(tmpdir(), "deploy-historical-root-"));
  const git = (...args: string[]) =>
    execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  const run = (source: string, workingDirectory = cwd) => {
    const output = join(workingDirectory, "output");
    writeFileSync(output, "");
    const result = spawnSync("bash", ["-euo", "pipefail", "-c", script], {
      cwd: workingDirectory,
      encoding: "utf8",
      env: {
        ...process.env,
        SOURCE_SHA: source,
        GITHUB_OUTPUT: output,
      },
    });
    return { ...result, output: readFileSync(output, "utf8") };
  };
  try {
    git("init", "--initial-branch=main");
    git("config", "user.name", "Deploy fixture");
    git("config", "user.email", "deploy-fixture@example.test");
    writeFileSync(join(cwd, "app.txt"), "before search");
    git("add", "app.txt");
    git("commit", "-m", "pre-search app");
    const preSearch = git("rev-parse", "HEAD");

    mkdirSync(join(cwd, "deploy/activity-search-legacy"), { recursive: true });
    writeFileSync(join(cwd, "deploy/activity-search-legacy/main.tf"), "# split root");
    git("add", "deploy");
    git("commit", "-m", "split Terraform root");
    const split = git("rev-parse", "HEAD");

    rmSync(join(cwd, "deploy/activity-search-legacy"), { recursive: true });
    git("add", "-A");
    git("commit", "-m", "remove split root later");
    const deletedAfterSplit = git("rev-parse", "HEAD");
    const mergeOmittingRoot = git(
      "commit-tree",
      `${preSearch}^{tree}`,
      "-p",
      split,
      "-p",
      preSearch,
      "-m",
      "merge omitting root",
    );

    const historical = run(preSearch);
    expect(historical.status, historical.stderr).toBe(0);
    expect(historical.output).toContain("historical_single_root=true");
    const splitResult = run(split);
    expect(splitResult.status, splitResult.stderr).toBe(0);
    expect(splitResult.output).not.toContain("historical_single_root=true");
    const deletedResult = run(deletedAfterSplit);
    expect(deletedResult.status, deletedResult.stderr).toBe(0);
    expect(deletedResult.output).not.toContain("historical_single_root=true");
    const mergeResult = run(mergeOmittingRoot);
    expect(mergeResult.status, mergeResult.stderr).toBe(0);
    expect(mergeResult.output).not.toContain("historical_single_root=true");
    expect(run("invalid-source").status).not.toBe(0);

    const shallow = join(cwd, "shallow");
    execFileSync("git", ["clone", "--depth", "1", `file://${cwd}`, shallow], {
      cwd,
      stdio: ["ignore", "pipe", "pipe"],
    });
    const shallowResult = run(deletedAfterSplit, shallow);
    expect(shallowResult.status).not.toBe(0);
    expect(shallowResult.stdout).toContain("requires complete Git history");
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});
