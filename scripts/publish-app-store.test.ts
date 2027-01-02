import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { describe, expect, it } from "vitest";
import { z } from "zod";

const version = "1.2.3312";
const build = "1796681070";
const live = {
  id: "live",
  attributes: {
    versionString: "1.01",
    appVersionState: "READY_FOR_DISTRIBUTION",
    copyright: "2026 Dofek",
  },
};
const draft = {
  id: "new-version",
  attributes: {
    versionString: version,
    platform: "IOS",
    appVersionState: "PREPARE_FOR_SUBMISSION",
  },
};
const timeoutCreateFailure = {
  status: 1,
  stderr:
    'Error: versions create: request failed: Post "synthetic/appStoreVersions": context deadline exceeded',
};
const timeoutCreateWithHint = {
  ...timeoutCreateFailure,
  stderr: `${timeoutCreateFailure.stderr}\nHint: Increase the request timeout (e.g. set \`ASC_TIMEOUT=90s\`).`,
};
const timeoutReviewSubmitFailure = {
  status: 1,
  stderr:
    'Error: review submit: submit review: create review submission: request failed: Post "synthetic/reviewSubmissions": context deadline exceeded\nHint: Increase the request timeout (e.g. set `ASC_TIMEOUT=90s`).',
};
function reviewRecord(
  state: string,
  versionId: string | null,
  platform = "IOS",
  type = "appStoreVersions",
) {
  return {
    type: "reviewSubmissions",
    id: "synthetic-submission",
    attributes: { platform, state },
    relationships: {
      appStoreVersionForReview: {
        data: versionId ? { type, id: versionId } : null,
      },
    },
  };
}
const safeRecoveryVersions = [
  { ...live, attributes: { ...live.attributes, platform: "IOS" } },
  draft,
];
const recoveryCases: [string, unknown[]][] = [
  ["missing match", [{ ...live, attributes: { ...live.attributes, platform: "IOS" } }]],
  ["missing platform", [{ ...draft, attributes: { ...draft.attributes, platform: undefined } }]],
  ["wrong platform", [{ ...draft, attributes: { ...draft.attributes, platform: "MAC_OS" } }]],
  [
    "noneditable state",
    [{ ...draft, attributes: { ...draft.attributes, appVersionState: "IN_REVIEW" } }],
  ],
  [
    "conflicting state fields",
    [{ ...draft, attributes: { ...draft.attributes, appStoreState: "IN_REVIEW" } }],
  ],
  [
    "different version",
    [{ ...draft, attributes: { ...draft.attributes, versionString: "1.2.3313" } }],
  ],
  [
    "conflicting draft",
    [
      ...safeRecoveryVersions,
      {
        id: "other",
        attributes: {
          versionString: "1.2.3313",
          platform: "IOS",
          appVersionState: "PREPARE_FOR_SUBMISSION",
        },
      },
    ],
  ],
  [
    "same ID for another version",
    [
      ...safeRecoveryVersions,
      { ...draft, attributes: { ...draft.attributes, versionString: "1.2.3313" } },
    ],
  ],
  [
    "superseding live version",
    [
      ...safeRecoveryVersions,
      {
        id: "later",
        attributes: {
          versionString: "1.2.3313",
          platform: "IOS",
          appVersionState: "READY_FOR_SALE",
        },
      },
    ],
  ],
  ["duplicate match", [...safeRecoveryVersions, { ...draft, id: "duplicate" }]],
];

function appStore({
  versions = [live],
  builds = [{ id: "build", attributes: { version: build, processingState: "VALID" } }],
  whatsNew = null,
  releaseType = "AFTER_APPROVAL",
  hasEnglishListing = true,
  confirm = true,
  unattachedDraft = false,
  createFailure,
  createSuccess,
  recoveryVersions,
  reviewItems = [{ type: "appStoreVersions", id: "new-version", named: true }],
  reviewSubmitFailure,
  reviewSubmissions = { data: [] },
  reviewSubmissionsFailure,
  reviewSubmissionsRaw,
}: {
  versions?: (typeof live)[];
  builds?: { id: string; attributes: { version: string; processingState: string } }[];
  whatsNew?: string | null;
  releaseType?: string;
  hasEnglishListing?: boolean;
  confirm?: boolean;
  unattachedDraft?: boolean;
  createFailure?: { status: number; stderr: string };
  createSuccess?: unknown;
  recoveryVersions?: unknown[];
  reviewItems?: { type: string; id: string; named: boolean }[];
  reviewSubmitFailure?: { status: number; stderr: string };
  reviewSubmissions?: unknown;
  reviewSubmissionsFailure?: { status: number; stderr: string };
  reviewSubmissionsRaw?: string;
} = {}) {
  const directory = mkdtempSync(join(tmpdir(), "dofek-app-store-"));
  const callsFile = join(directory, "calls.jsonl");
  const outputFile = join(directory, "output");
  const replies = {
    "versions list": { data: versions },
    "versions list after create": recoveryVersions,
    "versions create failure": createFailure,
    "versions create": createSuccess ?? {
      id: "new-version",
      versionString: version,
      platform: "IOS",
    },
    "versions view": {
      data: { id: "new-version", attributes: { versionString: version, releaseType } },
    },
    "builds list": { data: builds },
    "localizations list": {
      data: hasEnglishListing ? [{ id: "english", attributes: { locale: "en-US", whatsNew } }] : [],
    },
    "review submit": { submissionId: "review-submission" },
    "review submit failure": reviewSubmitFailure,
    "review submissions-list": reviewSubmissions,
    "review submissions-list failure": reviewSubmissionsFailure,
    "review submissions-list raw": reviewSubmissionsRaw,
    "review submit --dry-run": {
      dryRun: true,
      versionId: "new-version",
      buildId: "build",
      platform: "IOS",
      reviewItems,
    },
  };
  try {
    writeFileSync(callsFile, "");
    writeFileSync(outputFile, "");
    writeFileSync(
      join(directory, "asc"),
      `#!/usr/bin/env node
const { appendFileSync, readFileSync } = require("node:fs");
const args = process.argv.slice(2);
const outputArgs = args.splice(-2);
if (outputArgs.join(" ") !== "--output json") process.exit(2);
appendFileSync(process.env.ASC_TEST_CALLS, JSON.stringify(args) + "\\n");
const command = args.slice(0, 2).join(" ");
const replies = JSON.parse(process.env.ASC_TEST_REPLIES);
if (command === "versions create" && replies["versions create failure"]) {
  console.error(replies["versions create failure"].stderr);
  process.exit(replies["versions create failure"].status);
}
if (command === "review submit" && args.includes("--confirm") && replies["review submit failure"]) {
  console.error(replies["review submit failure"].stderr);
  process.exit(replies["review submit failure"].status);
}
if (command === "review submissions-list" && replies["review submissions-list failure"]) {
  console.error(replies["review submissions-list failure"].stderr);
  process.exit(replies["review submissions-list failure"].status);
}
if (command === "versions list" && replies["versions list after create"] &&
    readFileSync(process.env.ASC_TEST_CALLS, "utf8").split("\\n").filter(Boolean).length > 1) {
  console.log(JSON.stringify({ data: replies["versions list after create"] }));
  process.exit(0);
}
if (process.env.ASC_TEST_UNATTACHED_DRAFT === "true" && command === "release stage" && args.includes("--dry-run")) {
  console.error("build.required.missing");
  process.exit(1);
}
const dryRun = args.includes("--dry-run") ? replies[command + " --dry-run"] : undefined;
if (command === "review submissions-list" && replies["review submissions-list raw"]) {
  process.stdout.write(replies["review submissions-list raw"]);
  process.exit(0);
}
console.log(JSON.stringify(dryRun ?? replies[command] ?? {}));
`,
      { mode: 0o755 },
    );
    const result = spawnSync(
      process.execPath,
      [
        "--import",
        "tsx",
        "scripts/publish-app-store.ts",
        version,
        build,
        ...(confirm ? ["--confirm"] : []),
      ],
      {
        encoding: "utf8",
        timeout: 5_000,
        env: {
          ...process.env,
          PATH: [directory, process.env.PATH].join(delimiter),
          ASC_TEST_CALLS: callsFile,
          ASC_TEST_REPLIES: JSON.stringify(replies),
          ASC_TEST_UNATTACHED_DRAFT: String(unattachedDraft),
          GITHUB_OUTPUT: outputFile,
          GITHUB_STEP_SUMMARY: join(directory, "summary"),
        },
      },
    );
    if (result.error) throw result.error;
    const calls = readFileSync(callsFile, "utf8")
      .trim()
      .split("\n")
      .filter(Boolean)
      .map((line) => z.array(z.string()).parse(JSON.parse(line)));
    return { ...result, calls, output: readFileSync(outputFile, "utf8").trim() };
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

describe("App Store publisher CLI", () => {
  it.each(["WAITING_FOR_REVIEW", "IN_REVIEW", "PROCESSING_FOR_DISTRIBUTION"])(
    "defers while another release is %s without changing it",
    (appVersionState) => {
      const run = appStore({
        versions: [
          live,
          {
            ...live,
            attributes: { ...live.attributes, versionString: "1.2.3311", appVersionState },
          },
        ],
      });
      expect(run.output).toBe("outcome=deferred");
      expect(run.calls).toHaveLength(1);
    },
  );

  it("recognizes the exact submitted version on retry", () => {
    const run = appStore({
      versions: [
        live,
        {
          ...live,
          attributes: { ...live.attributes, versionString: version, appVersionState: "IN_REVIEW" },
        },
      ],
    });
    expect(run.output).toBe("outcome=already-submitted");
    expect(run.calls).toHaveLength(1);
  });

  it("skips an older source once a newer version is live", () => {
    const run = appStore({
      versions: [{ ...live, attributes: { ...live.attributes, versionString: "1.2.10000" } }],
    });
    expect(run.output).toBe("outcome=superseded");
    expect(run.calls).toHaveLength(1);
  });

  it("fails before staging when the requested build identity does not match", () => {
    const run = appStore({
      builds: [{ id: "other-build", attributes: { version: "42", processingState: "VALID" } }],
    });
    expect(run.status).toBe(1);
    expect(run.stderr).toContain("exact processed build");
    expect(run.calls.some((args) => args.includes("--confirm"))).toBe(false);
  });

  it("previews staging without creating a version or submitting", () => {
    const run = appStore({ confirm: false });
    expect(run.output).toBe("outcome=preview");
    expect(run.calls).toContainEqual([
      "release",
      "stage",
      "--app",
      "6760842046",
      "--platform",
      "IOS",
      "--version",
      version,
      "--build-id",
      "build",
      "--copy-metadata-from",
      "1.01",
      "--exclude-fields",
      "whatsNew",
      "--dry-run",
    ]);
    expect(run.calls.some((args) => args.includes("--confirm") || args.includes("create"))).toBe(
      false,
    );
  });

  it("supplies the required first update notes and submits the exact processed build", () => {
    const { output, stdout, calls } = appStore();
    expect(output).toBe("outcome=submitted");
    expect(stdout).toContain("review-submission");
    expect(calls).toContainEqual([
      "localizations",
      "update",
      "--id",
      "english",
      "--whats-new",
      "Maintenance update.",
    ]);
    expect(calls.slice(-2)).toEqual([
      [
        "review",
        "submit",
        "--app",
        "6760842046",
        "--version-id",
        "new-version",
        "--build-id",
        "build",
        "--dry-run",
      ],
      [
        "review",
        "submit",
        "--app",
        "6760842046",
        "--version-id",
        "new-version",
        "--build-id",
        "build",
        "--confirm",
      ],
    ]);
  });

  it.each<{
    name: string;
    expected: string;
    response?: unknown;
    readFailure?: { status: number; stderr: string };
    raw?: string;
    submit?: { status: number; stderr: string };
    list: boolean;
  }>([
    {
      name: "exact timeout with hint",
      expected: "no review submission found",
      response: { data: [] },
      list: true,
      submit: timeoutReviewSubmitFailure,
    },
    {
      name: "exact timeout without hint",
      expected: "no review submission found",
      response: { data: [] },
      list: true,
      submit: { status: 1, stderr: timeoutReviewSubmitFailure.stderr.replace(/\nHint:.*$/, "") },
    },
    {
      name: "allowlisted stale review notice before timeout",
      expected: "no review submission found",
      response: { data: [] },
      list: true,
      submit: {
        status: 1,
        stderr:
          "Skipped stale review submission synthetic-sub-123 because it is not exclusively usable for version new-version. Cancel it explicitly with `asc submit cancel --id synthetic-sub-123 --confirm` if you intend to replace it.\n" +
          timeoutReviewSubmitFailure.stderr,
      },
    },
    {
      name: "arbitrary preceding error before timeout",
      expected: "App Store Connect request failure, exit code 1",
      list: false,
      submit: {
        status: 1,
        stderr: `Error: private preceding error\n${timeoutReviewSubmitFailure.stderr}`,
      },
    },
    {
      name: "near-miss stale review notice before timeout",
      expected: "App Store Connect request failure, exit code 1",
      list: false,
      submit: {
        status: 1,
        stderr:
          "Skipped stale review submission synthetic-sub-123 because it is usable for version new-version. Cancel it explicitly with `asc submit cancel --id synthetic-sub-123 --confirm` if you intend to replace it.\n" +
          timeoutReviewSubmitFailure.stderr,
      },
    },
    {
      name: "unrelated READY_FOR_REVIEW",
      expected: "only unrelated review submissions observed",
      response: { data: [reviewRecord("READY_FOR_REVIEW", "different-version")] },
      list: true,
    },
    {
      name: "matching draft",
      expected: "matching draft observed",
      response: { data: [reviewRecord("READY_FOR_REVIEW", "new-version")] },
      list: true,
    },
    {
      name: "matching in review",
      expected: "matching review submission observed",
      response: { data: [reviewRecord("IN_REVIEW", "new-version")] },
      list: true,
    },
    {
      name: "unrelated IN_REVIEW",
      expected: "only unrelated review submissions observed",
      response: { data: [reviewRecord("IN_REVIEW", "different-version")] },
      list: true,
    },
    {
      name: "missing linkage",
      expected: "ambiguous",
      response: { data: [reviewRecord("WAITING_FOR_REVIEW", null)] },
      list: true,
    },
    {
      name: "duplicate matches",
      expected: "ambiguous",
      response: {
        data: [reviewRecord("IN_REVIEW", "new-version"), reviewRecord("IN_REVIEW", "new-version")],
      },
      list: true,
    },
    {
      name: "next page",
      expected: "ambiguous",
      response: { data: [], links: { next: "synthetic-next" } },
      list: true,
    },
    {
      name: "wrong platform",
      expected: "ambiguous",
      response: { data: [reviewRecord("IN_REVIEW", "new-version", "MAC_OS")] },
      list: true,
    },
    {
      name: "wrong relationship type",
      expected: "ambiguous",
      response: { data: [reviewRecord("IN_REVIEW", "new-version", "IOS", "other")] },
      list: true,
    },
    {
      name: "read failure",
      expected: "unavailable",
      readFailure: { status: 1, stderr: "private synthetic read failure" },
      list: true,
    },
    {
      name: "malformed payload",
      expected: "unavailable",
      raw: "{synthetic-invalid-json",
      list: true,
    },
    {
      name: "wrong phase",
      expected: "App Store Connect request failure, exit code 1",
      list: false,
      submit: {
        status: 1,
        stderr:
          'Error: review submit: finalize review submission: request failed: Post "synthetic/reviewSubmissions": context deadline exceeded',
      },
    },
    {
      name: "wrong endpoint",
      expected: "App Store Connect request failure, exit code 1",
      list: false,
      submit: {
        status: 1,
        stderr:
          'Error: review submit: submit review: create review submission: request failed: Post "synthetic/otherreviewSubmissions": context deadline exceeded',
      },
    },
    {
      name: "extra text",
      expected: "App Store Connect request failure, exit code 1",
      list: false,
      submit: { status: 1, stderr: `${timeoutReviewSubmitFailure.stderr}\nextra diagnostic` },
    },
    {
      name: "non-1 status",
      expected: "App Store Connect request failure, exit code 2",
      list: false,
      submit: { status: 2, stderr: timeoutReviewSubmitFailure.stderr },
    },
    {
      name: "authentication failure",
      expected: "authentication or authorization failure, exit code 1",
      list: false,
      submit: { status: 1, stderr: "Error: unauthorized private-auth-marker" },
    },
    {
      name: "forbidden authentication response",
      expected: "authentication or authorization failure, exit code 1",
      list: false,
      submit: { status: 1, stderr: "Error: forbidden private-forbidden-marker" },
    },
    {
      name: "HTTP 401 response",
      expected: "authentication or authorization failure, exit code 1",
      list: false,
      submit: { status: 1, stderr: "Error: HTTP 401 private-401-marker" },
    },
    {
      name: "HTTP status 403 response",
      expected: "authentication or authorization failure, exit code 1",
      list: false,
      submit: { status: 1, stderr: "Error: HTTP status 403 private-403-marker" },
    },
    {
      name: "validation failure",
      expected: "request validation failure, exit code 1",
      list: false,
      submit: { status: 1, stderr: "Error: validation failed private-validation-marker" },
    },
    {
      name: "request failure",
      expected: "App Store Connect request failure, exit code 1",
      list: false,
      submit: { status: 1, stderr: "Error: request failed private-request-marker" },
    },
    {
      name: "unknown failure",
      expected: "exit code 1",
      list: false,
      submit: { status: 1, stderr: "Error: private-unknown-marker" },
    },
  ])(
    "classifies $name after review submission timeout",
    ({ expected, response, readFailure, raw, submit, list }) => {
      const run = appStore({
        reviewSubmitFailure: submit ?? timeoutReviewSubmitFailure,
        reviewSubmissions: response,
        reviewSubmissionsFailure: readFailure,
        reviewSubmissionsRaw: raw,
      });
      expect(run.status).toBe(1);
      expect(run.output).toBe("");
      expect(run.stderr).toContain(expected);
      expect(run.stderr).not.toMatch(/synthetic|ASC_TIMEOUT|private/i);
      const confirmIndex = run.calls.findIndex(
        (args) => args[0] === "review" && args.includes("--confirm"),
      );
      const confirmCall = run.calls[confirmIndex];
      const listCall = [
        "review",
        "submissions-list",
        "--app",
        "6760842046",
        "--platform",
        "IOS",
        "--include",
        "appStoreVersionForReview",
        "--state",
        "READY_FOR_REVIEW,WAITING_FOR_REVIEW,IN_REVIEW",
        "--limit",
        "200",
      ];
      expect(run.calls.slice(confirmIndex)).toEqual(list ? [confirmCall, listCall] : [confirmCall]);
    },
  );

  it("preserves release notes already present on a draft", () => {
    const run = appStore({
      versions: [
        live,
        {
          id: "new-version",
          attributes: {
            ...live.attributes,
            versionString: version,
            appVersionState: "PREPARE_FOR_SUBMISSION",
          },
        },
      ],
      whatsNew: "Improves activity sync.",
    });
    expect(run.output).toBe("outcome=submitted");
    expect(run.calls.some((args) => args.slice(0, 2).join(" ") === "localizations update")).toBe(
      false,
    );
  });

  it("creates the Dofek listing locale when Apple did not copy it to the new version", () => {
    const run = appStore({ hasEnglishListing: false });
    expect(run.output).toBe("outcome=submitted");
    expect(run.calls).toContainEqual([
      "localizations",
      "create",
      "--version",
      "new-version",
      "--locale",
      "en-US",
      "--whats-new",
      "Maintenance update.",
    ]);
  });

  it("refuses review submission when the version is still set to manual release", () => {
    const run = appStore({ releaseType: "MANUAL" });
    expect(run.status).toBe(1);
    expect(run.stderr).toContain("automatic release");
    expect(run.calls.some((args) => args[0] === "review")).toBe(false);
  });

  it("preserves unrelated items on an existing review draft", () => {
    const run = appStore({
      reviewItems: [
        { type: "appStoreVersions", id: "new-version", named: true },
        { type: "subscriptionVersions", id: "subscription", named: false },
      ],
    });
    expect(run.status).toBe(1);
    expect(run.stderr).toContain("unrelated App Review items");
    expect(run.calls.some((args) => args[0] === "review" && args.includes("--confirm"))).toBe(
      false,
    );
  });

  it("recovers a confirmed retry when the existing draft has no attached build", () => {
    const run = appStore({
      unattachedDraft: true,
      versions: [
        live,
        {
          id: "new-version",
          attributes: {
            ...live.attributes,
            versionString: version,
            appVersionState: "PREPARE_FOR_SUBMISSION",
          },
        },
      ],
    });
    expect(run.status, run.stderr).toBe(0);
    expect(run.output).toBe("outcome=submitted");
    const stageCalls = run.calls.filter((args) => args.slice(0, 2).join(" ") === "release stage");
    expect(stageCalls.map((args) => args.at(-1))).toEqual(["--confirm"]);
  });

  it.each([
    ["single-line timeout", timeoutCreateFailure],
    ["timeout with the exact hint", timeoutCreateWithHint],
  ])("recovers one exact iOS draft after a %s", (_caseName, createFailure) => {
    const run = appStore({
      createFailure,
      recoveryVersions: safeRecoveryVersions,
    });
    expect(run.status, run.stderr).toBe(0);
    expect(run.output).toBe("outcome=submitted");
    expect(run.stderr).not.toContain("synthetic/appStoreVersions");
    expect(run.stderr).not.toContain("ASC_TIMEOUT");
    expect(
      run.calls.filter((args) => args.slice(0, 2).join(" ") === "versions create"),
    ).toHaveLength(1);
    expect(run.calls.filter((args) => args.slice(0, 2).join(" ") === "versions list")).toHaveLength(
      2,
    );
    expect(run.calls).toContainEqual([
      "localizations",
      "list",
      "--version",
      "new-version",
      "--paginate",
    ]);
    expect(
      run.calls.some((args) => args.includes("--version-id") && args.includes("new-version")),
    ).toBe(true);
    expect(run.calls).toContainEqual(["validate", "iap", "--app", "6760842046", "--strict"]);
    expect(run.calls).toContainEqual([
      "validate",
      "subscriptions",
      "--app",
      "6760842046",
      "--strict",
    ]);
    expect(run.calls).toContainEqual([
      "review",
      "submit",
      "--app",
      "6760842046",
      "--version-id",
      "new-version",
      "--build-id",
      "build",
      "--confirm",
    ]);
  });

  it.each(recoveryCases)(
    "stops after a timed-out create when recovery listing has %s",
    (_caseName, recoveryVersions) => {
      const run = appStore({
        createFailure: timeoutCreateFailure,
        recoveryVersions,
      });
      expect(run.status).toBe(1);
      expect(run.stderr).toContain("Cannot safely recover");
      expect(
        run.calls.filter((args) => args.slice(0, 2).join(" ") === "versions create"),
      ).toHaveLength(1);
      expect(
        run.calls.filter((args) => args.slice(0, 2).join(" ") === "versions list"),
      ).toHaveLength(2);
      expect(run.calls.some((args) => args[0] === "localizations" || args[0] === "review")).toBe(
        false,
      );
    },
  );
  it("keeps review confirmation guarded after recovering the draft", () => {
    const run = appStore({
      createFailure: timeoutCreateFailure,
      recoveryVersions: safeRecoveryVersions,
      reviewItems: [{ type: "subscriptionVersions", id: "unrelated", named: true }],
    });
    expect(run.status).toBe(1);
    expect(run.calls.some((args) => args[0] === "review" && args.includes("--dry-run"))).toBe(true);
    expect(run.calls.some((args) => args[0] === "review" && args.includes("--confirm"))).toBe(
      false,
    );
  });
  it.each([
    ["preceding error", "Error: unrelated rejection secret-token-value\n", "", 1],
    ["trailing error", "", "\nError: unrelated rejection secret-token-value", 1],
    ["non-1 exit after timeout hint", "", "", 3],
  ])(
    "does not recover from a definitive create failure with %s",
    (_caseName, prefix, suffix, status) => {
      const run = appStore({
        createFailure: {
          status,
          stderr: `${prefix}${timeoutCreateWithHint.stderr}${suffix}`,
        },
      });
      expect(run.status).toBe(1);
      expect(run.stderr).toContain(`exit code ${status}`);
      expect(run.stderr).not.toContain("synthetic/appStoreVersions");
      expect(run.stderr).not.toContain("secret-token-value");
      expect(
        run.calls.filter((args) => args.slice(0, 2).join(" ") === "versions list"),
      ).toHaveLength(1);
    },
  );
  it("rejects a successful create response for a different version without further calls", () => {
    const run = appStore({
      createSuccess: { id: "wrong-version", versionString: "1.2.9999", platform: "IOS" },
    });
    expect(run.status).toBe(1);
    expect(run.stderr).toContain("ZodError");
    expect(
      run.calls.filter((args) => args.slice(0, 2).join(" ") === "versions create"),
    ).toHaveLength(1);
    expect(run.calls.filter((args) => args.slice(0, 2).join(" ") === "versions list")).toHaveLength(
      1,
    );
    expect(run.calls.some((args) => args[0] === "localizations" || args[0] === "review")).toBe(
      false,
    );
    expect(run.calls.some((args) => args[0] === "release" && args.includes("--confirm"))).toBe(
      false,
    );
  });
});
