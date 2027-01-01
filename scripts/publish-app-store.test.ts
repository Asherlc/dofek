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
