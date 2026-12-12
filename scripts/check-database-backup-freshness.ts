import { ListObjectsV2Command } from "@aws-sdk/client-s3";
import { parseManagedDatabaseBackupKey } from "../src/account-erasure/backup-retention.ts";
import { createR2Client } from "../src/r2-storage.ts";

const databaseBackupBucket = "dofek-db-backups";
const maximumBackupAgeMilliseconds = 24 * 60 * 60 * 1_000;

// Databasus names a backup snapshot `Health-YYYYMMDD-HHmmss-<uuid>` from its
// UTC start time and stores the payload as one object under that key, plus a
// `<key>.metadata` companion. Chunk companions (`.partNNNNNN`, `.parts`, and
// their `.metadata` variants) belong to the same snapshot but never satisfy
// payload or metadata completeness on their own. The managed-key contract
// lives in `backup-retention.ts` and is shared here so both consumers parse
// snapshot keys identically.

interface DatabaseBackupObject {
  key?: string;
  lastModified?: Date;
  size?: number;
}

interface ListDatabaseBackupObjectsInput {
  bucket: string;
  continuationToken?: string;
}

export interface ListDatabaseBackupObjectsPage {
  isTruncated?: boolean;
  nextContinuationToken?: string;
  objects: DatabaseBackupObject[];
}

interface DatabaseBackupFreshnessCheckOptions {
  listObjectsPage: (
    input: ListDatabaseBackupObjectsInput,
  ) => Promise<ListDatabaseBackupObjectsPage>;
  now?: Date;
}

interface DatabaseBackupFreshness {
  ageMilliseconds: number;
  key: string;
  startedAt: Date;
}

interface SnapshotGroup {
  hasMetadata: boolean;
  key: string;
  payloadLastModified?: Date;
  startedAt: Date;
}

export async function checkDatabaseBackupFreshness({
  listObjectsPage,
  now: injectedNow,
}: DatabaseBackupFreshnessCheckOptions): Promise<DatabaseBackupFreshness> {
  let now: Date;
  const snapshots = new Map<string, SnapshotGroup>();
  let continuationToken: string | undefined;

  while (true) {
    const page = await listObjectsPage({
      bucket: databaseBackupBucket,
      continuationToken,
    });
    now = injectedNow ?? new Date();

    for (const object of page.objects) {
      if (!object.key) {
        throw new Error("Database backup object is missing its key");
      }
      const parsed = parseManagedDatabaseBackupKey(object.key);
      if (!parsed) {
        // Metadata files, manual dumps, and stray files are never payloads.
        continue;
      }
      if (parsed.startedAt > now) {
        throw new Error(`Database backup object ${object.key} has a future snapshot timestamp`);
      }
      if (!object.lastModified || Number.isNaN(object.lastModified.getTime())) {
        throw new Error(
          `Database backup object ${object.key} is missing a valid LastModified timestamp`,
        );
      }
      if (object.lastModified > now) {
        throw new Error(`Database backup object ${object.key} has a future LastModified timestamp`);
      }

      let snapshot = snapshots.get(parsed.baseKey);
      if (!snapshot) {
        snapshot = {
          hasMetadata: false,
          key: parsed.baseKey,
          startedAt: parsed.startedAt,
        };
        snapshots.set(parsed.baseKey, snapshot);
      }

      if (parsed.kind === "payload" && object.size !== undefined && object.size > 0) {
        if (!snapshot.payloadLastModified || object.lastModified > snapshot.payloadLastModified) {
          snapshot.payloadLastModified = object.lastModified;
        }
      } else if (parsed.kind === "metadata" && object.size !== undefined && object.size > 0) {
        snapshot.hasMetadata = true;
      }
    }

    if (!page.isTruncated) {
      break;
    }
    if (!page.nextContinuationToken) {
      throw new Error("R2 returned a truncated backup listing without a continuation token");
    }
    continuationToken = page.nextContinuationToken;
  }

  if (snapshots.size === 0) {
    throw new Error(`No database backups found in R2 bucket ${databaseBackupBucket}`);
  }

  const allSnapshots = [...snapshots.values()];
  const newest = allSnapshots.reduce((selected, snapshot) => {
    const startedAtDifference = snapshot.startedAt.getTime() - selected.startedAt.getTime();
    if (startedAtDifference > 0 || (startedAtDifference === 0 && snapshot.key > selected.key)) {
      return snapshot;
    }
    return selected;
  });
  const latestStartedAtMilliseconds = newest.startedAt.getTime();

  for (const snapshot of allSnapshots) {
    if (snapshot.startedAt.getTime() !== latestStartedAtMilliseconds) {
      continue;
    }
    if (!snapshot.payloadLastModified || !snapshot.hasMetadata) {
      throw new Error(
        `Newest database backup snapshot ${snapshot.key} is incomplete: it requires a nonempty payload object and a matching nonempty .metadata companion`,
      );
    }
    if (now.getTime() - snapshot.payloadLastModified.getTime() >= maximumBackupAgeMilliseconds) {
      throw new Error(
        `Newest database backup snapshot ${snapshot.key} is stale: payload LastModified is at least 24 hours old; required age is under 24 hours`,
      );
    }
  }

  const ageMilliseconds = now.getTime() - latestStartedAtMilliseconds;
  if (ageMilliseconds >= maximumBackupAgeMilliseconds) {
    const ageHours = ageMilliseconds / (60 * 60 * 1_000);
    throw new Error(
      `Newest database backup snapshot ${newest.key} is stale: ${ageHours.toFixed(
        2,
      )} hours old; required age is under 24 hours`,
    );
  }

  return { ageMilliseconds, key: newest.key, startedAt: newest.startedAt };
}

export async function main(): Promise<void> {
  const client = createR2Client();
  try {
    const result = await checkDatabaseBackupFreshness({
      listObjectsPage: async ({ bucket, continuationToken }) => {
        const response = await client.send(
          new ListObjectsV2Command({
            Bucket: bucket,
            ContinuationToken: continuationToken,
          }),
        );

        return {
          isTruncated: response.IsTruncated,
          nextContinuationToken: response.NextContinuationToken,
          objects: (response.Contents ?? []).map((object) => ({
            key: object.Key,
            lastModified: object.LastModified,
            size: object.Size,
          })),
        };
      },
    });
    const ageHours = result.ageMilliseconds / (60 * 60 * 1_000);
    console.log(
      `[database-backup-freshness] ok: ${result.key} snapshot started at ${result.startedAt.toISOString()} (${ageHours.toFixed(
        2,
      )} hours ago)`,
    );
  } finally {
    client.destroy();
  }
}

const isDirectExecution =
  typeof process.argv[1] === "string" &&
  import.meta.url.endsWith(process.argv[1].replace(/.*\//, ""));

if (isDirectExecution) {
  await main();
}
