import { randomBytes } from "node:crypto";
import { createClient } from "@clickhouse/client";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { z } from "zod";
import {
  groupId,
  renderDedupedActivitiesSelectSql,
  requireClickHouseUrl,
  requireClient,
  seedSpecificActivityTypeFixture,
  testUserId,
  waitForClickHouse,
} from "./deduped-activities-test-helpers.ts";

type ClickHouseClient = ReturnType<typeof createClient>;

describe("deduped_activities recording-app read model", () => {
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

  it("projects an inferred recording-app original while preserving representative and membership", async () => {
    const activeClient = requireClient(client);
    await seedSpecificActivityTypeFixture(activeClient, targetSchema, "cycling", "cycling");
    await activeClient.command({
      query: `TRUNCATE TABLE ${targetSchema}.activity_group_type`,
    });
    await activeClient.command({
      query: `INSERT INTO ${targetSchema}.activity_group_type VALUES
        ('${groupId}', '${testUserId}', 'pilates', NULL, NULL, NULL)`,
    });
    await activeClient.command({
      query: `TRUNCATE TABLE ${targetSchema}.activity_source_records`,
    });
    await activeClient.command({ query: `TRUNCATE TABLE ${targetSchema}.deduped_sensor` });

    const recordingId = "00000000-0000-0000-0000-000000000501";
    const importedId = "00000000-0000-0000-0000-000000000502";
    const copyId = "00000000-0000-0000-0000-000000000503";
    const unrelatedId = "00000000-0000-0000-0000-000000000504";
    const followUpId = "00000000-0000-0000-0000-000000000505";
    interface SyntheticMember {
      canonicalType: string;
      endOffsetMinutes: number;
      endedAt: string;
      externalId: string;
      id: string;
      modality: string;
      name: string;
      priority: number;
      providerId: string;
      raw: string;
      sourceName: string | null;
      startOffsetMinutes: number;
      startedAt: string;
      timezone: string;
    }
    const insertMembers = async (membersToInsert: SyntheticMember[]): Promise<void> => {
      const values = membersToInsert
        .map(
          (member) => `(
            toUUID('${member.id}'), '${member.providerId}', toUUID('${testUserId}'),
            '${member.externalId}', '${member.canonicalType}', '${member.canonicalType}',
            '${member.modality}', toDateTime64('${member.startedAt}', 6, 'UTC'),
            toDateTime64('${member.endedAt}', 6, 'UTC'),
            ${member.sourceName === null ? "CAST(NULL, 'Nullable(String)')" : `'${member.sourceName}'`},
            '${member.name}', CAST(NULL, 'Nullable(String)'), '${member.timezone}',
            ${member.startOffsetMinutes}, ${member.endOffsetMinutes}, 'provider_timezone',
            '${member.raw}', toDateTime64('2026-07-05 08:08:00', 9, 'UTC'), ${member.priority},
            1, 0, toDateTime64('2026-07-05 08:09:00', 9, 'UTC'), toUUID('${groupId}'))`,
        )
        .join(", ");
      await activeClient.command({
        query: `INSERT INTO ${targetSchema}.activity_source_records (
          activity_id, provider_id, user_id, external_id, canonical_type, provider_type,
          modality, started_at, ended_at, source_name, name, notes, timezone,
          start_utc_offset_minutes, end_utc_offset_minutes, local_time_source, raw,
          source_synced_at, priority, refresh_version, is_deleted, refreshed_at, group_id
        ) VALUES ${values}`,
      });
    };
    const dedupedActivitySchema = z.array(
      z.object({
        activity_id: z.string(),
        canonical_type: z.string(),
        ended_at: z.string().nullable(),
        local_time_source: z.string(),
        member_activity_ids: z.array(z.string()),
        modality: z.string().nullable(),
        name: z.string().nullable(),
        origin_candidate_member_ids: z.array(z.string()),
        origin_evidence: z.array(z.record(z.string(), z.string())),
        primary_activity_id: z.string().nullable(),
        primary_canonical_type: z.string().nullable(),
        primary_provider_id: z.string().nullable(),
        primary_source_name: z.string().nullable(),
        provider_id: z.string(),
        provider_type: z.string(),
        representative_activity_id: z.string(),
        source_providers: z.array(z.string()),
        started_at: z.string(),
        start_utc_offset_minutes: z.number().nullable(),
        end_utc_offset_minutes: z.number().nullable(),
        timezone: z.string().nullable(),
      }),
    );
    const readProjected = async (): Promise<z.infer<typeof dedupedActivitySchema>[number]> => {
      const result = await activeClient.query({
        query: renderDedupedActivitiesSelectSql(targetSchema),
        format: "JSONEachRow",
      });
      const rows = dedupedActivitySchema.parse(await result.json());
      expect(rows).toHaveLength(1);
      const row = rows[0];
      if (!row) throw new Error("Expected one deduped activity row");
      return row;
    };

    await insertMembers([
      {
        id: recordingId,
        providerId: "synthetic-recorder",
        externalId: "synthetic-recorder-workout",
        canonicalType: "stretching",
        modality: "mobility",
        startedAt: "2026-07-05 08:00:00",
        endedAt: "2026-07-05 08:06:00",
        sourceName: "Synthetic Recorder",
        name: "Morning Stretch",
        timezone: "America/Los_Angeles",
        startOffsetMinutes: -480,
        endOffsetMinutes: -420,
        raw: '{"sourceBundle":"com.synthetic.recorder","sourceName":"Synthetic Recorder"}',
        priority: 30,
      },
      {
        id: importedId,
        providerId: "synthetic-import",
        externalId: "synthetic-import-workout",
        canonicalType: "yoga",
        modality: "mind_body",
        startedAt: "2026-07-05 08:01:10",
        endedAt: "2026-07-05 08:07:10",
        sourceName: null,
        name: "Synthetic Recorder - Morning Flow",
        timezone: "UTC",
        startOffsetMinutes: 0,
        endOffsetMinutes: 0,
        raw: "{}",
        priority: 10,
      },
      {
        id: copyId,
        providerId: "synthetic-copy-provider",
        externalId: "synthetic-copy-workout",
        canonicalType: "yoga",
        modality: "mind_body",
        startedAt: "2026-07-05 08:01:10",
        endedAt: "2026-07-05 08:07:10",
        sourceName: null,
        name: "Other Recorder - Morning Flow",
        timezone: "America/New_York",
        startOffsetMinutes: -300,
        endOffsetMinutes: -240,
        raw: "{}",
        priority: 20,
      },
    ]);

    expect(await readProjected()).toEqual({
      activity_id: groupId,
      primary_activity_id: recordingId,
      representative_activity_id: importedId,
      provider_id: "synthetic-import",
      canonical_type: "pilates",
      provider_type: "yoga",
      modality: null,
      started_at: "2026-07-05 08:00:00.000000",
      ended_at: "2026-07-05 08:06:00.000000",
      name: "Morning Stretch",
      timezone: "America/Los_Angeles",
      start_utc_offset_minutes: -480,
      end_utc_offset_minutes: -420,
      local_time_source: "provider_timezone",
      primary_provider_id: "synthetic-recorder",
      primary_source_name: "Synthetic Recorder",
      primary_canonical_type: "stretching",
      source_providers: ["synthetic-copy-provider", "synthetic-import", "synthetic-recorder"],
      member_activity_ids: [recordingId, importedId, copyId],
      origin_candidate_member_ids: [recordingId],
      origin_evidence: [
        {
          upstreamMemberActivityId: recordingId,
          downstreamMemberActivityId: importedId,
          field: "recording_app_match",
          value: "synthetic recorder",
        },
      ],
    });

    await insertMembers([
      {
        id: unrelatedId,
        providerId: "synthetic-runner",
        externalId: "synthetic-runner-workout",
        canonicalType: "running",
        modality: "endurance",
        startedAt: "2026-07-05 07:55:00",
        endedAt: "2026-07-05 08:05:00",
        sourceName: null,
        name: "Morning Run",
        timezone: "America/New_York",
        startOffsetMinutes: -300,
        endOffsetMinutes: -240,
        raw: "{}",
        priority: 40,
      },
    ]);

    expect(await readProjected()).toEqual({
      activity_id: groupId,
      primary_activity_id: null,
      representative_activity_id: importedId,
      provider_id: "synthetic-import",
      canonical_type: "pilates",
      provider_type: "yoga",
      modality: null,
      started_at: "2026-07-05 07:55:00.000000",
      ended_at: "2026-07-05 08:07:10.000000",
      name: "Synthetic Recorder - Morning Flow",
      timezone: "UTC",
      start_utc_offset_minutes: 0,
      end_utc_offset_minutes: 0,
      local_time_source: "provider_timezone",
      primary_provider_id: null,
      primary_source_name: null,
      primary_canonical_type: null,
      source_providers: [
        "synthetic-copy-provider",
        "synthetic-import",
        "synthetic-recorder",
        "synthetic-runner",
      ],
      member_activity_ids: [recordingId, importedId, copyId, unrelatedId],
      origin_candidate_member_ids: [recordingId, importedId, copyId, unrelatedId],
      origin_evidence: [],
    });

    // Shift the imported pair by 73 seconds: that fails the 80% inferred
    // overlap threshold (287s of 360s), so the cases below exercise the
    // confirmed-original path rather than inference. The other cases keep
    // the 70-second shift, which still infers. No timing-guard assertions:
    // the threshold arithmetic is owned by the dbt model.
    await activeClient.command({
      query: `ALTER TABLE ${targetSchema}.activity_source_records
        UPDATE started_at = toDateTime64('2026-07-05 08:01:13', 6, 'UTC'),
          ended_at = toDateTime64('2026-07-05 08:07:13', 6, 'UTC')
        WHERE activity_id IN ('${importedId}', '${copyId}')
        SETTINGS mutations_sync = 2`,
    });

    // A user-confirmed original takes precedence even when the merged pair
    // bounds no longer match (the unrelated member widened them), but it does
    // not manufacture recording_app_match evidence. Clearing the stored
    // source_name also exercises the raw sourceName fallback for
    // primary_source_name, matching the Postgres serving view.
    await activeClient.command({
      query: `ALTER TABLE ${targetSchema}.activity_source_records
        UPDATE source_name = '' WHERE activity_id = '${recordingId}'
        SETTINGS mutations_sync = 2`,
    });
    await activeClient.command({
      query: `TRUNCATE TABLE ${targetSchema}.activity_group_type`,
    });
    await activeClient.command({
      query: `INSERT INTO ${targetSchema}.activity_group_type VALUES
        ('${groupId}', '${testUserId}', 'pilates', NULL, toUUID('${recordingId}'), NULL)`,
    });
    expect(await readProjected()).toEqual({
      activity_id: groupId,
      primary_activity_id: recordingId,
      representative_activity_id: importedId,
      provider_id: "synthetic-import",
      canonical_type: "pilates",
      provider_type: "yoga",
      modality: null,
      started_at: "2026-07-05 08:00:00.000000",
      ended_at: "2026-07-05 08:06:00.000000",
      name: "Morning Stretch",
      timezone: "America/Los_Angeles",
      start_utc_offset_minutes: -480,
      end_utc_offset_minutes: -420,
      local_time_source: "provider_timezone",
      primary_provider_id: "synthetic-recorder",
      primary_source_name: "Synthetic Recorder",
      primary_canonical_type: "stretching",
      source_providers: [
        "synthetic-copy-provider",
        "synthetic-import",
        "synthetic-recorder",
        "synthetic-runner",
      ],
      member_activity_ids: [recordingId, importedId, copyId, unrelatedId],
      origin_candidate_member_ids: [recordingId],
      origin_evidence: [],
    });

    // A confirmed ID that is not a current active member falls back to the
    // unresolved merged presentation (and to inference when it matches).
    await activeClient.command({
      query: `TRUNCATE TABLE ${targetSchema}.activity_group_type`,
    });
    await activeClient.command({
      query: `INSERT INTO ${targetSchema}.activity_group_type VALUES
        ('${groupId}', '${testUserId}', 'pilates', NULL, toUUID('00000000-0000-0000-0000-000000000999'), NULL)`,
    });
    expect(await readProjected()).toEqual({
      activity_id: groupId,
      primary_activity_id: null,
      representative_activity_id: importedId,
      provider_id: "synthetic-import",
      canonical_type: "pilates",
      provider_type: "yoga",
      modality: null,
      started_at: "2026-07-05 07:55:00.000000",
      ended_at: "2026-07-05 08:07:13.000000",
      name: "Synthetic Recorder - Morning Flow",
      timezone: "UTC",
      start_utc_offset_minutes: 0,
      end_utc_offset_minutes: 0,
      local_time_source: "provider_timezone",
      primary_provider_id: null,
      primary_source_name: null,
      primary_canonical_type: null,
      source_providers: [
        "synthetic-copy-provider",
        "synthetic-import",
        "synthetic-recorder",
        "synthetic-runner",
      ],
      member_activity_ids: [recordingId, importedId, copyId, unrelatedId],
      origin_candidate_member_ids: [recordingId, importedId, copyId, unrelatedId],
      origin_evidence: [],
    });

    const recordingMember = (raw: string): SyntheticMember => ({
      id: recordingId,
      providerId: "synthetic-recorder",
      externalId: "synthetic-recorder-workout",
      canonicalType: "stretching",
      modality: "mobility",
      startedAt: "2026-07-05 08:00:00",
      endedAt: "2026-07-05 08:06:00",
      sourceName: "Synthetic Recorder",
      name: "Morning Stretch",
      timezone: "America/Los_Angeles",
      startOffsetMinutes: -480,
      endOffsetMinutes: -420,
      raw,
      priority: 30,
    });
    const importedMember = (name: string): SyntheticMember => ({
      id: importedId,
      providerId: "synthetic-import",
      externalId: "synthetic-import-workout",
      canonicalType: "yoga",
      modality: "mind_body",
      startedAt: "2026-07-05 08:01:10",
      endedAt: "2026-07-05 08:07:10",
      sourceName: null,
      name,
      timezone: "UTC",
      startOffsetMinutes: 0,
      endOffsetMinutes: 0,
      raw: "{}",
      priority: 10,
    });
    const resetMembers = async (): Promise<void> => {
      await activeClient.command({
        query: `TRUNCATE TABLE ${targetSchema}.activity_source_records`,
      });
    };
    const expectNoInference = async (name: string): Promise<void> => {
      expect(await readProjected()).toEqual({
        activity_id: groupId,
        primary_activity_id: null,
        representative_activity_id: importedId,
        provider_id: "synthetic-import",
        canonical_type: "pilates",
        provider_type: "yoga",
        modality: null,
        started_at: "2026-07-05 08:00:00.000000",
        ended_at: "2026-07-05 08:07:10.000000",
        name,
        timezone: "UTC",
        start_utc_offset_minutes: 0,
        end_utc_offset_minutes: 0,
        local_time_source: "provider_timezone",
        primary_provider_id: null,
        primary_source_name: null,
        primary_canonical_type: null,
        source_providers: ["synthetic-import", "synthetic-recorder"],
        member_activity_ids: [recordingId, importedId],
        origin_candidate_member_ids: [recordingId, importedId],
        origin_evidence: [],
      });
    };

    // "Deactivation" ends with "activation" but has no word boundary before
    // it, so it is not activation evidence and cannot conflict with recovery.
    await resetMembers();
    await insertMembers([
      recordingMember(
        '{"sourceBundle":"com.synthetic.recorder","sourceName":"Synthetic Recorder","protocolType":"postwod"}',
      ),
      importedMember("Synthetic Recorder - Deactivation"),
    ]);
    const inferredWithInvalidPointer = {
      activity_id: groupId,
      primary_activity_id: recordingId,
      representative_activity_id: importedId,
      provider_id: "synthetic-import",
      canonical_type: "pilates",
      provider_type: "yoga",
      modality: null,
      started_at: "2026-07-05 08:00:00.000000",
      ended_at: "2026-07-05 08:06:00.000000",
      name: "Morning Stretch",
      timezone: "America/Los_Angeles",
      start_utc_offset_minutes: -480,
      end_utc_offset_minutes: -420,
      local_time_source: "provider_timezone",
      primary_provider_id: "synthetic-recorder",
      primary_source_name: "Synthetic Recorder",
      primary_canonical_type: "stretching",
      source_providers: ["synthetic-import", "synthetic-recorder"],
      member_activity_ids: [recordingId, importedId],
      origin_candidate_member_ids: [recordingId],
      origin_evidence: [
        {
          upstreamMemberActivityId: recordingId,
          downstreamMemberActivityId: importedId,
          field: "recording_app_match",
          value: "synthetic recorder",
        },
      ],
    };
    expect(await readProjected()).toEqual(inferredWithInvalidPointer);

    // The bridge above was left holding an invalid confirmed pointer; make
    // the fallback explicit by installing a fresh invalid pointer and
    // re-asserting that valid inference still resolves the recorder.
    await activeClient.command({
      query: `TRUNCATE TABLE ${targetSchema}.activity_group_type`,
    });
    await activeClient.command({
      query: `INSERT INTO ${targetSchema}.activity_group_type VALUES
        ('${groupId}', '${testUserId}', 'pilates', NULL, toUUID('00000000-0000-0000-0000-000000000998'), NULL)`,
    });
    expect(await readProjected()).toEqual(inferredWithInvalidPointer);

    // An explicit same-type manual merge preserves the full group span even
    // though the inferred pair still matches the aggregate bounds.
    await insertMembers([
      {
        id: followUpId,
        providerId: "synthetic-extra",
        externalId: "synthetic-extra-workout",
        canonicalType: "stretching",
        modality: "mind_body",
        startedAt: "2026-07-05 08:06:10",
        endedAt: "2026-07-05 08:06:30",
        sourceName: null,
        name: "Follow-up Stretch",
        timezone: "UTC",
        startOffsetMinutes: 0,
        endOffsetMinutes: 0,
        raw: "{}",
        priority: 50,
      },
    ]);
    await activeClient.command({
      query: `TRUNCATE TABLE ${targetSchema}.activity_group_type`,
    });
    await activeClient.command({
      query: `INSERT INTO ${targetSchema}.activity_group_type VALUES
        ('${groupId}', '${testUserId}', 'stretching', 'mind_body', NULL, 'stretching')`,
    });
    expect(await readProjected()).toEqual({
      activity_id: groupId,
      primary_activity_id: null,
      representative_activity_id: importedId,
      provider_id: "synthetic-import",
      canonical_type: "stretching",
      provider_type: "yoga",
      modality: "mind_body",
      started_at: "2026-07-05 08:00:00.000000",
      ended_at: "2026-07-05 08:07:10.000000",
      name: "Synthetic Recorder - Deactivation",
      timezone: "UTC",
      start_utc_offset_minutes: 0,
      end_utc_offset_minutes: 0,
      local_time_source: "provider_timezone",
      primary_provider_id: null,
      primary_source_name: null,
      primary_canonical_type: null,
      source_providers: ["synthetic-extra", "synthetic-import", "synthetic-recorder"],
      member_activity_ids: [recordingId, importedId, followUpId],
      origin_candidate_member_ids: [recordingId, importedId, followUpId],
      origin_evidence: [],
    });
    await activeClient.command({
      query: `TRUNCATE TABLE ${targetSchema}.activity_group_type`,
    });
    await activeClient.command({
      query: `INSERT INTO ${targetSchema}.activity_group_type VALUES
        ('${groupId}', '${testUserId}', 'pilates', NULL, NULL, NULL)`,
    });

    // An empty delimited title payload carries neither a label prefix nor
    // protocol evidence, so it cannot establish the recording-app match.
    await resetMembers();
    await insertMembers([
      recordingMember(
        '{"sourceBundle":"com.synthetic.recorder","sourceName":"Synthetic Recorder"}',
      ),
      importedMember("Synthetic Recorder -"),
    ]);
    await expectNoInference("Synthetic Recorder -");

    // A sport-qualified final "Activation" is activation evidence and
    // conflicts with the recording's structured daily protocol.
    await resetMembers();
    await insertMembers([
      recordingMember(
        '{"sourceBundle":"com.synthetic.recorder","sourceName":"Synthetic Recorder","protocolType":"daily"}',
      ),
      importedMember("Synthetic Recorder - Bouldering Activation"),
    ]);
    await expectNoInference("Synthetic Recorder - Bouldering Activation");
  }, 120_000);
});
