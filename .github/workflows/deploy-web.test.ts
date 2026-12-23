import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import { z } from "zod";

const sourceSha = "a".repeat(40);
const imageRef = `ghcr.io/asherlc/dofek@sha256:${"b".repeat(64)}`;
const job = (outputs: Record<string, string> = {}) => ({ result: "success", outputs });
const workflowSteps = z.object({
  steps: z.array(
    z.object({
      id: z.string().optional(),
      run: z.string().optional(),
    }),
  ),
});
const workflow = z
  .object({
    jobs: z.object({
      automatic: workflowSteps,
      "release-summary": workflowSteps,
      "refresh-registry": workflowSteps,
    }),
  })
  .parse(parse(readFileSync(".github/workflows/deploy-web.yml", "utf8")));
const deployWorkflow = z.object({
  jobs: z.object({
    "web-stack": z.object({ if: z.string() }),
    terraform: z.object({ if: z.string() }),
  }),
}).parse(parse(readFileSync(".github/workflows/deploy.yml", "utf8")));
const manualTerraformToken = z.object({
  jobs: z.object({ manual: z.object({ secrets: z.object({ CLOUDFLARE_TERRAFORM_R2_API_TOKEN: z.string() }) }) }),
}).parse(parse(readFileSync(".github/workflows/deploy-web.yml", "utf8"))).jobs.manual.secrets.CLOUDFLARE_TERRAFORM_R2_API_TOKEN;

function nodeScript(run: string | undefined): string {
  const script = run?.split("<<'NODE'\n")[1]?.replace(/\nNODE\s*$/, "");
  if (!script) throw new Error("Missing executable release workflow step");
  return script;
}

function releaseInputs() {
  return {
    "resolve-commit": job({ commit_sha: sourceSha }),
    "detect-changes": job({
      docker_server: "true",
      web: "false",
      terraform: "false",
      docker_ota: "true",
      mobile: "true",
    }),
    "check-repository": job(),
    "check-shared": job(),
    "check-server": job(),
    "check-mobile": job(),
    "build-mobile": job(),
    "build-docker": job({ commit_sha: sourceSha, image_ref: imageRef }),
    "build-ota-publish": job(),
    "build-ios-release": job({
      should_deploy: "true",
      commit_sha: sourceSha,
      artifact_id: "123",
      build_number: "456",
      marketing_version: "1.2.789",
    }),
  };
}

function selectRelease(inputs = releaseInputs(), runOverrides: Record<string, unknown> = {}) {
  const script = nodeScript(
    workflow.jobs.automatic.steps.find((step) => step.id === "select")?.run,
  );
  const outputs: Record<string, string> = {};
  runInNewContext(script, {
    require: () => ({
      readFileSync: () => JSON.stringify(inputs),
      appendFileSync: (_path: string, value: string) => {
        const separator = value.indexOf("=");
        outputs[value.slice(0, separator)] = value.slice(separator + 1).trim();
      },
    }),
    process: {
      env: {
        RUNNER_TEMP: "/tmp/release-fixture",
        GITHUB_OUTPUT: "/tmp/output",
        GITHUB_REPOSITORY: "Asherlc/dofek",
        CI_RUN: JSON.stringify({
          event: "push",
          head_branch: "main",
          head_sha: sourceSha,
          status: "completed",
          conclusion: "success",
          path: ".github/workflows/ci.yml",
          head_repository: { full_name: "Asherlc/dofek" },
          ...runOverrides,
        }),
      },
    },
  });
  return outputs;
}

describe("automatic production release selection", () => {
  it("selects the tested commit and immutable builds even when main has advanced", () => {
    expect(selectRelease()).toMatchObject({
      source_sha: sourceSha,
      image_ref: imageRef,
      server_ready: "true",
      ota_ready: "true",
      ios_ready: "true",
      ios_artifact_id: "123",
      ios_build_number: "456",
      ios_marketing_version: "1.2.789",
    });
  });

  it("keeps a Terraform-flagged stack-only change on the automatic server path", () => {
    const inputs = releaseInputs();
    inputs["detect-changes"].outputs.docker_server = "false";
    inputs["detect-changes"].outputs.web = "false";
    inputs["detect-changes"].outputs.terraform = "true";
    inputs["detect-changes"].outputs.docker_ota = "false";
    inputs["detect-changes"].outputs.mobile = "false";
    inputs["check-mobile"].result = "skipped";
    expect(selectRelease(inputs)).toMatchObject({ server_ready: "true", image_ref: imageRef });
  });

  it.each([
    { event: "pull_request" },
    { event: "workflow_dispatch" },
    { head_branch: "feature" },
    { head_repository: { full_name: "fork/dofek" } },
    { status: "in_progress" },
    { path: ".github/workflows/other.yml" },
    { head_sha: "main" },
  ])("rejects an untrusted originating run: %j", (run) => {
    expect(() => selectRelease(releaseInputs(), run)).toThrow(/CI|source/i);
  });

  it("rejects a handoff from a different source", () => {
    const inputs = releaseInputs();
    inputs["resolve-commit"].outputs.commit_sha = "d".repeat(40);
    expect(() => selectRelease(inputs)).toThrow(/source/i);
  });

  it.each(["check-repository", "check-shared"] as const)(
    "blocks every target when %s fails",
    (name) => {
      const inputs = releaseInputs();
      inputs[name].result = "failure";
      expect(selectRelease(inputs, { conclusion: "failure" })).toMatchObject({
        server_ready: "false",
        ota_ready: "false",
        ios_ready: "false",
      });
    },
  );

  it.each(["failure", "cancelled", "skipped"])(
    "blocks OTA on a %s mobile lane without blocking server",
    (result) => {
      const inputs = releaseInputs();
      inputs["check-mobile"].result = result;
      expect(selectRelease(inputs, { conclusion: "failure" })).toMatchObject({
        server_ready: "true",
        ota_ready: "false",
        ios_ready: "false",
      });
    },
  );

  it.each(["check-server", "build-docker", "build-ota-publish"] as const)(
    "blocks server on failed %s while preserving OTA eligibility",
    (name) => {
      const inputs = releaseInputs();
      inputs[name].result = "failure";
      expect(selectRelease(inputs, { conclusion: "failure" })).toMatchObject({
        server_ready: "false",
        ota_ready: "true",
        ios_ready: "false",
      });
    },
  );

  it("does not require the private OTA image build when it was not selected", () => {
    const inputs = releaseInputs();
    inputs["detect-changes"].outputs.docker_ota = "false";
    inputs["build-ota-publish"].result = "skipped";
    expect(selectRelease(inputs).server_ready).toBe("true");
  });

  it("blocks server when the image is absent, mutable, or from a different source", () => {
    for (const outputs of [
      { commit_sha: sourceSha, image_ref: "" },
      { commit_sha: sourceSha, image_ref: "ghcr.io/asherlc/dofek:latest" },
      { commit_sha: "d".repeat(40), image_ref: imageRef },
    ]) {
      const inputs = releaseInputs();
      inputs["build-docker"].outputs = outputs;
      expect(selectRelease(inputs)).toMatchObject({ server_ready: "false", ota_ready: "true" });
    }
  });

  it("keeps OTA independent when no new native archive is needed", () => {
    const inputs = releaseInputs();
    inputs["build-ios-release"].outputs = {
      should_deploy: "false",
      commit_sha: "",
      artifact_id: "",
      build_number: "",
      marketing_version: "",
    };
    expect(selectRelease(inputs)).toMatchObject({ ios_ready: "false", ota_ready: "true" });
  });

  it.each([
    { artifact_id: "" },
    { artifact_id: "123\n456" },
    { build_number: "" },
    { build_number: "0" },
    { marketing_version: "" },
    { marketing_version: "1.2" },
    { marketing_version: "1.2.3-beta" },
    { commit_sha: "d".repeat(40) },
  ])("blocks iOS on incomplete or mismatched archive identity: %j", (identity) => {
    const inputs = releaseInputs();
    Object.assign(inputs["build-ios-release"].outputs, identity);
    expect(selectRelease(inputs)).toMatchObject({
      ios_ready: "false",
      server_ready: "true",
      ota_ready: "true",
      ios_artifact_id: "",
      ios_build_number: "",
      ios_marketing_version: "",
    });
  });

  it("blocks all targets when change detection failed", () => {
    const inputs = releaseInputs();
    inputs["detect-changes"].result = "failure";
    expect(selectRelease(inputs, { conclusion: "failure" })).toMatchObject({
      server_ready: "false",
      ota_ready: "false",
      ios_ready: "false",
    });
  });

  it("selects a matching signed archive on a green nonmobile main push", () => {
    const inputs = releaseInputs();
    inputs["detect-changes"].outputs = {
      docker_server: "false",
      web: "false",
      terraform: "false",
      docker_ota: "false",
      mobile: "false",
    };
    for (const lane of ["check-shared", "check-mobile"] as const) inputs[lane].result = "skipped";
    expect(selectRelease(inputs)).toMatchObject({
      server_ready: "false",
      ota_ready: "false",
      ios_ready: "true",
      ios_marketing_version: "1.2.789",
    });
  });

  it.each(["failure", "cancelled", "neutral", undefined])(
    "requires a successful conclusion (%s) for iOS alone",
    (conclusion) => {
      expect(selectRelease(releaseInputs(), { conclusion })).toMatchObject({
        server_ready: "true",
        ota_ready: "true",
        ios_ready: "false",
      });
    },
  );

  it("leaves server and OTA eligible when the signed archive fails", () => {
    const inputs = releaseInputs();
    inputs["build-ios-release"].result = "failure";
    expect(selectRelease(inputs, { conclusion: "failure" })).toMatchObject({
      server_ready: "true",
      ota_ready: "true",
      ios_ready: "false",
    });
  });
});

it.each([
  { target: "web", stack: true, terraform: false },
  { target: "web-stack", stack: true, terraform: false },
  { target: "all", stack: true, terraform: false },
  { target: "infra", stack: false, terraform: true },
])("routes manual $target to its selected production jobs and token", ({ target, stack, terraform }) => {
  const evaluate = (expression: string) => runInNewContext(
    expression.replace(/needs\.([\w-]+)/g, "needs['$1']"),
    {
      always: () => true,
      inputs: { target, image_tag: "sha-fixture" },
      vars: { ORACLE_SERVER_HOST: "fixture-host" },
      needs: Object.fromEntries(["resolve-source", "check-repository", "check-shared", "check-server", "docker"]
        .map((name) => [name, { result: name === "docker" ? "skipped" : "success" }])),
    },
  );
  expect(evaluate(deployWorkflow.jobs["web-stack"].if)).toBe(stack);
  expect(evaluate(deployWorkflow.jobs.terraform.if)).toBe(terraform);
  expect(runInNewContext(manualTerraformToken.replace(/^\$\{\{\s*|\s*\}\}$/g, ""), {
    inputs: { target },
    secrets: { CLOUDFLARE_TERRAFORM_R2_API_TOKEN: "infra-token" },
  })).toBe(terraform ? "infra-token" : "");
});

it("reports an App Review failure separately from the recorded TestFlight upload", () => {
  const results = {
    automatic: job(selectRelease()),
    "deploy-server": job({ publication_decision: "publish" }),
    "deploy-ota": job({ decision: "publish" }),
    "deploy-ios": {
      result: "failure",
      outputs: {
        decision: "upload",
        upload_outcome: "success",
        receipt_outcome: "success",
        deployment_id: "789",
        app_review_job_url: "https://github.com/Asherlc/dofek/actions/runs/42/job/567",
      },
    },
  };
  let summary = "";
  runInNewContext(nodeScript(workflow.jobs["release-summary"].steps[0]?.run), {
    require: () => ({
      appendFileSync: (_path: string, value: string) => {
        summary += value;
      },
    }),
    process: {
      env: {
        RESULTS: JSON.stringify(results),
        GITHUB_SERVER_URL: "https://github.com",
        GITHUB_REPOSITORY: "Asherlc/dofek",
        GITHUB_RUN_ID: "42",
        GITHUB_RUN_ATTEMPT: "2",
        CI_RUN_ID: "123",
        CI_RUN_ATTEMPT: "1",
      },
    },
  });
  expect(summary).toContain("| TestFlight | Uploaded to TestFlight");
  expect(summary).toContain("| App Review | Failed");
  expect(summary).toContain(
    "[Submit to App Review](https://github.com/Asherlc/dofek/actions/runs/42/job/567)",
  );
});

describe("manual registry refresh", () => {
  const otaImage = `ghcr.io/asherlc/dofek-ota-internal@sha256:${"c".repeat(64)}`;
  const olderSha = "e".repeat(40);
  const runSha = "f".repeat(40);
  const services = ["web", "worker", "alias", "ota"];
  const compose = `x-sink: &sink
  image: \${APP_IMAGE:?required}
services:
  web:
    image: \${APP_IMAGE:?required}
  worker:
    image: \${APP_IMAGE:?required}
  alias:
    <<: *sink
  ota:
    image: ${otaImage}
`;
  const identity = (sha: string) => ({ source_sha: sha, image_digest: imageRef.split("@")[1] });
  const payloadOf = (sha: string) => JSON.stringify(JSON.stringify(identity(sha)));
  const receipt = {
    databaseId: 1,
    task: "server-stack-publish",
    commitOid: sourceSha,
    payload: payloadOf(sourceSha),
    latestStatus: { state: "SUCCESS" },
  };
  const imageMap = Object.fromEntries(
    services.map((name) => [`dofek_${name}`, name === "ota" ? otaImage : imageRef]),
  );
  const page = (nodes: unknown[] = [receipt], hasNextPage = false) => ({
    data: {
      repository: {
        deployments: {
          nodes,
          pageInfo: { hasNextPage, endCursor: hasNextPage ? "cursor-2" : null },
        },
      },
    },
  });

  type Fixtures = {
    pages?: unknown;
    revList?: string[];
    composeText?: string;
    images?: Record<string, string>;
    revision?: string;
    failures?: Record<string, string>;
    changed?: string;
  };

  function runRefresh(fixtures: Fixtures = {}) {
    const calls: string[] = [];
    const logs: string[] = [];
    const images = { ...imageMap, ...fixtures.images };
    const fake = (name: string, args: string[]) => {
      const signature = [name, ...args].join(" ");
      calls.push(signature);
      for (const [fragment, message] of Object.entries(fixtures.failures ?? {})) {
        if (signature.includes(fragment)) throw new Error(message);
      }
      if (name === "gh") return JSON.stringify(fixtures.pages ?? [page()]);
      if (name === "git" && args[0] === "rev-list")
        return (fixtures.revList ?? [runSha, sourceSha, olderSha]).join("\n");
      if (name === "git" && args[0] === "show") return fixtures.composeText ?? compose;
      if (name === "docker" && args[0] === "service" && args[1] === "inspect") {
        const service = args.at(-1) ?? "";
        if (fixtures.changed === service && calls.some((call) => call.includes("service update")))
          return imageRef.replace("b".repeat(64), "0".repeat(64));
        return images[service];
      }
      if (name === "docker" && args[0] === "image") return fixtures.revision ?? sourceSha;
      if (
        signature ===
        "docker service ls --filter label=com.docker.stack.namespace=dofek --format {{.Name}} {{.Replicas}}"
      )
        return "dofek_web 0/1\ndofek_ota 1/1";
      if (
        name === "docker" &&
        (args[0] === "pull" || (args[0] === "service" && args[1] === "update"))
      ) {
        return "";
      }
      throw new Error(`unmocked command: ${signature}`);
    };
    let error: unknown;
    try {
      runInNewContext(
        nodeScript(
          workflow.jobs["refresh-registry"].steps.find((step) => step.id === "refresh")?.run,
        ),
        {
          require: (module: string) => {
            if (module === "node:child_process") return { execFileSync: fake };
            if (module === "yaml") return { parse };
            throw new Error(`unmocked module: ${module}`);
          },
          process: {
            env: {
              GITHUB_SHA: runSha,
              GITHUB_REPOSITORY: "Asherlc/dofek",
              GH_TOKEN: "fixture",
              DOCKER_HOST: "ssh://ubuntu@fixture-host",
            },
          },
          console: { log: (message: string) => logs.push(message) },
        },
      );
    } catch (caught) {
      error = caught;
    }
    return { calls, logs, error };
  }

  it("verifies every pinned service before refreshing registry authorization", () => {
    const { calls, logs, error } = runRefresh();
    expect(error).toBeUndefined();
    const graphql = calls.find((call) => call.startsWith("gh api graphql"));
    expect(graphql).toContain("--paginate --slurp -f query=");
    expect(graphql).toContain('repository(owner:"Asherlc",name:"dofek")');
    expect(graphql).toContain('environments:["server-production"]');
    expect(calls).toContain(`git rev-list --first-parent ${runSha}`);
    expect(calls).toContain(`git show ${sourceSha}:deploy/docker-compose.yml`);
    for (const name of services) {
      expect(calls).toContain(
        `docker service inspect --format {{.Spec.TaskTemplate.ContainerSpec.Image}} dofek_${name}`,
      );
    }
    const firstUpdate = calls.findIndex((call) => call.includes("service update"));
    const preflight = calls.slice(0, firstUpdate);
    expect(preflight).toContain(`docker pull ${imageRef}`);
    expect(preflight).toContain(`docker pull ${otaImage}`);
    expect(preflight).toContain(
      `docker image inspect --format {{index .Config.Labels "org.opencontainers.image.revision"}} ${imageRef}`,
    );
    expect(calls.slice(firstUpdate, firstUpdate + services.length)).toEqual(
      services.map(
        (name) =>
          `docker service update --with-registry-auth --no-resolve-image --detach=true dofek_${name}`,
      ),
    );
    const checks = preflight.filter((call) => call.includes("service inspect"));
    expect(checks).toHaveLength(services.length);
    expect(calls.slice(firstUpdate + services.length, -1)).toEqual(checks);
    expect(calls.at(-1)).toMatch(/^docker service ls /);
    expect(logs.join("\n")).toContain("dofek_web 0/1");
    expect(calls.some((call) => /docker ps|service ps|--force|--image| stack /.test(call))).toBe(
      false,
    );
    for (const name of services) {
      expect(logs).toContain(`Refreshing registry authorization for dofek_${name}`);
    }
    expect(logs.some((line) => line.includes("Refreshed registry authorization"))).toBe(true);
  });

  it("selects the newest SUCCESS receipt after an INACTIVE receipt", () => {
    const inactive = {
      ...receipt,
      commitOid: olderSha,
      payload: payloadOf(olderSha),
      latestStatus: { state: "INACTIVE" },
    };
    const { calls, error } = runRefresh({ pages: [page([inactive], true), page([receipt])] });
    expect(error).toBeUndefined();
    expect(calls).toContain(`git show ${sourceSha}:deploy/docker-compose.yml`);
  });

  it("uses the newest of two successful publications", () => {
    const older = {
      ...receipt,
      databaseId: 2,
      commitOid: olderSha,
      payload: { source_sha: olderSha, image_digest: `sha256:${"d".repeat(64)}` },
    };
    const { calls, error } = runRefresh({ pages: [page([receipt, older])] });
    expect(error).toBeUndefined();
    expect(calls).toContain(`git show ${sourceSha}:deploy/docker-compose.yml`);
    expect(calls).toContain(`docker pull ${imageRef}`);
  });

  const predecessor = {
    ...receipt,
    commitOid: olderSha,
    payload: payloadOf(olderSha),
    latestStatus: { state: "PENDING" },
  };
  const replacement = {
    ...receipt,
    databaseId: 2,
    payload: JSON.stringify(
      JSON.stringify({ ...identity(sourceSha), recovery_from_deployment_id: 1 }),
    ),
  };
  const interrupted = [page([replacement], true), page([predecessor])];

  it("refreshes after success but before the linked predecessor was inactivated", () => {
    const { calls, error } = runRefresh({ pages: interrupted });
    expect(error).toBeUndefined();
    expect(calls.filter((call) => call.startsWith("gh "))).toHaveLength(1);
    expect(calls[0]).toMatch(/^gh api graphql .*query=query/);
    expect(calls).toContain(`git show ${sourceSha}:deploy/docker-compose.yml`);
    expect(calls.filter((call) => call.includes("service update"))).toHaveLength(services.length);
  });

  it.each([
    { name: "wrong link", pages: [page([replacement, { ...predecessor, databaseId: 3 }])] },
    { name: "newer pending", pages: [page([predecessor, replacement])] },
    {
      name: "another pending",
      pages: [page([replacement, predecessor, { ...predecessor, databaseId: 3 }])],
    },
    {
      name: "failed predecessor",
      pages: [page([replacement, { ...predecessor, latestStatus: { state: "FAILURE" } }])],
    },
    {
      name: "mismatched predecessor",
      pages: [page([replacement, { ...predecessor, commitOid: sourceSha }])],
    },
    { name: "unrelated predecessor", pages: interrupted, revList: [runSha, sourceSha] },
    {
      name: "same source",
      pages: [
        page([
          replacement,
          { ...predecessor, commitOid: sourceSha, payload: payloadOf(sourceSha) },
        ]),
      ],
    },
    { name: "stale image", pages: interrupted, images: { dofek_worker: otaImage } },
  ])("blocks an interrupted refresh with $name", (fixtures) => {
    const { calls, error } = runRefresh(fixtures);
    expect(error).toBeDefined();
    expect(calls.some((call) => call.includes("service update"))).toBe(false);
  });

  it("accepts object, single-JSON and double-JSON payloads", () => {
    for (const payload of [
      identity(sourceSha),
      JSON.stringify(identity(sourceSha)),
      payloadOf(sourceSha),
    ]) {
      expect(runRefresh({ pages: [page([{ ...receipt, payload }])] }).error).toBeUndefined();
    }
  });

  const stateOf = (state: string) => page([{ ...receipt, latestStatus: { state } }]);
  const payloadOfSha = (payload: unknown) => page([{ ...receipt, payload }]);
  const guardCases: { name: string; fixtures: Fixtures; reason: RegExp; updates?: boolean }[] = [
    { name: "missing history", fixtures: { pages: [] }, reason: /history/i },
    { name: "no receipts", fixtures: { pages: [page([])] }, reason: /receipt/i },
    { name: "failed receipt", fixtures: { pages: [stateOf("FAILURE")] }, reason: /unresolved/i },
    {
      name: "unresolved receipt",
      fixtures: { pages: [stateOf("PENDING")] },
      reason: /unresolved/i,
    },
    {
      name: "later-page unresolved",
      fixtures: { pages: [page([receipt], true), stateOf("IN_PROGRESS")] },
      reason: /unresolved/i,
    },
    {
      name: "truncated pagination",
      fixtures: { pages: [page([receipt], true)] },
      reason: /truncated/i,
    },
    {
      name: "mismatched ref",
      fixtures: { pages: [payloadOfSha(payloadOf(runSha))] },
      reason: /ref does not match/i,
    },
    {
      name: "mutable digest",
      fixtures: {
        pages: [payloadOfSha(JSON.stringify({ source_sha: sourceSha, image_digest: "latest" }))],
      },
      reason: /digest/i,
    },
    {
      name: "off-history source",
      fixtures: { revList: [runSha, olderSha] },
      reason: /first-parent/i,
    },
    {
      name: "tagged web",
      fixtures: { images: { ...imageMap, dofek_web: "ghcr.io/asherlc/dofek:latest" } },
      reason: /dofek_web is not pinned/i,
    },
    {
      name: "tagged OTA spec",
      fixtures: {
        composeText: compose.replace(otaImage, "ghcr.io/asherlc/dofek-ota-internal:latest"),
      },
      reason: /ota image is not pinned/i,
    },
    {
      name: "OTA digest mismatch",
      fixtures: {
        images: { ...imageMap, dofek_ota: otaImage.replace("c".repeat(64), "0".repeat(64)) },
      },
      reason: /dofek_ota is not pinned/i,
    },
    {
      name: "missing service",
      fixtures: { images: { ...imageMap, dofek_worker: "" } },
      reason: /dofek_worker is not pinned/i,
    },
    {
      name: "pull failure",
      fixtures: { failures: { "docker pull": "pull failed" } },
      reason: /docker pull .* failed/i,
    },
    {
      name: "OTA-only pull failure",
      fixtures: { failures: { [`docker pull ${otaImage}`]: "OTA pull failed" } },
      reason: /docker pull .* failed/i,
    },
    { name: "revision label", fixtures: { revision: olderSha }, reason: /revision label/i },
    {
      name: "update failure",
      fixtures: { failures: { "docker service update": "update failed" } },
      reason: /docker service update failed/i,
      updates: true,
    },
    {
      name: "changed image",
      fixtures: { changed: "dofek_web" },
      reason: /image changed/i,
      updates: true,
    },
  ];
  it.each(guardCases)("refuses to refresh on $name", ({ fixtures, reason, updates }) => {
    const { calls, error } = runRefresh(fixtures);
    expect(String(error)).toMatch(reason);
    expect(calls.some((call) => call.includes("service update"))).toBe(updates === true);
  });

  it("fails early on override inputs or a missing server host", () => {
    const guard = workflow.jobs["refresh-registry"].steps.find((step) => step.id === "guard")?.run;
    const runGuard = (environment: Record<string, string>) =>
      spawnSync("bash", ["-ec", guard ?? ""], {
        encoding: "utf8",
        env: {
          ...process.env,
          IMAGE_TAG: "",
          RECOVERY_ID: "",
          SERVER_HOST: "fixture-host",
          ...environment,
        },
      });
    expect(runGuard({}).status).toBe(0);
    const overrides: Record<string, string>[] = [
      { IMAGE_TAG: "v1" },
      { RECOVERY_ID: "12" },
      { SERVER_HOST: "" },
    ];
    for (const environment of overrides) {
      expect(runGuard(environment).status).not.toBe(0);
    }
  });
});
