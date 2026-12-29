import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { parseDocument } from "yaml";
import { z } from "zod";
import { deployTestOldImage, runDeployImageFixture } from "../../scripts/deploy-image-test-helpers.ts";
import {
  deployedStackServices,
  webStackSteps,
  workflowRunScript,
  workflowStackServiceFilter,
  workflowText,
} from "./deploy-web-stack-test-helpers.ts";

const catalogReference = z.string().parse(
  parseDocument(readFileSync("deploy/docker-compose.yml", "utf8")).getIn([
    "services", "peerdb-catalog", "image",
  ]),
);
const expectedCatalogProbeImage = catalogReference.replace(/^postgres:18-alpine@/, "postgres@");
const validateStep = "Validate rendered stack files";
const probeStep = "Wait for PeerDB catalog";
const reconcileStep = "Reconcile the persistent PeerDB catalog login";
const applyStep = "Apply dependency stack before migrations";
const fixtureContainerId = "e".repeat(64);
const taskSpecFilter = () =>
  webStackSteps().find((step) => step.name === probeStep)?.env?.TASK_SPEC_FILTER ?? "";
const checkedInOverlays = [...new Set(workflowText.match(/deploy\/stack\.[\w.-]+\.ya?ml/g))];
const catalogPreservingOverlay = z.object({
  services: z.object({
    "peerdb-catalog": z.object({ image: z.literal(catalogReference).optional() }).optional(),
  }).optional(),
});

function runStackStep(step: string, environment: Record<string, string> = {}) {
  return runDeployImageFixture({
    script: ["Create dotenv command runner", step].map(workflowRunScript).join("\n"),
    environment: {
      APP_IMAGE: deployTestOldImage,
      PEERDB_CATALOG_IMAGE: expectedCatalogProbeImage,
      STACK_SERVICE_FILTER: workflowStackServiceFilter(),
      FIXTURE_CATALOG_IMAGE: catalogReference,
      ...environment,
    },
  });
}

describe("PeerDB catalog deployment image", () => {
  it("wires the prefetch output to validation and the catalog probe before apply", () => {
    const steps = webStackSteps();
    const pullStep = steps.find((step) => step.name === "Pull deploy images");
    expect(pullStep?.id).toBe("pull_images");
    for (const name of [validateStep, probeStep]) {
      expect(steps.find((step) => step.name === name)?.env?.PEERDB_CATALOG_IMAGE).toBe(
        "${{ steps.pull_images.outputs.peerdb_catalog_image }}",
      );
    }
    expect(steps.findIndex((step) => step.name === validateStep)).toBeLessThan(
      steps.findIndex((step) => step.name === applyStep),
    );
    expect(workflowRunScript(validateStep)).toContain(
      'node "$RUNNER_TEMP/run-with-dotenv-env.mjs" node --input-type=module -e "$STACK_SERVICE_FILTER" catalog peerdb-catalog',
    );
    const clickhouse = steps.find((step) => step.name === "Wait for ClickHouse");
    const probe = steps.find((step) => step.name === probeStep);
    expect(probe?.id).toBe("peerdb_catalog_wait");
    expect(probe?.env?.TASK_SPEC_FILTER).toBe(clickhouse?.env?.TASK_SPEC_FILTER);
    expect(probe?.env?.TASK_SPEC_FILTER).toContain(".RestartPolicy");
    const reconcile = steps.find((step) => step.name === reconcileStep);
    expect(reconcile?.env?.PEERDB_CATALOG_CONTAINER).toBe(
      "${{ steps.peerdb_catalog_wait.outputs.peerdb_catalog_container }}",
    );
    expect(workflowRunScript(reconcileStep)).toContain(
      'docker exec -i "$PEERDB_CATALOG_CONTAINER"',
    );
    expect(workflowRunScript(reconcileStep)).not.toContain("docker ps");
  });

  it("prefetches both client images and probes the catalog by immutable digest", () => {
    const pull = runDeployImageFixture({
      script: workflowRunScript("Pull deploy images"),
      environment: { FIXTURE_MISSING_IMAGE_PREFIX: "postgres" },
    });
    expect(pull.status, pull.stderr).toBe(0);
    const image = pull.output.match(/^peerdb_catalog_image=(.+)$/m)?.[1] ?? "";
    expect(image).toBe(expectedCatalogProbeImage);
    expect(pull.calls).toContainEqual(["pull", image]);
    expect(pull.calls).toContainEqual(["pull", "postgres:18-alpine"]);

    const probe = runDeployImageFixture({
      script: `sleep() { :; }\n${workflowRunScript(probeStep)}`,
      environment: { PEERDB_CATALOG_IMAGE: image, TASK_SPEC_FILTER: taskSpecFilter() },
    });
    expect(probe.status, probe.stderr).toBe(0);
    expect(probe.output).toContain(`peerdb_catalog_container=${fixtureContainerId}`);
    expect(probe.calls).toContainEqual([
      "run", "--rm", "--network", "dofek_default", image, "pg_isready",
      "--host=peerdb-catalog", "--username=postgres", "--dbname=postgres", "--quiet",
    ]);
  });

  it("retains the literal tag-plus-digest through the dependency apply", () => {
    expect(catalogReference).toMatch(/^postgres:18-alpine@sha256:[a-f0-9]{64}$/);
    const validation = runStackStep(validateStep);
    expect(validation.status, validation.stderr).toBe(0);
    expect(validation.stdout + validation.stderr).not.toContain("fixture$token");
    const apply = runStackStep(applyStep, { MIGRATION_DEPLOYMENT_MODE: "rolling" });
    expect(apply.status, apply.stderr).toBe(0);
    expect(deployedStackServices(apply.stdout)).toHaveProperty(["peerdb-catalog", "image"], catalogReference);
  });

  it.each(checkedInOverlays)("preserves the catalog image in %s", (path) => {
    const overlay = parseDocument(readFileSync(path, "utf8"), { merge: true });
    expect(overlay.errors).toEqual([]);
    expect(overlay.warnings).toEqual([]);
    expect(catalogPreservingOverlay.safeParse(overlay.toJS())).toMatchObject({ success: true });
  });

  it.each<Record<string, string>>([
    { FIXTURE_CATALOG_IMAGE: "postgres:18-alpine" },
    { FIXTURE_CATALOG_IMAGE: catalogReference.replace(":18-alpine@", ":18.7-alpine3.25@") },
    { FIXTURE_QUIESCED_CATALOG_IMAGE: `postgres:18-alpine@sha256:${"b".repeat(64)}` },
  ])("rejects rendered catalog image drift before apply (%j)", (override) => {
    const result = runStackStep(validateStep, {
      STACK_FILE_FLAGS: "-c deploy/docker-compose.yml -c deploy/stack.oracle.yml",
      ...override,
    });
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("Rendered PeerDB catalog image must match");
    expect(result.stdout + result.stderr).not.toContain("fixture$token");
  });

  it("rejects a mismatched prefetched digest", () => {
    const result = runStackStep(validateStep, { PEERDB_CATALOG_IMAGE: `postgres@sha256:${"c".repeat(64)}` });
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("prefetched PeerDB catalog image digest");
  });

  it.each<Record<string, string>>([
    { FIXTURE_CATALOG_PASSWORD: "wrong-catalog-secret" },
    { FIXTURE_QUIESCED_CATALOG_PASSWORD: "wrong-quiesced-secret" },
    { FIXTURE_CATALOG_PASSWORD: "" },
    { PEERDB_CATALOG_PASSWORD: "", FIXTURE_CATALOG_PASSWORD: "" },
    {
      POSTGRES_PASSWORD: "shared-secret",
      PEERDB_CATALOG_PASSWORD: "shared-secret",
      FIXTURE_CATALOG_PASSWORD: "shared-secret",
    },
  ])("rejects a rendered catalog password mismatch before apply (%j)", (override) => {
    const result = runStackStep(validateStep, override);
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("PeerDB catalog password");
    for (const secret of [
      "wrong-catalog-secret",
      "wrong-quiesced-secret",
      "shared-secret",
      "fixture-postgres-password",
      "fixture-catalog-password",
    ]) {
      expect(result.stdout + result.stderr).not.toContain(secret);
    }
    expect(result.stdout + result.stderr).not.toContain("fixture$token");
  });

  it("waits past a stale catalog task and passes its container to reconciliation", () => {
    const probe = runDeployImageFixture({
      script: `sleep() { :; }\n${workflowRunScript(probeStep)}`,
      environment: {
        PEERDB_CATALOG_IMAGE: expectedCatalogProbeImage,
        TASK_SPEC_FILTER: taskSpecFilter(),
        FIXTURE_CATALOG_STALE_FIRST: "1",
      },
    });
    expect(probe.status, probe.stderr).toBe(0);
    expect(probe.output).toContain(`peerdb_catalog_container=${fixtureContainerId}`);
    expect(probe.calls.filter((call) => call[0] === "service" && call[1] === "ps").length).toBe(2);

    const container = probe.output.match(/^peerdb_catalog_container=([a-f0-9]{64})$/m)?.[1];
    const reconcile = runDeployImageFixture({
      script: workflowRunScript(reconcileStep),
      environment: {
        PEERDB_CATALOG_CONTAINER: container ?? "",
      },
    });
    expect(reconcile.status, reconcile.stderr).toBe(0);
    expect(reconcile.calls.some((call) => call[0] === "exec" && call[2] === fixtureContainerId)).toBe(
      true,
    );
  });

  it.each([
    {
      name: "valid login does not reset password",
      behaviour: "success",
      expectedLog: ["verify"],
      expectedStatus: 0,
    },
    {
      name: "auth failure resets password and verifies login",
      behaviour: "auth-failure",
      expectedLog: ["verify", "reset", "verify"],
      expectedStatus: 0,
    },
    {
      name: "failed reset does not verify login",
      behaviour: "failed-reset",
      expectedLog: ["verify", "reset"],
      expectedStatus: 1,
    },
    {
      name: "unrelated error never resets password",
      behaviour: "unrelated-error",
      expectedLog: ["verify"],
      expectedStatus: 1,
    },
    {
      name: "verification failure after reset fails",
      behaviour: "verification-failure",
      expectedLog: ["verify", "reset", "verify"],
      expectedStatus: 1,
    },
  ])("reconciles catalog login: $name", ({ behaviour, expectedLog, expectedStatus }) => {
    const result = runDeployImageFixture({
      script: workflowRunScript(reconcileStep),
      environment: {
        PEERDB_CATALOG_CONTAINER: fixtureContainerId,
        FIXTURE_PSQL_BEHAVIOUR: behaviour,
      },
    });
    expect(result.status).toBe(expectedStatus);
    expect(result.psqlLog).toEqual(expectedLog);
    expect(result.calls.some((call) => call[0] === "exec" && call[2] === fixtureContainerId)).toBe(
      true,
    );
    expect(result.stdout + result.stderr).not.toContain("fixture-catalog-password");
    expect(result.calls.flat().join(" ")).not.toContain("fixture-catalog-password");
  });

  it("rejects a catalog task that has not adopted the catalog password", () => {
    const result = runDeployImageFixture({
      script: workflowRunScript(reconcileStep),
      environment: {
        PEERDB_CATALOG_CONTAINER: fixtureContainerId,
        FIXTURE_TASK_PASSWORD: "stale-task-password",
      },
    });
    expect(result.status).toBe(1);
    expect(result.psqlLog).toEqual([]);
    expect(result.stderr).toContain("Catalog task has not adopted PEERDB_CATALOG_PASSWORD");
    expect(result.stdout + result.stderr).not.toContain("fixture-catalog-password");
    expect(result.stdout + result.stderr).not.toContain("stale-task-password");
    expect(result.calls.flat().join(" ")).not.toContain("fixture-catalog-password");
    expect(result.calls.flat().join(" ")).not.toContain("stale-task-password");
  });

  it.each(["paused", "rollback_completed"])(
    "fails the catalog wait immediately on %s update state",
    (updateState) => {
      const result = runDeployImageFixture({
        script: `sleep() { :; }\n${workflowRunScript(probeStep)}`,
        environment: {
          PEERDB_CATALOG_IMAGE: expectedCatalogProbeImage,
          TASK_SPEC_FILTER: taskSpecFilter(),
          FIXTURE_CATALOG_UPDATE_STATE: updateState,
        },
      });
      expect(result.status).not.toBe(0);
      expect(result.stdout + result.stderr).toContain("PeerDB catalog stack update failed");
      expect(result.output).not.toContain("peerdb_catalog_container=");
    },
  );
});
