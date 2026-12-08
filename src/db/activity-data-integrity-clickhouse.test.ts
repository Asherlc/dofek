import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import {
  assertActivityIntegrityRebuild,
  clickHouseSourceRowSchema,
  type DerivedSnapshot,
  incompatibleMemberCount,
  queryClickHouseRows,
  snapshotDerivedRows,
  snapshotDerivedRowsOrNull,
  sourceRowsMatchPostgres,
  uint64StringSchema,
  waitForPostgresMirror,
} from "./activity-data-integrity-clickhouse.ts";

const userId = "00000000-0000-4000-8000-000000000001";
const activityA = "00000000-0000-4000-8000-00000000000a";
const activityB = "00000000-0000-4000-8000-00000000000b";
const activityC = "00000000-0000-4000-8000-00000000000c";
const activityD = "00000000-0000-4000-8000-00000000000d";

const matchAB = {
  activity_id: activityA,
  duplicate_activity_id: activityB,
  overlap_ratio: 0.9,
  refresh_version: "11",
  is_deleted: 0,
  refreshed_at: "2026-09-02 18:00:00.000000000",
};
const matchBC = {
  ...matchAB,
  activity_id: activityB,
  duplicate_activity_id: activityC,
};

const groupRows = [activityA, activityB, activityC].map((activityId) => ({
  activity_id: activityId,
  group_id: activityA,
  refresh_version: "12",
  is_deleted: 0,
  refreshed_at: "2026-09-02 18:00:00.000000000",
}));

function sourceRow(activityId: string): DerivedSnapshot["sourceRows"][number] {
  return {
    activity_id: activityId,
    provider_id: "wahoo",
    user_id: userId,
    canonical_type: "cycling",
    started_at: new Date("2026-09-01T14:55:54.000Z"),
    timezone: null,
    start_utc_offset_minutes: -240,
    end_utc_offset_minutes: -240,
    local_time_source: "provider_offset",
    refresh_version: "10",
    is_deleted: 0,
  };
}

const sourceRowA = sourceRow(activityA);
const sourceRowB = sourceRow(activityB);
const sourceRows = [sourceRowA, sourceRowB, sourceRow(activityC)];

function compatibilitySnapshot(
  sources: DerivedSnapshot["sourceRows"],
  deduped: DerivedSnapshot["dedupedRows"],
): DerivedSnapshot {
  return {
    sourceRows: sources,
    matchRows: [],
    groupRows: [],
    dedupedRows: deduped,
    memberRows: [],
    sensorSampleRows: [],
    sensorSummaryRows: [],
    summaryRows: [],
    components: [],
    highestVersion: "0",
    activityIds: [],
  };
}

describe("queryClickHouseRows", () => {
  it("requests UTC ISO timestamps and quoted 64-bit integers from ClickHouse", async () => {
    const client = { query: vi.fn(async () => ({ json: async () => [] })) };

    await queryClickHouseRows(
      client,
      z.object({ refresh_version: z.string() }),
      "SELECT refresh_version FROM analytics.activity_source_records WHERE user_id = {userId:UUID}",
      { userId },
    );

    expect(client.query).toHaveBeenCalledExactlyOnceWith({
      query:
        "SELECT refresh_version FROM analytics.activity_source_records WHERE user_id = {userId:UUID}",
      query_params: { userId },
      format: "JSONEachRow",
      clickhouse_settings: {
        output_format_json_quote_64bit_integers: 1,
        date_time_output_format: "iso",
      },
    });
  });
});

describe("snapshotDerivedRows", () => {
  it.each([null, false, 0, "", "invalid-date"])(
    "rejects an invalid activity start (%s) before deriving rebuild bounds",
    async (started_at) => {
      const client = {
        query: vi.fn(async ({ query }: { query: string }) => ({
          json: async () =>
            query.startsWith("SELECT source_records.*") ? [{ ...sourceRowA, started_at }] : [],
        })),
      };
      await expect(snapshotDerivedRows(client, userId, [activityA])).rejects.toThrow("started_at");
    },
  );

  it("parses an ISO activity start without changing its instant", async () => {
    const client = {
      query: vi.fn(async ({ query }: { query: string }) => ({
        json: async () =>
          query.startsWith("SELECT source_records.*")
            ? [{ ...sourceRowA, started_at: "2026-09-01T14:55:54.000Z" }]
            : [],
      })),
    };
    const snapshot = await snapshotDerivedRows(client, userId, [activityA]);
    expect(snapshot.sourceRows[0]?.started_at).toEqual(new Date("2026-09-01T14:55:54.000Z"));
  });

  it("rejects source rows without the activity start required for historical rebuild bounds", async () => {
    const { started_at: _startedAt, ...incompleteSource } = sourceRowA;
    const client = {
      query: vi.fn(async ({ query }: { query: string }) => ({
        json: async () => (query.startsWith("SELECT source_records.*") ? [incompleteSource] : []),
      })),
    };
    await expect(snapshotDerivedRows(client, userId, [activityA])).rejects.toThrow("started_at");
  });
  it("returns the complete empty snapshot without querying ClickHouse", async () => {
    const client = { query: vi.fn() };

    await expect(snapshotDerivedRows(client, userId, [])).resolves.toEqual({
      sourceRows: [],
      matchRows: [],
      groupRows: [],
      dedupedRows: [],
      memberRows: [],
      sensorSampleRows: [],
      sensorSummaryRows: [],
      summaryRows: [],
      components: [],
      highestVersion: "0",
      activityIds: [],
    });
    expect(client.query).not.toHaveBeenCalled();
  });

  it("reports an unavailable failure snapshot without substituting the pre-state", async () => {
    const client = {
      query: vi.fn(async () => Promise.reject(new Error("ClickHouse unavailable"))),
    };

    await expect(snapshotDerivedRowsOrNull(client, userId, [activityA])).resolves.toBeNull();
  });

  it("captures an edge reached through a duplicate when groups do not expand the scope", async () => {
    const client = {
      query: vi.fn(
        async ({
          query,
          query_params,
        }: {
          query: string;
          query_params?: Record<string, unknown>;
        }) => {
          const activityIds = Array.isArray(query_params?.activityIds)
            ? query_params.activityIds.filter(
                (activityId): activityId is string => typeof activityId === "string",
              )
            : [];
          if (query.includes("activity_duplicate_matches")) {
            return {
              json: async () => (activityIds.includes(activityB) ? [matchAB, matchBC] : [matchAB]),
            };
          }
          if (query.includes("activity_duplicate_groups")) {
            return {
              json: async () => groupRows.filter((row) => activityIds.includes(row.activity_id)),
            };
          }
          if (query.includes("FROM analytics.activity_source_records AS source_records FINAL")) {
            return { json: async () => sourceRows };
          }
          return { json: async () => [] };
        },
      ),
    };

    const snapshot = await snapshotDerivedRows(client, userId, [activityA]);

    expect(snapshot.activityIds).toEqual([activityA, activityB, activityC]);
    expect(snapshot.matchRows).toEqual([matchAB, matchBC]);
    expect(snapshot.components).toEqual([
      { groupId: activityA, memberActivityIds: [activityA, activityB, activityC] },
    ]);
    expect(snapshot.highestVersion).toBe("12");
  });

  it("captures duplicate edges to a fixpoint after group membership expands the scope", async () => {
    const client = {
      query: vi.fn(
        async ({
          query,
          query_params,
        }: {
          query: string;
          query_params?: Record<string, unknown>;
        }) => {
          const activityIds = Array.isArray(query_params?.activityIds)
            ? query_params.activityIds.filter(
                (activityId): activityId is string => typeof activityId === "string",
              )
            : undefined;
          if (query.includes("activity_duplicate_matches")) {
            const matches = activityIds?.includes(activityC) ? [matchAB, matchBC] : [matchAB];
            return { json: async () => matches };
          }
          if (query.includes("activity_duplicate_groups")) {
            return { json: async () => groupRows };
          }
          if (query.includes("FROM analytics.activity_source_records AS source_records FINAL")) {
            return { json: async () => sourceRows };
          }
          return { json: async () => [] };
        },
      ),
    };

    const snapshot = await snapshotDerivedRows(client, userId, [activityA]);

    expect(snapshot.activityIds).toEqual([activityA, activityB, activityC]);
    expect(snapshot.matchRows).toEqual([matchAB, matchBC]);
  });

  it("rejects duplicate expansion that exceeds the bounded activity count", async () => {
    const client = {
      query: vi.fn(async ({ query }: { query: string }) => {
        if (query.includes("activity_duplicate_matches")) {
          return {
            json: async () =>
              Array.from({ length: 10_001 }, (_, index) => ({
                ...matchAB,
                duplicate_activity_id: `00000000-0000-4000-8000-${String(index).padStart(12, "0")}`,
              })),
          };
        }
        return { json: async () => [] };
      }),
    };

    await expect(snapshotDerivedRows(client, userId, [activityA])).rejects.toThrow(
      "activity integrity expansion exceeded 10000 activities",
    );
  });

  it("rejects duplicate expansion that does not converge within the iteration bound", async () => {
    const client = {
      query: vi.fn(
        async ({
          query,
          query_params,
        }: {
          query: string;
          query_params?: Record<string, unknown>;
        }) => {
          if (query.includes("activity_duplicate_matches")) {
            const activityIds = z.array(z.string()).parse(query_params?.activityIds);
            const nextActivityId = `00000000-0000-4000-8000-${String(activityIds.length + 100).padStart(12, "0")}`;
            return {
              json: async () => [
                {
                  ...matchAB,
                  activity_id: activityIds.at(-1),
                  duplicate_activity_id: nextActivityId,
                },
              ],
            };
          }
          return { json: async () => [] };
        },
      ),
    };

    await expect(snapshotDerivedRows(client, userId, [activityA])).rejects.toThrow(
      "did not reach a fixpoint within 32 iterations",
    );
  });

  it("fetches source rows for every member returned by the deduped projection", async () => {
    const client = {
      query: vi.fn(
        async ({
          query,
          query_params,
        }: {
          query: string;
          query_params?: Record<string, unknown>;
        }) => {
          const activityIds = Array.isArray(query_params?.activityIds)
            ? query_params.activityIds
            : [];
          if (query.includes("deduped_activities")) {
            return {
              json: async () => [
                {
                  activity_id: activityA,
                  user_id: userId,
                  provider_id: "wahoo",
                  canonical_type: "cycling",
                  member_activity_ids: [activityA, activityC],
                  origin_evidence: [],
                  refresh_version: "12",
                  is_deleted: 0,
                },
              ],
            };
          }
          if (query.includes("FROM analytics.activity_source_records AS source_records FINAL")) {
            return {
              json: async () => sourceRows.filter((row) => activityIds.includes(row.activity_id)),
            };
          }
          return { json: async () => [] };
        },
      ),
    };

    const snapshot = await snapshotDerivedRows(client, userId, [activityA]);

    expect(snapshot.activityIds).toEqual([activityA, activityC]);
    expect(snapshot.sourceRows).toEqual([sourceRowA, sourceRows[2]]);
  });

  it("does not exclude deleted source endpoints from rollback snapshots", async () => {
    const queries: string[] = [];
    const client = {
      query: vi.fn(async ({ query }: { query: string }) => {
        queries.push(query);
        return { json: async () => [] };
      }),
    };

    await snapshotDerivedRows(client, userId, [activityA], true);

    const matchQuery = queries.find((query) => query.includes("activity_duplicate_matches"));
    const groupQuery = queries.find((query) => query.includes("activity_duplicate_groups"));
    expect(matchQuery).not.toContain("left_source.is_deleted = 0");
    expect(matchQuery).not.toContain("right_source.is_deleted = 0");
    expect(groupQuery).not.toContain("selected_source.is_deleted = 0");
    expect(groupQuery).not.toContain("source_records.is_deleted = 0");
  });

  it("captures activity sensor samples for the rebuilt canonical activity", async () => {
    const sample = {
      activity_id: activityA,
      user_id: userId,
      refresh_version: "13",
      is_deleted: 0,
    };
    const client = {
      query: vi.fn(async ({ query }: { query: string; query_params?: Record<string, unknown> }) => {
        if (query.includes("deduped_activities")) {
          return {
            json: async () => [
              {
                activity_id: activityA,
                user_id: userId,
                provider_id: "wahoo",
                canonical_type: "cycling",
                member_activity_ids: [activityA],
                origin_evidence: [],
                refresh_version: "12",
                is_deleted: 0,
              },
            ],
          };
        }
        if (query.includes("activity_sensor_sample")) return { json: async () => [sample] };
        if (query.includes("FROM analytics.activity_source_records AS source_records FINAL")) {
          return { json: async () => [sourceRowA] };
        }
        return { json: async () => [] };
      }),
    };

    const snapshot = await snapshotDerivedRows(client, userId, [activityA]);

    expect(snapshot).toHaveProperty("sensorSampleRows", [sample]);
    expect(snapshot.highestVersion).toBe("13");
    const sensorSampleCall = client.query.mock.calls.find(([options]) =>
      options.query.includes("activity_sensor_sample"),
    );
    expect(sensorSampleCall?.[0].query_params).toEqual({
      userId,
      canonicalActivityIds: [activityA],
    });
  });
});

describe("UInt64 parsing", () => {
  it("accepts exact safe inputs and rejects negative, fractional, unsafe, and overflowing values", () => {
    expect(uint64StringSchema.parse(0)).toBe("0");
    expect(uint64StringSchema.parse("18446744073709551615")).toBe("18446744073709551615");
    for (const invalid of [
      -1,
      1.5,
      Number.MAX_SAFE_INTEGER + 1,
      "-1",
      "1.5",
      "18446744073709551616",
    ]) {
      expect(() => uint64StringSchema.parse(invalid)).toThrow();
    }
  });
});

describe("ClickHouse source timestamp parsing", () => {
  it("interprets unzoned DateTime64 JSON values as UTC and preserves zoned inputs", () => {
    const unzoned = clickHouseSourceRowSchema.parse({
      ...sourceRowA,
      started_at: "2026-09-01 14:55:54.123456",
      ended_at: "2026-09-01 15:25:54.123456",
    });
    const zoned = clickHouseSourceRowSchema.parse({
      ...sourceRowA,
      started_at: "2026-09-01T14:55:54.123Z",
      ended_at: "2026-09-01T15:25:54.123Z",
    });

    expect(unzoned.started_at?.toISOString()).toBe("2026-09-01T14:55:54.123Z");
    expect(unzoned.ended_at?.toISOString()).toBe("2026-09-01T15:25:54.123Z");
    expect(zoned.started_at?.toISOString()).toBe("2026-09-01T14:55:54.123Z");
    expect(zoned.ended_at?.toISOString()).toBe("2026-09-01T15:25:54.123Z");
  });

  it("accepts only Date objects, offset ISO timestamps, and the exact ClickHouse shape", () => {
    for (const [timestamp, expected] of [
      ["2026-09-01 14:55:54", "2026-09-01T14:55:54.000Z"],
      ["2026-09-01 14:55:54.12", "2026-09-01T14:55:54.120Z"],
      ["2026-09-01T16:55:54+02:00", "2026-09-01T14:55:54.000Z"],
    ] as const) {
      const parsed = clickHouseSourceRowSchema.parse({ ...sourceRowA, started_at: timestamp });
      expect(parsed.started_at.toISOString()).toBe(expected);
    }

    const date = new Date("2026-09-01T14:55:54.123Z");
    expect(clickHouseSourceRowSchema.parse({ ...sourceRowA, started_at: date }).started_at).toEqual(
      date,
    );

    for (const timestamp of [
      " 2026-09-01 14:55:54",
      "2026-09-01 14:55:54 UTC",
      "6-09-01 14:55:54",
      "abcd-09-01 14:55:54",
      "2026-9-01 14:55:54",
      "2026-09-1 14:55:54",
      "2026-09-01 4:55:54",
      "2026-09-01 14:5:54",
      "2026-09-01 14:55:4",
    ]) {
      expect(() =>
        clickHouseSourceRowSchema.parse({ ...sourceRowA, started_at: timestamp }),
      ).toThrow("started_at");
    }
  });
});

describe("incompatibleMemberCount", () => {
  const dedupedRow = {
    activity_id: activityA,
    user_id: userId,
    provider_id: "wahoo",
    canonical_type: "cycling",
    member_activity_ids: [activityA, activityB, activityC],
    origin_evidence: [],
    refresh_version: "12",
    is_deleted: 0,
  };

  it("counts type mismatches while ignoring absent source rows", () => {
    expect(
      incompatibleMemberCount(
        compatibilitySnapshot(
          [sourceRowA, { ...sourceRowB, canonical_type: "running" }],
          [dedupedRow],
        ),
      ),
    ).toBe(1);
  });

  it.each([
    { field: "recording_app_match", importedId: activityB, expected: 1 },
    { field: "external_id", importedId: activityB, expected: 2 },
    { field: "recording_app_match", importedId: activityC, expected: 2 },
  ])(
    "accepts only compatible member types under applicable recording-app evidence",
    ({ field, importedId, expected }) => {
      const snapshot = compatibilitySnapshot(
        [
          { ...sourceRowA, canonical_type: "stretching" },
          { ...sourceRowB, canonical_type: "yoga" },
          { ...sourceRow(activityC), canonical_type: "running" },
        ],
        [
          {
            ...dedupedRow,
            canonical_type: "stretching",
            origin_evidence: [
              {
                upstreamMemberActivityId: activityA,
                downstreamMemberActivityId: importedId,
                field,
                value: "synthetic recorder",
              },
            ],
          },
        ],
      );
      expect(incompatibleMemberCount(snapshot)).toBe(expected);
    },
  );

  const stretchingRecorder = {
    ...sourceRowA,
    provider_id: "synthetic-recorder",
    canonical_type: "stretching",
    started_at: new Date("2026-09-01T08:00:00.000Z"),
    ended_at: new Date("2026-09-01T08:06:00.000Z"),
  };
  const yogaImport = {
    ...sourceRowB,
    provider_id: "synthetic-import",
    canonical_type: "yoga",
    started_at: new Date("2026-09-01T08:01:10.000Z"),
    ended_at: new Date("2026-09-01T08:07:10.000Z"),
  };
  const yogaCopy = { ...yogaImport, activity_id: activityC, provider_id: "synthetic-copy" };
  const detachedStretching = { ...sourceRow(activityD), canonical_type: "stretching" };

  function recordingAppSnapshot(
    sources: DerivedSnapshot["sourceRows"],
    options: {
      dedupedType?: string;
      memberIds?: string[];
      upstreamId?: string;
      downstreamId?: string;
    } = {},
  ): DerivedSnapshot {
    return compatibilitySnapshot(sources, [
      {
        ...dedupedRow,
        provider_id: "synthetic-recorder",
        canonical_type: options.dedupedType ?? "stretching",
        member_activity_ids: options.memberIds ?? [activityA, activityB],
        origin_evidence: [
          {
            upstreamMemberActivityId: options.upstreamId ?? activityA,
            downstreamMemberActivityId: options.downstreamId ?? activityB,
            field: "recording_app_match",
            value: "synthetic recorder",
          },
        ],
      },
    ]);
  }

  it.each([
    {
      name: "counts an unrelated opposite-type member with a different interval",
      copyProviderId: "synthetic-copy",
      copyStartedAt: "2026-09-01T09:01:10.000Z",
      copyEndedAt: "2026-09-01T09:07:10.000Z",
      expected: 1,
    },
    {
      name: "accepts a different-provider copy with the downstream interval exactly",
      copyProviderId: "synthetic-copy",
      copyStartedAt: "2026-09-01T08:01:10.000Z",
      copyEndedAt: "2026-09-01T08:07:10.000Z",
      expected: 0,
    },
    {
      name: "counts a same-provider copy even when its interval matches the downstream",
      copyProviderId: "synthetic-import",
      copyStartedAt: "2026-09-01T08:01:10.000Z",
      copyEndedAt: "2026-09-01T08:07:10.000Z",
      expected: 1,
    },
    {
      name: "counts a different-provider copy whose start differs from the downstream",
      copyProviderId: "synthetic-copy",
      copyStartedAt: "2026-09-01T08:02:10.000Z",
      copyEndedAt: "2026-09-01T08:07:10.000Z",
      expected: 1,
    },
    {
      name: "counts a different-provider copy whose end differs from the downstream",
      copyProviderId: "synthetic-copy",
      copyStartedAt: "2026-09-01T08:01:10.000Z",
      copyEndedAt: "2026-09-01T08:08:10.000Z",
      expected: 1,
    },
  ])("$name", ({ copyProviderId, copyStartedAt, copyEndedAt, expected }) => {
    const snapshot = recordingAppSnapshot(
      [
        stretchingRecorder,
        yogaImport,
        {
          ...yogaCopy,
          provider_id: copyProviderId,
          started_at: new Date(copyStartedAt),
          ended_at: new Date(copyEndedAt),
        },
      ],
      { memberIds: [activityA, activityB, activityC] },
    );
    expect(incompatibleMemberCount(snapshot)).toBe(expected);
  });

  it.each([
    {
      name: "accepts the reciprocal yoga recording with a stretching import",
      expected: 0,
      snapshot: recordingAppSnapshot(
        [
          { ...stretchingRecorder, canonical_type: "yoga" },
          { ...yogaImport, canonical_type: "stretching" },
        ],
        { dedupedType: "yoga" },
      ),
    },
    {
      name: "counts the import when the evidence upstream is not a group member",
      expected: 1,
      snapshot: recordingAppSnapshot([stretchingRecorder, yogaImport, detachedStretching], {
        upstreamId: activityD,
      }),
    },
    {
      name: "counts the import when the evidence downstream is not a group member",
      expected: 1,
      snapshot: recordingAppSnapshot(
        [stretchingRecorder, yogaImport, { ...yogaCopy, activity_id: activityD }],
        {
          downstreamId: activityD,
        },
      ),
    },
    {
      name: "counts the import when the upstream source row is missing",
      expected: 1,
      snapshot: recordingAppSnapshot([yogaImport]),
    },
    {
      name: "counts an unrelated import when the downstream source row is missing",
      expected: 1,
      snapshot: recordingAppSnapshot([stretchingRecorder, yogaCopy], {
        memberIds: [activityA, activityB, activityC],
      }),
    },
    {
      name: "counts both records when the upstream type differs from the representative",
      expected: 2,
      snapshot: recordingAppSnapshot([
        { ...stretchingRecorder, canonical_type: "yoga" },
        yogaImport,
      ]),
    },
    {
      name: "counts the mismatched downstream and its exact-window copy when its type differs",
      expected: 2,
      snapshot: recordingAppSnapshot(
        [stretchingRecorder, { ...yogaImport, canonical_type: "running" }, yogaCopy],
        { memberIds: [activityA, activityB, activityC] },
      ),
    },
    {
      name: "counts an unrelated running member sharing the import window",
      expected: 1,
      snapshot: recordingAppSnapshot(
        [stretchingRecorder, yogaImport, { ...yogaCopy, canonical_type: "running" }],
        { memberIds: [activityA, activityB, activityC] },
      ),
    },
    {
      name: "counts a copy with no end when the import has an end",
      expected: 1,
      snapshot: recordingAppSnapshot(
        [stretchingRecorder, yogaImport, { ...yogaCopy, ended_at: null }],
        { memberIds: [activityA, activityB, activityC] },
      ),
    },
    {
      name: "counts a copy with an end when the import has no end",
      expected: 1,
      snapshot: recordingAppSnapshot(
        [stretchingRecorder, { ...yogaImport, ended_at: null }, yogaCopy],
        { memberIds: [activityA, activityB, activityC] },
      ),
    },
    {
      name: "counts a copy when neither record has an end",
      expected: 1,
      snapshot: recordingAppSnapshot(
        [stretchingRecorder, { ...yogaImport, ended_at: null }, { ...yogaCopy, ended_at: null }],
        { memberIds: [activityA, activityB, activityC] },
      ),
    },
  ])("$name", ({ expected, snapshot }) => {
    expect(incompatibleMemberCount(snapshot)).toBe(expected);
  });

  it.each(["cardio", "other"])(
    "treats a generic %s member as compatible with a specific representative",
    (genericType) => {
      expect(
        incompatibleMemberCount(
          compatibilitySnapshot(
            [sourceRowA, { ...sourceRowB, canonical_type: genericType }],
            [dedupedRow],
          ),
        ),
      ).toBe(0);
    },
  );

  it("requires provider consistency only for other activities", () => {
    expect(
      incompatibleMemberCount(
        compatibilitySnapshot(
          sourceRows.map((row, index) => ({
            ...row,
            provider_id: index === 1 ? "peloton" : "wahoo",
            canonical_type: "other",
          })),
          [{ ...dedupedRow, canonical_type: "other" }],
        ),
      ),
    ).toBe(1);
    expect(
      incompatibleMemberCount(
        compatibilitySnapshot(
          sourceRows.map((row, index) => ({
            ...row,
            provider_id: index === 1 ? "peloton" : "wahoo",
          })),
          [dedupedRow],
        ),
      ),
    ).toBe(0);
  });
});

describe("sourceRowsMatchPostgres", () => {
  const repaired = {
    id: activityA,
    repaired: {
      timezone: "America/New_York",
      startUtcOffsetMinutes: -240,
      endUtcOffsetMinutes: -240,
      localTimeSource: "provider_timezone",
    },
  };
  const mirrored = {
    ...sourceRowA,
    timezone: repaired.repaired.timezone,
    start_utc_offset_minutes: repaired.repaired.startUtcOffsetMinutes,
    end_utc_offset_minutes: repaired.repaired.endUtcOffsetMinutes,
    local_time_source: repaired.repaired.localTimeSource,
  };

  it("requires a live source row with every repaired local-time field", () => {
    expect(sourceRowsMatchPostgres([mirrored], [repaired])).toBe(true);
    expect(sourceRowsMatchPostgres([], [repaired])).toBe(false);
    for (const mismatch of [
      { is_deleted: 1 },
      { timezone: null },
      { start_utc_offset_minutes: -300 },
      { end_utc_offset_minutes: -300 },
      { local_time_source: "provider_offset" },
    ]) {
      expect(sourceRowsMatchPostgres([{ ...mirrored, ...mismatch }], [repaired])).toBe(false);
    }
  });

  it("requires repaired Strong timestamps to reach the Postgres mirror", () => {
    const timestampRepair = {
      ...repaired,
      startedAt: "2026-01-15T07:55:54.000Z",
      endedAt: "2026-01-15T08:25:54.000Z",
      repairedStartedAt: "2026-01-15T15:55:54.000Z",
      repairedEndedAt: "2026-01-15T16:25:54.000Z",
    };
    const timestampMirror = {
      ...mirrored,
      started_at: new Date(timestampRepair.repairedStartedAt),
      ended_at: new Date(timestampRepair.repairedEndedAt),
    };

    expect(sourceRowsMatchPostgres([timestampMirror], [timestampRepair])).toBe(true);
    expect(
      sourceRowsMatchPostgres(
        [{ ...timestampMirror, started_at: new Date(timestampRepair.startedAt) }],
        [timestampRepair],
      ),
    ).toBe(false);
    expect(
      sourceRowsMatchPostgres(
        [{ ...timestampMirror, ended_at: new Date(timestampRepair.endedAt) }],
        [timestampRepair],
      ),
    ).toBe(false);
  });

  it("distinguishes a repaired null end time from an omitted end-time repair", () => {
    const openEndedRepair = {
      ...repaired,
      endedAt: "2026-01-15T08:25:54.000Z",
      repairedEndedAt: null,
    };

    expect(sourceRowsMatchPostgres([{ ...mirrored, ended_at: null }], [openEndedRepair])).toBe(
      true,
    );
    expect(
      sourceRowsMatchPostgres(
        [{ ...mirrored, ended_at: new Date(openEndedRepair.endedAt) }],
        [openEndedRepair],
      ),
    ).toBe(false);
  });
});

describe("assertActivityIntegrityRebuild", () => {
  const refreshedVersion = "20";
  const before = { ...compatibilitySnapshot([], []), highestVersion: "12" };
  const after: DerivedSnapshot = {
    sourceRows: [sourceRowA, sourceRowB].map((row) => ({
      ...row,
      refresh_version: refreshedVersion,
    })),
    matchRows: [{ ...matchAB, refresh_version: refreshedVersion }],
    groupRows: [activityA, activityB].map((activityId) => ({
      activity_id: activityId,
      group_id: activityA,
      refresh_version: refreshedVersion,
      is_deleted: 0,
    })),
    dedupedRows: [
      {
        activity_id: activityA,
        user_id: userId,
        provider_id: "wahoo",
        canonical_type: "cycling",
        member_activity_ids: [activityA, activityB],
        origin_evidence: [],
        refresh_version: refreshedVersion,
        is_deleted: 0,
      },
    ],
    memberRows: [activityA, activityB].map((memberActivityId) => ({
      activity_id: activityA,
      user_id: userId,
      member_activity_id: memberActivityId,
      refresh_version: refreshedVersion,
      is_deleted: 0,
    })),
    sensorSampleRows: [
      { activity_id: activityA, user_id: userId, refresh_version: refreshedVersion, is_deleted: 0 },
    ],
    sensorSummaryRows: [
      { activity_id: activityA, user_id: userId, refresh_version: refreshedVersion, is_deleted: 0 },
    ],
    summaryRows: [
      { activity_id: activityA, user_id: userId, refresh_version: refreshedVersion, is_deleted: 0 },
    ],
    components: [{ groupId: activityA, memberActivityIds: [activityA, activityB] }],
    highestVersion: refreshedVersion,
    activityIds: [activityA, activityB],
  };

  it("accepts fresh, internally consistent rows from every captured model", () => {
    expect(() => assertActivityIntegrityRebuild(before, after)).not.toThrow();
  });

  it("rejects stale activity sensor samples", () => {
    const staleSensorSampleSnapshot = {
      ...after,
      sensorSampleRows: [
        { activity_id: activityA, user_id: userId, refresh_version: "12", is_deleted: 0 },
      ],
    };

    expect(() => assertActivityIntegrityRebuild(before, staleSensorSampleSnapshot)).toThrow(
      "activity integrity rebuild left stale activity_sensor_sample rows",
    );
  });

  it.each([
    ["activity_source_records", "sourceRows"],
    ["activity_duplicate_matches", "matchRows"],
    ["activity_duplicate_groups", "groupRows"],
    ["deduped_activities", "dedupedRows"],
    ["deduped_activity_members", "memberRows"],
    ["activity_sensor_summary_rows", "sensorSummaryRows"],
    ["activity_summary_rows", "summaryRows"],
  ] as const)("rejects stale %s rows", (model, collection) => {
    const stale = {
      ...after,
      [collection]: after[collection].map((row, index) =>
        index === 0 ? { ...row, refresh_version: "12" } : row,
      ),
    };
    expect(() => assertActivityIntegrityRebuild(before, stale)).toThrow(
      `activity integrity rebuild left stale ${model} rows`,
    );
  });

  it("rejects inconsistent component membership, member mappings, and summary ownership", () => {
    expect(() =>
      assertActivityIntegrityRebuild(before, {
        ...after,
        components: [{ groupId: activityA, memberActivityIds: [activityA] }],
      }),
    ).toThrow("inconsistent canonical components");
    expect(() =>
      assertActivityIntegrityRebuild(before, {
        ...after,
        memberRows: after.memberRows.slice(0, 1),
      }),
    ).toThrow("inconsistent member mappings");
    expect(() =>
      assertActivityIntegrityRebuild(before, {
        ...after,
        summaryRows: [
          {
            activity_id: activityC,
            user_id: userId,
            refresh_version: refreshedVersion,
            is_deleted: 0,
          },
        ],
      }),
    ).toThrow("summary for a non-canonical activity");
    expect(() =>
      assertActivityIntegrityRebuild(before, {
        ...after,
        sensorSampleRows: [
          {
            activity_id: activityC,
            user_id: userId,
            refresh_version: refreshedVersion,
            is_deleted: 0,
          },
        ],
      }),
    ).toThrow("summary for a non-canonical activity");
  });
});

describe("waitForPostgresMirror", () => {
  const repaired = {
    id: activityA,
    repaired: {
      timezone: null,
      startUtcOffsetMinutes: -240,
      endUtcOffsetMinutes: -240,
      localTimeSource: "provider_offset",
    },
  };
  const mirrored = {
    ...sourceRowA,
    timezone: null,
    start_utc_offset_minutes: -240,
    end_utc_offset_minutes: -240,
    local_time_source: "provider_offset",
  };

  it("polls until every changed activity is mirrored", async () => {
    const query = vi
      .fn()
      .mockResolvedValueOnce({ json: async () => [] })
      .mockResolvedValueOnce({ json: async () => [mirrored] });
    const sleep = vi.fn(async () => undefined);
    const monotonicNow = vi.fn().mockReturnValueOnce(0).mockReturnValueOnce(1);

    await waitForPostgresMirror({ query }, userId, [repaired], {
      cdcReadinessTimeoutMs: 10,
      cdcReadinessPollIntervalMs: 3,
      monotonicNow,
      sleep,
    });

    expect(query).toHaveBeenCalledTimes(2);
    expect(query.mock.calls[0]?.[0].query_params).toEqual({ userId, activityIds: [activityA] });
    expect(sleep).toHaveBeenCalledWith(3);
  });

  it("accepts explicit ClickHouse nulls when optional audit evidence is absent", async () => {
    const query = vi.fn().mockResolvedValue({
      json: async () => [
        {
          ...mirrored,
          rejected_provider_timezone: null,
          rejected_provider_start_utc_offset_minutes: null,
          rejected_provider_end_utc_offset_minutes: null,
        },
      ],
    });
    const sleep = vi.fn(async () => undefined);
    const monotonicNow = vi.fn().mockReturnValueOnce(0).mockReturnValueOnce(10);

    await waitForPostgresMirror({ query }, userId, [repaired], {
      cdcReadinessTimeoutMs: 10,
      cdcReadinessPollIntervalMs: 3,
      monotonicNow,
      sleep,
    });

    expect(query).toHaveBeenCalledTimes(1);
    expect(sleep).not.toHaveBeenCalled();
  });

  it.each([
    ["timezone", { rejected_provider_timezone: null }],
    ["start offset", { rejected_provider_start_utc_offset_minutes: null }],
    ["end offset", { rejected_provider_end_utc_offset_minutes: null }],
  ])("waits while rejected provider %s audit evidence is stale", async (_label, mismatch) => {
    const auditedRepair = {
      ...repaired,
      repaired: {
        ...repaired.repaired,
        rejectedProviderTimezone: "Etc/GMT+4",
        rejectedProviderStartUtcOffsetMinutes: -240,
        rejectedProviderEndUtcOffsetMinutes: -240,
      },
    };
    const auditedMirror = {
      ...mirrored,
      rejected_provider_timezone: "Etc/GMT+4",
      rejected_provider_start_utc_offset_minutes: -240,
      rejected_provider_end_utc_offset_minutes: -240,
    };
    const query = vi
      .fn()
      .mockResolvedValueOnce({ json: async () => [{ ...auditedMirror, ...mismatch }] })
      .mockResolvedValueOnce({ json: async () => [auditedMirror] });
    const sleep = vi.fn(async () => undefined);
    const monotonicNow = vi.fn().mockReturnValueOnce(0).mockReturnValueOnce(1);

    await waitForPostgresMirror({ query }, userId, [auditedRepair], {
      cdcReadinessTimeoutMs: 10,
      cdcReadinessPollIntervalMs: 3,
      monotonicNow,
      sleep,
    });

    expect(query).toHaveBeenCalledTimes(2);
    expect(sleep).toHaveBeenCalledWith(3);
  });

  it("fails at the configured deadline without sleeping again", async () => {
    const query = vi.fn().mockResolvedValue({ json: async () => [] });
    const sleep = vi.fn(async () => undefined);
    const monotonicNow = vi.fn().mockReturnValueOnce(5).mockReturnValueOnce(15);

    await expect(
      waitForPostgresMirror({ query }, userId, [repaired], {
        cdcReadinessTimeoutMs: 10,
        cdcReadinessPollIntervalMs: 3,
        monotonicNow,
        sleep,
      }),
    ).rejects.toThrow("did not publish 1 repaired activities within 10ms");
    expect(sleep).not.toHaveBeenCalled();
  });
});
