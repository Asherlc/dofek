import { describe, expect, it, vi } from "vitest";
import {
  checkDatabaseBackupFreshness,
  type ListDatabaseBackupObjectsPage,
} from "./check-database-backup-freshness.ts";

const now = new Date("2026-07-26T12:00:00.000Z");
const fresh = "Health-20260726-110000-10000000-0000-4000-8000-000000001994";
const freshStartedAt = new Date("2026-07-26T11:00:00.000Z");
const older = "Health-20260725-120001-20000000-0000-4000-8000-000000001994";
const boundary = "Health-20260725-120000-30000000-0000-4000-8000-000000001994";
const malformed = "Health-20260231-120000-40000000-0000-4000-8000-000000001994";
const manualDump = "manual/health-pre-metric-stream-drop-20260726T115959Z.dump";

const validLastModified = new Date("2026-07-26T11:05:00.000Z");

function object(key: string, size = 1024): { key: string; lastModified: Date; size: number } {
  return { key, lastModified: validLastModified, size };
}

function completeSnapshot(base: string): Array<{ key: string; lastModified: Date; size: number }> {
  return [object(base), object(`${base}.metadata`, 174)];
}

function page(
  objects: Array<{ key?: string; lastModified?: Date; size?: number }>,
  pagination: {
    isTruncated?: boolean;
    nextContinuationToken?: string;
  } = {},
): ListDatabaseBackupObjectsPage {
  return {
    objects,
    ...pagination,
  };
}

describe("checkDatabaseBackupFreshness", () => {
  it("fails when the backup bucket is empty", async () => {
    const listObjectsPage = vi.fn().mockResolvedValue(page([]));

    await expect(checkDatabaseBackupFreshness({ listObjectsPage, now })).rejects.toThrow(
      "No database backups found in R2 bucket dofek-db-backups",
    );
  });

  it("fails when a backup object is missing its key", async () => {
    const listObjectsPage = vi.fn().mockResolvedValue(page([{ size: 1024 }]));

    await expect(checkDatabaseBackupFreshness({ listObjectsPage, now })).rejects.toThrow(
      "Database backup object is missing its key",
    );
  });

  it("accepts a complete snapshot newer than 24 hours", async () => {
    const listObjectsPage = vi.fn().mockResolvedValue(page(completeSnapshot(fresh)));

    await expect(checkDatabaseBackupFreshness({ listObjectsPage, now })).resolves.toEqual({
      ageMilliseconds: 3_600_000,
      key: fresh,
      startedAt: freshStartedAt,
    });
  });

  it("samples the default now after an awaited listing page advances the clock", async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date(freshStartedAt.getTime() - 60 * 60 * 1_000));
      const listObjectsPage = vi.fn().mockImplementation(async () => {
        vi.setSystemTime(new Date(now.getTime() + 2 * 60 * 60 * 1_000));
        return page(completeSnapshot(fresh));
      });

      await expect(checkDatabaseBackupFreshness({ listObjectsPage })).resolves.toEqual({
        ageMilliseconds: 3 * 60 * 60 * 1_000,
        key: fresh,
        startedAt: freshStartedAt,
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it("samples the default now after all listing pages return", async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date("2026-07-26T10:00:00.000Z"));
      const listObjectsPage = vi
        .fn()
        .mockImplementationOnce(async () =>
          page([object(fresh)], {
            isTruncated: true,
            nextContinuationToken: "next-page",
          }),
        )
        .mockImplementationOnce(async () => {
          vi.setSystemTime(new Date("2026-07-26T14:00:00.000Z"));
          return page([object(`${fresh}.metadata`, 174)]);
        });

      await expect(checkDatabaseBackupFreshness({ listObjectsPage })).resolves.toEqual({
        ageMilliseconds: 3 * 60 * 60 * 1_000,
        key: fresh,
        startedAt: freshStartedAt,
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it("fails when an injected now is invalid", async () => {
    const listObjectsPage = vi.fn().mockResolvedValue(page(completeSnapshot(fresh)));

    await expect(
      checkDatabaseBackupFreshness({ listObjectsPage, now: new Date("not-a-date") }),
    ).rejects.toThrow("Database backup check current time is invalid");
  });

  it("selects the newest snapshot regardless of object listing order", async () => {
    const listObjectsPage = vi
      .fn()
      .mockResolvedValue(page([...completeSnapshot(older), ...completeSnapshot(fresh)]));

    await expect(checkDatabaseBackupFreshness({ listObjectsPage, now })).resolves.toMatchObject({
      key: fresh,
      startedAt: freshStartedAt,
    });
  });

  it("fails at the 24-hour freshness boundary", async () => {
    const listObjectsPage = vi.fn().mockResolvedValue(page(completeSnapshot(boundary)));

    await expect(checkDatabaseBackupFreshness({ listObjectsPage, now })).rejects.toThrow(
      "Newest database backup snapshot is stale: 24.00 hours old; required age is under 24 hours",
    );
  });

  it("fails closed when the newest snapshot lacks its metadata companion", async () => {
    const listObjectsPage = vi
      .fn()
      .mockResolvedValue(page([...completeSnapshot(older), object(fresh)]));

    await expect(checkDatabaseBackupFreshness({ listObjectsPage, now })).rejects.toThrow(
      "Newest database backup snapshot is incomplete",
    );
  });

  it("fails when the metadata companion is empty", async () => {
    const listObjectsPage = vi
      .fn()
      .mockResolvedValue(page([object(fresh), object(`${fresh}.metadata`, 0)]));

    await expect(checkDatabaseBackupFreshness({ listObjectsPage, now })).rejects.toThrow(
      "Newest database backup snapshot is incomplete",
    );
  });

  it("fails when the payload object is empty", async () => {
    const listObjectsPage = vi
      .fn()
      .mockResolvedValue(page([object(fresh, 0), object(`${fresh}.metadata`, 174)]));

    await expect(checkDatabaseBackupFreshness({ listObjectsPage, now })).rejects.toThrow(
      "Newest database backup snapshot is incomplete",
    );
  });

  it("fails when the payload size is not a positive integer", async () => {
    const listObjectsPage = vi
      .fn()
      .mockResolvedValue(page([object(fresh, 1.5), object(`${fresh}.metadata`, 174)]));

    await expect(checkDatabaseBackupFreshness({ listObjectsPage, now })).rejects.toThrow(
      "Newest database backup snapshot is incomplete",
    );
  });

  it("fails when a tied newest snapshot is incomplete even if lexicographically smaller", async () => {
    const tiedComplete = "Health-20260726-110000-90000000-0000-4000-8000-000000001994";
    const listObjectsPage = vi
      .fn()
      .mockResolvedValue(page([...completeSnapshot(tiedComplete), object(fresh)]));

    await expect(checkDatabaseBackupFreshness({ listObjectsPage, now })).rejects.toThrow(
      "Newest database backup snapshot is incomplete",
    );
  });

  it("fails when the payload object is missing its size", async () => {
    const listObjectsPage = vi
      .fn()
      .mockResolvedValue(
        page([{ key: fresh, lastModified: validLastModified }, object(`${fresh}.metadata`, 174)]),
      );

    await expect(checkDatabaseBackupFreshness({ listObjectsPage, now })).rejects.toThrow(
      "Newest database backup snapshot is incomplete",
    );
  });

  it("fails when the newest payload LastModified is at least 24 hours old", async () => {
    const backdatedPayload = new Date("2026-07-25T12:00:00.000Z");
    const listObjectsPage = vi
      .fn()
      .mockResolvedValue(
        page([
          { key: fresh, lastModified: backdatedPayload, size: 1024 },
          object(`${fresh}.metadata`, 174),
        ]),
      );

    await expect(checkDatabaseBackupFreshness({ listObjectsPage, now })).rejects.toThrow(
      "Newest database backup snapshot is stale: payload LastModified",
    );
  });

  it("fails when the newest metadata LastModified is at least 24 hours old", async () => {
    const staleMetadata = new Date("2026-07-25T12:00:00.000Z");
    const listObjectsPage = vi
      .fn()
      .mockResolvedValue(
        page([object(fresh), { key: `${fresh}.metadata`, lastModified: staleMetadata, size: 174 }]),
      );

    await expect(checkDatabaseBackupFreshness({ listObjectsPage, now })).rejects.toThrow(
      "Newest database backup snapshot is stale: metadata LastModified",
    );
  });

  it("does not count chunk companions as a complete payload", async () => {
    const chunked = "Health-20260726-110000-50000000-0000-4000-8000-000000001994";
    const listObjectsPage = vi
      .fn()
      .mockResolvedValue(
        page([
          object(`${chunked}.parts`),
          object(`${chunked}.part000001`),
          object(`${chunked}.metadata`, 174),
        ]),
      );

    await expect(checkDatabaseBackupFreshness({ listObjectsPage, now })).rejects.toThrow(
      "Newest database backup snapshot is incomplete",
    );
  });

  it("never accepts metadata, manual dumps, or stray files as payload", async () => {
    const listObjectsPage = vi
      .fn()
      .mockResolvedValue(
        page([
          ...completeSnapshot(older),
          object(manualDump),
          object("stray-notes.txt"),
          object(`${boundary}.metadata`, 174),
        ]),
      );

    await expect(checkDatabaseBackupFreshness({ listObjectsPage, now })).resolves.toMatchObject({
      key: older,
    });
  });

  it("fails on a malformed snapshot timestamp", async () => {
    const listObjectsPage = vi.fn().mockResolvedValue(page(completeSnapshot(malformed)));

    await expect(checkDatabaseBackupFreshness({ listObjectsPage, now })).rejects.toThrow(
      "Database backup object has an invalid embedded snapshot timestamp",
    );
  });

  it("fails on a future snapshot timestamp", async () => {
    const future = "Health-20260726-130000-60000000-0000-4000-8000-000000001994";
    const listObjectsPage = vi.fn().mockResolvedValue(page(completeSnapshot(future)));

    await expect(checkDatabaseBackupFreshness({ listObjectsPage, now })).rejects.toThrow(
      "Database backup object has a future snapshot timestamp",
    );
  });

  it("fails when a managed object is missing its LastModified timestamp", async () => {
    const listObjectsPage = vi
      .fn()
      .mockResolvedValue(page([{ key: fresh, size: 1024 }, object(`${fresh}.metadata`, 174)]));

    await expect(checkDatabaseBackupFreshness({ listObjectsPage, now })).rejects.toThrow(
      "Database backup object is missing a valid LastModified timestamp",
    );
  });

  it("fails when a managed object's LastModified timestamp is malformed", async () => {
    const listObjectsPage = vi
      .fn()
      .mockResolvedValue(
        page([
          { key: fresh, lastModified: new Date("not-a-date"), size: 1024 },
          object(`${fresh}.metadata`, 174),
        ]),
      );

    await expect(checkDatabaseBackupFreshness({ listObjectsPage, now })).rejects.toThrow(
      "Database backup object is missing a valid LastModified timestamp",
    );
  });

  it("fails on a future LastModified timestamp", async () => {
    const listObjectsPage = vi
      .fn()
      .mockResolvedValue(
        page([
          { key: fresh, lastModified: new Date("2026-07-26T13:00:00.000Z"), size: 1024 },
          object(`${fresh}.metadata`, 174),
        ]),
      );

    await expect(checkDatabaseBackupFreshness({ listObjectsPage, now })).rejects.toThrow(
      "Database backup object has a future LastModified timestamp",
    );
  });

  it("fails on a future metadata LastModified timestamp", async () => {
    const listObjectsPage = vi.fn().mockResolvedValue(
      page([
        object(fresh),
        {
          key: `${fresh}.metadata`,
          lastModified: new Date("2026-07-26T13:00:00.000Z"),
          size: 174,
        },
      ]),
    );

    await expect(checkDatabaseBackupFreshness({ listObjectsPage, now })).rejects.toThrow(
      "Database backup object has a future LastModified timestamp",
    );
  });

  it("pairs payload and metadata across listing pages", async () => {
    const listObjectsPage = vi
      .fn()
      .mockResolvedValueOnce(
        page([object(fresh)], { isTruncated: true, nextContinuationToken: "next-page" }),
      )
      .mockResolvedValueOnce(page([object(`${fresh}.metadata`, 174)]));

    await expect(checkDatabaseBackupFreshness({ listObjectsPage, now })).resolves.toMatchObject({
      key: fresh,
    });
    expect(listObjectsPage).toHaveBeenNthCalledWith(1, {
      bucket: "dofek-db-backups",
      continuationToken: undefined,
    });
    expect(listObjectsPage).toHaveBeenNthCalledWith(2, {
      bucket: "dofek-db-backups",
      continuationToken: "next-page",
    });
  });

  it("fails when a truncated page omits its continuation token", async () => {
    const listObjectsPage = vi.fn().mockResolvedValue(page([object(fresh)], { isTruncated: true }));

    await expect(checkDatabaseBackupFreshness({ listObjectsPage, now })).rejects.toThrow(
      "R2 returned a truncated backup listing without a continuation token",
    );
  });
});
