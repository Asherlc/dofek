import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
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
