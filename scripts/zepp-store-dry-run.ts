import { pathToFileURL } from "node:url";
import { signInToZepp } from "@dofek/zepp-client";
import { z } from "zod";

const apiOrigin = "https://api-mifit-us2.zepp.com";
const listings = [
  { name: "watch", appId: 1118306, listingId: 14709 },
  { name: "extension", appId: 1120920, listingId: 14971 },
] as const;

const quotaSchema = z
  .object({
    left: z.number().int().nonnegative(),
    total: z.number().int().nonnegative(),
  })
  .refine(({ left, total }) => left <= total);
const listingSchema = z.object({
  id: z.number().int(),
  appid: z.number().int(),
  status: z.number().int(),
  version: z.string().regex(/^\d+(?:\.\d+)+$/),
});

interface ZeppStoreReleaseInput {
  tag: string;
  watchFile: string;
  extensionFile: string;
}

interface ZeppStoreDryRunEnvironment {
  ZEPP_DEVELOPER_EMAIL?: string;
  ZEPP_DEVELOPER_PASSWORD?: string;
}

interface ZeppStoreDryRunReport {
  tag: string;
  version: string;
  quota: { left: number; total: number };
  listings: Array<{
    name: "watch" | "extension";
    listingId: number;
    appId: number;
    currentVersion: string;
    version: string;
    status: number;
    action: "would-submit" | "pending" | "blocked" | "up-to-date" | "quota-deferred";
  }>;
}

function versionFromFile(filename: string, expectedAppId: number): string {
  const match = /^(\d+)-.+-(\d+(?:\.\d+)+)-\d{14}\.zab$/.exec(filename);
  if (!match || Number(match[1]) !== expectedAppId) {
    throw new Error("package filename does not match the expected listing ID and format");
  }
  const version = match[2];
  if (!version)
    throw new Error("package filename does not match the expected listing ID and format");
  return version;
}

function compareVersions(left: string, right: string): number {
  const leftParts = left.split(".").map(Number);
  const rightParts = right.split(".").map(Number);
  for (let index = 0; index < Math.max(leftParts.length, rightParts.length); index += 1) {
    const difference = (leftParts[index] ?? 0) - (rightParts[index] ?? 0);
    if (difference !== 0) return Math.sign(difference);
  }
  return 0;
}

async function getJson(url: URL, appToken: string, stage: "quota" | "review"): Promise<unknown> {
  let response: Response;
  try {
    response = await fetch(url, {
      method: "GET",
      headers: { apptoken: appToken },
      redirect: "error",
    });
  } catch {
    throw new Error(`Zepp ${stage} request failed`);
  }
  if (!response.ok) throw new Error(`Zepp ${stage} request failed (HTTP ${response.status})`);
  try {
    return await response.json();
  } catch {
    throw new Error(`Zepp ${stage} response was not valid JSON`);
  }
}

export async function planZeppStoreDryRun(
  input: ZeppStoreReleaseInput,
  environment: ZeppStoreDryRunEnvironment,
): Promise<ZeppStoreDryRunReport> {
  const version = /^zepp-v(\d+(?:\.\d+)+)$/.exec(input.tag)?.[1];
  if (!version) throw new Error("release tag and both package filenames must agree");
  const [watch, extension] = listings;
  const watchVersion = versionFromFile(input.watchFile, watch.appId);
  const extensionVersion = versionFromFile(input.extensionFile, extension.appId);
  if (watchVersion !== version || extensionVersion !== version) {
    throw new Error("release tag and both package filenames must agree");
  }

  const email = environment.ZEPP_DEVELOPER_EMAIL;
  const password = environment.ZEPP_DEVELOPER_PASSWORD;
  if (!email || !password) {
    const missing = [
      !email && "ZEPP_DEVELOPER_EMAIL",
      !password && "ZEPP_DEVELOPER_PASSWORD",
    ].filter((key): key is string => Boolean(key));
    throw new Error(`Missing required environment keys: ${missing.join(", ")}`);
  }
  let session: Awaited<ReturnType<typeof signInToZepp>>;
  try {
    session = await signInToZepp(email, password);
  } catch {
    throw new Error("Zepp sign-in failed; upstream details are suppressed");
  }

  const quotaPayload = await getJson(
    new URL(`/custom/app/review/counts?userid=${encodeURIComponent(session.userId)}`, apiOrigin),
    session.appToken,
    "quota",
  );
  const quotaResult = quotaSchema.safeParse(quotaPayload);
  if (!quotaResult.success) throw new Error("Zepp quota response was malformed");
  const quota = quotaResult.data;

  let remaining = quota.left;
  const plannedListings: ZeppStoreDryRunReport["listings"] = [];
  for (const listing of listings) {
    const reviewPayload = await getJson(
      new URL(
        `/custom/app/${listing.listingId}/review?userid=${encodeURIComponent(session.userId)}`,
        apiOrigin,
      ),
      session.appToken,
      "review",
    );
    const reviewResult = listingSchema.safeParse(reviewPayload);
    if (!reviewResult.success) throw new Error("Zepp review response was malformed");
    const state = reviewResult.data;
    if (state.id !== listing.listingId || state.appid !== listing.appId) {
      throw new Error("Zepp review response listing identity did not match");
    }

    let action: ZeppStoreDryRunReport["listings"][number]["action"];
    if (state.status === 1 || state.status === 6) action = "pending";
    else if (state.status !== 2) action = "blocked";
    else if (compareVersions(version, state.version) <= 0) action = "up-to-date";
    else if (remaining > 0) {
      action = "would-submit";
      remaining -= 1;
    } else action = "quota-deferred";
    plannedListings.push({
      name: listing.name,
      listingId: listing.listingId,
      appId: listing.appId,
      currentVersion: state.version,
      version,
      status: state.status,
      action,
    });
  }
  return { tag: input.tag, version, quota, listings: plannedListings };
}

async function main(args: string[], environment: NodeJS.ProcessEnv): Promise<void> {
  if (args.length !== 3) {
    throw new Error(
      "usage: pnpm tsx scripts/zepp-store-dry-run.ts <github-zepp-release-tag> <watch-zab-filename> <extension-zab-filename>",
    );
  }
  const [tag, watchFile, extensionFile] = args;
  if (!tag || !watchFile || !extensionFile) throw new Error("release arguments are incomplete");
  const report = await planZeppStoreDryRun({ tag, watchFile, extensionFile }, environment);
  process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2), process.env).catch((error: unknown) => {
    process.stderr.write(`${error instanceof Error ? error.message : "Zepp dry run failed"}\n`);
    process.exitCode = 1;
  });
}
