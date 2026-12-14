import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import { z } from "zod";

const workflow = z
  .object({
    on: z.unknown(),
    jobs: z.object({
      opencode: z.object({
        if: z.string(),
        permissions: z.record(z.string(), z.string()),
        steps: z.array(
          z.object({
            env: z.record(z.string(), z.string()).optional(),
            uses: z.string().optional(),
            with: z.record(z.string(), z.unknown()).optional(),
          }),
        ),
      }),
    }),
  })
  .parse(parse(readFileSync(".github/workflows/opencode.yml", "utf8")));

const job = workflow.jobs.opencode;
const checkout = job.steps.find((step) => step.uses?.startsWith("actions/checkout@"));
const loadSecrets = job.steps.find(
  (step) => step.uses === "./.github/actions/load-infisical-secrets",
);
const runOpencode = job.steps.find((step) => step.uses?.startsWith("anomalyco/opencode/github@"));

describe("opencode workflow contract", () => {
  it("triggers only on created issue comments", () => {
    expect(workflow.on).toEqual({ issue_comment: { types: ["created"] } });
  });

  it("requires main, an OWNER or COLLABORATOR commenter, and an explicit command", () => {
    expect(job.if.replace(/\s+/g, " ").trim()).toBe(
      "github.ref == 'refs/heads/main' && " +
        "(github.event.comment.author_association == 'OWNER' || " +
        "github.event.comment.author_association == 'COLLABORATOR') && " +
        "(contains(github.event.comment.body, ' /oc') || " +
        "startsWith(github.event.comment.body, '/oc') || " +
        "contains(github.event.comment.body, ' /opencode') || " +
        "startsWith(github.event.comment.body, '/opencode'))",
    );
  });

  it("loads only OPENCODE_API_KEY through its dedicated Infisical identity", () => {
    expect(loadSecrets?.with).toEqual({
      project_id: "b3744a49-0768-49bb-9c63-e38638d36c42",
      machine_identity_id: "6db3cad7-1790-45b8-90cd-a636c48ec1ba",
      keys: "OPENCODE_API_KEY",
    });
    expect(job.permissions).toEqual({
      "id-token": "write",
      contents: "read",
      "pull-requests": "read",
      issues: "read",
    });
  });

  it("keeps the trusted checkout and pinned opencode action", () => {
    expect(checkout?.uses).toMatch(/^actions\/checkout@[0-9a-f]{40}$/);
    expect(checkout?.with).toEqual({ "persist-credentials": false });
    expect(runOpencode?.uses).toMatch(/^anomalyco\/opencode\/github@[0-9a-f]{40}$/);
    expect(runOpencode?.env).toEqual({ OPENCODE_API_KEY: "${{ env.OPENCODE_API_KEY }}" });
  });
});
