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
const applyStep = "Apply dependency stack before migrations";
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
      script: workflowRunScript(probeStep),
      environment: { PEERDB_CATALOG_IMAGE: image },
    });
    expect(probe.status, probe.stderr).toBe(0);
    expect(probe.calls[0]).toEqual([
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
});
