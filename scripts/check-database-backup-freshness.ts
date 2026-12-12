import { pathToFileURL } from "node:url";
import { ListObjectsV2Command } from "@aws-sdk/client-s3";
import { createR2Client } from "../src/r2-storage.ts";

const databaseBackupBucket = "dofek-db-backups";
const maximumBackupAgeMilliseconds = 24 * 60 * 60 * 1_000;
const databaseBackupMetadataObjectSuffix = ".metadata";
const databaseBackupPayloadKeyPattern =
  /^Health-(\d{4})(\d{2})(\d{2})-(\d{2})(\d{2})(\d{2})-[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

interface DatabaseBackupObject {
  key?: string;
  lastModified?: Date;
  size?: number;
}

interface StoredDatabaseBackupObject {
  key: string;
  lastModified: Date;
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
  lastModified: Date;
}

function parseEmbeddedSnapshotTimestamp(baseKey: string): Date | null {
  const match = databaseBackupPayloadKeyPattern.exec(baseKey);
  if (!match) {
    return null;
  }

  const [, year, month, day, hour, minute, second] = match;
  const timestamp = new Date(`${year}-${month}-${day}T${hour}:${minute}:${second}Z`);
  const compactTimestamp = `${year}${month}${day}${hour}${minute}${second}`;
  return Number.isFinite(timestamp.getTime()) &&
    timestamp.toISOString().replace(/\D/g, "").startsWith(compactTimestamp)
    ? timestamp
    : null;
}

function hasNonemptySize(size: number | undefined): boolean {
  return size !== undefined && Number.isFinite(size) && Number.isInteger(size) && size > 0;
}

function formatAgeHours(ageMilliseconds: number): string {
  return (ageMilliseconds / (60 * 60 * 1_000)).toFixed(2);
}

export async function checkDatabaseBackupFreshness({
  listObjectsPage,
  now = new Date(),
}: DatabaseBackupFreshnessCheckOptions): Promise<DatabaseBackupFreshness> {
  if (!Number.isFinite(now.getTime())) {
    throw new Error("Database backup freshness check requires a valid current time");
  }

  let continuationToken: string | undefined;
  let newestBaseKey: string | undefined;
  const objectsByKey = new Map<string, StoredDatabaseBackupObject>();

  while (true) {
    const page = await listObjectsPage({
      bucket: databaseBackupBucket,
      continuationToken,
    });

    for (const object of page.objects) {
      if (!object.key) {
        throw new Error("Database backup object is missing its key");
      }
      if (!object.lastModified || !Number.isFinite(object.lastModified.getTime())) {
        throw new Error("Database backup object is missing LastModified");
      }

      objectsByKey.set(object.key, {
        key: object.key,
        lastModified: object.lastModified,
        size: object.size,
      });
      const baseKey = object.key.endsWith(databaseBackupMetadataObjectSuffix)
        ? object.key.slice(0, -databaseBackupMetadataObjectSuffix.length)
        : object.key;
      if (
        databaseBackupPayloadKeyPattern.test(baseKey) &&
        (newestBaseKey === undefined || baseKey > newestBaseKey)
      ) {
        newestBaseKey = baseKey;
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

  if (objectsByKey.size === 0) {
    throw new Error(`No database backups found in R2 bucket ${databaseBackupBucket}`);
  }

  if (!newestBaseKey) {
    throw new Error(`No complete database backup pair found in R2 bucket ${databaseBackupBucket}`);
  }
  const embeddedTimestamp = parseEmbeddedSnapshotTimestamp(newestBaseKey);
  if (!embeddedTimestamp) {
    throw new Error("Newest database backup has an invalid embedded timestamp");
  }

  const payloadObject = objectsByKey.get(newestBaseKey);
  if (!payloadObject) {
    throw new Error("Newest database backup is incomplete: missing payload object");
  }

  const metadataObject = objectsByKey.get(`${newestBaseKey}${databaseBackupMetadataObjectSuffix}`);
  if (!metadataObject) {
    throw new Error("Newest database backup is incomplete: missing metadata object");
  }

  const currentTimeMilliseconds = now.getTime();
  const freshnessChecks: Array<{
    timestamp: Date;
    size?: number;
    emptyMessage?: string;
    futureMessage: string;
    staleMessagePrefix: string;
  }> = [
    {
      timestamp: payloadObject.lastModified,
      size: payloadObject.size,
      emptyMessage: "Newest database backup payload is empty or invalid",
      futureMessage: "Newest database backup payload has a future timestamp",
      staleMessagePrefix: "Newest database backup is stale",
    },
    {
      timestamp: metadataObject.lastModified,
      size: metadataObject.size,
      emptyMessage: "Newest database backup metadata is empty or invalid",
      futureMessage: "Newest database backup metadata has a future timestamp",
      staleMessagePrefix: "Newest database backup metadata is stale",
    },
    {
      timestamp: embeddedTimestamp,
      futureMessage: "Newest database backup has a future embedded timestamp",
      staleMessagePrefix: "Newest database backup snapshot is stale",
    },
  ];
  for (const check of freshnessChecks) {
    if (check.emptyMessage && !hasNonemptySize(check.size)) {
      throw new Error(check.emptyMessage);
    }
    const timestampMilliseconds = check.timestamp.getTime();
    if (timestampMilliseconds > currentTimeMilliseconds) {
      throw new Error(check.futureMessage);
    }
    const ageMilliseconds = currentTimeMilliseconds - timestampMilliseconds;
    if (ageMilliseconds >= maximumBackupAgeMilliseconds) {
      throw new Error(
        `${check.staleMessagePrefix}: ${formatAgeHours(ageMilliseconds)} hours old; required age is under 24 hours`,
      );
    }
  }

  return {
    ageMilliseconds: currentTimeMilliseconds - payloadObject.lastModified.getTime(),
    key: payloadObject.key,
    lastModified: payloadObject.lastModified,
  };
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
      `[database-backup-freshness] ok: newest complete database backup was written at ${result.lastModified.toISOString()} (${ageHours.toFixed(
        2,
      )} hours ago)`,
    );
  } finally {
    client.destroy();
  }
}

const commandPath = process.argv[1];
if (commandPath && import.meta.url === pathToFileURL(commandPath).href) {
  await main();
}
