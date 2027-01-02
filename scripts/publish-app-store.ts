import { execFileSync, type SpawnSyncReturns, spawnSync } from "node:child_process";
import { appendFileSync } from "node:fs";
import { z } from "zod";

const app = ["--app", "6760842046"];
const ios = ["--platform", "IOS"];
const appStoreVersion = z.object({
  id: z.string().trim().min(1),
  attributes: z.object({
    versionString: z.string().regex(/^\d+(\.\d+){1,2}$/),
    platform: z.string().nullish(),
    appVersionState: z.string().nullish(),
    appStoreState: z.string().nullish(),
    releaseType: z.string().nullish(),
    copyright: z.string().nullish(),
  }),
});
const buildList = z.object({
  data: z.array(
    z.object({
      id: z.string().min(1),
      attributes: z.object({ version: z.string(), processingState: z.string() }),
    }),
  ),
});
const localizations = z.object({
  data: z.array(
    z.object({
      id: z.string().min(1),
      attributes: z.object({ locale: z.string(), whatsNew: z.string().nullish() }),
    }),
  ),
});

const liveStates = new Set(["READY_FOR_DISTRIBUTION", "READY_FOR_SALE"]);
const historicalStates = new Set([
  ...liveStates,
  "REPLACED_WITH_NEW_VERSION",
  "REMOVED_FROM_SALE",
  "DEVELOPER_REMOVED_FROM_SALE",
]);
const inFlightStates = new Set([
  "WAITING_FOR_REVIEW",
  "IN_REVIEW",
  "ACCEPTED",
  "PENDING_DEVELOPER_RELEASE",
  "PENDING_APPLE_RELEASE",
  "PROCESSING_FOR_APP_STORE",
  "PROCESSING_FOR_DISTRIBUTION",
  "WAITING_FOR_EXPORT_COMPLIANCE",
  "PREORDER_READY_FOR_SALE",
]);
const editableStates = new Set([
  "PREPARE_FOR_SUBMISSION",
  "READY_FOR_REVIEW",
  "DEVELOPER_REJECTED",
  "REJECTED",
  "METADATA_REJECTED",
  "INVALID_BINARY",
]);

function compareVersions(first: string, second: string): number {
  const firstParts = first.split(".").map(Number);
  const secondParts = second.split(".").map(Number);
  for (const index of [0, 1, 2]) {
    const difference = (firstParts[index] ?? 0) - (secondParts[index] ?? 0);
    if (difference !== 0) return difference;
  }
  return 0;
}

function parseJson(value: string): unknown | undefined {
  try {
    return JSON.parse(value);
  } catch {
    return undefined;
  }
}

function normalizeDiagnostic(stderr: string | null | undefined): string {
  return (
    stderr
      ?.trim()
      .replace(/^Error: /, "")
      .replace(/\nHint: Increase the request timeout \(e\.g\. set `ASC_TIMEOUT=90s`\)\.$/, "") ?? ""
  );
}

function spawnFailure(result: SpawnSyncReturns<string>): string {
  if (result.error && "code" in result.error) return `spawn error ${String(result.error.code)}`;
  if (result.status === null) return `signal ${result.signal ?? "unknown"}`;
  return `exit code ${result.status}`;
}

function reviewFailureCategory(diagnostic: string): string {
  if (
    /\b(?:unauthorized|unauthenticated|forbidden|authentication failed|authorization failed|invalid credentials)\b/i.test(
      diagnostic,
    ) ||
    /\bHTTP\s+(?:status\s+)?(?:401|403)\b/i.test(diagnostic)
  ) {
    return "authentication or authorization failure";
  }
  if (
    /validation failed|unprocessable entity|invalid request|invalid attribute/i.test(diagnostic)
  ) {
    return "request validation failure";
  }
  if (
    /request failed|service unavailable|connection refused|http(?: status)? 5\d\d/i.test(diagnostic)
  ) {
    return "App Store Connect request failure";
  }
  return "submission failure";
}

function asc(args: string[]): unknown {
  return JSON.parse(
    execFileSync("asc", [...args, "--output", "json"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "inherit"],
    }),
  );
}

const reviewSubmissionList = z.object({
  data: z.array(
    z.object({
      type: z.literal("reviewSubmissions"),
      attributes: z.object({
        platform: z.literal("IOS"),
        state: z.enum(["READY_FOR_REVIEW", "WAITING_FOR_REVIEW", "IN_REVIEW"]),
      }),
      relationships: z.object({
        appStoreVersionForReview: z.object({
          data: z.object({ type: z.literal("appStoreVersions"), id: z.string().trim().min(1) }),
        }),
      }),
    }),
  ),
  links: z.object({ next: z.string().nullish() }).optional(),
});

function describeActiveReviews(versionId: string): string {
  const result = spawnSync(
    "asc",
    [
      "review",
      "submissions-list",
      ...app,
      ...ios,
      "--include",
      "appStoreVersionForReview",
      "--state",
      "READY_FOR_REVIEW,WAITING_FOR_REVIEW,IN_REVIEW",
      "--limit",
      "200",
      "--output",
      "json",
    ],
    { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
  );
  if (result.status !== 0) return "review submission readback unavailable";
  const value = parseJson(result.stdout);
  if (value === undefined) return "review submission readback unavailable";
  const parsed = reviewSubmissionList.safeParse(value);
  if (!parsed.success || parsed.data.links?.next) return "review submission readback ambiguous";
  const records = parsed.data.data;
  if (records.length === 0) return "no review submission found";
  // The version relationship alone cannot verify the selected build.
  const matches = records.filter(
    (record) => record.relationships.appStoreVersionForReview.data.id === versionId,
  );
  if (matches.length > 1) return "review submission readback ambiguous";
  if (matches.length === 1) {
    return matches[0]?.attributes.state === "READY_FOR_REVIEW"
      ? "matching draft observed"
      : "matching review submission observed, build association unverified";
  }
  return "only unrelated review submissions observed";
}

function submitForReview(review: string[], label: string, versionId: string): string {
  const result = spawnSync("asc", [...review, "--confirm", "--output", "json"], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
  if (result.status === 0) {
    const response = z
      .object({ submissionId: z.string().min(1) })
      .safeParse(parseJson(result.stdout));
    if (response.success) return response.data.submissionId;
    throw new Error(`App Review submission failed for ${label} (invalid confirmation response)`);
  }
  const diagnostic = normalizeDiagnostic(
    result.stderr?.replace(
      /^(?:Skipped stale review submission [A-Za-z0-9-]+ because it is not exclusively usable for version [A-Za-z0-9-]+\. Cancel it explicitly with `asc submit cancel --id [A-Za-z0-9-]+ --confirm` if you intend to replace it\.\n)+/,
      "",
    ),
  );
  if (
    result.status === 1 &&
    /^review submit: submit review: create review submission: request failed: Post "[^"\r\n]*\/reviewSubmissions": context deadline exceeded$/.test(
      diagnostic,
    )
  ) {
    const classification = describeActiveReviews(versionId);
    throw new Error(
      `Review submission timed out for ${label}. Exact build submission is unverified (${classification}). Inspect App Store Connect before retrying.`,
    );
  }
  throw new Error(
    `App Review submission failed for ${label} (${reviewFailureCategory(diagnostic)}, ${spawnFailure(result)})`,
  );
}

function listVersions() {
  return z
    .object({ data: z.array(appStoreVersion) })
    .parse(asc(["versions", "list", ...app, ...ios, "--paginate"]))
    .data.map(({ id, attributes }) => ({
      id,
      version: attributes.versionString,
      platform: attributes.platform,
      appVersionState: attributes.appVersionState,
      appStoreState: attributes.appStoreState,
      state: attributes.appVersionState ?? attributes.appStoreState ?? "UNKNOWN",
      copyright: attributes.copyright,
    }));
}

function createOrRecoverVersion(version: string, copyright: string | null | undefined) {
  const create = spawnSync(
    "asc",
    [
      "versions",
      "create",
      ...app,
      ...ios,
      "--version",
      version,
      "--release-type",
      "AFTER_APPROVAL",
      ...(copyright ? ["--copyright", copyright] : []),
      "--output",
      "json",
    ],
    { encoding: "utf8" },
  );
  const diagnostic = normalizeDiagnostic(create.stderr);
  const timedOut =
    create.status === 1 &&
    /^versions create: request failed: Post "[^"]*appStoreVersions": context deadline exceeded$/.test(
      diagnostic,
    );
  if (create.status === 0) {
    return z
      .object({
        id: z.string().trim().min(1),
        versionString: z.literal(version),
        platform: z.literal("IOS"),
      })
      .parse(JSON.parse(create.stdout)).id;
  }
  if (!timedOut) {
    throw new Error(
      `App Store version creation failed for iOS ${version} (${spawnFailure(create)}).`,
    );
  }
  const versions = listVersions();
  const candidates = versions.filter((item) => item.version === version);
  const [draft] = candidates;
  const statesAgree =
    !draft?.appVersionState ||
    !draft.appStoreState ||
    draft.appVersionState === draft.appStoreState;
  const conflict = versions.some(
    (item) => item !== draft && (item.id === draft?.id || !historicalStates.has(item.state)),
  );
  const superseded = versions.some(
    (item) => liveStates.has(item.state) && compareVersions(item.version, version) >= 0,
  );
  if (
    candidates.length !== 1 ||
    !draft ||
    draft.platform !== "IOS" ||
    !statesAgree ||
    !editableStates.has(draft.state) ||
    conflict ||
    superseded
  ) {
    throw new Error(
      `Cannot safely recover timed-out App Store version creation for iOS ${version}. Inspect App Store Connect before retrying.`,
    );
  }
  console.error(`Recovered iOS App Store version ${version} after create timeout.`);
  return draft.id;
}

function publishAppStore(version: string, buildNumber: string, confirm: boolean) {
  z.string()
    .regex(/^\d+\.\d+\.\d+$/)
    .parse(version);
  z.string()
    .regex(/^[1-9]\d*$/)
    .parse(buildNumber);
  const versions = listVersions();
  const label = `iOS ${version} (build ${buildNumber})`;
  const target = versions.find((item) => item.version === version);
  if (target && historicalStates.has(target.state)) {
    return {
      outcome: "already-released",
      message: `${label} already has a historical App Store version.`,
    };
  }
  const live = versions
    .filter((item) => liveStates.has(item.state))
    .sort((first, second) => compareVersions(second.version, first.version))[0];
  if (!live) throw new Error("Dofek has no live iOS App Store version to copy.");
  if (compareVersions(version, live.version) <= 0) {
    return {
      outcome: "superseded",
      message: `${label} is superseded by App Store version ${live.version}.`,
    };
  }
  const inFlight = versions.find((item) => inFlightStates.has(item.state));
  if (inFlight) {
    if (inFlight.version === version) {
      return {
        outcome: "already-submitted",
        message: `App Store version ${version} is already ${inFlight.state}.`,
      };
    }
    return {
      outcome: "deferred",
      message: `${label} stays uploaded while version ${inFlight.version} is ${inFlight.state}. The next successful main merge will try its own build.`,
    };
  }
  const incompatible = versions.find(
    (item) =>
      !historicalStates.has(item.state) && (item !== target || !editableStates.has(item.state)),
  );
  if (incompatible) {
    throw new Error(
      `Resolve App Store version ${incompatible.version} (${incompatible.state}) before submitting ${label}.`,
    );
  }

  const buildSelector = [...app, ...ios, "--version", version, "--build-number", buildNumber];
  asc(["builds", "wait", ...buildSelector, "--fail-on-invalid"]);
  const builds = buildList.parse(
    asc(["builds", "list", ...buildSelector, "--processing-state", "VALID", "--paginate"]),
  ).data;
  const [build] = builds;
  if (
    builds.length !== 1 ||
    !build ||
    build.attributes.version !== buildNumber ||
    build.attributes.processingState !== "VALID"
  ) {
    throw new Error(`Expected one exact processed build for ${label} in App Store Connect.`);
  }
  asc(["validate", "iap", ...app, "--strict"]);
  asc(["validate", "subscriptions", ...app, "--strict"]);
  const stage = [
    "release",
    "stage",
    ...app,
    ...ios,
    "--version",
    version,
    "--build-id",
    build.id,
    "--copy-metadata-from",
    live.version,
    "--exclude-fields",
    "whatsNew",
  ];
  // A stage preview checks the draft as it exists. Confirmed retries attach
  // the build during staging before checking readiness.
  if (!confirm || !target) asc([...stage, "--dry-run"]);
  if (!confirm) return { outcome: "preview", message: `Validated the staging plan for ${label}.` };

  const versionId = target?.id ?? createOrRecoverVersion(version, live.copyright);
  const english = localizations
    .parse(asc(["localizations", "list", "--version", versionId, "--paginate"]))
    .data.find((item) => item.attributes.locale === "en-US");
  const releaseNotes = ["--whats-new", "Maintenance update."];
  if (!english) {
    asc(["localizations", "create", "--version", versionId, "--locale", "en-US", ...releaseNotes]);
  } else if (!english.attributes.whatsNew?.trim()) {
    asc(["localizations", "update", "--id", english.id, ...releaseNotes]);
  }
  asc([...stage, "--confirm"]);
  const selectedVersion = ["--version-id", versionId];
  asc(["versions", "update", ...selectedVersion, "--release-type", "AFTER_APPROVAL"]);
  const staged = z
    .object({ data: appStoreVersion })
    .parse(asc(["versions", "view", ...selectedVersion])).data;
  if (
    staged.id !== versionId ||
    staged.attributes.versionString !== version ||
    staged.attributes.releaseType !== "AFTER_APPROVAL"
  ) {
    throw new Error(
      `App Store version ${version} did not verify with automatic release after approval.`,
    );
  }
  const review = ["review", "submit", ...app, ...selectedVersion, "--build-id", build.id];
  const preview = z
    .object({
      dryRun: z.literal(true),
      versionId: z.literal(versionId),
      buildId: z.literal(build.id),
      platform: z.literal("IOS"),
      alreadySubmitted: z.boolean().optional(),
      reviewItems: z
        .array(z.object({ type: z.string(), id: z.string(), named: z.boolean() }))
        .optional(),
    })
    .parse(asc([...review, "--dry-run"]));
  if (preview.alreadySubmitted) {
    return {
      outcome: "already-submitted",
      message: `${label} is already submitted to App Review.`,
    };
  }
  const item = preview.reviewItems?.[0];
  if (
    preview.reviewItems?.length !== 1 ||
    item?.type !== "appStoreVersions" ||
    item.id !== versionId ||
    !item.named
  ) {
    throw new Error(
      `Review preview contains missing or unrelated App Review items for ${label}. Inspect the draft in App Store Connect.`,
    );
  }
  const submissionId = submitForReview(review, label, versionId);
  return {
    outcome: "submitted",
    message: `Submitted ${label} for App Review (submission ${submissionId}). Apple will publish it after approval.`,
  };
}

if (import.meta.main) {
  const [version, buildNumber, flag, ...extra] = process.argv.slice(2);
  if (!version || !buildNumber || (flag && flag !== "--confirm") || extra.length > 0) {
    throw new Error(
      "Usage: pnpm tsx scripts/publish-app-store.ts VERSION BUILD_NUMBER [--confirm]",
    );
  }
  const { outcome, message } = publishAppStore(version, buildNumber, flag === "--confirm");
  console.log(message);
  if (process.env.GITHUB_STEP_SUMMARY)
    appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${message}\n`);
  if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `outcome=${outcome}\n`);
}
