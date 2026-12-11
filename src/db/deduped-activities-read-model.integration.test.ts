import { randomBytes, randomUUID } from "node:crypto";
import { createClient } from "@clickhouse/client";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { z } from "zod";
import { createSourceActivitySql } from "./activity-payload-dbt-source-test-helpers.ts";
import { buildActivityOriginViewSql } from "./clickhouse-activity-origin.ts";
import { buildActivitySummaryRowsTableSql } from "./clickhouse-activity-summary.ts";
import {
  activityId,
  dedupedActivitiesWorkReuseReadRowsLimit,
  dedupedActivitiesWorkReuseSampleCount,
  groupId,
  linkedActivityId,
  priorOnlyGroupId,
  renderDedupedActivitiesSelectSql,
  requireClickHouseUrl,
  requireClient,
  runDedupedActivitiesWorkReuseDbtAppend,
  seedDedupedActivitiesWorkReuseFixture,
  seedMissingSourceNameFixture,
  seedNamedTimezoneContextFixture,
  seedSensorBearingRepresentativeFixture,
  seedSpecificActivityTypeFixture,
  testUserId,
  waitForClickHouse,
} from "./deduped-activities-test-helpers.ts";
import { extractCteSql, readModelSql, renderDbtModelSql } from "./read-model-sql-test-helpers.ts";

type ClickHouseClient = ReturnType<typeof createClient>;

interface SourceLinkRow {
  providerId: string;
  sourceLinkCount: number;
  subsource: string;
}

interface ActivityTypeRow {
  activityType: string;
  activityId: string;
  providerId: string;
  providerType: string;
}

interface LocalTimeContextRow {
  endUtcOffsetMinutes: number | null;
  localTimeSource: string;
  startUtcOffsetMinutes: number | null;
  timezone: string | null;
}

describe("deduped_activities read model", () => {
  let client: ClickHouseClient | undefined;
  const targetSchema = `analytics_deduped_activities_test_${randomBytes(6).toString("hex")}`;

  beforeAll(async () => {
    client = createClient({
      url: requireClickHouseUrl(),
      request_timeout: 120_000,
    });
    await waitForClickHouse(client);
  }, 120_000);

  afterAll(async () => {
    if (client) {
      await client.command({ query: `DROP DATABASE IF EXISTS ${targetSchema} SYNC` });
      await client.close();
    }
  });

  it.each(["climbing_log", "climbing"])(
    "keeps a surviving recording visible with an absent %s member",
    async (providerType) => {
      const activeClient = requireClient(client);
      await seedSpecificActivityTypeFixture(
        activeClient,
        targetSchema,
        "climbing",
        "climbing",
        "climbing",
      );
      await activeClient.command({
        query: `ALTER TABLE ${targetSchema}.activity_source_records UPDATE is_deleted=1 WHERE activity_id='${activityId}' SETTINGS mutations_sync=2`,
      });
      await activeClient.insert({
        table: `${targetSchema}.source_activity`,
        format: "JSONEachRow",
        values: [
          {
            id: activityId,
            user_id: testUserId,
            provider_id: "kilter",
            provider_type: providerType,
            external_id: "log:one",
            provider_absent_at: "2026-07-06 00:00:00",
            created_at: "2026-07-05 15:00:00",
          },
        ],
      });
      const result = await activeClient.query({
        query: renderDedupedActivitiesSelectSql(targetSchema),
        format: "JSONEachRow",
      });
      const rows = z
        .array(z.object({ activity_id: z.string(), ended_at: z.string().nullable() }))
        .parse(await result.json());
      expect(rows).toEqual([{ activity_id: groupId, ended_at: "2026-07-05 17:00:00.000000" }]);
    },
  );

  it.each([false, true])(
    "keeps Peloton visible after WHOOP removal and revives an inactive group, scoped=%s",
    async (scoped) => {
      const activeClient = requireClient(client);
      await seedSpecificActivityTypeFixture(activeClient, targetSchema, "cycling", "cycling");
      const refresh = () =>
        activeClient.command({
          query: `INSERT INTO ${targetSchema}.deduped_activities ${renderDedupedActivitiesSelectSql(targetSchema, scoped ? [groupId] : undefined)}`,
        });
      const readGroup = async () => {
        const result = await activeClient.query({
          query: `SELECT activity_id, provider_id, name, source_providers,
            source_external_ids, absent_source_external_ids, is_deleted
            FROM ${targetSchema}.deduped_activities FINAL`,
          format: "JSONEachRow",
        });
        return result.json();
      };
      const readReplayTimestamp = async () => {
        const result = await activeClient.query({
          query: `SELECT toString(toUnixTimestamp64Nano(sensor_replay_at)) AS replay_timestamp,
            sensor_replay_at = refreshed_at AS matches_refresh
            FROM ${targetSchema}.deduped_activities FINAL`,
          format: "JSONEachRow",
        });
        const [group] = z
          .tuple([z.object({ replay_timestamp: z.string(), matches_refresh: z.literal(1) })])
          .parse(await result.json());
        return BigInt(group.replay_timestamp);
      };
      await refresh();
      const firstReplayTimestamp = await readReplayTimestamp();
      await activeClient.command({
        query: `ALTER TABLE ${targetSchema}.activity_source_records UPDATE is_deleted = 1
          WHERE activity_id = '${linkedActivityId}' SETTINGS mutations_sync = 2`,
      });
      await activeClient.insert({
        table: `${targetSchema}.source_activity`,
        format: "JSONEachRow",
        values: [
          {
            id: linkedActivityId,
            group_id: groupId,
            user_id: testUserId,
            provider_id: "whoop",
            provider_type: "cycling",
            external_id: "whoop-rock-climbing-workout",
            provider_absent_at: "2026-07-06 00:00:00",
            created_at: "2026-07-05 15:00:00",
          },
        ],
      });
      await refresh();
      const visible = {
        activity_id: groupId,
        provider_id: "peloton",
        name: "Power Zone Ride",
        source_providers: ["peloton"],
        source_external_ids: [expect.objectContaining({ providerId: "peloton" })],
        absent_source_external_ids: [
          expect.objectContaining({
            providerId: "whoop",
            memberActivityId: linkedActivityId,
            providerAbsentAt: "2026-07-06 00:00:00.000000",
          }),
        ],
        is_deleted: 0,
      };
      expect(await readGroup()).toEqual([visible]);
      const memberRemovedAt = await readReplayTimestamp();
      expect(memberRemovedAt).toBeGreaterThan(firstReplayTimestamp);
      await activeClient.command({
        query: `ALTER TABLE ${targetSchema}.activity_source_records UPDATE is_deleted = 1
          WHERE activity_id = '${activityId}' SETTINGS mutations_sync = 2`,
      });
      await refresh();
      expect(await readGroup()).toEqual([
        expect.objectContaining({ activity_id: groupId, is_deleted: 1 }),
      ]);
      const deletedAt = await readReplayTimestamp();
      expect(deletedAt).toBeGreaterThan(memberRemovedAt);
      await activeClient.command({
        query: `ALTER TABLE ${targetSchema}.activity_source_records UPDATE is_deleted = 0
          WHERE activity_id = '${activityId}' SETTINGS mutations_sync = 2`,
      });
      await refresh();
      expect(await readGroup()).toEqual([visible]);
      expect(await readReplayTimestamp()).toBeGreaterThan(deletedAt);
    },
  );

  it.each([
    { pointOnly: false, missingEnd: false },
    { pointOnly: false, missingEnd: true },
    { pointOnly: true, missingEnd: true },
  ])(
    "uses recording bounds or log-only session bounds: $pointOnly/$missingEnd",
    async ({ pointOnly, missingEnd }) => {
      const activeClient = requireClient(client);
      await seedSpecificActivityTypeFixture(
        activeClient,
        targetSchema,
        "climbing",
        "climbing",
        "climbing",
      );
      const refresh = () =>
        activeClient.command({
          query: `INSERT INTO ${targetSchema}.deduped_activities ${renderDedupedActivitiesSelectSql(targetSchema)}`,
        });
      await refresh();
      await activeClient.command({ query: `TRUNCATE TABLE ${targetSchema}.deduped_sensor` });
      await activeClient.command({
        query: `ALTER TABLE ${targetSchema}.activity_source_records UPDATE
      provider_id = if(activity_id = toUUID('${activityId}'), 'kilter', 'whoop'),
      provider_type = if(activity_id = toUUID('${activityId}') OR ${pointOnly ? 1 : 0}, 'climbing_log', 'climbing'),
      started_at = if(activity_id = toUUID('${activityId}'), toDateTime64('2026-07-05 15:59:00',6,'UTC'), started_at),
      ended_at = if(activity_id = toUUID('${activityId}') OR ${missingEnd ? 1 : 0}, NULL, ended_at)
      WHERE 1 SETTINGS mutations_sync = 2`,
      });
      await refresh();
      const result = await activeClient.query({
        query: `SELECT *, toUInt8(sensor_replay_at = refreshed_at) AS replay_advanced
          FROM ${targetSchema}.deduped_activities FINAL`,
        format: "JSONEachRow",
      });
      const rows = z
        .array(
          z.object({
            started_at: z.string(),
            ended_at: z.string().nullable(),
            provider_type: z.string(),
            source_providers: z.array(z.string()),
            member_activity_ids: z.array(z.string()),
            replay_advanced: z.union([z.literal(0), z.literal(1)]),
          }),
        )
        .parse(await result.json());
      expect(rows).toEqual([
        {
          started_at: pointOnly ? "2026-07-05 15:59:00.000000" : "2026-07-05 16:00:00.000000",
          ended_at: pointOnly
            ? "2026-07-05 16:00:00.000000"
            : missingEnd
              ? null
              : "2026-07-05 17:00:00.000000",
          provider_type: pointOnly ? "climbing_log" : "climbing",
          source_providers: ["kilter", "whoop"],
          member_activity_ids: [activityId, linkedActivityId],
          replay_advanced: pointOnly || missingEnd ? 1 : 0,
        },
      ]);
    },
  );

  it.each(["Afternoon run", " Afternoon run ", null, "", "   "])(
    "uses primary title %s independently of representative fields",
    async (primaryTitle) => {
      const expectedTitle = primaryTitle?.trim() ? primaryTitle : null;
      const activeClient = requireClient(client);
      await seedSpecificActivityTypeFixture(
        activeClient,
        targetSchema,
        "running",
        "walking",
        "walking",
      );
      await activeClient.command({ query: `TRUNCATE TABLE ${targetSchema}.deduped_sensor` });
      await activeClient.command({
        query: `INSERT INTO ${targetSchema}.deduped_sensor
      (user_id, provider_id, recorded_at, channel)
      VALUES ('${testUserId}', 'peloton', '2026-07-05 16:05:00', 'heart_rate')`,
      });
      await activeClient.command({
        query: `ALTER TABLE ${targetSchema}.activity_source_records UPDATE
      provider_id = if(activity_id = toUUID('${linkedActivityId}'), 'apple_health', provider_id),
      canonical_type = if(activity_id = toUUID('${linkedActivityId}'), 'running', canonical_type),
      source_name = if(activity_id = toUUID('${linkedActivityId}'), 'Asher’s Apple Watch', source_name),
      name = if(activity_id = toUUID('${linkedActivityId}'), {primaryTitle:Nullable(String)}, '40 min 58 sec Walking')
      WHERE 1 SETTINGS mutations_sync = 2`,
        query_params: { primaryTitle },
      });

      const result = await activeClient.query({
        query: renderDedupedActivitiesSelectSql(targetSchema),
        format: "JSONEachRow",
      });
      const rows = z
        .array(
          z.object({
            activity_id: z.string(),
            representative_activity_id: z.string(),
            primary_activity_id: z.string(),
            primary_canonical_type: z.string(),
            canonical_type: z.string(),
            name: z.string().nullable(),
          }),
        )
        .parse(await result.json());
      expect(rows).toEqual([
        {
          activity_id: groupId,
          representative_activity_id: activityId,
          primary_activity_id: linkedActivityId,
          primary_canonical_type: "running",
          canonical_type: "walking",
          name: expectedTitle,
        },
      ]);

      await activeClient.command({
        query: `INSERT INTO ${targetSchema}.deduped_activities ${renderDedupedActivitiesSelectSql(targetSchema)}`,
      });
      const legacyFields = `SELECT * EXCEPT(primary_activity_id,name),activity_id AS id,
      representative_activity_id AS primary_activity_id,'Secondary display title' AS name
      FROM ${targetSchema}.deduped_activities FINAL WHERE is_deleted = 0`;
      await activeClient.command({
        query: buildActivityOriginViewSql(legacyFields, true).replaceAll(
          "analytics.",
          `${targetSchema}.`,
        ),
      });
      const sourceTitle = await activeClient.query({
        query: `SELECT name, primary_canonical_type FROM ${targetSchema}.v_activity`,
        format: "JSONEachRow",
      });
      expect(
        z
          .array(z.object({ name: z.string().nullable(), primary_canonical_type: z.string() }))
          .parse(await sourceTitle.json()),
      ).toEqual([{ name: expectedTitle, primary_canonical_type: "running" }]);
    },
  );

  it("keeps primary title and type in cycling rows while representative metrics remain cycling", async () => {
    const activeClient = requireClient(client);
    await seedSpecificActivityTypeFixture(activeClient, targetSchema, "running", "cycling");
    await activeClient.command({ query: `TRUNCATE TABLE ${targetSchema}.deduped_sensor` });
    await activeClient.command({
      query: `INSERT INTO ${targetSchema}.deduped_sensor (user_id,provider_id,recorded_at,channel)
      VALUES ('${testUserId}','peloton','2026-07-05 16:05:00','heart_rate')`,
    });
    await activeClient.command({
      query: `ALTER TABLE ${targetSchema}.activity_source_records UPDATE
      provider_id = if(activity_id = toUUID('${linkedActivityId}'),'apple_health',provider_id),
      canonical_type = if(activity_id = toUUID('${linkedActivityId}'),'running',canonical_type),
      source_name = if(activity_id = toUUID('${linkedActivityId}'),'Asher’s Apple Watch',source_name),
      name = if(activity_id = toUUID('${linkedActivityId}'),NULL,'Secondary cycling title')
      WHERE 1 SETTINGS mutations_sync = 2`,
    });
    await activeClient.command({
      query: `INSERT INTO ${targetSchema}.deduped_activities ${renderDedupedActivitiesSelectSql(targetSchema)}`,
    });
    await activeClient.command({
      query: buildActivitySummaryRowsTableSql().replaceAll("analytics.", `${targetSchema}.`),
    });
    await activeClient.command({
      query: `INSERT INTO ${targetSchema}.activity_summary_rows
      (activity_id,user_id,canonical_type,provider_type,name,started_at,ended_at,refresh_version,is_deleted,refreshed_at)
      VALUES ('${groupId}','${testUserId}','cycling','cycling','Stale secondary title',
        '2026-07-05 16:00:00','2026-07-05 17:00:00',1,0,now64(9))`,
    });
    await activeClient.command({
      query: `CREATE TABLE ${targetSchema}.activity_aerobic_efficiency (
      activity_id UUID,user_id UUID,max_hr Nullable(Int16),avg_power_z2 Nullable(Float64),
      avg_hr_z2 Nullable(Float64),efficiency_factor Nullable(Float64),z2_samples Nullable(Int32),
      is_deleted UInt8,refresh_version UInt64,refreshed_at DateTime64(9,'UTC')
      ) ENGINE = ReplacingMergeTree(refresh_version) ORDER BY (user_id,activity_id)`,
    });

    const query = renderDbtModelSql(readModelSql("cycling_activity.sql"), {
      isIncremental: false,
    })
      .replaceAll("{{ ref('activity_summary_rows') }}", `${targetSchema}.activity_summary_rows`)
      .replaceAll("{{ ref('deduped_activities') }}", `${targetSchema}.deduped_activities`)
      .replaceAll(
        "{{ ref('activity_aerobic_efficiency') }}",
        `${targetSchema}.activity_aerobic_efficiency`,
      )
      .concat("\nSETTINGS max_threads = 1, join_use_nulls = 1");
    const result = await activeClient.query({ query, format: "JSONEachRow" });
    expect(
      z
        .array(
          z.object({
            canonical_type: z.string(),
            primary_canonical_type: z.string(),
            activity_name: z.string().nullable(),
          }),
        )
        .parse(await result.json()),
    ).toEqual([
      { canonical_type: "cycling", primary_canonical_type: "running", activity_name: null },
    ]);
  });

  it("updates origin attribution incrementally without changing merged fields or unchanged rebuild versions", async () => {
    const activeClient = requireClient(client);
    await seedSpecificActivityTypeFixture(activeClient, targetSchema, "cycling", "cycling");
    await activeClient.command({
      query: `ALTER TABLE ${targetSchema}.activity_source_records UPDATE
      provider_id = if(activity_id = toUUID('${activityId}'), 'garmin', 'apple_health'),
      source_name = if(activity_id = toUUID('${activityId}'), 'Garmin Edge 530', 'Garmin'),
      raw = if(activity_id = toUUID('${activityId}'), '{"stable":true}', '{"sourceBundle":"com.strava.strava"}')
      WHERE 1 SETTINGS mutations_sync = 2`,
    });
    const build = async () => {
      await activeClient.command({
        query: `INSERT INTO ${targetSchema}.deduped_activities ${renderDedupedActivitiesSelectSql(targetSchema)}`,
      });
    };
    const read = async () => {
      const result = await activeClient.query({
        query: `SELECT * FROM ${targetSchema}.deduped_activities FINAL WHERE is_deleted=0`,
        format: "JSONEachRow",
      });
      const rows = z.array(z.record(z.string(), z.unknown())).parse(await result.json());
      if (rows.length !== 1 || !rows[0]) throw new Error("Expected one activity group");
      return rows[0];
    };
    const selectedFields = (row: Record<string, unknown>) =>
      Object.fromEntries(
        Object.entries(row).filter(
          ([key]) =>
            !new Set([
              "primary_activity_id",
              "primary_provider_id",
              "primary_source_name",
              "primary_canonical_type",
              "origin_candidate_member_ids",
              "origin_evidence",
              "refresh_version",
              "refreshed_at",
            ]).has(key),
        ),
      );
    await build();
    const before = await read();
    expect(before.primary_activity_id).toBeNull();
    await activeClient.command({
      query: `ALTER TABLE ${targetSchema}.activity_source_records UPDATE raw='{}'
      WHERE activity_id=toUUID('${linkedActivityId}') SETTINGS mutations_sync=2`,
    });
    await build();
    const after = await read();
    expect(after.primary_activity_id).toBe(activityId);
    expect(selectedFields(after)).toEqual(selectedFields(before));
    expect(BigInt(String(after.refresh_version))).toBeGreaterThan(
      BigInt(String(before.refresh_version)),
    );
    await build();
    expect(await read()).toEqual(after);
    await activeClient.command({
      query: `ALTER TABLE ${targetSchema}.activity_source_records UPDATE priority=0,name='Edited downstream title'
      WHERE activity_id=toUUID('${linkedActivityId}') SETTINGS mutations_sync=2`,
    });
    await build();
    const fieldUpdate = await read();
    expect(fieldUpdate.primary_activity_id).toBe(activityId);
    expect(fieldUpdate.name).toBe("Power Zone Ride");
    expect(fieldUpdate.activity_id).toBe(groupId);
  });

  it("resolves late originals and removed members while preserving group identity and legacy fields", async () => {
    const activeClient = requireClient(client);
    await seedSpecificActivityTypeFixture(activeClient, targetSchema, "cycling", "cycling");
    await activeClient.command({
      query: `ALTER TABLE ${targetSchema}.activity_source_records UPDATE
      provider_id=if(activity_id=toUUID('${activityId}'),'garmin','strava'),source_name='Garmin Edge 530',
      is_deleted=if(activity_id=toUUID('${activityId}'),1,0) WHERE 1 SETTINGS mutations_sync=2`,
    });
    const build = async () => {
      await activeClient.command({
        query: `INSERT INTO ${targetSchema}.deduped_activities ${renderDedupedActivitiesSelectSql(targetSchema)}`,
      });
    };
    const read = async () => {
      const result = await activeClient.query({
        query: `SELECT toString(activity_id) AS id,toString(primary_activity_id) AS primary
        FROM ${targetSchema}.deduped_activities FINAL WHERE is_deleted=0`,
        format: "JSONEachRow",
      });
      return z
        .array(z.object({ id: z.string(), primary: z.string().nullable() }))
        .parse(await result.json());
    };
    await build();
    expect(await read()).toEqual([{ id: groupId, primary: linkedActivityId }]);
    await activeClient.command({
      query: `ALTER TABLE ${targetSchema}.activity_source_records UPDATE is_deleted=0
      WHERE activity_id=toUUID('${activityId}') SETTINGS mutations_sync=2`,
    });
    await build();
    expect(await read()).toEqual([{ id: groupId, primary: activityId }]);
    const legacyQuery = `SELECT * EXCEPT(primary_activity_id,name),activity_id AS id,
      representative_activity_id AS primary_activity_id,'Legacy display title' AS name
      FROM ${targetSchema}.deduped_activities FINAL WHERE is_deleted=0`;
    await activeClient.command({
      query: buildActivityOriginViewSql(legacyQuery).replaceAll("analytics.", `${targetSchema}.`),
    });
    const legacy = await activeClient.query({
      query: `SELECT toString(id) AS id,toString(primary_activity_id) AS primary,name
      FROM ${targetSchema}.v_activity`,
      format: "JSONEachRow",
    });
    expect(
      z
        .array(z.object({ id: z.string(), primary: z.string().nullable(), name: z.string() }))
        .parse(await legacy.json()),
    ).toEqual([{ id: groupId, primary: activityId, name: "Legacy display title" }]);
    await activeClient.command({ query: `DROP VIEW ${targetSchema}.v_activity` });
    const changedMembership = `SELECT * EXCEPT(primary_activity_id,name,member_activity_ids),activity_id AS id,
      representative_activity_id AS primary_activity_id,'Legacy display title' AS name,
      [toUUID('${linkedActivityId}')] AS member_activity_ids
      FROM ${targetSchema}.deduped_activities FINAL WHERE is_deleted=0`;
    await activeClient.command({
      query: buildActivityOriginViewSql(changedMembership).replaceAll(
        "analytics.",
        `${targetSchema}.`,
      ),
    });
    const stale = await activeClient.query({
      query: `SELECT toString(primary_activity_id) AS primary,length(origin_evidence) AS evidenceCount
      FROM ${targetSchema}.v_activity`,
      format: "JSONEachRow",
    });
    expect(
      z
        .array(z.object({ primary: z.string().nullable(), evidenceCount: z.number() }))
        .parse(await stale.json()),
    ).toEqual([{ primary: null, evidenceCount: 0 }]);
    await activeClient.command({
      query: `ALTER TABLE ${targetSchema}.activity_source_records UPDATE is_deleted=1
      WHERE activity_id=toUUID('${activityId}') SETTINGS mutations_sync=2`,
    });
    await build();
    expect(await read()).toEqual([{ id: groupId, primary: linkedActivityId }]);
  });

  it("materializes source links when source name fields are absent", async () => {
    const activeClient = requireClient(client);
    await seedMissingSourceNameFixture(activeClient, targetSchema);

    await activeClient.command({
      query: `INSERT INTO ${targetSchema}.deduped_activities
${renderDedupedActivitiesSelectSql(targetSchema)}`,
    });

    const result = await activeClient.query({
      query: `SELECT
          length(source_external_ids) AS sourceLinkCount,
          source_external_ids[1]['providerId'] AS providerId,
          source_external_ids[1]['subsource'] AS subsource
        FROM ${targetSchema}.deduped_activities FINAL
        WHERE activity_id = {activityId:UUID}
          AND is_deleted = 0`,
      query_params: { activityId: groupId },
      format: "JSONEachRow",
    });
    const rows = await result.json<SourceLinkRow>();

    expect(rows).toEqual([{ providerId: "peloton", sourceLinkCount: 1, subsource: "" }]);

    const localTimeResult = await activeClient.query({
      query: `SELECT
          timezone,
          start_utc_offset_minutes AS startUtcOffsetMinutes,
          end_utc_offset_minutes AS endUtcOffsetMinutes,
          local_time_source AS localTimeSource
        FROM ${targetSchema}.deduped_activities FINAL
        WHERE activity_id = {activityId:UUID}
          AND is_deleted = 0`,
      query_params: { activityId: groupId },
      format: "JSONEachRow",
    });
    const localTimeRows = await localTimeResult.json<LocalTimeContextRow>();

    expect(localTimeRows).toEqual([
      {
        endUtcOffsetMinutes: -420,
        localTimeSource: "provider_timezone",
        startUtcOffsetMinutes: -480,
        timezone: "America/Los_Angeles",
      },
    ]);
  }, 180_000);

  it("preserves unknown end times and uses only recorded end times across members", async () => {
    const activeClient = requireClient(client);
    await seedSpecificActivityTypeFixture(activeClient, targetSchema, "cycling", "cycling");
    await activeClient.command({
      query: `ALTER TABLE ${targetSchema}.activity_source_records UPDATE ended_at = NULL WHERE 1 SETTINGS mutations_sync = 2`,
    });
    const readGroups = async () => {
      const result = await activeClient.query({
        query: renderDedupedActivitiesSelectSql(targetSchema),
        format: "JSONEachRow",
      });
      return result.json();
    };
    expect(await readGroups()).toEqual([expect.objectContaining({ ended_at: null })]);

    await activeClient.command({
      query: `ALTER TABLE ${targetSchema}.activity_source_records
      UPDATE ended_at = toDateTime64('2026-07-05 17:00:00', 6, 'UTC')
      WHERE activity_id = '${linkedActivityId}' SETTINGS mutations_sync = 2`,
    });
    expect(await readGroups()).toEqual([
      expect.objectContaining({ ended_at: "2026-07-05 17:00:00.000000" }),
    ]);
  });

  it("prefers specific canonical and provider type evidence over provider priority", async () => {
    const activeClient = requireClient(client);
    await seedSpecificActivityTypeFixture(activeClient, targetSchema);

    await activeClient.command({
      query: `INSERT INTO ${targetSchema}.deduped_activities
${renderDedupedActivitiesSelectSql(targetSchema)}`,
    });

    const result = await activeClient.query({
      query: `SELECT
          toString(activity_id) AS activityId,
          provider_id AS providerId,
          canonical_type AS activityType,
          provider_type AS providerType
        FROM ${targetSchema}.deduped_activities FINAL
        WHERE is_deleted = 0`,
      format: "JSONEachRow",
    });
    const rows = await result.json<ActivityTypeRow>();

    expect(rows).toEqual([
      {
        activityId: groupId,
        providerId: "whoop",
        activityType: "cycling",
        providerType: "commuting",
      },
    ]);
  }, 180_000);

  it("prefers a sensor-bearing member when type evidence is tied", async () => {
    const activeClient = requireClient(client);
    await seedSensorBearingRepresentativeFixture(activeClient, targetSchema);

    await activeClient.command({
      query: `INSERT INTO ${targetSchema}.deduped_activities
${renderDedupedActivitiesSelectSql(targetSchema)}`,
    });

    const result = await activeClient.query({
      query: `SELECT toString(activity_id) AS activityId, provider_id AS providerId,
          canonical_type AS activityType, provider_type AS providerType
        FROM ${targetSchema}.deduped_activities FINAL
        WHERE is_deleted = 0`,
      format: "JSONEachRow",
    });

    expect(await result.json<ActivityTypeRow>()).toEqual([
      {
        activityId: groupId,
        providerId: "whoop",
        activityType: "cycling",
        providerType: "cycling",
      },
    ]);
  }, 180_000);

  it.each([false, true])(
    "keeps the climbing group type when the sensor-bearing representative is cardio, scoped=%s",
    async (scoped) => {
      const activeClient = requireClient(client);
      await seedSpecificActivityTypeFixture(
        activeClient,
        targetSchema,
        "cycling",
        "climbing",
        "climbing",
      );
      await activeClient.command({
        query: `ALTER TABLE ${targetSchema}.activity_source_records UPDATE
      canonical_type = if(activity_id = toUUID('${linkedActivityId}'), 'cardio', 'climbing'),
      provider_type = if(activity_id = toUUID('${linkedActivityId}'), 'cardio', 'climbing')
      WHERE 1 SETTINGS mutations_sync = 2`,
      });
      await activeClient.insert({
        table: `${targetSchema}.activity_group_type`,
        format: "JSONEachRow",
        values: [
          { id: groupId, user_id: randomUUID(), canonical_type: "running", modality: "trail" },
          { id: randomUUID(), user_id: testUserId, canonical_type: "cycling", modality: "road" },
        ],
      });

      await activeClient.command({
        query: `INSERT INTO ${targetSchema}.deduped_activities
${renderDedupedActivitiesSelectSql(targetSchema, scoped ? [groupId] : undefined)}`,
      });

      const result = await activeClient.query({
        query: `SELECT toString(activity_id) AS activityId,
          toString(representative_activity_id) AS representativeId,
          canonical_type AS activityType,
          modality
        FROM ${targetSchema}.deduped_activities FINAL
        WHERE is_deleted = 0`,
        format: "JSONEachRow",
      });

      expect(await result.json()).toEqual([
        {
          activityId: groupId,
          representativeId: linkedActivityId,
          activityType: "climbing",
          modality: null,
        },
      ]);
    },
    180_000,
  );

  it.each([false, true])(
    "reuses canonical dbt work with dense sensor input and prior state, scoped=%s",
    async (scoped) => {
      const activeClient = requireClient(client);
      await seedDedupedActivitiesWorkReuseFixture(activeClient, targetSchema);
      const prior = await activeClient.query({
        query: `SELECT toString(activity_id) AS activityId, provider_id AS providerId,
            toString(representative_activity_id) AS representativeId, is_deleted AS isDeleted
          FROM ${targetSchema}.deduped_activities FINAL
          WHERE activity_id = toUUID('${groupId}')`,
        format: "JSONEachRow",
      });
      expect(await prior.json()).toEqual([
        {
          activityId: groupId,
          providerId: "peloton",
          representativeId: activityId,
          isDeleted: 0,
        },
      ]);
      const stalePrior = await activeClient.query({
        query: `SELECT toString(activity_id) AS activityId, is_deleted AS isDeleted
          FROM ${targetSchema}.deduped_activities FINAL
          WHERE activity_id = toUUID('${priorOnlyGroupId}')`,
        format: "JSONEachRow",
      });
      expect(await stalePrior.json()).toEqual([{ activityId: priorOnlyGroupId, isDeleted: 0 }]);
      const staleSource = await activeClient.query({
        query: `SELECT toUInt32(count()) AS source_count FROM ${targetSchema}.activity_source_records FINAL
          WHERE activity_id = toUUID('${priorOnlyGroupId}') OR group_id = toUUID('${priorOnlyGroupId}')`,
        format: "JSONEachRow",
      });
      expect(
        z.array(z.object({ source_count: z.coerce.number() })).parse(await staleSource.json()),
      ).toEqual([{ source_count: 0 }]);
      const metrics = await runDedupedActivitiesWorkReuseDbtAppend(
        activeClient,
        targetSchema,
        scoped,
      );
      const output = await activeClient.query({
        query: `SELECT toString(activity_id) AS activityId, provider_id AS providerId,
            toString(representative_activity_id) AS representativeId, is_deleted AS isDeleted
          FROM ${targetSchema}.deduped_activities FINAL
          WHERE activity_id IN (toUUID('${groupId}'), toUUID('${priorOnlyGroupId}'))
          ORDER BY activity_id`,
        format: "JSONEachRow",
      });
      expect(await output.json()).toEqual([
        {
          activityId: groupId,
          providerId: "whoop",
          representativeId: linkedActivityId,
          isDeleted: 0,
        },
        {
          activityId: priorOnlyGroupId,
          providerId: "peloton",
          representativeId: priorOnlyGroupId,
          isDeleted: 1,
        },
      ]);
      expect(metrics.denseSampleCount).toBe(dedupedActivitiesWorkReuseSampleCount);
      expect(metrics.readRows).toBeGreaterThanOrEqual(dedupedActivitiesWorkReuseSampleCount);
      expect(metrics.readRows).toBeLessThanOrEqual(dedupedActivitiesWorkReuseReadRowsLimit);
    },
    120_000,
  );

  it("keeps a named timezone and its offsets from the same member", async () => {
    const activeClient = requireClient(client);
    await seedNamedTimezoneContextFixture(activeClient, targetSchema);

    await activeClient.command({
      query: `INSERT INTO ${targetSchema}.deduped_activities
${renderDedupedActivitiesSelectSql(targetSchema)}`,
    });

    const result = await activeClient.query({
      query: `SELECT
          timezone,
          start_utc_offset_minutes AS startUtcOffsetMinutes,
          end_utc_offset_minutes AS endUtcOffsetMinutes,
          local_time_source AS localTimeSource
        FROM ${targetSchema}.deduped_activities FINAL
        WHERE is_deleted = 0`,
      format: "JSONEachRow",
    });

    expect(await result.json<LocalTimeContextRow>()).toEqual([
      {
        endUtcOffsetMinutes: -420,
        localTimeSource: "device_timezone",
        startUtcOffsetMinutes: -420,
        timezone: "America/Los_Angeles",
      },
    ]);
  }, 180_000);

  it("keeps the group key and all members when richer sensor payload changes the winner", async () => {
    const activeClient = requireClient(client);
    await seedSpecificActivityTypeFixture(activeClient, targetSchema);
    await activeClient.command({
      query: `INSERT INTO ${targetSchema}.deduped_activities ${renderDedupedActivitiesSelectSql(targetSchema)}`,
    });
    const before = await activeClient.query({
      query: `SELECT representative_activity_id, provider_id, canonical_type, name FROM ${targetSchema}.deduped_activities FINAL`,
      format: "JSONEachRow",
    });
    expect(await before.json()).toEqual([
      {
        representative_activity_id: linkedActivityId,
        provider_id: "whoop",
        canonical_type: "cycling",
        name: "Power Zone Ride",
      },
    ]);
    // The generic, higher-priority member now has more samples than the specific member.
    await activeClient.command({
      query: `INSERT INTO ${targetSchema}.deduped_sensor (user_id, provider_id, recorded_at, channel) VALUES
        ('${testUserId}', 'peloton', '2026-07-05 16:10:00', 'heart_rate'),
        ('${testUserId}', 'peloton', '2026-07-05 16:11:00', 'heart_rate')`,
    });
    await activeClient.command({
      query: `INSERT INTO ${targetSchema}.deduped_activities ${renderDedupedActivitiesSelectSql(targetSchema)}`,
    });
    const result = await activeClient.query({
      query: `SELECT toString(activity_id) AS activityId, toString(representative_activity_id) AS primaryId,
        provider_id AS providerId, canonical_type AS activityType, name,
        arraySort(member_activity_ids) AS members, is_deleted AS isDeleted
        FROM ${targetSchema}.deduped_activities FINAL`,
      format: "JSONEachRow",
    });
    expect(await result.json()).toEqual([
      {
        activityId: groupId,
        primaryId: activityId,
        providerId: "peloton",
        activityType: "cycling",
        name: "Power Zone Ride",
        members: [activityId, linkedActivityId],
        isDeleted: 0,
      },
    ]);
  });

  it("does not credit an overlapping metadata-only member of the same provider", async () => {
    const activeClient = requireClient(client);
    await seedSpecificActivityTypeFixture(activeClient, targetSchema, "cycling", "cycling");
    await activeClient.command({
      query: `ALTER TABLE ${targetSchema}.activity_source_records
      UPDATE provider_id = 'whoop' WHERE activity_id = '${activityId}' SETTINGS mutations_sync = 2`,
    });
    // Both windows and providers match; only the lower-priority linked member owns this sample.
    const sql = renderDedupedActivitiesSelectSql(targetSchema);
    const credits = await activeClient.query({
      query: `WITH active_field_priority AS (${extractCteSql(sql, "active_field_priority")}),
      ranked AS (${extractCteSql(sql, "ranked")}),
      sensor_bearing_members AS (${extractCteSql(sql, "sensor_bearing_members")})
      SELECT ranked.activity_id AS memberId, toUInt32(coalesce(sensor_sample_count, 0)) AS sampleCount
      FROM ranked LEFT JOIN sensor_bearing_members
        ON ranked.activity_id = sensor_bearing_members.activity_id
        AND ranked.user_id = sensor_bearing_members.user_id
      ORDER BY memberId SETTINGS max_threads = 1, join_use_nulls = 1`,
      format: "JSONEachRow",
    });
    expect(await credits.json()).toEqual([
      { memberId: activityId, sampleCount: 0 },
      { memberId: linkedActivityId, sampleCount: 1 },
    ]);
    const result = await activeClient.query({
      query: renderDedupedActivitiesSelectSql(targetSchema),
      format: "JSONEachRow",
    });
    expect(await result.json()).toEqual([
      expect.objectContaining({
        activity_id: groupId,
        representative_activity_id: linkedActivityId,
      }),
    ]);
  });

  it.each([
    {
      name: "sensor presence before specific type",
      pelotonType: "cardio",
      whoopType: "commuting",
      pelotonSamples: 1,
      whoopSamples: 0,
      whoopPriority: 1,
      winner: "peloton",
    },
    {
      name: "sample richness before provider priority",
      pelotonType: "cycling",
      whoopType: "cycling",
      pelotonSamples: 1,
      whoopSamples: 2,
      whoopPriority: 20,
      winner: "whoop",
    },
    {
      name: "specific canonical type after tied payload",
      pelotonType: "cardio",
      whoopType: "cycling",
      pelotonSamples: 0,
      whoopSamples: 0,
      whoopPriority: 20,
      winner: "whoop",
    },
    {
      name: "provider refinement after tied canonical type",
      pelotonType: "cycling",
      whoopType: " commuting ",
      pelotonSamples: 0,
      whoopSamples: 0,
      whoopPriority: 20,
      winner: "whoop",
    },
    {
      name: "normalized provider type before priority",
      pelotonType: "cycling",
      whoopType: " Cycling ",
      pelotonSamples: 0,
      whoopSamples: 0,
      whoopPriority: 20,
      winner: "peloton",
    },
    {
      name: "priority after tied type and payload",
      pelotonType: "cycling",
      whoopType: "cycling",
      pelotonSamples: 0,
      whoopSamples: 0,
      whoopPriority: 1,
      winner: "whoop",
    },
    {
      name: "UUID after tied priority",
      pelotonType: "cycling",
      whoopType: "cycling",
      pelotonSamples: 0,
      whoopSamples: 0,
      whoopPriority: 10,
      winner: "peloton",
    },
  ])("ranks $name", async (scenario) => {
    const activeClient = requireClient(client);
    await seedSpecificActivityTypeFixture(
      activeClient,
      targetSchema,
      scenario.whoopType,
      scenario.pelotonType,
    );
    await activeClient.command({ query: `TRUNCATE TABLE ${targetSchema}.deduped_sensor` });
    await activeClient.command({
      query: `ALTER TABLE ${targetSchema}.activity_source_records
      UPDATE priority = ${scenario.whoopPriority} WHERE activity_id = '${linkedActivityId}' SETTINGS mutations_sync = 2`,
    });
    for (const [provider, count] of [
      ["peloton", scenario.pelotonSamples],
      ["whoop", scenario.whoopSamples],
    ] as const) {
      if (count === 0) continue;
      await activeClient.command({
        query: `INSERT INTO ${targetSchema}.deduped_sensor
        (user_id, provider_id, recorded_at, channel)
        SELECT '${testUserId}', '${provider}', toDateTime64('2026-07-05 16:00:00', 6, 'UTC') + toIntervalMinute(number), '${provider === "peloton" ? "power" : "heart_rate"}'
        FROM numbers(${count})`,
      });
    }
    const result = await activeClient.query({
      query: renderDedupedActivitiesSelectSql(targetSchema),
      format: "JSONEachRow",
    });
    expect(await result.json()).toEqual([
      expect.objectContaining({ activity_id: groupId, provider_id: scenario.winner }),
    ]);
  });

  it("prefers elevation payload after equal sample counts", async () => {
    const activeClient = requireClient(client);
    await seedSpecificActivityTypeFixture(activeClient, targetSchema, "cycling", "cycling");
    await activeClient.command({ query: `TRUNCATE TABLE ${targetSchema}.deduped_sensor` });
    await activeClient.command({
      query: `INSERT INTO ${targetSchema}.deduped_sensor
      (user_id, provider_id, recorded_at, channel) VALUES
      ('${testUserId}', 'peloton', '2026-07-05 16:00:00', 'power'),
      ('${testUserId}', 'whoop', '2026-07-05 17:00:00', 'altitude')`,
    });
    const result = await activeClient.query({
      query: renderDedupedActivitiesSelectSql(targetSchema),
      format: "JSONEachRow",
    });
    expect(await result.json()).toEqual([
      expect.objectContaining({ activity_id: groupId, provider_id: "whoop" }),
    ]);
  });

  it("ignores deleted samples and samples outside adjacent same-provider activity windows", async () => {
    const activeClient = requireClient(client);
    await seedSpecificActivityTypeFixture(activeClient, targetSchema, "cycling", "cycling");
    await activeClient.command({ query: `TRUNCATE TABLE ${targetSchema}.deduped_sensor` });
    await activeClient.command({
      query: `INSERT INTO ${targetSchema}.deduped_sensor
      (user_id, provider_id, recorded_at, channel, is_deleted) VALUES
      ('${testUserId}', 'whoop', '2026-07-05 15:59:59', 'heart_rate', 0),
      ('${testUserId}', 'whoop', '2026-07-05 17:00:01', 'heart_rate', 0),
      ('${testUserId}', 'whoop', '2026-07-05 16:10:00', 'heart_rate', 1)`,
    });
    const result = await activeClient.query({
      query: renderDedupedActivitiesSelectSql(targetSchema),
      format: "JSONEachRow",
    });
    expect(await result.json()).toEqual([
      expect.objectContaining({ activity_id: groupId, provider_id: "peloton" }),
    ]);
  });

  it("tombstones a removed member alias while keeping its stable group during a group-scoped refresh", async () => {
    const activeClient = requireClient(client);
    await seedSpecificActivityTypeFixture(activeClient, targetSchema);
    await activeClient.command({
      query: `INSERT INTO ${targetSchema}.deduped_activities ${renderDedupedActivitiesSelectSql(targetSchema)}`,
    });
    const renderMembers = (incremental: boolean) =>
      renderDbtModelSql(readModelSql("deduped_activity_members.sql"), {
        isIncremental: incremental,
        activityRefreshScoped: true,
        activityRefreshIds: [groupId],
      })
        .replaceAll("{{ ref('deduped_activities') }}", `${targetSchema}.deduped_activities`)
        .replaceAll("{{ this }}", `${targetSchema}.deduped_activity_members`)
        .replaceAll('{{ var("activity_refresh_user_id") }}', testUserId)
        .concat("\nSETTINGS max_threads = 1, join_use_nulls = 1");
    await activeClient.command({
      query: `CREATE TABLE ${targetSchema}.deduped_activity_members
      ENGINE = ReplacingMergeTree(refresh_version) ORDER BY (user_id, member_activity_id) AS ${renderMembers(false)}`,
    });
    await activeClient.command({
      query: `ALTER TABLE ${targetSchema}.activity_source_records
      UPDATE is_deleted = 1 WHERE activity_id = '${linkedActivityId}' SETTINGS mutations_sync = 2`,
    });
    await activeClient.command({
      query: `INSERT INTO ${targetSchema}.deduped_activities ${renderDedupedActivitiesSelectSql(targetSchema, [groupId])}`,
    });
    await activeClient.command({
      query: `INSERT INTO ${targetSchema}.deduped_activity_members ${renderMembers(true)}`,
    });
    const result = await activeClient.query({
      query: `SELECT toString(activity_id) AS groupId,
      toString(member_activity_id) AS memberId, is_deleted AS isDeleted
      FROM ${targetSchema}.deduped_activity_members FINAL ORDER BY memberId`,
      format: "JSONEachRow",
    });
    expect(await result.json()).toEqual([
      { groupId, memberId: activityId, isDeleted: 0 },
      { groupId, memberId: linkedActivityId, isDeleted: 1 },
    ]);
  });

  it("fails explicitly if active membership has not reached the source projection", async () => {
    const activeClient = requireClient(client);
    await seedMissingSourceNameFixture(activeClient, targetSchema);
    await activeClient.command({
      query: `ALTER TABLE ${targetSchema}.activity_source_records
      UPDATE group_id = NULL WHERE 1 SETTINGS mutations_sync = 2`,
    });
    await expect(
      activeClient.command({
        query: `INSERT INTO ${targetSchema}.deduped_activities ${renderDedupedActivitiesSelectSql(targetSchema)}`,
      }),
    ).rejects.toThrow("missing persisted group_id");
  });

  it("projects active_member_activity_ids from ranked members on first publish and incremental absence", async () => {
    const activeClient = requireClient(client);
    await seedMissingSourceNameFixture(activeClient, targetSchema);
    for (const table of ["deduped_activities", "activity_source_records"]) {
      await activeClient.command({ query: `TRUNCATE TABLE ${targetSchema}.${table}` });
    }
    // The richer raw mirror schema supplies group_id and version for the absence path.
    await activeClient.command({
      query: `DROP TABLE IF EXISTS ${targetSchema}.source_activity SYNC`,
    });
    await activeClient.command({
      query: createSourceActivitySql(targetSchema).replaceAll(
        `${targetSchema}.activity`,
        `${targetSchema}.source_activity`,
      ),
    });
    const memberA = randomUUID();
    const memberB = randomUUID();
    const sourceRecord = (memberId: string, name: string) => `(
      toUUID('${memberId}'), toUUID('${groupId}'), 'whoop', toUUID('${testUserId}'),
      'active-${name}', 'running', 'running', CAST(NULL, 'Nullable(String)'),
      toDateTime64('2026-07-05 16:00:00', 6, 'UTC'), toDateTime64('2026-07-05 17:00:00', 6, 'UTC'),
      CAST(NULL, 'Nullable(String)'), '${name}', CAST(NULL, 'Nullable(String)'), 'UTC',
      0, 0, 'unknown', CAST(NULL, 'Nullable(String)'),
      toDateTime64('2026-07-05 17:01:00', 9, 'UTC'), 10, 1, 0,
      toDateTime64('2026-07-05 17:02:00', 9, 'UTC'))`;
    await activeClient.command({
      query: `INSERT INTO ${targetSchema}.activity_source_records (
        activity_id, group_id, provider_id, user_id, external_id, canonical_type, provider_type,
        modality, started_at, ended_at, source_name, name, notes, timezone,
        start_utc_offset_minutes, end_utc_offset_minutes, local_time_source, raw,
        source_synced_at, priority, refresh_version, is_deleted, refreshed_at
      ) VALUES ${sourceRecord(memberA, "Run A")}, ${sourceRecord(memberB, "Run B")}`,
    });
    const sourceActivity = (memberId: string, absentAt: string) => `(
      toUUID('${memberId}'), toUUID('${groupId}'), 'whoop', toUUID('${testUserId}'),
      'source-${memberId}', 'running', ${absentAt}, CAST(NULL, 'Nullable(String)'),
      'WHOOP', CAST(NULL, 'Nullable(DateTime64(6, UTC))'), 0, 2,
      toDateTime64('2026-07-05 15:00:00', 6, 'UTC'))`;
    await activeClient.command({
      query: `INSERT INTO ${targetSchema}.source_activity (
        id, group_id, provider_id, user_id, external_id, provider_type, provider_absent_at,
        raw, source_name, deleted_at, _peerdb_is_deleted, _peerdb_version, created_at
      ) VALUES ${sourceActivity(memberA, "CAST(NULL, 'Nullable(DateTime64(6, UTC))')")},
        ${sourceActivity(memberB, "CAST(NULL, 'Nullable(DateTime64(6, UTC))')")}`,
    });

    // First publish: every ranked member is active.
    await activeClient.command({
      query: `INSERT INTO ${targetSchema}.deduped_activities ${renderDedupedActivitiesSelectSql(
        targetSchema,
        undefined,
        false,
      )}`,
    });
    const readActiveMembers = async () => {
      const result = await activeClient.query({
        query: `SELECT member_activity_ids, active_member_activity_ids
                FROM ${targetSchema}.deduped_activities FINAL
                WHERE activity_id = toUUID('${groupId}') AND is_deleted = 0`,
        format: "JSONEachRow",
      });
      return z
        .array(
          z.object({
            member_activity_ids: z.array(z.string()),
            active_member_activity_ids: z.array(z.string()),
          }),
        )
        .parse(await result.json());
    };
    const first = (await readActiveMembers())[0];
    expect(new Set(first?.member_activity_ids)).toEqual(new Set([memberA, memberB]));
    expect(new Set(first?.active_member_activity_ids)).toEqual(new Set([memberA, memberB]));

    // Incremental transition: B becomes provider-absent. It stays in the group's
    // provenance member list but drops out of the live active set.
    await activeClient.command({
      query: `ALTER TABLE ${targetSchema}.activity_source_records
              UPDATE is_deleted = 1 WHERE activity_id = toUUID('${memberB}') SETTINGS mutations_sync = 2`,
    });
    await activeClient.command({
      query: `INSERT INTO ${targetSchema}.source_activity (
        id, group_id, provider_id, user_id, external_id, provider_type, provider_absent_at,
        raw, source_name, deleted_at, _peerdb_is_deleted, _peerdb_version, created_at
      ) VALUES ${sourceActivity(memberB, "toDateTime64('2026-07-06 00:00:00', 6, 'UTC')")}`,
    });
    await activeClient.command({
      query: `INSERT INTO ${targetSchema}.deduped_activities ${renderDedupedActivitiesSelectSql(targetSchema)}`,
    });
    const afterAbsence = (await readActiveMembers())[0];
    expect(new Set(afterAbsence?.member_activity_ids)).toEqual(new Set([memberA, memberB]));
    expect(afterAbsence?.active_member_activity_ids).toEqual([memberA]);
  }, 120_000);
});
