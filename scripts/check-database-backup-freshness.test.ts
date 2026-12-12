import { describe, expect, it, vi } from "vitest";
import {
  checkDatabaseBackupFreshness,
  type ListDatabaseBackupObjectsPage,
} from "./check-database-backup-freshness.ts";

const now = new Date("2026-07-26T12:00:00.000Z");
const freshLastModified = new Date("2026-07-26T11:00:00.000Z");
const olderLastModified = new Date("2026-07-26T10:00:00.000Z");
const futureLastModified = new Date("2026-07-26T13:00:00.000Z");

const newestBackupKey = "Health-20260726-110000-10000000-0000-4000-8000-000000000001";
const olderBackupKey = "Health-20260726-100000-20000000-0000-4000-8000-000000000002";
const boundaryBackupKey = "Health-20260725-120000-30000000-0000-4000-8000-000000000003";
const justInsideBoundaryBackupKey = "Health-20260725-120001-40000000-0000-4000-8000-000000000004";
const oldestBackupKey = "Health-20260720-120000-50000000-0000-4000-8000-000000000005";
const invalidEmbeddedTimestampBackupKey =
  "Health-20260231-120000-60000000-0000-4000-8000-000000000006";
const futureEmbeddedTimestampBackupKey =
  "Health-20260727-110000-70000000-0000-4000-8000-000000000007";
const staleEmbeddedTimestampBackupKey =
  "Health-20260724-110000-80000000-0000-4000-8000-000000000008";

type BackupObject = { key?: string; lastModified?: Date; size?: number };

function page(
  objects: BackupObject[],
  pagination: { isTruncated?: boolean; nextContinuationToken?: string } = {},
): ListDatabaseBackupObjectsPage {
  return { objects, ...pagination };
}

function backupObject(key: string, lastModified: Date, size?: number) {
  return { key, lastModified, size };
}

function completeBackupPair(key: string, lastModified: Date = freshLastModified) {
  return [
    backupObject(key, lastModified, 1_024),
    backupObject(`${key}.metadata`, lastModified, 128),
  ];
}

function mockList(objects: BackupObject[]) {
  return vi.fn().mockResolvedValue(page(objects));
}

async function rejectsWith(objects: BackupObject[], message: string) {
  await expect(
    checkDatabaseBackupFreshness({ listObjectsPage: mockList(objects), now }),
  ).rejects.toThrow(message);
}

describe("checkDatabaseBackupFreshness", () => {
  it("fails when the backup bucket is empty", async () => {
    await rejectsWith([], "No database backups found in R2 bucket dofek-db-backups");
  });

  it("fails when a backup object is missing its last-modified timestamp", async () => {
    await rejectsWith(
      [{ key: newestBackupKey, size: 1_024 }],
      "Database backup object is missing LastModified",
    );
  });

  it("fails when a backup object has an invalid last-modified timestamp", async () => {
    await rejectsWith(
      [{ key: newestBackupKey, lastModified: new Date("invalid"), size: 1_024 }],
      "Database backup object is missing LastModified",
    );
  });

  it("fails when a backup object is missing its key", async () => {
    await rejectsWith(
      [{ lastModified: freshLastModified, size: 1_024 }],
      "Database backup object is missing its key",
    );
  });

  it("fails when the current time is invalid", async () => {
    await expect(
      checkDatabaseBackupFreshness({
        listObjectsPage: mockList(completeBackupPair(newestBackupKey)),
        now: new Date("invalid"),
      }),
    ).rejects.toThrow("Database backup freshness check requires a valid current time");
  });

  it("accepts a complete backup pair newer than 24 hours", async () => {
    const lastModified = new Date("2026-07-25T12:00:01.000Z");

    await expect(
      checkDatabaseBackupFreshness({
        listObjectsPage: mockList(completeBackupPair(justInsideBoundaryBackupKey, lastModified)),
        now,
      }),
    ).resolves.toEqual({
      ageMilliseconds: 86_399_000,
      key: justInsideBoundaryBackupKey,
      lastModified,
    });
  });

  it("fails at the 24-hour freshness boundary", async () => {
    await rejectsWith(
      completeBackupPair(boundaryBackupKey, new Date("2026-07-25T12:00:00.000Z")),
      "Newest database backup is stale: 24.00 hours old; required age is under 24 hours",
    );
  });

  it("selects the newest complete pair regardless of object listing order", async () => {
    await expect(
      checkDatabaseBackupFreshness({
        listObjectsPage: mockList([
          ...completeBackupPair(newestBackupKey),
          ...completeBackupPair(oldestBackupKey, new Date("2026-07-20T12:00:00.000Z")),
          ...completeBackupPair(justInsideBoundaryBackupKey, new Date("2026-07-25T12:00:01.000Z")),
        ]),
        now,
      }),
    ).resolves.toMatchObject({
      ageMilliseconds: 3_600_000,
      key: newestBackupKey,
      lastModified: freshLastModified,
    });
  });

  it("ignores an incomplete older backup when the newest pair is complete", async () => {
    await expect(
      checkDatabaseBackupFreshness({
        listObjectsPage: mockList([
          backupObject(olderBackupKey, olderLastModified, 1_024),
          ...completeBackupPair(newestBackupKey),
        ]),
        now,
      }),
    ).resolves.toMatchObject({ key: newestBackupKey });
  });

  it("follows continuation tokens and matches a pair across pages", async () => {
    const listObjectsPage = vi
      .fn()
      .mockResolvedValueOnce(
        page([backupObject(newestBackupKey, freshLastModified, 1_024)], {
          isTruncated: true,
          nextContinuationToken: "next-page",
        }),
      )
      .mockResolvedValueOnce(
        page([backupObject(`${newestBackupKey}.metadata`, freshLastModified, 128)], {
          isTruncated: true,
          nextContinuationToken: "last-page",
        }),
      )
      .mockResolvedValueOnce(page(completeBackupPair(olderBackupKey, olderLastModified)));

    await expect(checkDatabaseBackupFreshness({ listObjectsPage, now })).resolves.toMatchObject({
      key: newestBackupKey,
    });
    expect(listObjectsPage).toHaveBeenNthCalledWith(1, {
      bucket: "dofek-db-backups",
      continuationToken: undefined,
    });
    expect(listObjectsPage).toHaveBeenNthCalledWith(2, {
      bucket: "dofek-db-backups",
      continuationToken: "next-page",
    });
    expect(listObjectsPage).toHaveBeenNthCalledWith(3, {
      bucket: "dofek-db-backups",
      continuationToken: "last-page",
    });
  });

  it("fails when a truncated page omits its continuation token", async () => {
    await expect(
      checkDatabaseBackupFreshness({
        listObjectsPage: vi
          .fn()
          .mockResolvedValue(page(completeBackupPair(newestBackupKey), { isTruncated: true })),
        now,
      }),
    ).rejects.toThrow("R2 returned a truncated backup listing without a continuation token");
  });

  it("fails when only a fresh metadata object exists", async () => {
    await rejectsWith(
      [backupObject(`${newestBackupKey}.metadata`, freshLastModified, 128)],
      "Newest database backup is incomplete: missing payload object",
    );
  });

  it("fails when the newest payload has no matching metadata even if an older pair is fresh", async () => {
    await rejectsWith(
      [
        ...completeBackupPair(olderBackupKey, olderLastModified),
        backupObject(newestBackupKey, freshLastModified, 1_024),
      ],
      "Newest database backup is incomplete: missing metadata object",
    );
  });

  it("fails when no Databasus backup pair exists", async () => {
    await rejectsWith(
      [
        backupObject(
          "manual/health-pre-metric-stream-drop-20260726T110000Z.dump",
          freshLastModified,
          1_024,
        ),
      ],
      "No complete database backup pair found in R2 bucket dofek-db-backups",
    );
  });

  it("fails when the newest payload is empty", async () => {
    await rejectsWith(
      [
        backupObject(newestBackupKey, freshLastModified, 0),
        backupObject(`${newestBackupKey}.metadata`, freshLastModified, 128),
      ],
      "Newest database backup payload is empty or invalid",
    );
  });

  it("fails when the newest payload size is missing", async () => {
    await rejectsWith(
      [
        backupObject(newestBackupKey, freshLastModified),
        backupObject(`${newestBackupKey}.metadata`, freshLastModified, 128),
      ],
      "Newest database backup payload is empty or invalid",
    );
  });

  it("fails when the newest metadata is empty", async () => {
    await rejectsWith(
      [
        backupObject(newestBackupKey, freshLastModified, 1_024),
        backupObject(`${newestBackupKey}.metadata`, freshLastModified, 0),
      ],
      "Newest database backup metadata is empty or invalid",
    );
  });

  it("fails when the newest payload timestamp is in the future", async () => {
    await rejectsWith(
      completeBackupPair(newestBackupKey, futureLastModified),
      "Newest database backup payload has a future timestamp",
    );
  });

  it("fails when the newest metadata timestamp is in the future", async () => {
    await rejectsWith(
      [
        backupObject(newestBackupKey, freshLastModified, 1_024),
        backupObject(`${newestBackupKey}.metadata`, futureLastModified, 128),
      ],
      "Newest database backup metadata has a future timestamp",
    );
  });

  it("fails when the newest embedded snapshot timestamp is in the future", async () => {
    await rejectsWith(
      completeBackupPair(futureEmbeddedTimestampBackupKey),
      "Newest database backup has a future embedded timestamp",
    );
  });

  it("fails when the newest embedded snapshot timestamp is not a real date", async () => {
    await rejectsWith(
      completeBackupPair(invalidEmbeddedTimestampBackupKey),
      "Newest database backup has an invalid embedded timestamp",
    );
  });

  it("fails when the newest metadata is stale even if the payload is fresh", async () => {
    await rejectsWith(
      [
        backupObject(newestBackupKey, freshLastModified, 1_024),
        backupObject(`${newestBackupKey}.metadata`, new Date("2026-07-25T11:00:00.000Z"), 128),
      ],
      "Newest database backup metadata is stale: 25.00 hours old; required age is under 24 hours",
    );
  });

  it("fails when the newest embedded snapshot is stale even if its objects are fresh", async () => {
    await rejectsWith(
      completeBackupPair(staleEmbeddedTimestampBackupKey),
      "Newest database backup snapshot is stale: 49.00 hours old; required age is under 24 hours",
    );
  });
});
