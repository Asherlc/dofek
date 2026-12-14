import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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

it("reconciles missed close signals since the previous successful sweep", () => {
  const step = parse(workflow("publish-previews")).jobs["find-closed"].steps[0];
  const since = "2026-12-10T12:00:00Z";
  const pr = { number: 7, closedAt: since, headRepository: { nameWithOwner: "org/repo" } };
  const page = (...nodes: unknown[]) => ({ data: { repository: { pullRequests: { nodes } } } });
  const pages = [
    page(pr, { ...pr, number: 8, closedAt: "2026-12-10T11:59:59Z" }),
    page(
      { ...pr, number: 9 },
      { ...pr, number: 10, headRepository: { nameWithOwner: "fork/repo" } },
    ),
  ];
  const directory = mkdtempSync(join(tmpdir(), "preview-find-closed-"));
  const output = join(directory, "output");
  try {
    const run = (options: { since?: string; failure?: string; pages?: unknown[] } = {}) => {
      writeFileSync(output, "");
      const result = spawnSync(
        "bash",
        [
          "-ec",
          `
      gh() {
        if [[ "$2" == graphql ]]; then
          [[ "$FAIL" != graphql ]] || return 1
          cat
        else
          [[ "$FAIL" != runs ]] || return 1
          echo "$SINCE"
        fi
      }
      ${step.run}`,
        ],
        {
          encoding: "utf8",
          input: JSON.stringify(options.pages ?? pages),
          env: {
            ...process.env,
            GITHUB_REPOSITORY: "org/repo",
            GITHUB_OUTPUT: output,
            SINCE: options.since ?? since,
            FAIL: options.failure ?? "",
          },
        },
      );
      return { ...result, output: readFileSync(output, "utf8") };
    };
    const selected = run();
    expect(selected.status, selected.stderr).toBe(0);
    expect(selected.output.trim()).toBe("numbers=[7,9]");
    const recent = { ...pr, closedAt: new Date().toISOString() };
    const old = { ...pr, number: 8, closedAt: "2000-01-01T00:00:00Z" };
    expect(run({ since: "", pages: [page(recent, old)] }).output.trim()).toBe("numbers=[7]");
    expect(run({ pages: [page()] }).output.trim()).toBe("numbers=[]");
    for (const failure of ["runs", "graphql"]) expect(run({ failure }).status).not.toBe(0);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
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
    const ready = (result: ReturnType<typeof run>, value: string, number?: string) => {
      expect(result.status, result.stderr).toBe(0);
      expect(result.output).toContain(`ready=${value}`);
      if (number === undefined) expect(result.output).not.toContain("number=");
      else expect(result.output).toContain(`number=${number}`);
    };

    ready(run(pr), "true", "1");
    ready(run({ ...pr, state: "open" }), "false");
    ready(run({ ...pr, head: { repo: { full_name: "other/repo" } } }), "false");
    ready(run({ ...pr, base: { ref: "topic" } }), "false");
    ready(run({ ...pr, number: 2 }), "false");
    for (const prNumber of ["", "0", "01", "abc", "1.5"]) ready(run(pr, { prNumber }), "false");

    const apiFailure = run(pr, { failApi: true });
    expect(apiFailure.status).not.toBe(0);
    expect(apiFailure.output).not.toContain("ready=true");
    expect(apiFailure.output).not.toContain("number=");

    const marker = join(directory, "injected");
    for (const prNumber of [
      `1; touch ${marker}`,
      `$(touch ${marker})`,
      `1 && touch ${marker}`,
      `\`touch ${marker}\``,
    ]) {
      ready(run(pr, { prNumber }), "false");
      expect(existsSync(marker)).toBe(false);
    }
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
