import { execFileSync, spawnSync } from "node:child_process";
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { parse } from "yaml";
import { workflowStep } from "./deploy-publication.test-helpers.ts";

const workflow = ".github/workflows/deploy-terraform.yml";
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

it("accepts only the trusted main revision or its first-parent history before loading credentials", () => {
  const script = workflowStep(workflow, "terraform", "source");
  const cwd = mkdtempSync(join(tmpdir(), "terraform-source-"));
  const git = (...args: string[]) =>
    execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  try {
    git("init", "--initial-branch=main");
    git("config", "user.name", "Terraform test");
    git("config", "user.email", "terraform@example.test");
    mkdirSync(join(cwd, "deploy"));
    const main = join(cwd, "deploy/main.tf");
    writeFileSync(main, "# approved");
    git("add", "deploy");
    git("commit", "-m", "approved");
    const base = git("rev-parse", "HEAD");
    const side = git("commit-tree", "HEAD^{tree}", "-p", base, "-m", "side");
    writeFileSync(main, "# current");
    git("commit", "-am", "current");
    const head = git("rev-parse", "HEAD");
    const check = (source: string, ref = "refs/heads/main") =>
      spawnSync("bash", ["-ec", script], {
        cwd,
        env: { ...process.env, GITHUB_REF: ref, GITHUB_SHA: head, SOURCE_SHA: source },
      }).status;
    for (const input of [side, "main", "--help", head.slice(0, 7)]) {
      expect(check(input)).not.toBe(0);
      expect(git("rev-parse", "HEAD")).toBe(head);
    }
    expect(check(head, "refs/heads/topic")).not.toBe(0);
    expect(check(head)).toBe(0);
    expect(check(base)).toBe(0);
    expect(git("rev-parse", "HEAD")).toBe(head);
    expect(readFileSync(main, "utf8")).toBe("# approved");
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

it("requires a successful matching Terraform deployment to skip a routine apply", () => {
  const script = workflowStep(workflow, "terraform", "selection");
  const cwd = mkdtempSync(join(tmpdir(), "terraform-select-"));
  const output = join(cwd, "output");
  try {
    const git = (...args: string[]) => execFileSync("git", args, { cwd, stdio: "ignore" });
    git("init");
    mkdirSync(join(cwd, "deploy"));
    const track = (path: string, text: string) => {
      writeFileSync(join(cwd, path), text);
      git("add", path);
    };
    track("deploy/main.tf", "# original");
    const check = (previous: string, status: string, host = "192.0.2.1") => {
      writeFileSync(output, "");
      const result = spawnSync("bash", ["-ec", script], {
        cwd,
        encoding: "utf8",
        env: {
          ...process.env,
          GITHUB_OUTPUT: output,
          SERVER_DEPLOYMENT_ID: "101",
          SOURCE_SHA: "HEAD",
          EXPO_APP_ID: "app",
          CLOUDFLARE_ACCOUNT_ID: "account",
          ORACLE_SERVER_HOST: host,
          PREVIOUS_DIGEST: previous,
          PREVIOUS_STATUS: status,
        },
      });
      expect(result.status, result.stderr).toBe(0);
      return readFileSync(output, "utf8");
    };
    const first = check("", "");
    expect(first).toContain("apply=true");
    const digest = /^digest=([a-f0-9]{64})$/m.exec(first)?.[1];
    if (!digest) throw new Error("Missing infrastructure digest");
    expect(check(digest, "success")).toContain("apply=false");
    mkdirSync(join(cwd, "deploy/activity-search-legacy"), { recursive: true });
    track("deploy/activity-search-legacy/main.tf", "# independent legacy root");
    expect(check(digest, "success")).toContain("apply=false");
    expect(check(digest, "success", "192.0.2.2")).toContain("apply=true");
    expect(check("a".repeat(64), "success")).toContain("apply=true");
    expect(check(digest, "pending")).toContain("apply=true");
    track("deploy/docker-compose.yml", "services: {}");
    expect(check(digest, "success")).toContain("apply=false");
    track("deploy/main.tf", "# changed");
    expect(check(digest, "success")).toContain("apply=true");
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

it("re-verifies server receipt ownership before releasing it after a failed prior read", () => {
  const steps = parse(readFileSync(workflow, "utf8")).jobs.terraform.steps;
  const priorStep = steps.find((candidate: { id?: string }) => candidate.id === "prior");
  const releaseStep = steps.find((candidate: { name?: string }) =>
    candidate.name?.startsWith("Release this attempt"),
  );
  if (!priorStep?.run || !releaseStep?.run) throw new Error("Missing receipt verification steps");

  const sourceSha = "a".repeat(40);
  const receipt = (overrides: Record<string, string> = {}, id = 101) =>
    JSON.stringify({
      id,
      task: "server-stack-publish",
      environment: "server-production",
      sha: sourceSha,
      payload: { source_sha: sourceSha, run_id: "123", run_attempt: "1", ...overrides },
    });
  const runStep = (step: typeof priorStep, state: string, data = receipt()) =>
    spawnSync(
      "bash",
      [
        "-euo",
        "pipefail",
        "-c",
        `gh() { case "$*" in *"--method POST"*) echo "$*" ;; *"statuses?"*) [ "$STATE" != unavailable ] || return 1; echo "$STATE" ;; *) echo "$RECEIPT" ;; esac; }; export -f gh;\n${step.run}`,
      ],
      {
        encoding: "utf8",
        env: {
          ...process.env,
          ...step.env,
          GH_TOKEN: "fixture",
          GITHUB_REPOSITORY: "org/repo",
          GITHUB_RUN_ID: "123",
          GITHUB_RUN_ATTEMPT: "1",
          GITHUB_SERVER_URL: "https://github.com",
          GITHUB_OUTPUT: "/dev/null",
          SOURCE_SHA: sourceSha,
          SERVER_DEPLOYMENT_ID: "101",
          STATE: state,
          RECEIPT: data,
        },
      },
    );

  // The prior read fails when its status GET fails; release re-verifies fresh.
  expect(runStep(priorStep, "unavailable").status).not.toBe(0);
  const released = runStep(releaseStep, "pending");
  expect(released.status, released.stderr).toBe(0);
  expect(released.stdout).toContain("state=inactive");
  for (const result of [
    runStep(releaseStep, "pending", receipt({ run_id: "999" })),
    runStep(releaseStep, "pending", receipt({}, 102)),
    runStep(releaseStep, "success"),
  ]) {
    expect(result.status).not.toBe(0);
    expect(result.stdout).not.toContain("state=inactive");
  }
  expect(releaseStep.if).toContain("failure()");
  expect(releaseStep.if).toContain("env.SERVER_DEPLOYMENT_ID != ''");
  expect(releaseStep.if).toContain("steps.execute.outputs.started != 'true'");
  expect(releaseStep.if).not.toContain("steps.prior.outputs.verified");
});

it("blocks routine Terraform when state is unreadable or contains indexed activity-search resources", () => {
  const script = workflowStep(workflow, "terraform", "activity_search_state");
  const run = (state: string, status = 0) =>
    spawnSync("bash", ["-euo", "pipefail", "-c", `terraform() { [ "$1 $2" = "state list" ] || return 2; [ "$STATE_STATUS" = 0 ] || return "$STATE_STATUS"; printf '%s\\n' "$STATE"; }; export -f terraform; ${script}`], {
      encoding: "utf8",
      env: { ...process.env, STATE: state, STATE_STATUS: String(status) },
    });

  expect(run("cloudflare_record.example").status).toBe(0);
  for (const resource of [
    'aiven_opensearch_user.activity_search["read"]',
    'aiven_opensearch_acl_rule.activity_search["erase"]',
    'opensearch_index.activity_search',
    'infisical_secret.activity_search_uri["write"]',
    "data.aiven_opensearch.activity_search",
  ]) {
    const result = run(resource);
    expect(result.status).not.toBe(0);
    expect(result.stdout).not.toContain(resource);
  }
  expect(run("", 1).status).not.toBe(0);
});

it("keeps the legacy root protected and rejects routine state overlap before execution", () => {
  const legacyRoot = readFileSync("deploy/activity-search-legacy/main.tf", "utf8");
  const legacy = readFileSync("deploy/activity-search-legacy/activity-search.tf", "utf8");
  const steps = parse(readFileSync(workflow, "utf8")).jobs.terraform.steps;
  const guardIndex = steps.findIndex((step: { id?: string }) => step.id === "activity_search_state");
  const executeIndex = steps.findIndex((step: { id?: string }) => step.id === "execute");
  expect(legacyRoot).toContain('name = "dofek-activity-search-legacy"');
  expect(legacyRoot).not.toMatch(/provider\s+"aiven"/);
  expect(legacyRoot).not.toMatch(/data\s+"aiven_opensearch"/);
  expect(legacy).toContain("import {");
  expect(legacy).toContain('resource "infisical_secret" "activity_search_uri"');
  expect((legacy.match(/prevent_destroy\s*=\s*true/g) ?? []).length).toBe(2);
  expect(lstatSync("deploy/activity-search-legacy/activity-search.tf").isSymbolicLink()).toBe(false);
  expect(guardIndex).toBeGreaterThanOrEqual(0);
  expect(executeIndex).toBeGreaterThan(guardIndex);
});

it("refuses a restored historical activity-search file before primary initialization", () => {
  const script = workflowStep(workflow, "terraform", "source");
  const cwd = mkdtempSync(join(tmpdir(), "terraform-old-search-"));
  const git = (...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  try {
    git("init", "--initial-branch=main");
    git("config", "user.name", "Terraform test");
    git("config", "user.email", "terraform@example.test");
    mkdirSync(join(cwd, "deploy"));
    writeFileSync(join(cwd, "deploy/main.tf"), "# approved");
    writeFileSync(join(cwd, "deploy/activity-search.tf"), "# historical root");
    git("add", "deploy");
    git("commit", "-m", "historical activity search");
    const sha = git("rev-parse", "HEAD");
    const result = spawnSync("bash", ["-euo", "pipefail", "-c", script], {
      cwd,
      encoding: "utf8",
      env: { ...process.env, GITHUB_REF: "refs/heads/main", GITHUB_SHA: sha, SOURCE_SHA: sha },
    });
    expect(result.status).not.toBe(0);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

it("keeps activity search providers and credentials outside routine deployment", () => {
  const workflowText = readFileSync(workflow, "utf8");
  const primaryRoot = readFileSync("deploy/main.tf", "utf8");
  const primaryLock = readFileSync("deploy/.terraform.lock.hcl", "utf8");
  expect(workflowText).not.toContain("AIVEN_TOKEN");
  expect(primaryRoot).not.toMatch(/aiven\/aiven|opensearch-project\/opensearch/);
  expect(primaryLock).not.toMatch(/registry\.terraform\.io\/(aiven\/aiven|opensearch-project\/opensearch)/);
});
