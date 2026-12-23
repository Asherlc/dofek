import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { parse } from "yaml";

const repositoryCheck = ".github/workflows/check-repository.yml";

it("validates both Terraform roots on split checkouts and skips only the absent legacy root on historical checkouts", () => {
  const parsed = parse(readFileSync(repositoryCheck, "utf8"));
  const terraformScript = parsed.jobs["terraform-validate"].steps.find(
    (step: { run?: string }) => step.run?.includes("terraform init -backend=false"),
  ).run;
  const tflintScript = parsed.jobs.tflint.steps.find(
    (step: { name?: string }) => step.name === "Run tflint",
  ).run;
  const cwd = mkdtempSync(join(tmpdir(), "terraform-root-checks-"));
  const deployment = join(cwd, "deploy");
  try {
    mkdirSync(deployment);
    const run = (script: string, workingDirectory: string, failCommand = "") => spawnSync("bash", ["-euo", "pipefail", "-c", `terraform() { printf 'terraform:%s:%s\\n' "$(basename "$PWD")" "$*"; [ "$FAIL_COMMAND" != terraform ]; }; tflint() { printf 'tflint:%s:%s\\n' "$(basename "$PWD")" "$*"; [ "$FAIL_COMMAND" != tflint ]; }; export -f terraform tflint; ${script}`], {
      cwd: workingDirectory,
      encoding: "utf8",
      env: { ...process.env, GITHUB_WORKSPACE: cwd, TF_PLUGIN_CACHE_DIR: join(cwd, "cache"), FAIL_COMMAND: failCommand },
    });

    writeFileSync(join(deployment, "activity-search.tf"), "# combined root");
    const historicalTerraform = run(terraformScript, cwd);
    const historicalTflint = run(tflintScript, deployment);
    expect(historicalTerraform.status, historicalTerraform.stderr).toBe(0);
    expect(historicalTflint.status, historicalTflint.stderr).toBe(0);
    expect(historicalTerraform.stdout).toContain("terraform:deploy:init -backend=false -lockfile=readonly");
    expect(historicalTerraform.stdout).toContain("terraform:deploy:validate");
    expect(historicalTerraform.stdout).not.toContain("activity-search-legacy");
    expect(historicalTflint.stdout).toContain("tflint:deploy:--config");
    expect(historicalTflint.stdout).not.toContain("activity-search-legacy");

    rmSync(join(deployment, "activity-search.tf"));
    mkdirSync(join(deployment, "activity-search-legacy"));
    const splitTerraform = run(terraformScript, cwd);
    const splitTflint = run(tflintScript, deployment);
    expect(splitTerraform.status, splitTerraform.stderr).toBe(0);
    expect(splitTflint.status, splitTflint.stderr).toBe(0);
    expect(splitTerraform.stdout).toContain("terraform:activity-search-legacy:init -backend=false -lockfile=readonly");
    expect(splitTerraform.stdout).toContain("terraform:activity-search-legacy:validate");
    expect(splitTflint.stdout).toContain("tflint:activity-search-legacy:--config");

    rmSync(join(deployment, "activity-search-legacy"), { recursive: true });
    expect(run(terraformScript, cwd).status).not.toBe(0);
    expect(run(tflintScript, deployment).status).not.toBe(0);

    mkdirSync(join(deployment, "activity-search-legacy"));
    expect(run(terraformScript, cwd, "terraform").status).not.toBe(0);
    expect(run(tflintScript, deployment, "tflint").status).not.toBe(0);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});
