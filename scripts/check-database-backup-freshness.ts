import { pathToFileURL } from "node:url";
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
  baseKey: string;
  metadataLastModified?: Date;
  payloadLastModified?: Date;
  startedAt: Date;
}

type ManagedDatabaseBackupKey = NonNullable<ReturnType<typeof parseManagedDatabaseBackupKey>>;

interface ManagedDatabaseBackupObject {
  object: DatabaseBackupObject;
  parsed: ManagedDatabaseBackupKey;
}

function parseManagedBackupKey(key: string): ManagedDatabaseBackupKey | undefined {
  try {
    return parseManagedDatabaseBackupKey(key);
  } catch {
    throw new Error("Database backup object has an invalid embedded snapshot timestamp");
  }
}

function hasPositiveIntegerSize(size: number | undefined): boolean {
  return size !== undefined && Number.isInteger(size) && size > 0;
}

export async function checkDatabaseBackupFreshness({
  listObjectsPage,
  now: injectedNow,
}: DatabaseBackupFreshnessCheckOptions): Promise<DatabaseBackupFreshness> {
  const managedObjects: ManagedDatabaseBackupObject[] = [];
  let continuationToken: string | undefined;

  while (true) {
    const page = await listObjectsPage({
      bucket: databaseBackupBucket,
      continuationToken,
    });
    for (const object of page.objects) {
      if (!object.key) {
        throw new Error("Database backup object is missing its key");
      }
      const parsed = parseManagedBackupKey(object.key);
      if (!parsed) {
        // Metadata files, manual dumps, and stray files are never payloads.
        continue;
      }
      managedObjects.push({ object, parsed });
    }

    if (!page.isTruncated) {
      break;
    }
    if (!page.nextContinuationToken) {
      throw new Error("R2 returned a truncated backup listing without a continuation token");
    }
    continuationToken = page.nextContinuationToken;
  }

  const now = injectedNow ?? new Date();
  if (Number.isNaN(now.getTime())) {
    throw new Error("Database backup check current time is invalid");
  }

  const snapshots = new Map<string, SnapshotGroup>();
  for (const { object, parsed } of managedObjects) {
    if (parsed.startedAt > now) {
      throw new Error("Database backup object has a future snapshot timestamp");
    }

    const lastModified = object.lastModified;
    if (!lastModified || Number.isNaN(lastModified.getTime())) {
      throw new Error("Database backup object is missing a valid LastModified timestamp");
    }
    if (lastModified > now) {
      throw new Error("Database backup object has a future LastModified timestamp");
    }

    let snapshot = snapshots.get(parsed.baseKey);
    if (!snapshot) {
      snapshot = {
        baseKey: parsed.baseKey,
        startedAt: parsed.startedAt,
      };
      snapshots.set(parsed.baseKey, snapshot);
    }

    if (parsed.kind === "payload" && hasPositiveIntegerSize(object.size)) {
      if (!snapshot.payloadLastModified || lastModified > snapshot.payloadLastModified) {
        snapshot.payloadLastModified = lastModified;
      }
    } else if (parsed.kind === "metadata" && hasPositiveIntegerSize(object.size)) {
      if (!snapshot.metadataLastModified || lastModified > snapshot.metadataLastModified) {
        snapshot.metadataLastModified = lastModified;
      }
    }
  }

  if (snapshots.size === 0) {
    throw new Error(`No database backups found in R2 bucket ${databaseBackupBucket}`);
  }

  const allSnapshots = [...snapshots.values()];
  const newest = allSnapshots.reduce((selected, snapshot) => {
    const startedAtDifference = snapshot.startedAt.getTime() - selected.startedAt.getTime();
    if (
      startedAtDifference > 0 ||
      (startedAtDifference === 0 && snapshot.baseKey > selected.baseKey)
    ) {
      return snapshot;
    }
    return selected;
  });
  const latestStartedAtMilliseconds = newest.startedAt.getTime();

  for (const snapshot of allSnapshots) {
    if (snapshot.startedAt.getTime() !== latestStartedAtMilliseconds) {
      continue;
    }
    if (!snapshot.payloadLastModified || !snapshot.metadataLastModified) {
      throw new Error(
        "Newest database backup snapshot is incomplete: it requires a nonempty payload object and a matching nonempty .metadata companion",
      );
    }
    if (now.getTime() - snapshot.payloadLastModified.getTime() >= maximumBackupAgeMilliseconds) {
      throw new Error(
        "Newest database backup snapshot is stale: payload LastModified is at least 24 hours old; required age is under 24 hours",
      );
    }
    if (now.getTime() - snapshot.metadataLastModified.getTime() >= maximumBackupAgeMilliseconds) {
      throw new Error(
        "Newest database backup snapshot is stale: metadata LastModified is at least 24 hours old; required age is under 24 hours",
      );
    }
  }

  const ageMilliseconds = now.getTime() - latestStartedAtMilliseconds;
  if (ageMilliseconds >= maximumBackupAgeMilliseconds) {
    const ageHours = ageMilliseconds / (60 * 60 * 1_000);
    throw new Error(
      `Newest database backup snapshot is stale: ${ageHours.toFixed(
        2,
      )} hours old; required age is under 24 hours`,
    );
  }

  return { ageMilliseconds, key: newest.baseKey, startedAt: newest.startedAt };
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
      `[database-backup-freshness] ok: snapshot started at ${result.startedAt.toISOString()} (${ageHours.toFixed(
        2,
      )} hours ago)`,
    );
  } finally {
    client.destroy();
  }
}

const isDirectExecution =
  typeof process.argv[1] === "string" && import.meta.url === pathToFileURL(process.argv[1]).href;

if (isDirectExecution) {
  await main();
}
