import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { readWorkflow } from "./deploy-publication.test-helpers.ts";

const repositoryCheck = ".github/workflows/check-repository.yml";

it("checks the required roots for historical and split Terraform checkouts", () => {
  const workflow = readWorkflow(repositoryCheck);
  const terraformScript = workflow.jobs["terraform-validate"]?.steps?.find((step) =>
    step.run?.includes("terraform init -backend=false"),
  )?.run;
  const tflintScript = workflow.jobs.tflint?.steps?.find((step) => step.name === "Run tflint")?.run;
  if (!terraformScript || !tflintScript) throw new Error("Missing repository Terraform check scripts");
  const cwd = mkdtempSync(join(tmpdir(), "terraform-root-checks-"));
  const deploy = join(cwd, "deploy");
  mkdirSync(deploy);
  const run = (script: string, root: string, historical: boolean, failCommand = "") =>
    spawnSync("bash", ["-euo", "pipefail", "-c", `terraform() { printf 'terraform:%s:%s\\n' "$(basename "$PWD")" "$*"; [ "$FAIL_COMMAND" != terraform ]; }; tflint() { printf 'tflint:%s:%s\\n' "$(basename "$PWD")" "$*"; [ "$FAIL_COMMAND" != tflint ]; }; export -f terraform tflint; ${script}`], {
      cwd: root,
      encoding: "utf8",
      env: { ...process.env, GITHUB_WORKSPACE: cwd, TF_PLUGIN_CACHE_DIR: join(cwd, "cache"), HISTORICAL_SINGLE_ROOT: String(historical), FAIL_COMMAND: failCommand },
    });
  try {
    const noSearchRoot = run(terraformScript, cwd, true);
    expect(noSearchRoot.status, noSearchRoot.stderr).toBe(0);
    expect(noSearchRoot.stdout).toContain("terraform:deploy:init -backend=false -lockfile=readonly");
    expect(noSearchRoot.stdout).toContain("terraform:deploy:validate");
    expect(noSearchRoot.stdout).not.toContain("activity-search-legacy");
    const noSearchTflint = run(tflintScript, deploy, true);
    expect(noSearchTflint.status, noSearchTflint.stderr).toBe(0);
    expect(noSearchTflint.stdout).toContain("tflint:deploy:--config");
    expect(noSearchTflint.stdout).not.toContain("activity-search-legacy");

    writeFileSync(join(deploy, "activity-search.tf"), "# combined historical root");
    const combinedTerraform = run(terraformScript, cwd, true);
    const combinedTflint = run(tflintScript, deploy, true);
    expect(combinedTerraform.status, combinedTerraform.stderr).toBe(0);
    expect(combinedTerraform.stdout).toContain("terraform:deploy:init -backend=false -lockfile=readonly");
    expect(combinedTerraform.stdout).toContain("terraform:deploy:validate");
    expect(combinedTerraform.stdout).not.toContain("activity-search-legacy");
    expect(combinedTflint.status, combinedTflint.stderr).toBe(0);
    expect(combinedTflint.stdout).toContain("tflint:deploy:--config");
    expect(combinedTflint.stdout).not.toContain("activity-search-legacy");

    rmSync(join(deploy, "activity-search.tf"));
    mkdirSync(join(deploy, "activity-search-legacy"));
    for (const historical of [false, true]) {
      const splitTerraform = run(terraformScript, cwd, historical);
      const splitTflint = run(tflintScript, deploy, historical);
      expect(splitTerraform.status, splitTerraform.stderr).toBe(0);
      expect(splitTflint.status, splitTflint.stderr).toBe(0);
      for (const root of ["deploy", "activity-search-legacy"]) {
        expect(splitTerraform.stdout).toContain(`terraform:${root}:init -backend=false -lockfile=readonly`);
        expect(splitTerraform.stdout).toContain(`terraform:${root}:validate`);
        expect(splitTflint.stdout).toContain(`tflint:${root}:--config`);
        expect(splitTflint.stdout).toContain("--format compact");
      }
    }

    rmSync(join(deploy, "activity-search-legacy"), { recursive: true });
    expect(run(terraformScript, cwd, false).status).not.toBe(0);
    expect(run(tflintScript, deploy, false).status).not.toBe(0);
    mkdirSync(join(deploy, "activity-search-legacy"));
    expect(run(terraformScript, cwd, false, "terraform").status).not.toBe(0);
    expect(run(tflintScript, deploy, false, "tflint").status).not.toBe(0);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});
