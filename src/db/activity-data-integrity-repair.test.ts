import { mkdir, mkdtemp, readdir, readFile, rmdir, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import type { SQL } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  type ClickHouseGroupRow,
  clickHouseGroupRowSchema,
} from "./activity-data-integrity-clickhouse.ts";
import { runActivityIntegrityDbtBuild } from "./activity-data-integrity-dbt.ts";
import {
  type ActivityIntegrityDatabase,
  type ActivityIntegrityRepairOptions,
  repairActivityDataIntegrity as repairActivityDataIntegrityActual,
  retireActivityDataIntegrityArtifact,
  rollbackActivityDataIntegrity as rollbackActivityDataIntegrityActual,
} from "./activity-data-integrity-repair.ts";

vi.mock("./activity-data-integrity-dbt.ts", () => ({ runActivityIntegrityDbtBuild: vi.fn() }));
function fixtureRebuild(client: Parameters<typeof repairActivityDataIntegrityActual>[1]) {
  const owner = { client, assertActive: vi.fn(async () => undefined), runSynchronousDbt: vi.fn() };
  return (input: Parameters<typeof runActivityIntegrityDbtBuild>[0]) =>
    runActivityIntegrityDbtBuild(input, client, owner);
}
function repairActivityDataIntegrity(
  db: ActivityIntegrityDatabase,
  client: Parameters<typeof repairActivityDataIntegrityActual>[1],
  options: ActivityIntegrityRepairOptions,
  dependencies: Partial<Parameters<typeof repairActivityDataIntegrityActual>[3]> = {},
) {
  return repairActivityDataIntegrityActual(db, client, options, {
    ...dependencies,
    rebuildReadModels: dependencies.rebuildReadModels ?? fixtureRebuild(client),
  });
}
function rollbackActivityDataIntegrity(
  db: ActivityIntegrityDatabase,
  client: Parameters<typeof rollbackActivityDataIntegrityActual>[1],
  path: string,
  dependencies: Partial<Parameters<typeof rollbackActivityDataIntegrityActual>[3]> = {},
) {
  return rollbackActivityDataIntegrityActual(db, client, path, {
    ...dependencies,
    rebuildReadModels: dependencies.rebuildReadModels ?? fixtureRebuild(client),
  });
}

const dialect = new PgDialect();
const userId = "00000000-0000-4000-8000-000000000001";
const activityId = "2a7c6fa3-32f1-4ae5-9c99-b981c31e289b";
const pelotonId = "00000000-0000-4000-8000-000000000109";
const runId = "00000000-0000-4000-8000-000000000777";
const now = new Date("2026-09-02T19:00:00.000Z");
const deadline = new Date("2026-09-03T19:00:00.000Z");
const window = {
  startAt: new Date("2026-09-01T00:00:00.000Z"),
  endAt: new Date("2026-09-02T00:00:00.000Z"),
};

const postgresCandidate = {
  id: activityId,
  provider_id: "peloton",
  external_id: "workout-1",
  user_id: userId,
  started_at: "2026-09-01T14:55:54.000Z",
  ended_at: "2026-09-01T15:25:54.000Z",
  timezone: "Etc/GMT+4",
  start_utc_offset_minutes: -300,
  end_utc_offset_minutes: -300,
  local_time_source: "provider_timezone",
  rejected_provider_timezone: null,
  rejected_provider_start_utc_offset_minutes: null,
  rejected_provider_end_utc_offset_minutes: null,
};

const priorSourceRow = {
  activity_id: activityId,
  provider_id: "peloton",
  canonical_type: "cycling",
  user_id: userId,
  external_id: "workout-1",
  started_at: new Date("2026-09-01T14:55:54.000Z"),
  ended_at: new Date("2026-09-01T15:25:54.000Z"),
  timezone: "Etc/GMT+4",
  start_utc_offset_minutes: -300,
  end_utc_offset_minutes: -300,
  local_time_source: "provider_timezone",
  rejected_provider_timezone: null,
  rejected_provider_start_utc_offset_minutes: null,
  rejected_provider_end_utc_offset_minutes: null,
  refresh_version: "9007199254740993",
  is_deleted: 0,
  refreshed_at: "2026-09-02 18:00:00.000000000",
};

const repairedSourceRow = {
  ...priorSourceRow,
  started_at: new Date("2026-09-01T14:55:54.000Z"),
  ended_at: new Date("2026-09-01T15:25:54.000Z"),
  timezone: "America/Los_Angeles",
  start_utc_offset_minutes: -420,
  end_utc_offset_minutes: -420,
  local_time_source: "home_zone_fallback",
  rejected_provider_timezone: "Etc/GMT+4",
  rejected_provider_start_utc_offset_minutes: -300,
  rejected_provider_end_utc_offset_minutes: -300,
  refresh_version: "9007199254740995",
  refreshed_at: "2026-09-02 19:01:00.000000000",
};

const incompatibleMemberSourceRow = {
  ...priorSourceRow,
  activity_id: pelotonId,
  provider_id: "wahoo",
  external_id: "wahoo-workout",
  canonical_type: "running",
};

const priorMatchRows = [
  {
    activity_id: activityId,
    duplicate_activity_id: pelotonId,
    overlap_ratio: 0.95,
    refresh_version: "9007199254740994",
    is_deleted: 0,
    refreshed_at: "2026-09-02 18:00:00.000000000",
  },
];

const priorDedupedRows = [
  {
    activity_id: activityId,
    user_id: userId,
    provider_id: "peloton",
    canonical_type: "cycling",
    member_activity_ids: [activityId, pelotonId],
    origin_evidence: [],
    refresh_version: "9007199254740994",
    is_deleted: 0,
    refreshed_at: "2026-09-02 18:00:00.000000000",
  },
];

const priorMemberRows = [
  {
    activity_id: activityId,
    user_id: userId,
    member_activity_id: activityId,
    refresh_version: "9007199254740994",
    is_deleted: 0,
    refreshed_at: "2026-09-02 18:00:00.000000000",
  },
  {
    activity_id: activityId,
    user_id: userId,
    member_activity_id: pelotonId,
    refresh_version: "9007199254740994",
    is_deleted: 0,
    refreshed_at: "2026-09-02 18:00:00.000000000",
  },
];

const priorSensorSummaryRows = [
  {
    activity_id: activityId,
    user_id: userId,
    refresh_version: "9007199254740994",
    is_deleted: 0,
    refreshed_at: "2026-09-02 18:00:00.000000000",
  },
];

const priorSensorSampleRows = priorSensorSummaryRows.map((row) => ({
  ...row,
  channel: "power",
  recorded_at: "2026-09-01 15:00:00.000000",
}));
const priorSummaryRows = priorSensorSummaryRows.map((row) => ({ ...row }));
const refreshedDedupedRows = [
  {
    ...priorDedupedRows[0],
    member_activity_ids: [activityId],
    refresh_version: "9007199254740996",
  },
  {
    ...priorDedupedRows[0],
    activity_id: pelotonId,
    provider_id: "wahoo",
    member_activity_ids: [pelotonId],
    refresh_version: "9007199254740996",
  },
];
const refreshedMemberRows = [
  {
    ...priorMemberRows[0],
    refresh_version: "9007199254740996",
  },
  {
    ...priorMemberRows[1],
    activity_id: pelotonId,
    refresh_version: "9007199254740996",
  },
];
const refreshedSensorSummaryRows = priorSensorSummaryRows.map((row) => ({
  ...row,
  refresh_version: "9007199254740996",
}));
const refreshedSummaryRows = priorSummaryRows.map((row) => ({
  ...row,
  refresh_version: "9007199254740996",
}));

const priorGroupRows = [
  {
    activity_id: activityId,
    group_id: activityId,
    refresh_version: "9007199254740994",
    is_deleted: 0,
    refreshed_at: "2026-09-02 18:00:00.000000000",
  },
  {
    activity_id: pelotonId,
    group_id: activityId,
    refresh_version: "9007199254740994",
    is_deleted: 0,
    refreshed_at: "2026-09-02 18:00:00.000000000",
  },
];

const repairedGroupRows = priorGroupRows.map((row) => ({
  ...row,
  group_id: row.activity_id,
  refresh_version: "9007199254740996",
  refreshed_at: "2026-09-02 19:01:00.000000000",
}));

const temporaryDirectories: string[] = [];

afterEach(async () => {
  vi.mocked(runActivityIntegrityDbtBuild).mockReset();
  repairJournalState.record = null;
  await Promise.all(
    temporaryDirectories.splice(0).map(async (directory) => {
      const { rm } = await import("node:fs/promises");
      await rm(directory, { recursive: true, force: true });
    }),
  );
});

async function artifactDirectory(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), "activity-integrity-unit-"));
  temporaryDirectories.push(directory);
  return directory;
}

function queryRows<T extends object>(rows: T[]) {
  return Promise.resolve({ json: async () => rows });
}

interface LeaseState {
  held: boolean;
}

interface RepairJournalRecord {
  run_id: string;
  user_id: string;
  artifact_path: string;
  artifact_checksum: string;
  acceptance_owner: string;
  acceptance_deadline: string;
  phase: string;
  accepted_by: string | null;
  retirement_disposition: string | null;
  retired_at: string | null;
  retirement_receipt_path: string | null;
  retirement_receipt_checksum: string | null;
  created_at: string;
  updated_at: string;
}

const repairJournalState: { record: RepairJournalRecord | null } = { record: null };

function repairJournalQuery(query: SQL): object[] | undefined {
  const rendered = dialect.sqlToQuery(query);
  const normalizedSql = rendered.sql.toLowerCase();
  if (!normalizedSql.includes("fitness.activity_integrity_repair_journal")) return undefined;
  if (normalizedSql.startsWith("select") && normalizedSql.includes("phase in")) {
    const record = repairJournalState.record;
    return record &&
      ["postgres_committed", "rebuild_failed", "executed", "rollback_committed"].includes(
        record.phase,
      )
      ? [record]
      : [];
  }
  if (normalizedSql.startsWith("select")) {
    return repairJournalState.record ? [repairJournalState.record] : [];
  }
  if (normalizedSql.startsWith("insert")) {
    const artifactPath = rendered.params.find(
      (value): value is string => typeof value === "string" && value.endsWith(".audit.json"),
    );
    const artifactChecksum = rendered.params.find(
      (value): value is string => typeof value === "string" && /^[a-f0-9]{64}$/.test(value),
    );
    if (!artifactPath || !artifactChecksum)
      throw new Error("journal insert omitted artifact identity");
    repairJournalState.record = {
      run_id: runId,
      user_id: userId,
      artifact_path: artifactPath,
      artifact_checksum: artifactChecksum,
      acceptance_owner: "data-on-call@example.com",
      acceptance_deadline: deadline.toISOString(),
      phase: "postgres_committed",
      accepted_by: null,
      retirement_disposition: null,
      retired_at: null,
      retirement_receipt_path: null,
      retirement_receipt_checksum: null,
      created_at: now.toISOString(),
      updated_at: now.toISOString(),
    };
    return [{ run_id: runId }];
  }
  if (normalizedSql.startsWith("update")) {
    const phase = normalizedSql.includes("phase = 'retired'")
      ? "retired"
      : rendered.params.find(
          (value): value is string =>
            typeof value === "string" &&
            ["rebuild_failed", "executed", "rollback_committed", "rolled_back", "retired"].includes(
              value,
            ),
        );
    if (!repairJournalState.record || !phase) return [];
    repairJournalState.record.phase = phase;
    if (phase === "retired") {
      const acceptedBy = rendered.params.find(
        (value): value is string => value === "data-on-call@example.com",
      );
      const disposition = rendered.params.find(
        (value): value is string => value === "accepted" || value === "superseded",
      );
      const retiredAt = rendered.params.find((value): value is Date => value instanceof Date);
      const receiptPath = rendered.params.find(
        (value): value is string => typeof value === "string" && value.endsWith(".retired.json"),
      );
      const receiptChecksum = rendered.params.find(
        (value): value is string => typeof value === "string" && /^[a-f0-9]{64}$/.test(value),
      );
      if (!acceptedBy || !disposition || !retiredAt || !receiptPath || !receiptChecksum) {
        throw new Error("journal retirement omitted durable decision fields");
      }
      repairJournalState.record.accepted_by = acceptedBy;
      repairJournalState.record.retirement_disposition = disposition;
      repairJournalState.record.retired_at = retiredAt.toISOString();
      repairJournalState.record.retirement_receipt_path = receiptPath;
      repairJournalState.record.retirement_receipt_checksum = receiptChecksum;
    }
    repairJournalState.record.updated_at = now.toISOString();
    return [{ run_id: repairJournalState.record.run_id }];
  }
  throw new Error(`Unexpected repair journal query: ${rendered.sql}`);
}

function createDatabase(
  execute: (query: SQL) => unknown,
  leaseState: LeaseState = { held: false },
): ActivityIntegrityDatabase {
  const typedExecute = (query: SQL): Promise<unknown> => {
    const journalRows = repairJournalQuery(query);
    return Promise.resolve(journalRows ?? execute(query));
  };
  const database: ActivityIntegrityDatabase = {
    $client: {
      connect: async () => ({
        off: vi.fn(),
        on: vi.fn(),
        query: vi.fn(async (query: string) => {
          if (query.includes("pg_try_advisory_lock")) {
            const acquired = !leaseState.held;
            if (acquired) leaseState.held = true;
            return { rows: [{ acquired }] };
          }
          if (query.includes("pg_advisory_unlock")) {
            leaseState.held = false;
            return { rows: [{ pg_advisory_unlock: true }] };
          }
          throw new Error(`Unexpected lease query: ${query}`);
        }),
        release: vi.fn(),
      }),
    },
    execute: typedExecute,
    transaction: async <T>(
      operation: (transaction: { execute: typeof typedExecute }) => Promise<T>,
    ) => operation({ execute: typedExecute }),
  };
  return database;
}

function createClickHouse(
  sources: object[][],
  groups: object[][],
  _inserted: Array<{ table: string; values: readonly object[] }> = [],
  rows: {
    mirror?: object[][];
    matches?: object[][];
    deduped?: object[][];
    members?: object[][];
    sensorSamples?: object[][];
    sensors?: object[][];
    summaries?: object[][];
  } = {},
) {
  let snapshotRows: { groups: object[]; matches: object[] } | undefined;
  const currentSnapshotRows = () => {
    if (!snapshotRows) {
      snapshotRows = {
        groups: groups.shift() ?? [],
        matches: rows.matches?.shift() ?? [],
      };
    }
    return snapshotRows;
  };
  const defaultDedupedRows = () => {
    const groupsById = new Map<string, ClickHouseGroupRow[]>();
    for (const group of clickHouseGroupRowSchema.array().parse(currentSnapshotRows().groups)) {
      if (group.group_id == null || group.is_deleted !== 0) continue;
      const members = groupsById.get(group.group_id) ?? [];
      members.push(group);
      groupsById.set(group.group_id, members);
    }
    return [...groupsById.entries()].map(([groupId, members]) => ({
      activity_id: groupId,
      user_id: userId,
      provider_id: "peloton",
      canonical_type: "cycling",
      member_activity_ids: members.map((member) => member.activity_id),
      origin_evidence: [],
      refresh_version: members[0]?.refresh_version ?? "0",
      is_deleted: 0,
    }));
  };
  const defaultMemberRows = () =>
    defaultDedupedRows().flatMap((deduped) =>
      deduped.member_activity_ids.map((memberActivityId) => ({
        activity_id: deduped.activity_id,
        user_id: userId,
        member_activity_id: memberActivityId,
        refresh_version: deduped.refresh_version,
        is_deleted: 0,
      })),
    );
  return {
    query: vi.fn(async ({ query }: { query: string }) => {
      if (query.includes("postgres_fitness.activity")) return queryRows(rows.mirror?.shift() ?? []);
      if (query.includes("activity_duplicate_matches"))
        return queryRows(currentSnapshotRows().matches);
      if (query.includes("activity_duplicate_groups"))
        return queryRows(currentSnapshotRows().groups);
      if (query.includes("deduped_activity_members"))
        return queryRows(rows.members ? (rows.members.shift() ?? []) : defaultMemberRows());
      if (query.includes("deduped_activities"))
        return queryRows(rows.deduped ? (rows.deduped.shift() ?? []) : defaultDedupedRows());
      if (query.includes("activity_sensor_sample"))
        return queryRows(rows.sensorSamples?.shift() ?? []);
      if (query.includes("activity_sensor_summary_rows"))
        return queryRows(rows.sensors?.shift() ?? []);
      if (query.includes("activity_summary_rows")) {
        const summaries = rows.summaries?.shift() ?? [];
        snapshotRows = undefined;
        return queryRows(summaries);
      }
      if (query.includes("activity_source_records")) return queryRows(sources.shift() ?? []);
      throw new Error(`Unexpected ClickHouse query: ${query}`);
    }),
    command: vi.fn(async () => undefined),
    insert: vi.fn(async () => undefined),
  };
}

function repairDependencies(directory: string, rebuildReadModels = vi.fn(async () => undefined)) {
  return {
    artifactDirectory: directory,
    generateRunId: () => runId,
    now: () => now,
    rebuildReadModels,
    loadHomeTimezone: vi.fn(async () => "America/Los_Angeles"),
  };
}

describe("repairActivityDataIntegrity", () => {
  it.each([false, true])(
    "uses the production default dbt runner for repair (failure=%s)",
    async (fails) => {
      const directory = await artifactDirectory();
      const clickhouse = createClickHouse(
        [[priorSourceRow], [repairedSourceRow]],
        [priorGroupRows, repairedGroupRows],
        [],
        { mirror: [[repairedSourceRow]] },
      );
      const failure = new Error("default repair dbt failed");
      if (fails) vi.mocked(runActivityIntegrityDbtBuild).mockRejectedValueOnce(failure);
      const result = repairActivityDataIntegrity(
        createDatabase(vi.fn().mockResolvedValue([postgresCandidate])),
        clickhouse,
        {
          execute: true,
          userId,
          batchSize: 10,
          maxBatches: 1,
          acceptanceOwner: "data-on-call@example.com",
          acceptanceDeadline: deadline,
          ...window,
        },
        { ...repairDependencies(directory), rebuildReadModels: undefined },
      );
      if (fails) await expect(result).rejects.toBe(failure);
      else await expect(result).resolves.toMatchObject({ updated: 1 });
      expect(runActivityIntegrityDbtBuild).toHaveBeenCalledExactlyOnceWith(
        {
          userId,
          activityIds: [activityId, pelotonId],
          eventTimeStart: new Date("2026-09-01"),
          eventTimeEnd: new Date("2026-09-03"),
        },
        clickhouse,
        expect.objectContaining({ client: clickhouse }),
      );
      expect(repairJournalState.record?.phase).toBe(fails ? "rebuild_failed" : "executed");
      expect(
        JSON.parse(await readFile(repairJournalState.record?.artifact_path ?? "", "utf8")),
      ).toMatchObject({ phase: fails ? "rebuild_failed" : "executed" });
    },
  );

  it("rebuilds the expanded historical graph through the UTC day after CDC becomes ready", async () => {
    const directory = await artifactDirectory();
    const olderMember = {
      ...incompatibleMemberSourceRow,
      canonical_type: "cycling",
      started_at: new Date("2026-08-29T23:30:00.000Z"),
    };
    const clickhouse = createClickHouse(
      [
        [priorSourceRow, olderMember],
        [repairedSourceRow, { ...olderMember, refresh_version: "9007199254740996" }],
      ],
      [priorGroupRows, repairedGroupRows],
      [],
      {
        mirror: [[priorSourceRow], [repairedSourceRow]],
        deduped: [priorDedupedRows, refreshedDedupedRows],
        members: [priorMemberRows, refreshedMemberRows],
      },
    );
    let currentTime = new Date("2026-09-02T23:59:59.000Z");
    const dependencies = {
      ...repairDependencies(directory),
      now: () => currentTime,
      sleep: async () => {
        currentTime = new Date("2026-09-03T00:00:01.000Z");
      },
    };
    await repairActivityDataIntegrity(
      createDatabase(vi.fn().mockResolvedValue([postgresCandidate])),
      clickhouse,
      {
        execute: true,
        userId,
        batchSize: 10,
        maxBatches: 1,
        acceptanceOwner: "data-on-call@example.com",
        acceptanceDeadline: deadline,
        ...window,
      },
      dependencies,
    );
    expect(dependencies.rebuildReadModels).toHaveBeenCalledWith({
      userId,
      activityIds: [activityId, pelotonId],
      eventTimeStart: new Date("2026-08-29T00:00:00.000Z"),
      eventTimeEnd: new Date("2026-09-04T00:00:00.000Z"),
    });
  });

  it("hard-fails when neither GPS nor a configured home zone can validate context", async () => {
    const directory = await artifactDirectory();
    const dependencies = {
      ...repairDependencies(directory),
      loadHomeTimezone: vi.fn(async () => null),
    };

    await expect(
      repairActivityDataIntegrity(
        createDatabase(vi.fn().mockResolvedValueOnce([postgresCandidate])),
        createClickHouse([[priorSourceRow]], [[]]),
        { execute: false, userId, batchSize: 10, maxBatches: 1, ...window },
        dependencies,
      ),
    ).rejects.toThrow(
      "activity local-time plausibility requires GPS coordinates or a home timezone",
    );
  });

  it.each([
    {
      zone: "America/Los_Angeles",
      original: "2026-09-01T23:30:00.000Z",
      corrected: "2026-09-02T06:30:00.000Z",
      offset: -420,
      start: "2026-09-01T00:00:00.000Z",
    },
    {
      zone: "Asia/Tokyo",
      original: "2026-09-01T00:30:00.000Z",
      corrected: "2026-08-31T15:30:00.000Z",
      offset: 540,
      start: "2026-08-31T00:00:00.000Z",
    },
  ])(
    "covers original and corrected UTC days for $zone",
    async ({ zone, original, corrected, offset, start }) => {
      const directory = await artifactDirectory();
      const candidate = {
        ...postgresCandidate,
        provider_id: "strong-csv",
        timezone: null,
        start_utc_offset_minutes: null,
        end_utc_offset_minutes: null,
        local_time_source: "unknown",
        started_at: original,
        ended_at: null,
      };
      const source = {
        ...priorSourceRow,
        provider_id: "strong-csv",
        started_at: new Date(original),
        ended_at: null,
        timezone: null,
        start_utc_offset_minutes: null,
        end_utc_offset_minutes: null,
        local_time_source: "unknown",
      };
      const mirror = {
        ...source,
        started_at: new Date(corrected),
        timezone: zone,
        start_utc_offset_minutes: offset,
        end_utc_offset_minutes: null,
        local_time_source: "home_zone_fallback",
      };
      const rebuildReadModels = vi.fn(async () => {
        throw new Error("stop after capturing build bounds");
      });
      await expect(
        repairActivityDataIntegrity(
          createDatabase(vi.fn().mockResolvedValue([candidate])),
          createClickHouse([[source]], [[]], [], { mirror: [[mirror]] }),
          {
            execute: true,
            userId,
            batchSize: 10,
            maxBatches: 1,
            acceptanceOwner: "data-on-call@example.com",
            acceptanceDeadline: deadline,
            ...window,
          },
          {
            ...repairDependencies(directory, rebuildReadModels),
            loadHomeTimezone: async () => zone,
          },
        ),
      ).rejects.toThrow("stop after capturing build bounds");
      expect(rebuildReadModels).toHaveBeenCalledWith({
        userId,
        activityIds: [activityId],
        eventTimeStart: new Date(start),
        eventTimeEnd: new Date("2026-09-03T00:00:00.000Z"),
      });
    },
  );

  it("repairs a winter Strong wall clock with the zone's standard-time offset", async () => {
    const directory = await artifactDirectory();
    const strongCandidate = {
      ...postgresCandidate,
      provider_id: "strong-csv",
      external_id: "strong:winter",
      started_at: "2026-01-15T07:55:54.000Z",
      ended_at: "2026-01-15T08:25:54.000Z",
      timezone: null,
      start_utc_offset_minutes: null,
      end_utc_offset_minutes: null,
      local_time_source: "unknown",
    };
    const result = await repairActivityDataIntegrity(
      createDatabase(vi.fn().mockResolvedValueOnce([strongCandidate])),
      createClickHouse([[priorSourceRow]], [[]]),
      { execute: false, userId, batchSize: 10, maxBatches: 1, ...window },
      repairDependencies(directory),
    );

    const artifact = JSON.parse(await readFile(result.artifactPath, "utf8"));
    expect(artifact.postgresActivities[0]).toMatchObject({
      startedAt: "2026-01-15T07:55:54.000Z",
      repairedStartedAt: "2026-01-15T15:55:54.000Z",
      repairedEndedAt: "2026-01-15T16:25:54.000Z",
      repaired: {
        timezone: "America/Los_Angeles",
        startUtcOffsetMinutes: -480,
        endUtcOffsetMinutes: -480,
        localTimeSource: "home_zone_fallback",
      },
    });
  });

  it("writes repaired Strong timestamps and their exact prior CAS values in repair order", async () => {
    const directory = await artifactDirectory();
    const strongCandidate = {
      ...postgresCandidate,
      provider_id: "strong-csv",
      external_id: "strong:winter-execute",
      started_at: "2026-01-15T07:55:54.000Z",
      ended_at: "2026-01-15T08:25:54.000Z",
      timezone: null,
      start_utc_offset_minutes: null,
      end_utc_offset_minutes: null,
      local_time_source: "unknown",
    };
    const strongPriorSource = {
      ...priorSourceRow,
      provider_id: "strong-csv",
      external_id: strongCandidate.external_id,
      started_at: new Date(strongCandidate.started_at),
      ended_at: new Date(strongCandidate.ended_at),
      timezone: null,
      start_utc_offset_minutes: null,
      end_utc_offset_minutes: null,
      local_time_source: "unknown",
    };
    const strongRepairedSource = {
      ...strongPriorSource,
      started_at: new Date("2026-01-15T15:55:54.000Z"),
      ended_at: new Date("2026-01-15T16:25:54.000Z"),
      timezone: "America/Los_Angeles",
      start_utc_offset_minutes: -480,
      end_utc_offset_minutes: -480,
      local_time_source: "home_zone_fallback",
      refresh_version: "9007199254740995",
    };
    let updateTimestampParams: unknown[] = [];
    const execute = vi.fn(async (query: SQL) => {
      const rendered = dialect.sqlToQuery(query);
      if (rendered.sql.includes("SELECT") && rendered.sql.includes("FROM fitness.activity")) {
        return [strongCandidate];
      }
      if (rendered.sql.includes("UPDATE fitness.activity")) {
        updateTimestampParams = rendered.params.filter(
          (value) => typeof value === "string" && /^2026-01-15T/.test(value),
        );
        return [{ id: activityId }];
      }
      throw new Error(`Unexpected repair query: ${rendered.sql}`);
    });

    await repairActivityDataIntegrity(
      createDatabase(execute),
      createClickHouse(
        [[strongPriorSource], [strongRepairedSource]],
        [priorGroupRows, repairedGroupRows],
        [],
        { mirror: [[strongRepairedSource]] },
      ),
      {
        execute: true,
        userId,
        batchSize: 10,
        maxBatches: 1,
        acceptanceOwner: "data-on-call@example.com",
        acceptanceDeadline: deadline,
        ...window,
      },
      repairDependencies(directory),
    );

    expect(updateTimestampParams).toEqual([
      "2026-01-15T15:55:54.000Z",
      "2026-01-15T16:25:54.000Z",
      "2026-01-15T07:55:54.000Z",
      "2026-01-15T08:25:54.000Z",
    ]);
  });

  it("does not reinterpret a Strong timestamp already parsed with timezone context", async () => {
    const directory = await artifactDirectory();
    const strongCandidate = {
      ...postgresCandidate,
      provider_id: "strong-csv",
      external_id: "strong:winter-correct",
      started_at: "2026-01-15T15:55:54.000Z",
      ended_at: "2026-01-15T16:25:54.000Z",
      timezone: "America/Los_Angeles",
      start_utc_offset_minutes: -480,
      end_utc_offset_minutes: -480,
      local_time_source: "device_timezone",
    };
    const result = await repairActivityDataIntegrity(
      createDatabase(vi.fn().mockResolvedValueOnce([strongCandidate])),
      createClickHouse([[priorSourceRow]], [[]]),
      { execute: false, userId, batchSize: 10, maxBatches: 1, ...window },
      repairDependencies(directory),
    );

    const artifact = JSON.parse(await readFile(result.artifactPath, "utf8"));
    expect(artifact.postgresActivities[0]).toMatchObject({
      startedAt: "2026-01-15T15:55:54.000Z",
      repairedStartedAt: "2026-01-15T15:55:54.000Z",
      repairedEndedAt: "2026-01-15T16:25:54.000Z",
      repaired: {
        timezone: "America/Los_Angeles",
        startUtcOffsetMinutes: -480,
        endUtcOffsetMinutes: -480,
        localTimeSource: "device_timezone",
      },
    });
  });

  it("falls back to home time and audits malformed provider timezone evidence", async () => {
    const directory = await artifactDirectory();
    const malformedCandidate = {
      ...postgresCandidate,
      timezone: "Not/A_Timezone",
      start_utc_offset_minutes: -420,
      end_utc_offset_minutes: -420,
      local_time_source: "provider_timezone",
    };
    const result = await repairActivityDataIntegrity(
      createDatabase(vi.fn().mockResolvedValueOnce([malformedCandidate])),
      createClickHouse([[priorSourceRow]], [[]]),
      { execute: false, userId, batchSize: 10, maxBatches: 1, ...window },
      repairDependencies(directory),
    );

    const artifact = JSON.parse(await readFile(result.artifactPath, "utf8"));
    expect(artifact.postgresActivities[0].repaired).toEqual({
      timezone: "America/Los_Angeles",
      startUtcOffsetMinutes: -420,
      endUtcOffsetMinutes: -420,
      localTimeSource: "home_zone_fallback",
      rejectedProviderTimezone: "Not/A_Timezone",
      rejectedProviderStartUtcOffsetMinutes: -420,
      rejectedProviderEndUtcOffsetMinutes: -420,
    });
  });

  it("preserves microsecond timestamp precision when shifting Strong wall-clock timestamps", async () => {
    const directory = await artifactDirectory();
    const preciseCandidate = {
      ...postgresCandidate,
      provider_id: "strong-csv",
      timezone: null,
      start_utc_offset_minutes: null,
      end_utc_offset_minutes: null,
      local_time_source: "unknown",
      started_at: "2026-09-01T14:55:54.123Z",
      ended_at: "2026-09-01T15:25:54.654Z",
      started_at_exact: "2026-09-01T14:55:54.123456Z",
      ended_at_exact: "2026-09-01T15:25:54.654321Z",
    };
    const result = await repairActivityDataIntegrity(
      createDatabase(vi.fn().mockResolvedValueOnce([preciseCandidate])),
      createClickHouse([[priorSourceRow]], [[]]),
      { execute: false, userId, batchSize: 10, maxBatches: 1, ...window },
      repairDependencies(directory),
    );

    const artifact = JSON.parse(await readFile(result.artifactPath, "utf8"));
    expect(artifact.postgresActivities[0]).toMatchObject({
      startedAt: "2026-09-01T14:55:54.123456Z",
      endedAt: "2026-09-01T15:25:54.654321Z",
      repairedStartedAt: "2026-09-01T21:55:54.123456Z",
      repairedEndedAt: "2026-09-01T22:25:54.654321Z",
    });
  });

  it("paginates a bounded window by the last activity tuple", async () => {
    const directory = await artifactDirectory();
    const secondActivityId = "00000000-0000-4000-8000-000000000002";
    const secondCandidate = {
      ...postgresCandidate,
      id: secondActivityId,
      external_id: "workout-2",
      started_at: "2026-09-01T15:55:54.000Z",
      ended_at: "2026-09-01T16:25:54.000Z",
    };
    const execute = vi
      .fn()
      .mockResolvedValueOnce([postgresCandidate])
      .mockResolvedValueOnce([secondCandidate]);
    const clickhouse = createClickHouse(
      [[priorSourceRow, { ...priorSourceRow, activity_id: secondActivityId }]],
      [[]],
    );

    await expect(
      repairActivityDataIntegrity(
        createDatabase(execute),
        clickhouse,
        { execute: false, userId, batchSize: 1, maxBatches: 2, ...window },
        repairDependencies(directory),
      ),
    ).resolves.toMatchObject({
      selected: 2,
      changedIds: [activityId, secondActivityId],
    });
    expect(execute).toHaveBeenCalledTimes(2);
  });

  it("writes a mode-0600 dry-run audit snapshot without mutating either database", async () => {
    const directory = await artifactDirectory();
    const execute = vi.fn().mockResolvedValueOnce([postgresCandidate]);
    const clickhouse = createClickHouse([[priorSourceRow]], [priorGroupRows], [], {
      matches: [priorMatchRows],
      deduped: [priorDedupedRows],
      members: [priorMemberRows],
      sensorSamples: [priorSensorSampleRows],
      sensors: [priorSensorSummaryRows],
      summaries: [priorSummaryRows],
    });
    const dependencies = repairDependencies(directory);

    const result = await repairActivityDataIntegrity(
      createDatabase(execute),
      clickhouse,
      {
        execute: false,
        userId,
        batchSize: 10,
        maxBatches: 1,
        ...window,
      },
      dependencies,
    );

    expect(result).toMatchObject({
      selected: 1,
      changed: 1,
      updated: 0,
      artifactPath: expect.any(String),
    });
    expect(execute).toHaveBeenCalledOnce();
    expect(dependencies.rebuildReadModels).not.toHaveBeenCalled();
    expect(clickhouse.insert).not.toHaveBeenCalled();
    expect((await stat(result.artifactPath)).mode & 0o777).toBe(0o600);

    const artifact = JSON.parse(await readFile(result.artifactPath, "utf8"));
    expect(artifact).toMatchObject({
      schemaVersion: 4,
      runId,
      phase: "dry_run",
      rollbackEligibility: "not_applicable",
      userId,
      window: {
        startAt: "2026-09-01T00:00:00.000Z",
        endAt: "2026-09-02T00:00:00.000Z",
      },
      highestDerivedVersion: "9007199254740994",
      postgresActivities: [
        {
          id: activityId,
          prior: {
            timezone: "Etc/GMT+4",
            startUtcOffsetMinutes: -300,
            endUtcOffsetMinutes: -300,
            localTimeSource: "provider_timezone",
          },
          repaired: {
            timezone: "America/Los_Angeles",
            startUtcOffsetMinutes: -420,
            endUtcOffsetMinutes: -420,
            localTimeSource: "home_zone_fallback",
            rejectedProviderTimezone: "Etc/GMT+4",
            rejectedProviderStartUtcOffsetMinutes: -300,
            rejectedProviderEndUtcOffsetMinutes: -300,
          },
        },
      ],
      componentsBefore: [
        {
          groupId: activityId,
          memberActivityIds: [pelotonId, activityId],
        },
      ],
      matchRowsBefore: priorMatchRows,
      sensorSampleRowsBefore: priorSensorSampleRows,
      sensorSummaryRowsBefore: priorSensorSummaryRows,
    });
    expect(await readFile(result.artifactPath, "utf8")).toMatch(/\n$/);
  });

  it("persists the snapshot before CAS updates and rebuilds from the durable dbt model once", async () => {
    const directory = await artifactDirectory();
    const expectedArtifactPath = join(
      directory,
      `${now.toISOString().replaceAll(":", "-")}-${runId}.audit.json`,
    );
    const execute = vi.fn(async (query) => {
      const rendered = dialect.sqlToQuery(query);
      if (rendered.sql.includes("SELECT") && rendered.sql.includes("FROM fitness.activity")) {
        return [postgresCandidate];
      }
      const snapshot = JSON.parse(await readFile(expectedArtifactPath, "utf8"));
      expect(snapshot.phase).toBe("snapshot");
      expect(rendered.sql).toContain("activity.timezone IS NOT DISTINCT FROM");
      expect(rendered.sql).toContain("activity.started_at = context_values.expected_started_at");
      expect(rendered.sql).toContain(
        "activity.rejected_provider_start_utc_offset_minutes IS NOT DISTINCT FROM",
      );
      return [{ id: activityId }];
    });
    const clickhouse = createClickHouse(
      [[priorSourceRow], [repairedSourceRow]],
      [priorGroupRows, repairedGroupRows],
      [],
      {
        mirror: [[repairedSourceRow]],
        matches: [priorMatchRows, []],
        deduped: [priorDedupedRows, refreshedDedupedRows],
        members: [priorMemberRows, refreshedMemberRows],
        sensors: [priorSensorSummaryRows, refreshedSensorSummaryRows],
        summaries: [priorSummaryRows, refreshedSummaryRows],
      },
    );
    const dependencies = repairDependencies(directory);

    const result = await repairActivityDataIntegrity(
      createDatabase(execute),
      clickhouse,
      {
        execute: true,
        userId,
        batchSize: 10,
        maxBatches: 1,
        acceptanceOwner: "data-on-call@example.com",
        acceptanceDeadline: deadline,
        ...window,
      },
      dependencies,
    );

    expect(result).toMatchObject({ updated: 1, changed: 1, beforeComponentCount: 1 });
    expect(result.afterComponentCount).toBe(2);
    expect(dependencies.rebuildReadModels).toHaveBeenCalledExactlyOnceWith({
      userId,
      activityIds: [activityId, pelotonId],
      eventTimeStart: new Date("2026-09-01T00:00:00.000Z"),
      eventTimeEnd: new Date("2026-09-03T00:00:00.000Z"),
    });
    const artifact = JSON.parse(await readFile(result.artifactPath, "utf8"));
    expect(artifact).toMatchObject({
      phase: "executed",
      rollbackEligibility: "eligible",
      acceptance: {
        owner: "data-on-call@example.com",
        deadline: deadline.toISOString(),
      },
      execution: {
        updated: 1,
        highestDerivedVersion: "9007199254740996",
      },
    });
  });

  it("is idempotent when the selected Postgres rows already have normalized local-time context", async () => {
    const directory = await artifactDirectory();
    const normalizedCandidate = {
      ...postgresCandidate,
      timezone: "America/Los_Angeles",
      start_utc_offset_minutes: -420,
      end_utc_offset_minutes: -420,
      local_time_source: "home_zone_fallback",
      rejected_provider_timezone: "Etc/GMT+4",
      rejected_provider_start_utc_offset_minutes: -300,
      rejected_provider_end_utc_offset_minutes: -300,
    };
    const execute = vi.fn().mockResolvedValueOnce([normalizedCandidate]);
    const clickhouse = createClickHouse([[repairedSourceRow]], [repairedGroupRows]);
    const dependencies = repairDependencies(directory);

    const result = await repairActivityDataIntegrity(
      createDatabase(execute),
      clickhouse,
      {
        execute: true,
        userId,
        batchSize: 10,
        maxBatches: 1,
        acceptanceOwner: "data-on-call@example.com",
        acceptanceDeadline: deadline,
        ...window,
      },
      dependencies,
    );

    expect(result).toMatchObject({ selected: 1, changed: 0, updated: 0 });
    expect(dependencies.rebuildReadModels).not.toHaveBeenCalled();
    expect(clickhouse.insert).not.toHaveBeenCalled();
    const artifact = JSON.parse(await readFile(result.artifactPath, "utf8"));
    expect(artifact).toMatchObject({
      phase: "executed",
      rollbackEligibility: "not_applicable",
      execution: { updated: 0 },
    });
  });

  it("reports current incompatible members during a dry run", async () => {
    const directory = await artifactDirectory();
    const execute = vi.fn().mockResolvedValueOnce([postgresCandidate]);
    const clickhouse = createClickHouse(
      [[priorSourceRow, incompatibleMemberSourceRow]],
      [priorGroupRows],
      [],
      {
        matches: [priorMatchRows],
        deduped: [priorDedupedRows],
        members: [priorMemberRows],
        sensors: [priorSensorSummaryRows],
        summaries: [priorSummaryRows],
      },
    );

    await expect(
      repairActivityDataIntegrity(
        createDatabase(execute),
        clickhouse,
        {
          execute: false,
          userId,
          batchSize: 10,
          maxBatches: 1,
          ...window,
        },
        repairDependencies(directory),
      ),
    ).resolves.toMatchObject({ incompatibleMemberCount: 1 });
  });

  it("reports current incompatible members when execute finds no local-time changes", async () => {
    const directory = await artifactDirectory();
    const normalizedCandidate = {
      ...postgresCandidate,
      timezone: "America/Los_Angeles",
      start_utc_offset_minutes: -420,
      end_utc_offset_minutes: -420,
      local_time_source: "home_zone_fallback",
      rejected_provider_timezone: "Etc/GMT+4",
      rejected_provider_start_utc_offset_minutes: -300,
      rejected_provider_end_utc_offset_minutes: -300,
    };
    const execute = vi.fn().mockResolvedValueOnce([normalizedCandidate]);
    const clickhouse = createClickHouse(
      [[repairedSourceRow, incompatibleMemberSourceRow]],
      [priorGroupRows],
      [],
      {
        matches: [priorMatchRows],
        deduped: [priorDedupedRows],
        members: [priorMemberRows],
        sensors: [priorSensorSummaryRows],
        summaries: [priorSummaryRows],
      },
    );

    await expect(
      repairActivityDataIntegrity(
        createDatabase(execute),
        clickhouse,
        {
          execute: true,
          userId,
          batchSize: 10,
          maxBatches: 1,
          acceptanceOwner: "data-on-call@example.com",
          acceptanceDeadline: deadline,
          ...window,
        },
        repairDependencies(directory),
      ),
    ).resolves.toMatchObject({ changed: 0, incompatibleMemberCount: 1 });
  });

  it("blocks a sequential write in another directory while the repair journal is eligible", async () => {
    const firstDirectory = await artifactDirectory();
    const secondDirectory = await artifactDirectory();
    const firstDb = createDatabase(vi.fn().mockResolvedValue([{ ...postgresCandidate }]));
    const firstClickhouse = createClickHouse(
      [[priorSourceRow], [repairedSourceRow]],
      [priorGroupRows, repairedGroupRows],
      [],
      { mirror: [[repairedSourceRow]] },
    );
    const dependencies = repairDependencies(firstDirectory);
    await repairActivityDataIntegrity(
      firstDb,
      firstClickhouse,
      {
        execute: true,
        userId,
        batchSize: 10,
        maxBatches: 1,
        acceptanceOwner: "data-on-call@example.com",
        acceptanceDeadline: deadline,
        ...window,
      },
      dependencies,
    );

    const secondExecute = vi.fn();
    const secondDb = createDatabase(secondExecute);
    await expect(
      repairActivityDataIntegrity(
        secondDb,
        createClickHouse([], []),
        {
          execute: true,
          userId,
          batchSize: 10,
          maxBatches: 1,
          acceptanceOwner: "data-on-call@example.com",
          acceptanceDeadline: deadline,
          artifactDirectory: secondDirectory,
          ...window,
        },
        {
          ...repairDependencies(secondDirectory),
          generateRunId: () => "00000000-0000-4000-8000-000000000778",
        },
      ),
    ).rejects.toThrow("rollback-eligible repair journal");
    expect(secondExecute).not.toHaveBeenCalled();
  });

  it("releases global sequential eligibility only after the repair journal is retired", async () => {
    const firstDirectory = await artifactDirectory();
    const secondDirectory = await artifactDirectory();
    const first = await repairActivityDataIntegrity(
      createDatabase(vi.fn().mockResolvedValue([postgresCandidate])),
      createClickHouse(
        [[priorSourceRow], [repairedSourceRow]],
        [priorGroupRows, repairedGroupRows],
        [],
        { mirror: [[repairedSourceRow]] },
      ),
      {
        execute: true,
        userId,
        batchSize: 10,
        maxBatches: 1,
        acceptanceOwner: "data-on-call@example.com",
        acceptanceDeadline: deadline,
        artifactDirectory: firstDirectory,
        ...window,
      },
      repairDependencies(firstDirectory),
    );

    await retireActivityDataIntegrityArtifact(
      createDatabase(vi.fn()),
      first.artifactPath,
      { acceptedBy: "data-on-call@example.com", disposition: "accepted" },
      { now: () => now },
    );

    await expect(
      repairActivityDataIntegrity(
        createDatabase(vi.fn().mockResolvedValue([])),
        createClickHouse([], []),
        {
          execute: true,
          userId,
          batchSize: 10,
          maxBatches: 1,
          acceptanceOwner: "data-on-call@example.com",
          acceptanceDeadline: deadline,
          artifactDirectory: secondDirectory,
          ...window,
        },
        repairDependencies(secondDirectory),
      ),
    ).resolves.toMatchObject({ selected: 0, changed: 0 });
  });

  it("serializes concurrent runs through one database lease even across artifact directories", async () => {
    const firstDirectory = await artifactDirectory();
    const secondDirectory = await artifactDirectory();
    const leaseState = { held: false };
    let releaseSelection: () => void = () => undefined;
    const selectionReleased = new Promise<void>((resolve) => {
      releaseSelection = resolve;
    });
    let reportSelectionStarted: () => void = () => undefined;
    const selectionStarted = new Promise<void>((resolve) => {
      reportSelectionStarted = resolve;
    });
    const firstExecute = vi.fn(async (query: SQL) => {
      const rendered = dialect.sqlToQuery(query);
      if (rendered.sql.includes("SELECT") && rendered.sql.includes("FROM fitness.activity")) {
        reportSelectionStarted();
        await selectionReleased;
        return [postgresCandidate];
      }
      return [{ id: activityId }];
    });
    const first = repairActivityDataIntegrity(
      createDatabase(firstExecute, leaseState),
      createClickHouse(
        [[priorSourceRow], [repairedSourceRow]],
        [priorGroupRows, repairedGroupRows],
        [],
        {
          mirror: [[repairedSourceRow]],
        },
      ),
      {
        execute: true,
        userId,
        batchSize: 10,
        maxBatches: 1,
        acceptanceOwner: "data-on-call@example.com",
        acceptanceDeadline: deadline,
        artifactDirectory: firstDirectory,
        ...window,
      },
      repairDependencies(firstDirectory),
    );
    await selectionStarted;

    const secondExecute = vi.fn().mockResolvedValue([]);
    try {
      await expect(
        repairActivityDataIntegrity(
          createDatabase(secondExecute, leaseState),
          createClickHouse([], []),
          {
            execute: true,
            userId,
            batchSize: 10,
            maxBatches: 1,
            acceptanceOwner: "data-on-call@example.com",
            acceptanceDeadline: deadline,
            artifactDirectory: secondDirectory,
            ...window,
          },
          {
            ...repairDependencies(secondDirectory),
            generateRunId: () => "00000000-0000-4000-8000-000000000778",
          },
        ),
      ).rejects.toThrow("activity integrity repair is already running");
      expect(secondExecute).not.toHaveBeenCalled();
    } finally {
      releaseSelection();
      await first;
    }
  });

  it("waits for the bounded PostgreSQL CDC mirror barrier before rebuilding", async () => {
    const directory = await artifactDirectory();
    const execute = vi.fn(async (query: SQL) => {
      const rendered = dialect.sqlToQuery(query);
      return rendered.sql.includes("FROM fitness.activity")
        ? [postgresCandidate]
        : [{ id: activityId }];
    });
    const clickhouse = createClickHouse(
      [[priorSourceRow], [repairedSourceRow]],
      [priorGroupRows, repairedGroupRows],
      [],
      { mirror: [[priorSourceRow], [repairedSourceRow]] },
    );
    const sleep = vi.fn(async () => undefined);
    const dependencies = { ...repairDependencies(directory), sleep };

    await repairActivityDataIntegrity(
      createDatabase(execute),
      clickhouse,
      {
        execute: true,
        userId,
        batchSize: 10,
        maxBatches: 1,
        acceptanceOwner: "data-on-call@example.com",
        acceptanceDeadline: deadline,
        ...window,
      },
      dependencies,
    );

    expect(sleep).toHaveBeenCalledOnce();
    expect(dependencies.rebuildReadModels).toHaveBeenCalledOnce();
  });

  it("fails loudly and records the CDC stage when the mirror readiness deadline expires", async () => {
    const directory = await artifactDirectory();
    const execute = vi.fn(async (query: SQL) => {
      const rendered = dialect.sqlToQuery(query);
      return rendered.sql.includes("FROM fitness.activity")
        ? [postgresCandidate]
        : [{ id: activityId }];
    });
    const clickhouse = createClickHouse(
      [[priorSourceRow], [priorSourceRow]],
      [priorGroupRows, priorGroupRows],
      [],
      { mirror: [[priorSourceRow]] },
    );
    const dependencies = {
      ...repairDependencies(directory),
      cdcReadinessTimeoutMs: 10,
      monotonicNow: vi.fn().mockReturnValueOnce(0).mockReturnValue(10),
      sleep: vi.fn(async () => undefined),
    };

    await expect(
      repairActivityDataIntegrity(
        createDatabase(execute),
        clickhouse,
        {
          execute: true,
          userId,
          batchSize: 10,
          maxBatches: 1,
          acceptanceOwner: "data-on-call@example.com",
          acceptanceDeadline: deadline,
          ...window,
        },
        dependencies,
      ),
    ).rejects.toThrow("CDC mirror did not publish");

    expect(dependencies.rebuildReadModels).not.toHaveBeenCalled();
    const [artifactName] = await readdir(directory);
    expect(
      JSON.parse(await readFile(join(directory, artifactName ?? "missing"), "utf8")),
    ).toMatchObject({
      phase: "rebuild_failed",
      failure: { stage: "cdc_readiness" },
    });
  });

  it("persists a rollback-capable failure phase when the dbt rebuild fails after PostgreSQL commit", async () => {
    const directory = await artifactDirectory();
    const execute = vi.fn(async (query: SQL) => {
      const rendered = dialect.sqlToQuery(query);
      return rendered.sql.includes("FROM fitness.activity")
        ? [postgresCandidate]
        : [{ id: activityId }];
    });
    const clickhouse = createClickHouse(
      [[priorSourceRow], [repairedSourceRow], [priorSourceRow]],
      [priorGroupRows, repairedGroupRows, priorGroupRows],
      [],
      {
        mirror: [[repairedSourceRow], [priorSourceRow]],
        matches: [priorMatchRows, priorMatchRows, priorMatchRows],
        deduped: [priorDedupedRows, priorDedupedRows, priorDedupedRows],
        members: [priorMemberRows, priorMemberRows, priorMemberRows],
        sensors: [priorSensorSummaryRows, priorSensorSummaryRows, priorSensorSummaryRows],
        summaries: [priorSummaryRows, priorSummaryRows, priorSummaryRows],
      },
    );

    await expect(
      repairActivityDataIntegrity(
        createDatabase(execute),
        clickhouse,
        {
          execute: true,
          userId,
          batchSize: 10,
          maxBatches: 1,
          acceptanceOwner: "data-on-call@example.com",
          acceptanceDeadline: deadline,
          ...window,
        },
        repairDependencies(
          directory,
          vi.fn(async () => Promise.reject(new Error("dbt failed"))),
        ),
      ),
    ).rejects.toThrow("dbt failed");

    const [artifactName] = await readdir(directory);
    const artifactPath = join(directory, artifactName ?? "missing");
    expect(JSON.parse(await readFile(artifactPath, "utf8"))).toMatchObject({
      phase: "rebuild_failed",
      rollbackEligibility: "eligible",
      failure: { message: "dbt failed" },
    });
    expect(repairJournalState.record?.phase).toBe("rebuild_failed");
    const rollbackRebuildReadModels = vi.fn(async () => undefined);
    await expect(
      rollbackActivityDataIntegrity(createDatabase(execute), clickhouse, artifactPath, {
        now: () => new Date("2026-09-02T20:00:00.000Z"),
        rebuildReadModels: rollbackRebuildReadModels,
      }),
    ).resolves.toMatchObject({ updated: 1 });
    expect(rollbackRebuildReadModels).toHaveBeenCalledWith({
      userId,
      activityIds: [activityId, pelotonId],
      eventTimeStart: new Date("2026-09-01T00:00:00.000Z"),
      eventTimeEnd: new Date("2026-09-03T00:00:00.000Z"),
    });
  });

  it("recovers from an artifact transition failure through the atomic repair journal", async () => {
    const directory = await artifactDirectory();
    const execute = vi.fn(async (query: SQL) => {
      const rendered = dialect.sqlToQuery(query);
      return rendered.sql.includes("FROM fitness.activity")
        ? [postgresCandidate]
        : [{ id: activityId }];
    });
    const clickhouse = createClickHouse(
      [[priorSourceRow], [priorSourceRow]],
      [priorGroupRows, priorGroupRows],
      [],
      {
        mirror: [[priorSourceRow]],
        matches: [priorMatchRows, priorMatchRows],
        deduped: [priorDedupedRows, priorDedupedRows],
        members: [priorMemberRows, priorMemberRows],
        sensors: [priorSensorSummaryRows, priorSensorSummaryRows],
        summaries: [priorSummaryRows, priorSummaryRows],
      },
    );
    const generateRunId = vi
      .fn<() => string>()
      .mockReturnValueOnce(runId)
      .mockReturnValue("missing/replacement");

    await expect(
      repairActivityDataIntegrity(
        createDatabase(execute),
        clickhouse,
        {
          execute: true,
          userId,
          batchSize: 10,
          maxBatches: 1,
          acceptanceOwner: "data-on-call@example.com",
          acceptanceDeadline: deadline,
          artifactDirectory: directory,
          ...window,
        },
        { ...repairDependencies(directory), generateRunId },
      ),
    ).rejects.toThrow();

    const [artifactName] = await readdir(directory);
    const artifactPath = join(directory, artifactName ?? "missing");
    expect(JSON.parse(await readFile(artifactPath, "utf8"))).toMatchObject({ phase: "snapshot" });
    expect(repairJournalState.record).toMatchObject({
      artifact_path: artifactPath,
      phase: "postgres_committed",
    });

    const rebuildReadModels = vi.fn(async () => undefined);
    await expect(
      rollbackActivityDataIntegrity(createDatabase(execute), clickhouse, artifactPath, {
        now: () => new Date("2026-09-02T20:00:00.000Z"),
        rebuildReadModels,
      }),
    ).resolves.toMatchObject({ updated: 1 });
    expect(rebuildReadModels).toHaveBeenCalledOnce();
    expect(clickhouse.insert).not.toHaveBeenCalled();
    expect(repairJournalState.record?.phase).toBe("rolled_back");
  });

  it("fails verification when a rebuilt group still has an incompatible canonical member", async () => {
    const directory = await artifactDirectory();
    const execute = vi.fn(async (query: SQL) => {
      const rendered = dialect.sqlToQuery(query);
      return rendered.sql.includes("FROM fitness.activity")
        ? [postgresCandidate]
        : [{ id: activityId }];
    });
    const clickhouse = createClickHouse(
      [
        [priorSourceRow, incompatibleMemberSourceRow],
        [repairedSourceRow, incompatibleMemberSourceRow],
      ],
      [priorGroupRows, repairedGroupRows],
      [],
      {
        mirror: [[repairedSourceRow]],
        deduped: [priorDedupedRows, priorDedupedRows],
      },
    );

    await expect(
      repairActivityDataIntegrity(
        createDatabase(execute),
        clickhouse,
        {
          execute: true,
          userId,
          batchSize: 10,
          maxBatches: 1,
          acceptanceOwner: "data-on-call@example.com",
          acceptanceDeadline: deadline,
          ...window,
        },
        repairDependencies(directory),
      ),
    ).rejects.toThrow("activity integrity rebuild retained 1 incompatible canonical member");

    const [artifactName] = await readdir(directory);
    expect(
      JSON.parse(await readFile(join(directory, artifactName ?? "missing"), "utf8")),
    ).toMatchObject({
      phase: "rebuild_failed",
      failure: { stage: "verification" },
    });
  });

  it("fails verification when activity sensor samples remain stale after dbt succeeds", async () => {
    const directory = await artifactDirectory();
    const execute = vi.fn(async (query: SQL) => {
      const rendered = dialect.sqlToQuery(query);
      return rendered.sql.includes("FROM fitness.activity")
        ? [postgresCandidate]
        : [{ id: activityId }];
    });
    const clickhouse = createClickHouse(
      [[priorSourceRow], [repairedSourceRow]],
      [priorGroupRows, repairedGroupRows],
      [],
      {
        mirror: [[repairedSourceRow]],
        deduped: [priorDedupedRows, refreshedDedupedRows],
        members: [priorMemberRows, refreshedMemberRows],
        sensorSamples: [priorSensorSampleRows, priorSensorSampleRows],
      },
    );

    await expect(
      repairActivityDataIntegrity(
        createDatabase(execute),
        clickhouse,
        {
          execute: true,
          userId,
          batchSize: 10,
          maxBatches: 1,
          acceptanceOwner: "data-on-call@example.com",
          acceptanceDeadline: deadline,
          ...window,
        },
        repairDependencies(directory),
      ),
    ).rejects.toThrow("activity integrity rebuild left stale activity_sensor_sample rows");
  });

  it("requires bounded inputs and explicit acceptance ownership for writes", async () => {
    const directory = await artifactDirectory();
    const execute = vi.fn();
    const db = createDatabase(execute);
    const clickhouse = createClickHouse([], []);
    const base = { execute: false, userId, batchSize: 10, maxBatches: 1, ...window };

    await expect(
      repairActivityDataIntegrity(
        db,
        clickhouse,
        { ...base, batchSize: 1_001 },
        repairDependencies(directory),
      ),
    ).rejects.toThrow("batchSize");
    await expect(
      repairActivityDataIntegrity(
        db,
        clickhouse,
        { ...base, maxBatches: 0 },
        repairDependencies(directory),
      ),
    ).rejects.toThrow("maxBatches");
    await expect(
      repairActivityDataIntegrity(
        db,
        clickhouse,
        { ...base, execute: true },
        repairDependencies(directory),
      ),
    ).rejects.toThrow("acceptanceOwner");
    await expect(
      repairActivityDataIntegrity(
        db,
        clickhouse,
        {
          ...base,
          execute: true,
          acceptanceOwner: "data-on-call@example.com",
          acceptanceDeadline: new Date("2026-09-03T19:00:00.001Z"),
        },
        repairDependencies(directory),
      ),
    ).rejects.toThrow("within 24 hours");
    expect(execute).not.toHaveBeenCalled();
  });

  it.each([
    { name: "user ID", patch: { userId: "not-a-uuid" }, message: "userId" },
    { name: "start date", patch: { startAt: new Date(Number.NaN) }, message: "startAt" },
    { name: "end date", patch: { endAt: new Date(Number.NaN) }, message: "endAt" },
    {
      name: "ordered window",
      patch: { startAt: window.endAt, endAt: window.startAt },
      message: "earlier than endAt",
    },
    { name: "fractional batch size", patch: { batchSize: 1.5 }, message: "batchSize" },
    { name: "zero batch size", patch: { batchSize: 0 }, message: "batchSize" },
    { name: "maximum batch size", patch: { batchSize: 1_001 }, message: "batchSize" },
    { name: "fractional batch count", patch: { maxBatches: 1.5 }, message: "maxBatches" },
    { name: "zero batch count", patch: { maxBatches: 0 }, message: "maxBatches" },
  ])("rejects an invalid $name", async ({ patch, message }) => {
    const directory = await artifactDirectory();
    const execute = vi.fn();
    const options: ActivityIntegrityRepairOptions = {
      execute: false,
      userId,
      batchSize: 10,
      maxBatches: 1,
      ...window,
      ...patch,
    };

    await expect(
      repairActivityDataIntegrity(
        createDatabase(execute),
        createClickHouse([], []),
        options,
        repairDependencies(directory),
      ),
    ).rejects.toThrow(message);
    expect(execute).not.toHaveBeenCalled();
  });

  it.each([
    { name: "blank owner", owner: "   ", deadline, message: "acceptanceOwner" },
    {
      name: "missing deadline",
      owner: "owner",
      deadline: undefined,
      message: "acceptanceDeadline",
    },
    {
      name: "invalid deadline",
      owner: "owner",
      deadline: new Date(Number.NaN),
      message: "acceptanceDeadline",
    },
    { name: "past deadline", owner: "owner", deadline: now, message: "in the future" },
    {
      name: "distant deadline",
      owner: "owner",
      deadline: new Date(now.getTime() + 86_400_001),
      message: "within 24 hours",
    },
  ])(
    "rejects execute mode with a $name",
    async ({ owner, deadline: candidateDeadline, message }) => {
      const directory = await artifactDirectory();
      const execute = vi.fn();

      await expect(
        repairActivityDataIntegrity(
          createDatabase(execute),
          createClickHouse([], []),
          {
            execute: true,
            userId,
            batchSize: 10,
            maxBatches: 1,
            acceptanceOwner: owner,
            acceptanceDeadline: candidateDeadline,
            ...window,
          },
          repairDependencies(directory),
        ),
      ).rejects.toThrow(message);
      expect(execute).not.toHaveBeenCalled();
    },
  );
});

describe("rollbackActivityDataIntegrity", () => {
  it.each([false, true])(
    "uses the production default dbt runner for rollback (failure=%s)",
    async (fails) => {
      const { result, rollbackDb } = await executedArtifact();
      const clickhouse = createClickHouse([[priorSourceRow]], [priorGroupRows], [], {
        mirror: [[priorSourceRow]],
      });
      const failure = new Error("default rollback dbt failed");
      if (fails) vi.mocked(runActivityIntegrityDbtBuild).mockRejectedValueOnce(failure);
      const rollback = rollbackActivityDataIntegrity(rollbackDb, clickhouse, result.artifactPath, {
        now: () => now,
      });
      if (fails) await expect(rollback).rejects.toBe(failure);
      else await expect(rollback).resolves.toMatchObject({ updated: 1 });
      expect(runActivityIntegrityDbtBuild).toHaveBeenCalledExactlyOnceWith(
        {
          userId,
          activityIds: [activityId, pelotonId],
          eventTimeStart: new Date("2026-09-01"),
          eventTimeEnd: new Date("2026-09-03"),
        },
        clickhouse,
        expect.objectContaining({ client: clickhouse }),
      );
      expect(repairJournalState.record?.phase).toBe(fails ? "rollback_committed" : "rolled_back");
      expect(JSON.parse(await readFile(result.artifactPath, "utf8"))).toMatchObject({
        phase: fails ? "rollback_committed" : "rolled_back",
      });
    },
  );

  async function executedArtifact(options?: { stalePostgres?: boolean }) {
    const directory = await artifactDirectory();
    const repairDb = createDatabase(vi.fn().mockResolvedValue([postgresCandidate]));
    const clickhouse = createClickHouse(
      [[priorSourceRow], [repairedSourceRow]],
      [priorGroupRows, repairedGroupRows],
      [],
      { mirror: [[repairedSourceRow]] },
    );
    const result = await repairActivityDataIntegrity(
      repairDb,
      clickhouse,
      {
        execute: true,
        userId,
        batchSize: 10,
        maxBatches: 1,
        acceptanceOwner: "data-on-call@example.com",
        acceptanceDeadline: deadline,
        ...window,
      },
      repairDependencies(directory),
    );
    const rollbackDb = createDatabase(
      vi.fn().mockResolvedValue(options?.stalePostgres ? [] : [{ id: activityId }]),
    );
    return { directory, result, rollbackDb };
  }

  it("preserves the committed rollback journal and artifact when rebuilding throws", async () => {
    const { result, rollbackDb } = await executedArtifact();
    const clickhouse = createClickHouse([[priorSourceRow]], [priorGroupRows], [], {
      mirror: [[priorSourceRow]],
    });
    const failure = new Error("cadence batch verification failed");
    const rebuildReadModels = vi.fn(async () => {
      throw failure;
    });
    await expect(
      rollbackActivityDataIntegrity(rollbackDb, clickhouse, result.artifactPath, {
        now: () => now,
        rebuildReadModels,
      }),
    ).rejects.toBe(failure);
    expect(rebuildReadModels).toHaveBeenCalledOnce();
    expect(repairJournalState.record?.phase).toBe("rollback_committed");
    expect(JSON.parse(await readFile(result.artifactPath, "utf8"))).toMatchObject({
      phase: "rollback_committed",
      rollbackCommit: { updated: 1 },
    });
    expect(clickhouse.insert).not.toHaveBeenCalled();
  });

  it("rejects a stale Postgres CAS before writing captured ClickHouse rows", async () => {
    const { result, rollbackDb } = await executedArtifact({ stalePostgres: true });
    const clickhouse = createClickHouse([[repairedSourceRow]], [repairedGroupRows]);

    await expect(
      rollbackActivityDataIntegrity(rollbackDb, clickhouse, result.artifactPath, {
        now: () => now,
      }),
    ).rejects.toThrow("stale audit artifact");
    expect(clickhouse.insert).not.toHaveBeenCalled();
  });

  it.each(["execution", "failure"] as const)(
    "includes historical identities captured in the %s snapshot during rollback",
    async (phase) => {
      const { result, rollbackDb } = await executedArtifact();
      const artifact = JSON.parse(await readFile(result.artifactPath, "utf8"));
      const olderId = "00000000-0000-4000-8000-000000000110";
      const snapshot = {
        ...artifact.execution,
        sourceRowsAfter: [
          ...artifact.execution.sourceRowsAfter,
          { ...priorSourceRow, activity_id: olderId, started_at: "2026-08-25T22:00:00.000Z" },
        ],
      };
      if (phase === "execution") artifact.execution = snapshot;
      else
        artifact.failure = {
          failedAt: now.toISOString(),
          stage: "verification",
          message: "verification failed",
          snapshot,
        };
      await writeFile(result.artifactPath, JSON.stringify(artifact), "utf8");
      let currentTime = new Date("2026-09-02T23:59:59.000Z");
      const rebuildReadModels = vi.fn(async () => undefined);
      await rollbackActivityDataIntegrity(
        rollbackDb,
        createClickHouse([[priorSourceRow]], [priorGroupRows], [], {
          mirror: [[repairedSourceRow], [priorSourceRow]],
        }),
        result.artifactPath,
        {
          rebuildReadModels,
          now: () => currentTime,
          sleep: async () => {
            currentTime = new Date("2026-09-03T00:00:01.000Z");
          },
        },
      );
      expect(rebuildReadModels).toHaveBeenCalledWith({
        userId,
        activityIds: [activityId, pelotonId, olderId],
        eventTimeStart: new Date("2026-08-25T00:00:00.000Z"),
        eventTimeEnd: new Date("2026-09-04T00:00:00.000Z"),
      });
    },
  );

  it("rejects a tampered audit artifact before rollback", async () => {
    const { result, rollbackDb } = await executedArtifact();
    const artifact = JSON.parse(await readFile(result.artifactPath, "utf8"));
    artifact.selected += 1;
    await writeFile(result.artifactPath, JSON.stringify(artifact), "utf8");

    await expect(
      rollbackActivityDataIntegrity(
        rollbackDb,
        createClickHouse([[repairedSourceRow]], [repairedGroupRows]),
        result.artifactPath,
        { now: () => now },
      ),
    ).rejects.toThrow("checksum does not match");
  });

  it.each([
    {
      field: "artifact path",
      mutate: (record: RepairJournalRecord) => {
        record.artifact_path = `${record.artifact_path}.other`;
      },
    },
    {
      field: "artifact checksum",
      mutate: (record: RepairJournalRecord) => {
        record.artifact_checksum = "0".repeat(64);
      },
    },
    {
      field: "user ID",
      mutate: (record: RepairJournalRecord) => {
        record.user_id = "00000000-0000-4000-8000-000000000002";
      },
    },
    {
      field: "acceptance owner",
      mutate: (record: RepairJournalRecord) => {
        record.acceptance_owner = "other-owner@example.com";
      },
    },
    {
      field: "acceptance deadline",
      mutate: (record: RepairJournalRecord) => {
        record.acceptance_deadline = new Date(deadline.getTime() - 1).toISOString();
      },
    },
  ])("rejects a mismatched journal $field for rollback and retirement", async ({ mutate }) => {
    const { result, rollbackDb } = await executedArtifact();
    const record = repairJournalState.record;
    if (!record) throw new Error("Expected repair journal record");
    mutate(record);

    await expect(
      rollbackActivityDataIntegrity(
        rollbackDb,
        createClickHouse([[repairedSourceRow]], [repairedGroupRows]),
        result.artifactPath,
        { now: () => now },
      ),
    ).rejects.toThrow("journal does not match");
    await expect(
      retireActivityDataIntegrityArtifact(
        createDatabase(vi.fn()),
        result.artifactPath,
        { acceptedBy: "data-on-call@example.com", disposition: "accepted" },
        { now: () => now },
      ),
    ).rejects.toThrow("journal does not match");
  });

  it("rejects a journal phase that is not rollback-eligible", async () => {
    const { result, rollbackDb } = await executedArtifact();
    if (!repairJournalState.record) throw new Error("Expected repair journal record");
    repairJournalState.record.phase = "rolled_back";

    await expect(
      rollbackActivityDataIntegrity(
        rollbackDb,
        createClickHouse([[repairedSourceRow]], [repairedGroupRows]),
        result.artifactPath,
        { now: () => now },
      ),
    ).rejects.toThrow("not rollback-eligible");
  });

  it("restores only captured local-time fields before the CDC barrier and scoped rebuild", async () => {
    const { result, rollbackDb } = await executedArtifact();
    const rebuildReadModels = vi.fn(async () => undefined);
    const clickhouse = createClickHouse([[priorSourceRow]], [priorGroupRows], [], {
      mirror: [[priorSourceRow]],
      matches: [priorMatchRows],
      deduped: [priorDedupedRows],
      members: [priorMemberRows],
      sensors: [priorSensorSummaryRows],
      summaries: [priorSummaryRows],
    });

    await expect(
      rollbackActivityDataIntegrity(
        rollbackDb,
        clickhouse,
        relative(process.cwd(), result.artifactPath),
        {
          now: () => new Date("2026-09-02T20:00:00.000Z"),
          rebuildReadModels,
        },
      ),
    ).resolves.toMatchObject({ updated: 1 });
    expect(rebuildReadModels).toHaveBeenCalledWith({
      userId,
      activityIds: [activityId, pelotonId],
      eventTimeStart: new Date("2026-09-01T00:00:00.000Z"),
      eventTimeEnd: new Date("2026-09-03T00:00:00.000Z"),
    });
  });

  it("rejects rollback after the named owner retires the artifact", async () => {
    const { result, rollbackDb } = await executedArtifact();
    const receiptPath = await retireActivityDataIntegrityArtifact(
      createDatabase(vi.fn()),
      result.artifactPath,
      { acceptedBy: "data-on-call@example.com", disposition: "accepted" },
      { now: () => now },
    );

    expect((await stat(receiptPath)).mode & 0o777).toBe(0o600);
    await expect(
      rollbackActivityDataIntegrity(
        rollbackDb,
        createClickHouse([[repairedSourceRow]], [repairedGroupRows]),
        result.artifactPath,
        { now: () => now },
      ),
    ).rejects.toThrow("retired audit artifact");
  });

  it("trims the acceptance owner and permits acceptance exactly at the deadline", async () => {
    const { result } = await executedArtifact();

    await expect(
      retireActivityDataIntegrityArtifact(
        createDatabase(vi.fn()),
        relative(process.cwd(), result.artifactPath),
        { acceptedBy: "  data-on-call@example.com  ", disposition: "accepted" },
        { now: () => deadline },
      ),
    ).resolves.toBe(`${result.artifactPath}.retired.json`);
  });

  it("rejects late acceptance by the wrong owner but permits explicit supersession", async () => {
    const first = await executedArtifact();
    await expect(
      retireActivityDataIntegrityArtifact(
        createDatabase(vi.fn()),
        first.result.artifactPath,
        { acceptedBy: "other-owner@example.com", disposition: "accepted" },
        { now: () => new Date(deadline.getTime() + 1) },
      ),
    ).rejects.toThrow("must be retired by acceptance owner");

    repairJournalState.record = null;
    const second = await executedArtifact();
    await expect(
      retireActivityDataIntegrityArtifact(
        createDatabase(vi.fn()),
        second.result.artifactPath,
        { acceptedBy: "data-on-call@example.com", disposition: "accepted" },
        { now: () => new Date(deadline.getTime() + 1) },
      ),
    ).rejects.toThrow("acceptance deadline has passed");
    await expect(
      retireActivityDataIntegrityArtifact(
        createDatabase(vi.fn()),
        second.result.artifactPath,
        { acceptedBy: "data-on-call@example.com", disposition: "superseded" },
        { now: () => new Date(deadline.getTime() + 1) },
      ),
    ).resolves.toBe(`${second.result.artifactPath}.retired.json`);
  });

  it("materializes the durable retirement receipt after a filesystem failure without reopening rollback", async () => {
    const { result, rollbackDb } = await executedArtifact();
    const receiptPath = `${result.artifactPath}.retired.json`;
    await mkdir(receiptPath);
    const retirementInput = {
      acceptedBy: "data-on-call@example.com",
      disposition: "accepted" as const,
    };

    await expect(
      retireActivityDataIntegrityArtifact(
        createDatabase(vi.fn()),
        result.artifactPath,
        retirementInput,
        {
          now: () => now,
        },
      ),
    ).rejects.toThrow();
    expect(repairJournalState.record).toMatchObject({
      phase: "retired",
      accepted_by: retirementInput.acceptedBy,
      retirement_disposition: retirementInput.disposition,
      retired_at: now.toISOString(),
    });
    await expect(
      rollbackActivityDataIntegrity(
        rollbackDb,
        createClickHouse([[repairedSourceRow]], [repairedGroupRows]),
        result.artifactPath,
        { now: () => now },
      ),
    ).rejects.toThrow("retired audit artifact");

    await rmdir(receiptPath);
    await expect(
      retireActivityDataIntegrityArtifact(
        createDatabase(vi.fn()),
        result.artifactPath,
        retirementInput,
        {
          now: () => new Date("2026-09-04T19:00:00.000Z"),
        },
      ),
    ).resolves.toBe(receiptPath);
    expect(JSON.parse(await readFile(receiptPath, "utf8"))).toMatchObject({
      ...retirementInput,
      retiredAt: now.toISOString(),
      rollbackEligibility: "retired",
    });
  });

  it("rejects a conflicting retry after the retirement decision is durable", async () => {
    const { result } = await executedArtifact();
    await retireActivityDataIntegrityArtifact(
      createDatabase(vi.fn()),
      result.artifactPath,
      { acceptedBy: "data-on-call@example.com", disposition: "accepted" },
      { now: () => now },
    );

    await expect(
      retireActivityDataIntegrityArtifact(
        createDatabase(vi.fn()),
        result.artifactPath,
        { acceptedBy: "data-on-call@example.com", disposition: "superseded" },
        { now: () => now },
      ),
    ).rejects.toThrow("conflicts with durable retirement decision");
  });

  it("rejects every incomplete durable retirement decision", async () => {
    const { result } = await executedArtifact();
    const receiptPath = `${result.artifactPath}.retired.json`;
    await mkdir(receiptPath);
    const retirementInput = {
      acceptedBy: "data-on-call@example.com",
      disposition: "accepted" as const,
    };
    await expect(
      retireActivityDataIntegrityArtifact(
        createDatabase(vi.fn()),
        result.artifactPath,
        retirementInput,
        { now: () => now },
      ),
    ).rejects.toThrow();
    const durableRecord = repairJournalState.record;
    if (!durableRecord) throw new Error("Expected durable retirement journal record");

    for (const field of [
      "accepted_by",
      "retirement_disposition",
      "retired_at",
      "retirement_receipt_path",
      "retirement_receipt_checksum",
    ] as const) {
      const priorValue = durableRecord[field];
      durableRecord[field] = null;
      await expect(
        retireActivityDataIntegrityArtifact(
          createDatabase(vi.fn()),
          result.artifactPath,
          retirementInput,
          { now: () => now },
        ),
      ).rejects.toThrow(field);
      durableRecord[field] = priorValue;
    }

    await rmdir(receiptPath);
  });

  it("rejects a durable retirement decision with a mismatched receipt identity", async () => {
    const { result } = await executedArtifact();
    const receiptPath = `${result.artifactPath}.retired.json`;
    await mkdir(receiptPath);
    const retirementInput = {
      acceptedBy: "data-on-call@example.com",
      disposition: "accepted" as const,
    };
    await expect(
      retireActivityDataIntegrityArtifact(
        createDatabase(vi.fn()),
        result.artifactPath,
        retirementInput,
        { now: () => now },
      ),
    ).rejects.toThrow();
    const durableRecord = repairJournalState.record;
    if (!durableRecord) throw new Error("Expected durable retirement journal record");

    const durableReceiptPath = durableRecord.retirement_receipt_path;
    durableRecord.retirement_receipt_path = `${receiptPath}.other`;
    await expect(
      retireActivityDataIntegrityArtifact(
        createDatabase(vi.fn()),
        result.artifactPath,
        retirementInput,
        { now: () => now },
      ),
    ).rejects.toThrow("does not match its receipt path");

    durableRecord.retirement_receipt_path = durableReceiptPath;
    durableRecord.retirement_receipt_checksum = "0".repeat(64);
    await expect(
      retireActivityDataIntegrityArtifact(
        createDatabase(vi.fn()),
        result.artifactPath,
        retirementInput,
        { now: () => now },
      ),
    ).rejects.toThrow("does not match its receipt checksum");

    await rmdir(receiptPath);
  });
});
