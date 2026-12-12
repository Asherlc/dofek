import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { parse } from "yaml";

const workflow = (name: string) => readFileSync(`.github/workflows/${name}.yml`, "utf8");

it("runs PR mobile builds without publication or production identity access", () => {
  expect(workflow("build-mobile")).not.toMatch(/id-token: write|load-infisical-secrets|EXPO_TOKEN/);
  expect(workflow("ci")).not.toContain("storybook-preview.yml");
});

it.each(["mobile-preview-ota", "storybook-preview"])(
  "pins %s to trusted source and upstream artifacts",
  (name) => {
    const source = workflow(name);
    expect(source).toContain("ref: ${{ github.sha }}");
    expect(source).not.toContain("github.event.pull_request.head.sha");
    expect(source).toContain("run-id: ${{ github.event.workflow_run.id }}");
    expect(source).toContain("number: ${{ github.event.workflow_run.pull_requests[0].number }}");
  },
);

it("rejects superseded, fork, closed and non-main previews", () => {
  const step = parse(workflow("publish-previews")).jobs.select.steps[0];
  const pr = {
    state: "open",
    base: { ref: "main" },
    head: { sha: "abc", repo: { full_name: "org/repo" } },
  };
  const run = (data: typeof pr) =>
    spawnSync("bash", ["-ec", `gh() { cat; }\n${step.run}`], {
      input: JSON.stringify(data),
      env: {
        ...process.env,
        PR_NUMBER: "1",
        HEAD_SHA: "abc",
        GITHUB_REPOSITORY: "org/repo",
        GITHUB_OUTPUT: "/dev/null",
      },
    }).status;
  expect(run(pr)).toBe(0);
  expect(run({ ...pr, state: "closed" })).not.toBe(0);
  expect(run({ ...pr, base: { ref: "topic" } })).not.toBe(0);
  expect(run({ ...pr, head: { ...pr.head, sha: "new" } })).not.toBe(0);
  expect(run({ ...pr, head: { ...pr.head, repo: { full_name: "other/repo" } } })).not.toBe(0);
});

it("wires cleanup as the final publish job with a separate concurrency group", () => {
  const cleanupSource = workflow("cleanup-pr-r2");
  const cleanup = parse(cleanupSource);
  const publish = parse(workflow("publish-previews"));

  expect(cleanupSource).toContain(
    "group: preview-cleanup-${{ github.event.number || github.event.workflow_run.pull_requests[0].number }}",
  );
  expect(workflow("publish-previews")).not.toContain("preview-cleanup-");
  expect(publish.jobs.cleanup.needs).toEqual(["select", "mobile", "storybook"]);
  expect(publish.jobs.cleanup.uses).toBe("./.github/workflows/cleanup-pr-r2.yml");
  expect(publish.jobs.cleanup.permissions).toEqual({
    contents: "read",
    "pull-requests": "read",
    "id-token": "write",
  });
  // Trusted skip guard: verify runs before OIDC/secrets, cleanup only on ready.
  expect(cleanup.jobs.verify.permissions).toEqual({ "pull-requests": "read" });
  expect(JSON.stringify(cleanup.jobs.verify)).not.toContain("id-token");
  expect(cleanup.jobs.cleanup.needs).toBe("verify");
  expect(cleanup.jobs.cleanup.if).toContain("needs.verify.outputs.ready == 'true'");
  expect(cleanup.jobs.cleanup.permissions).toEqual({ contents: "read", "id-token": "write" });
});

it("exercises the real cleanup verify shell for closed, open, fork and API failure", () => {
  const step = parse(workflow("cleanup-pr-r2")).jobs.verify.steps.find(
    (candidate: { id?: string }) => candidate.id === "verify",
  );
  expect(step).toBeDefined();
  const pr = {
    number: 1,
    state: "closed",
    base: { ref: "main" },
    head: { repo: { full_name: "org/repo" } },
  };
  const directory = mkdtempSync(join(tmpdir(), "preview-cleanup-"));
  const output = join(directory, "output");
  try {
    const run = (data: typeof pr, options: { failApi?: boolean; prNumber?: string } = {}) => {
      writeFileSync(output, "");
      const result = spawnSync(
        "bash",
        ["-ec", `${options.failApi ? "gh() { return 1; }" : "gh() { cat; }"}\n${step.run}`],
        {
          encoding: "utf8",
          input: JSON.stringify(data),
          env: {
            ...process.env,
            PR_NUMBER: options.prNumber ?? "1",
            GITHUB_REPOSITORY: "org/repo",
            GITHUB_OUTPUT: output,
          },
        },
      );
      return { ...result, output: readFileSync(output, "utf8") };
    };
    const ready = (result: ReturnType<typeof run>, value: string) => {
      expect(result.status, result.stderr).toBe(0);
      expect(result.output).toContain(`ready=${value}`);
    };

    ready(run(pr), "true");
    ready(run({ ...pr, state: "open" }), "false");
    ready(run({ ...pr, head: { repo: { full_name: "other/repo" } } }), "false");
    ready(run({ ...pr, base: { ref: "topic" } }), "false");
    ready(run({ ...pr, number: 2 }), "false");
    for (const prNumber of ["", "0", "01", "abc", "1.5"]) ready(run(pr, { prNumber }), "false");

    const apiFailure = run(pr, { failApi: true });
    expect(apiFailure.status).not.toBe(0);
    expect(apiFailure.output).not.toContain("ready=true");
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
