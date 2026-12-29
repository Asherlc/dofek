import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { z } from "zod";
import { executeWithSchema } from "./execute-with-schema.ts";
import { TEST_USER_ID } from "./schema/core.ts";
import { setupTestDatabase } from "./test-helpers.ts";

interface ExplainNode {
  "Node Type": string;
  "Actual Rows": number;
  "Actual Loops": number;
  "Parent Relationship"?: string;
  Output?: string[];
  Plans?: ExplainNode[];
}

const explainNodeSchema: z.ZodType<ExplainNode> = z.lazy(() =>
  z.object({
    "Node Type": z.string(),
    "Actual Rows": z.number(),
    "Actual Loops": z.number(),
    "Parent Relationship": z.string().optional(),
    Output: z.array(z.string()).optional(),
    Plans: z.array(explainNodeSchema).optional(),
  }),
);

const cases = z
  .array(
    z.object({
      name: z.string(),
      members: z.array(
        z.object({
          id: z.string(),
          providerId: z.string(),
          externalId: z.string().optional(),
          sourceName: z.string().nullable(),
          raw: z.record(z.string(), z.unknown()).nullable(),
        }),
      ),
      expectedPrimaryMemberId: z.string().nullable(),
      expectedCandidateMemberIds: z.array(z.string()),
      expectedEvidence: z.array(z.record(z.string(), z.string())).optional(),
    }),
  )
  .parse(
    JSON.parse(
      readFileSync(new URL("../test-fixtures/activity-origin.json", import.meta.url), "utf8"),
    ),
  );

const originSchema = z.object({
  primary_activity_id: z.string().nullable(),
  primary_provider_id: z.string().nullable(),
  primary_source_name: z.string().nullable(),
  origin_candidate_member_ids: z.array(z.string()),
  origin_evidence: z.array(z.record(z.string(), z.unknown())),
});
const firstMemberId = "00000000-0000-4000-8000-000000000001";
const secondMemberId = "00000000-0000-4000-8000-000000000002";
const thirdMemberId = "00000000-0000-4000-8000-000000000003";
const unresolvedOrigin = {
  primary_activity_id: null,
  primary_provider_id: null,
  primary_source_name: null,
  origin_candidate_member_ids: [firstMemberId, secondMemberId],
  origin_evidence: [],
};
const fixtureMembers = (name: string) => {
  const fixture = cases.find((candidate) => candidate.name === name);
  if (!fixture) throw new Error(`Missing origin fixture: ${name}`);
  return fixture.members;
};
const whoopMembers = fixtureMembers("WHOOP workout propagated to Peloton");
const missingMembers = fixtureMembers("missing provenance");
const viewCases = [
  ...cases
    .filter((fixture) => fixture.expectedEvidence !== undefined)
    .map((fixture) => ({
      name: fixture.name,
      members: fixture.members,
      expected: {
        primary_activity_id: fixture.expectedPrimaryMemberId,
        primary_provider_id:
          fixture.members.find((member) => member.id === fixture.expectedPrimaryMemberId)
            ?.providerId ?? null,
        primary_source_name:
          fixture.members.find((member) => member.id === fixture.expectedPrimaryMemberId)
            ?.sourceName ?? null,
        origin_candidate_member_ids: fixture.expectedCandidateMemberIds,
        origin_evidence: fixture.expectedEvidence,
      },
    })),
  {
    name: "personalized Apple Watch alongside WHOOP copies",
    members: fixtureMembers("Personalized Apple Watch initiates alongside WHOOP and its copies"),
    expected: {
      primary_activity_id: firstMemberId,
      primary_provider_id: "apple_health",
      primary_source_name: "Asher’s Apple\u00a0Watch",
      origin_candidate_member_ids: [firstMemberId],
      origin_evidence: [
        {
          upstreamMemberActivityId: secondMemberId,
          downstreamMemberActivityId: thirdMemberId,
          field: "source_name",
          value: "whoop",
        },
        {
          upstreamMemberActivityId: secondMemberId,
          downstreamMemberActivityId: "00000000-0000-4000-8000-000000000004",
          field: "external_id",
          value: "c4e019f3387447ad8a2420e7c7918cf5",
        },
      ],
    },
  },
  {
    name: "source bundle and source name transfer chain",
    members: fixtureMembers("complete transfer chain"),
    expected: {
      primary_activity_id: firstMemberId,
      primary_provider_id: "garmin",
      primary_source_name: "Garmin Edge 530",
      origin_candidate_member_ids: [firstMemberId],
      origin_evidence: [
        {
          upstreamMemberActivityId: firstMemberId,
          downstreamMemberActivityId: secondMemberId,
          field: "source_name",
          value: "garmin edge 530",
        },
        {
          upstreamMemberActivityId: secondMemberId,
          downstreamMemberActivityId: thirdMemberId,
          field: "raw.sourceBundle",
          value: "com.strava.strava",
        },
      ],
    },
  },
  {
    name: "device name transfer",
    members: [
      { id: firstMemberId, providerId: "garmin", sourceName: null, raw: null },
      {
        id: secondMemberId,
        providerId: "strava",
        sourceName: null,
        raw: { device_name: "  Garmin Edge 530  " },
      },
    ],
    expected: {
      primary_activity_id: firstMemberId,
      primary_provider_id: "garmin",
      primary_source_name: null,
      origin_candidate_member_ids: [firstMemberId],
      origin_evidence: [
        {
          upstreamMemberActivityId: firstMemberId,
          downstreamMemberActivityId: secondMemberId,
          field: "raw.device_name",
          value: "garmin edge 530",
        },
      ],
    },
  },
  {
    name: "platform and device type transfer",
    members: whoopMembers,
    expected: {
      primary_activity_id: firstMemberId,
      primary_provider_id: "whoop",
      primary_source_name: null,
      origin_candidate_member_ids: [firstMemberId],
      origin_evidence: [
        {
          upstreamMemberActivityId: firstMemberId,
          downstreamMemberActivityId: secondMemberId,
          field: "external_id",
          value: "c4e019f3387447ad8a2420e7c7918cf5",
        },
      ],
    },
  },
  ...["platform", "deviceType"].map((field) => ({
    name: `JSON-null ${field} cannot establish a transfer`,
    members: whoopMembers.map((member) => ({
      ...member,
      raw: member.providerId === "peloton" ? { ...member.raw, [field]: null } : member.raw,
    })),
    expected: unresolvedOrigin,
  })),
  {
    name: "JSON-null source bundle cannot establish a transfer",
    members: [
      { id: firstMemberId, providerId: "strava", sourceName: null, raw: null },
      {
        id: secondMemberId,
        providerId: "apple_health",
        sourceName: null,
        raw: { sourceBundle: null },
      },
    ],
    expected: unresolvedOrigin,
  },
  {
    name: "conflicting source bundle",
    members: fixtureMembers("conflicting Apple Health source bundle"),
    expected: {
      ...unresolvedOrigin,
      origin_candidate_member_ids: [firstMemberId, secondMemberId, thirdMemberId],
      origin_evidence: [
        {
          upstreamMemberActivityId: firstMemberId,
          downstreamMemberActivityId: secondMemberId,
          field: "source_name",
          value: "garmin edge 530",
        },
      ],
    },
  },
  {
    name: "SQL-null raw metadata",
    members: missingMembers,
    expected: unresolvedOrigin,
  },
  {
    name: "missing metadata keys",
    members: missingMembers.map((member) => ({ ...member, raw: {} })),
    expected: unresolvedOrigin,
  },
  {
    name: "JSON-null metadata keys",
    members: missingMembers.map((member) => ({
      ...member,
      raw: { sourceBundle: null, device_name: null, platform: null, deviceType: null },
    })),
    expected: unresolvedOrigin,
  },
];

describe("PostgreSQL provenance-only origin", () => {
  let context: Awaited<ReturnType<typeof setupTestDatabase>>;
  beforeAll(async () => {
    context = await setupTestDatabase();
  });
  afterAll(async () => {
    if (context) await context.cleanup();
  });

  it("bounds resolver input independently of the full public vendor payload", async () => {
    const groupId = randomUUID();
    const memberId = randomUUID();
    const raw = { sourceBundle: "com.strava.strava", vendorBody: "x".repeat(64 * 1024) };
    await context.db.execute(
      sql`INSERT INTO fitness.provider(id,name) VALUES ('apple_health','Apple Health') ON CONFLICT(id) DO NOTHING`,
    );
    await context.db.execute(sql`INSERT INTO fitness.activity(id,group_id,user_id,provider_id,external_id,canonical_type,provider_type,started_at,raw) VALUES
      (${memberId},${groupId},${TEST_USER_ID},'apple_health',${memberId},'cycling','cycling','2026-10-03T10:00:00Z',${JSON.stringify(raw)}::jsonb)`);
    const [original] = await executeWithSchema(
      context.db,
      z.object({ definition: z.string() }),
      sql`SELECT pg_get_functiondef('fitness.resolve_activity_origin(jsonb)'::regprocedure) AS definition`,
    );
    if (!original) throw new Error("Missing origin resolver definition");
    try {
      await context.db.execute(
        sql.raw(
          original.definition.replace(
            "fitness.resolve_activity_origin(",
            "fitness.test_resolve_activity_origin(",
          ),
        ),
      );
      await context.db.execute(
        sql`CREATE TABLE fitness.test_origin_input (members jsonb NOT NULL)`,
      );
      // Preserve the function identity referenced by v_activity and delegate to its real body.
      await context.db.execute(sql`CREATE OR REPLACE FUNCTION fitness.resolve_activity_origin(input_members jsonb)
        RETURNS TABLE (primary_activity_id uuid, primary_provider_id text, primary_source_name text,
          origin_candidate_member_ids uuid[], origin_evidence jsonb)
        LANGUAGE plpgsql VOLATILE PARALLEL UNSAFE AS $$
        BEGIN
          INSERT INTO fitness.test_origin_input(members) VALUES (input_members);
          RETURN QUERY SELECT * FROM fitness.test_resolve_activity_origin(input_members);
        END;
        $$`);
      const rows = await executeWithSchema(
        context.db,
        originSchema.extend({ raw: z.record(z.string(), z.unknown()) }),
        sql`SELECT primary_activity_id,primary_provider_id,primary_source_name,
          origin_candidate_member_ids,origin_evidence,raw FROM fitness.v_activity WHERE id=${groupId}`,
      );
      expect(rows).toEqual([
        {
          primary_activity_id: memberId,
          primary_provider_id: "apple_health",
          primary_source_name: null,
          origin_candidate_member_ids: [memberId],
          origin_evidence: [],
          raw,
        },
      ]);
      const observed = await executeWithSchema(
        context.db,
        z.object({ input_bytes: z.number() }),
        sql`SELECT octet_length(members::text) AS input_bytes FROM fitness.test_origin_input
          WHERE members @> ${JSON.stringify([{ id: memberId }])}::jsonb`,
      );
      expect(observed.length).toBeGreaterThan(0);
      for (const input of observed) expect(input.input_bytes).toBeLessThan(1024);
    } finally {
      await context.db.execute(sql.raw(original.definition));
      await context.db.execute(
        sql`DROP FUNCTION IF EXISTS fitness.test_resolve_activity_origin(jsonb)`,
      );
      await context.db.execute(sql`DROP TABLE IF EXISTS fitness.test_origin_input`);
      await context.db.execute(sql`DELETE FROM fitness.activity WHERE group_id=${groupId}`);
      await context.db.execute(sql`DELETE FROM fitness.activity_group WHERE id=${groupId}`);
    }
  });

  it.each(viewCases)("preserves every origin column through v_activity: $name", async (fixture) => {
    const groupId = randomUUID();
    try {
      for (const member of fixture.members) {
        await context.db.execute(sql`INSERT INTO fitness.provider(id,name) VALUES
          (${member.providerId},${member.providerId}) ON CONFLICT(id) DO NOTHING`);
        await context.db.execute(sql`INSERT INTO fitness.activity(id,group_id,user_id,provider_id,external_id,canonical_type,provider_type,started_at,source_name,raw) VALUES
          (${member.id},${groupId},${TEST_USER_ID},${member.providerId},${"externalId" in member ? member.externalId : member.id},'cycling','cycling','2026-10-04T10:00:00Z',${member.sourceName},${member.raw === null ? null : JSON.stringify(member.raw)}::jsonb)`);
      }
      const rows = await executeWithSchema(
        context.db,
        originSchema,
        sql`SELECT primary_activity_id,primary_provider_id,primary_source_name,
          origin_candidate_member_ids,origin_evidence FROM fitness.v_activity WHERE id=${groupId}`,
      );
      expect(rows).toEqual([fixture.expected]);
    } finally {
      await context.db.execute(sql`DELETE FROM fitness.activity WHERE group_id=${groupId}`);
      await context.db.execute(sql`DELETE FROM fitness.activity_group WHERE id=${groupId}`);
    }
  });

  it("keeps the primary title independent of field preferences and other merged fields", async () => {
    const groupId = "00000000-0000-4000-8000-000000000300";
    const originalId = "00000000-0000-4000-8000-000000000301";
    const copyId = "00000000-0000-4000-8000-000000000302";
    await context.db.execute(
      sql`INSERT INTO fitness.provider(id,name) VALUES ('garmin','Garmin'),('apple_health','Apple Health'),('strava','Strava') ON CONFLICT(id) DO NOTHING`,
    );
    const priorProviderPriorities = z
      .array(z.object({ provider_id: z.string(), priority: z.number() }))
      .parse(
        await context.db.execute(
          sql`SELECT provider_id, priority FROM fitness.provider_priority WHERE provider_id IN ('garmin','apple_health')`,
        ),
      );
    const priorFieldPriorities = z
      .array(z.object({ provider_id: z.string(), field_key: z.string(), priority: z.number() }))
      .parse(
        await context.db.execute(
          sql`SELECT provider_id, field_key, priority FROM fitness.provider_field_priority WHERE provider_id IN ('garmin','apple_health')`,
        ),
      );
    try {
      await context.db.execute(
        sql`INSERT INTO fitness.provider_priority(provider_id,priority) VALUES ('garmin',0),('apple_health',10) ON CONFLICT(provider_id) DO UPDATE SET priority=excluded.priority`,
      );
      await context.db.execute(
        sql`INSERT INTO fitness.activity_group(id,user_id) VALUES (${groupId},${TEST_USER_ID})`,
      );
      await context.db.execute(sql`INSERT INTO fitness.activity(id,group_id,user_id,provider_id,external_id,canonical_type,provider_type,started_at,ended_at,name,source_name,raw) VALUES
      (${originalId},${groupId},${TEST_USER_ID},'garmin','origin-invariance','cycling','cycling','2026-10-01T10:00:00Z','2026-10-01T11:00:00Z','Original title','Garmin Edge 530','{"stable":true}'),
      (${copyId},${groupId},${TEST_USER_ID},'apple_health','copy-invariance','cycling','cycling','2026-10-01T10:00:00Z','2026-10-01T11:00:00Z','Edited title','Garmin','{"sourceBundle":"com.strava.strava"}')`);
      const read = async () => {
        const rows = z
          .array(z.record(z.string(), z.unknown()))
          .parse(
            await context.db.execute(sql`SELECT * FROM fitness.v_activity WHERE id=${groupId}`),
          );
        if (!rows[0]) throw new Error("Missing group");
        return rows[0];
      };
      const fields = (row: Record<string, unknown>) =>
        Object.fromEntries(
          Object.entries(row).filter(
            ([key]) =>
              !new Set([
                "primary_activity_id",
                "primary_canonical_type",
                "primary_provider_id",
                "primary_source_name",
                "origin_candidate_member_ids",
                "origin_evidence",
                "name",
                "raw",
              ]).has(key),
          ),
        );
      const before = await read();
      expect(before.primary_activity_id).toBeNull();
      expect(before.primary_canonical_type).toBeNull();
      expect(before.name).toBe("Original title");
      await context.db.execute(sql`UPDATE fitness.activity SET raw='{}' WHERE id=${copyId}`);
      const after = await read();
      expect(after.primary_activity_id).toBe(originalId);
      expect(after.name).toBe("Original title");
      expect(after.primary_canonical_type).toBe("cycling");
      expect(fields(after)).toEqual(fields(before));
      expect(before.raw).toMatchObject({ sourceBundle: "com.strava.strava", stable: true });
      expect(after.raw).toEqual({ stable: true });
      await context.db.execute(sql`INSERT INTO fitness.provider_field_priority(provider_id,field_key,priority) VALUES
      ('apple_health','activity.name',0),('garmin','activity.name',100)
      ON CONFLICT(provider_id,field_key) DO UPDATE SET priority=excluded.priority`);
      const preferredField = await read();
      expect(preferredField.name).toBe("Original title");
      expect(preferredField.primary_activity_id).toBe(originalId);
    } finally {
      for (const row of priorProviderPriorities) {
        await context.db.execute(
          sql`UPDATE fitness.provider_priority SET priority=${row.priority} WHERE provider_id=${row.provider_id}`,
        );
      }
      for (const providerId of ["garmin", "apple_health"]) {
        if (!priorProviderPriorities.some((row) => row.provider_id === providerId)) {
          await context.db.execute(
            sql`DELETE FROM fitness.provider_priority WHERE provider_id=${providerId}`,
          );
        }
      }
      await context.db.execute(
        sql`DELETE FROM fitness.provider_field_priority WHERE provider_id IN ('garmin','apple_health')`,
      );
      for (const row of priorFieldPriorities) {
        await context.db.execute(
          sql`INSERT INTO fitness.provider_field_priority(provider_id,field_key,priority) VALUES (${row.provider_id},${row.field_key},${row.priority})`,
        );
      }
      await context.db.execute(sql`DELETE FROM fitness.activity WHERE group_id=${groupId}`);
      await context.db.execute(sql`DELETE FROM fitness.activity_group WHERE id=${groupId}`);
    }
  });

  it("projects the inferred recording origin only when the pair explains group bounds", async () => {
    const groupId = "00000000-0000-4000-8000-000000000700";
    const importedId = "00000000-0000-4000-8000-000000000701";
    const originalId = "00000000-0000-4000-8000-000000000702";
    const copyId = "00000000-0000-4000-8000-000000000703";
    const followUpId = "00000000-0000-4000-8000-000000000704";
    const expandedGroupId = "00000000-0000-4000-8000-000000000800";
    const expandedImportedId = "00000000-0000-4000-8000-000000000801";
    const expandedOriginalId = "00000000-0000-4000-8000-000000000802";
    const extraId = "00000000-0000-4000-8000-000000000803";
    const epoch = (iso: string) => Math.floor(Date.parse(iso) / 1000);
    const groupRowSchema = z.object({
      canonical_type: z.string(),
      modality: z.string().nullable(),
      started_epoch: z.number(),
      ended_epoch: z.number().nullable(),
      timezone: z.string().nullable(),
      start_utc_offset_minutes: z.number().nullable(),
      end_utc_offset_minutes: z.number().nullable(),
      local_time_source: z.string().nullable(),
      canonical_id: z.string(),
      member_activity_ids: z.array(z.string()),
    });
    const groupSelect = (targetGroupId: string) =>
      sql`SELECT canonical_type::text AS canonical_type, modality::text AS modality,
        EXTRACT(EPOCH FROM started_at)::double precision AS started_epoch,
        EXTRACT(EPOCH FROM ended_at)::double precision AS ended_epoch,
        timezone, start_utc_offset_minutes::integer AS start_utc_offset_minutes,
        end_utc_offset_minutes::integer AS end_utc_offset_minutes,
        local_time_source::text AS local_time_source, canonical_id::text AS canonical_id,
        member_activity_ids::text[] AS member_activity_ids
        FROM fitness.v_activity_group WHERE id=${targetGroupId}`;
    await context.db.execute(sql`INSERT INTO fitness.provider(id,name) VALUES
      ('synthetic-recorder','Synthetic Recorder'),('synthetic-importer','Synthetic Importer'),
      ('synthetic-copy','Synthetic Copy'),('synthetic-extra','Synthetic Extra') ON CONFLICT(id) DO NOTHING`);
    await context.db.execute(sql`INSERT INTO fitness.activity_group(id,user_id) VALUES
      (${groupId},${TEST_USER_ID}),(${expandedGroupId},${TEST_USER_ID})`);
    try {
      await context.db.execute(sql`INSERT INTO fitness.activity(id,group_id,user_id,provider_id,external_id,canonical_type,provider_type,modality,started_at,ended_at,name,source_name,timezone,start_utc_offset_minutes,end_utc_offset_minutes,local_time_source,raw) VALUES
        (${originalId},${groupId},${TEST_USER_ID},'synthetic-recorder','inferred-original','stretching','stretching','functional','2026-10-05T08:00:00Z','2026-10-05T08:06:00Z','Original Morning Stretch','Synthetic Recorder','America/New_York',-240,-240,'provider_timezone','{"sourceBundle":"com.synthetic.recorder","sourceName":"Synthetic Recorder"}'),
        (${importedId},${groupId},${TEST_USER_ID},'synthetic-importer','inferred-imported','yoga','yoga','mixed','2026-10-05T08:01:10Z','2026-10-05T08:07:10Z','Synthetic Recorder - Morning Flow',null,'Europe/London',60,60,'device_timezone','{}'),
        (${copyId},${groupId},${TEST_USER_ID},'synthetic-copy','inferred-copy','yoga','yoga','mixed','2026-10-05T08:01:10Z','2026-10-05T08:07:10Z','Unrelated Copy','Unrelated Importer','UTC',0,0,'home_zone_fallback','{}'),
        (${expandedOriginalId},${expandedGroupId},${TEST_USER_ID},'synthetic-recorder','inferred-expanded-original','stretching','stretching','functional','2026-10-06T08:00:00Z','2026-10-06T08:06:00Z','Expanded Original Stretch','Synthetic Recorder','America/New_York',-240,-240,'provider_timezone','{"sourceBundle":"com.synthetic.recorder","sourceName":"Synthetic Recorder"}'),
        (${expandedImportedId},${expandedGroupId},${TEST_USER_ID},'synthetic-importer','inferred-expanded-imported','yoga','yoga','mixed','2026-10-06T08:01:10Z','2026-10-06T08:07:10Z','Synthetic Recorder - Morning Flow',null,'Europe/London',60,60,'device_timezone','{}'),
        (${extraId},${expandedGroupId},${TEST_USER_ID},'synthetic-extra','inferred-expanded-extra','cycling','cycling','road','2026-10-06T09:00:00Z','2026-10-06T09:30:00Z','Extra Session',null,'Australia/Sydney',660,660,'gps_timezone','{}')`);
      expect(await executeWithSchema(context.db, groupRowSchema, groupSelect(groupId))).toEqual([
        {
          canonical_type: "stretching",
          modality: "functional",
          started_epoch: epoch("2026-10-05T08:00:00Z"),
          ended_epoch: epoch("2026-10-05T08:06:00Z"),
          timezone: "America/New_York",
          start_utc_offset_minutes: -240,
          end_utc_offset_minutes: -240,
          local_time_source: "provider_timezone",
          canonical_id: importedId,
          member_activity_ids: [importedId, originalId, copyId],
        },
      ]);
      const activityRows = await executeWithSchema(
        context.db,
        z.object({
          canonical_type: z.string(),
          modality: z.string().nullable(),
          started_epoch: z.number(),
          ended_epoch: z.number().nullable(),
          timezone: z.string().nullable(),
          start_utc_offset_minutes: z.number().nullable(),
          end_utc_offset_minutes: z.number().nullable(),
          local_time_source: z.string(),
          primary_activity_id: z.string(),
          primary_provider_id: z.string(),
          primary_source_name: z.string(),
          primary_canonical_type: z.string(),
          name: z.string(),
          representative_activity_id: z.string(),
          origin_candidate_member_ids: z.array(z.string()),
          origin_evidence: z.array(z.record(z.string(), z.string())),
        }),
        sql`SELECT canonical_type::text AS canonical_type, modality::text AS modality,
          EXTRACT(EPOCH FROM started_at)::double precision AS started_epoch,
          EXTRACT(EPOCH FROM ended_at)::double precision AS ended_epoch,
          timezone, start_utc_offset_minutes::integer AS start_utc_offset_minutes,
          end_utc_offset_minutes::integer AS end_utc_offset_minutes,
          local_time_source::text AS local_time_source,
          primary_activity_id::text AS primary_activity_id, primary_provider_id,
          primary_source_name, primary_canonical_type, name,
          representative_activity_id::text AS representative_activity_id,
          origin_candidate_member_ids::text[] AS origin_candidate_member_ids, origin_evidence
          FROM fitness.v_activity WHERE id=${groupId}`,
      );
      expect(activityRows).toEqual([
        {
          canonical_type: "stretching",
          modality: "functional",
          started_epoch: epoch("2026-10-05T08:00:00Z"),
          ended_epoch: epoch("2026-10-05T08:06:00Z"),
          timezone: "America/New_York",
          start_utc_offset_minutes: -240,
          end_utc_offset_minutes: -240,
          local_time_source: "provider_timezone",
          primary_activity_id: originalId,
          primary_provider_id: "synthetic-recorder",
          primary_source_name: "Synthetic Recorder",
          primary_canonical_type: "stretching",
          name: "Original Morning Stretch",
          representative_activity_id: importedId,
          origin_candidate_member_ids: [originalId],
          origin_evidence: [
            {
              upstreamMemberActivityId: originalId,
              downstreamMemberActivityId: importedId,
              field: "recording_app_match",
              value: "synthetic recorder",
            },
          ],
        },
      ]);
      // A follow-up same-type merge inside the pair bounds keeps the pair
      // matching the aggregate bounds, so inference still applies until the
      // explicit manual merge decision is stored.
      await context.db.execute(sql`INSERT INTO fitness.activity(id,group_id,user_id,provider_id,external_id,canonical_type,provider_type,modality,started_at,ended_at,name,source_name,timezone,start_utc_offset_minutes,end_utc_offset_minutes,local_time_source,raw) VALUES
        (${followUpId},${groupId},${TEST_USER_ID},'synthetic-extra','inferred-follow-up','stretching','stretching','functional','2026-10-05T08:06:10Z','2026-10-05T08:06:30Z','Follow-up Stretch',null,'UTC',0,0,'home_zone_fallback','{}')`);
      expect(await executeWithSchema(context.db, groupRowSchema, groupSelect(groupId))).toEqual([
        {
          canonical_type: "stretching",
          modality: "functional",
          started_epoch: epoch("2026-10-05T08:00:00Z"),
          ended_epoch: epoch("2026-10-05T08:06:00Z"),
          timezone: "America/New_York",
          start_utc_offset_minutes: -240,
          end_utc_offset_minutes: -240,
          local_time_source: "provider_timezone",
          canonical_id: importedId,
          member_activity_ids: [importedId, originalId, copyId, followUpId],
        },
      ]);
      await context.db.execute(
        sql`UPDATE fitness.activity_group SET manual_merge_canonical_type='stretching' WHERE id=${groupId}`,
      );
      expect(await executeWithSchema(context.db, groupRowSchema, groupSelect(groupId))).toEqual([
        {
          canonical_type: "stretching",
          modality: "mixed",
          started_epoch: epoch("2026-10-05T08:00:00Z"),
          ended_epoch: epoch("2026-10-05T08:07:10Z"),
          timezone: "Europe/London",
          start_utc_offset_minutes: 60,
          end_utc_offset_minutes: 60,
          local_time_source: "device_timezone",
          canonical_id: importedId,
          member_activity_ids: [importedId, originalId, copyId, followUpId],
        },
      ]);
      expect(
        await executeWithSchema(
          context.db,
          z.object({
            inferred_recording_activity_id: z.string().nullable(),
            inferred_imported_activity_id: z.string().nullable(),
            inferred_recording_app_match: z.string().nullable(),
          }),
          sql`SELECT inferred_recording_activity_id::text AS inferred_recording_activity_id,
            inferred_imported_activity_id::text AS inferred_imported_activity_id,
            inferred_recording_app_match
            FROM fitness.v_activity_group WHERE id=${groupId}`,
        ),
      ).toEqual([
        {
          inferred_recording_activity_id: null,
          inferred_imported_activity_id: null,
          inferred_recording_app_match: null,
        },
      ]);
      expect(
        await executeWithSchema(
          context.db,
          z.object({
            primary_activity_id: z.string().nullable(),
            primary_provider_id: z.string().nullable(),
            primary_source_name: z.string().nullable(),
            primary_canonical_type: z.string().nullable(),
            name: z.string(),
            representative_activity_id: z.string(),
            origin_candidate_member_ids: z.array(z.string()),
            origin_evidence: z.array(z.record(z.string(), z.string())),
          }),
          sql`SELECT primary_activity_id::text AS primary_activity_id,
            primary_provider_id, primary_source_name, primary_canonical_type, name,
            representative_activity_id::text AS representative_activity_id,
            origin_candidate_member_ids::text[] AS origin_candidate_member_ids, origin_evidence
            FROM fitness.v_activity WHERE id=${groupId}`,
        ),
      ).toEqual([
        {
          primary_activity_id: null,
          primary_provider_id: null,
          primary_source_name: null,
          primary_canonical_type: null,
          name: "Synthetic Recorder - Morning Flow",
          representative_activity_id: importedId,
          origin_candidate_member_ids: [importedId, originalId, copyId, followUpId],
          origin_evidence: [],
        },
      ]);
      expect(
        await executeWithSchema(context.db, groupRowSchema, groupSelect(expandedGroupId)),
      ).toEqual([
        {
          canonical_type: "yoga",
          modality: "mixed",
          started_epoch: epoch("2026-10-06T08:00:00Z"),
          ended_epoch: epoch("2026-10-06T09:30:00Z"),
          timezone: "Australia/Sydney",
          start_utc_offset_minutes: 660,
          end_utc_offset_minutes: 660,
          local_time_source: "gps_timezone",
          canonical_id: expandedImportedId,
          member_activity_ids: [expandedImportedId, expandedOriginalId, extraId],
        },
      ]);
      const expandedActivity = await executeWithSchema(
        context.db,
        z.object({
          primary_activity_id: z.string().nullable(),
          primary_canonical_type: z.string().nullable(),
          origin_evidence: z.array(z.record(z.string(), z.string())),
        }),
        sql`SELECT primary_activity_id::text AS primary_activity_id, primary_canonical_type,
          origin_evidence FROM fitness.v_activity WHERE id=${expandedGroupId}`,
      );
      expect(expandedActivity).toEqual([
        { primary_activity_id: null, primary_canonical_type: null, origin_evidence: [] },
      ]);
      const inferredSchema = z.object({
        inferred_recording_activity_id: z.string().nullable(),
        inferred_imported_activity_id: z.string().nullable(),
        inferred_recording_app_match: z.string().nullable(),
      });
      const inferredSelect = (targetGroupId: string) =>
        sql`SELECT inferred_recording_activity_id::text AS inferred_recording_activity_id,
          inferred_imported_activity_id::text AS inferred_imported_activity_id,
          inferred_recording_app_match FROM fitness.v_activity_group WHERE id=${targetGroupId}`;
      // The manual merge decision stored above suppresses the inferred origin.
      expect(await executeWithSchema(context.db, inferredSchema, inferredSelect(groupId))).toEqual([
        {
          inferred_recording_activity_id: null,
          inferred_imported_activity_id: null,
          inferred_recording_app_match: null,
        },
      ]);
      expect(
        await executeWithSchema(context.db, inferredSchema, inferredSelect(expandedGroupId)),
      ).toEqual([
        {
          inferred_recording_activity_id: null,
          inferred_imported_activity_id: null,
          inferred_recording_app_match: null,
        },
      ]);
    } finally {
      await context.db.execute(
        sql`DELETE FROM fitness.activity WHERE group_id IN (${groupId},${expandedGroupId})`,
      );
      await context.db.execute(
        sql`DELETE FROM fitness.activity_group WHERE id IN (${groupId},${expandedGroupId})`,
      );
    }
  });

  it("replaces HealthKit revisions and re-resolves source removal without crossing groups", async () => {
    const groupId = "00000000-0000-4000-8000-000000000400";
    const originalId = "00000000-0000-4000-8000-000000000401";
    const oldCopyId = "00000000-0000-4000-8000-000000000402";
    const newCopyId = "00000000-0000-4000-8000-000000000403";
    await context.db.execute(
      sql`INSERT INTO fitness.provider(id,name) VALUES ('strava','Strava'),('apple_health','Apple Health') ON CONFLICT(id) DO NOTHING`,
    );
    await context.db.execute(
      sql`INSERT INTO fitness.activity_group(id,user_id) VALUES (${groupId},${TEST_USER_ID})`,
    );
    await context.db.execute(sql`INSERT INTO fitness.activity(id,group_id,user_id,provider_id,external_id,canonical_type,provider_type,started_at,ended_at,source_name,raw) VALUES
      (${originalId},${groupId},${TEST_USER_ID},'strava','origin-revision','cycling','cycling','2026-10-02T10:00:00Z','2026-10-02T11:00:00Z','Garmin Edge 530','{}'),
      (${oldCopyId},${groupId},${TEST_USER_ID},'apple_health','copy-revision-1','cycling','cycling','2026-10-02T10:00:00Z','2026-10-02T11:00:00Z','Strava','{"metadata":{"HKMetadataKeySyncIdentifier":"origin-revision","HKMetadataKeySyncVersion":1}}')`);
    const read = async () => {
      const rows = z
        .array(
          z.object({
            id: z.string(),
            primary_activity_id: z.string().nullable(),
            member_activity_ids: z.array(z.string()),
          }),
        )
        .parse(
          await context.db.execute(
            sql`SELECT id,primary_activity_id,member_activity_ids::text[] FROM fitness.v_activity WHERE id=${groupId}`,
          ),
        );
      if (!rows[0]) throw new Error("Missing group");
      return rows[0];
    };
    expect((await read()).primary_activity_id).toBe(originalId);
    await context.db.execute(sql`INSERT INTO fitness.activity(id,group_id,user_id,provider_id,external_id,canonical_type,provider_type,started_at,ended_at,source_name,raw) VALUES
      (${newCopyId},${groupId},${TEST_USER_ID},'apple_health','copy-revision-2','cycling','cycling','2026-10-02T10:00:00Z','2026-10-02T11:00:00Z','Strava','{"metadata":{"HKMetadataKeySyncIdentifier":"origin-revision","HKMetadataKeySyncVersion":2}}')`);
    expect(await read()).toEqual({
      id: groupId,
      primary_activity_id: originalId,
      member_activity_ids: [originalId, newCopyId],
    });
    await context.db.execute(
      sql`UPDATE fitness.activity SET deleted_at=now() WHERE id=${originalId}`,
    );
    expect(await read()).toEqual({
      id: groupId,
      primary_activity_id: newCopyId,
      member_activity_ids: [newCopyId],
    });
  });

  it.each([
    {
      filter: "id",
      groupId: "00000000-0000-4000-8000-000000000500",
      originalId: "00000000-0000-4000-8000-000000000501",
      copyId: "00000000-0000-4000-8000-000000000502",
      date: "2026-10-03",
    },
    {
      filter: "date",
      groupId: "00000000-0000-4000-8000-000000000600",
      originalId: "00000000-0000-4000-8000-000000000601",
      copyId: "00000000-0000-4000-8000-000000000602",
      date: "2026-10-04",
    },
  ])("aggregates origin payloads only for requested groups using $filter", async (fixture) => {
    const { filter, groupId, originalId, copyId, date } = fixture;
    const scopedContext = await setupTestDatabase();
    try {
      const db = scopedContext.db;
      await db.execute(
        sql`INSERT INTO fitness.provider(id,name) VALUES ('garmin','Garmin'),('apple_health','Apple Health') ON CONFLICT(id) DO NOTHING`,
      );
      await db.execute(sql`INSERT INTO fitness.activity_group(id,user_id)
      SELECT md5('unrelated-origin-group-' || ${filter} || fixture)::uuid, ${TEST_USER_ID}::uuid
      FROM generate_series(1,24) AS fixture`);
      await db.execute(sql`INSERT INTO fitness.activity(
      id,group_id,user_id,provider_id,external_id,canonical_type,provider_type,started_at,ended_at,raw
    ) SELECT
      md5('unrelated-origin-member-' || ${filter} || fixture)::uuid,
      md5('unrelated-origin-group-' || ${filter} || fixture)::uuid,
      ${TEST_USER_ID}::uuid,'garmin','unrelated-origin-' || ${filter} || fixture,'cycling','cycling',
      '2026-09-01T10:00:00Z'::timestamptz,'2026-09-01T11:00:00Z'::timestamptz,
      jsonb_build_object('fixture',fixture)
      FROM generate_series(1,24) AS fixture`);
      await db.execute(
        sql`INSERT INTO fitness.activity_group(id,user_id) VALUES (${groupId},${TEST_USER_ID})`,
      );
      await db.execute(sql`INSERT INTO fitness.activity(
      id,group_id,user_id,provider_id,external_id,canonical_type,provider_type,started_at,ended_at,source_name,raw
    ) VALUES
      (${originalId},${groupId},${TEST_USER_ID},'garmin',${`selected-origin-${filter}`},'cycling','cycling',
       ${`${date}T10:00:00Z`},${`${date}T11:00:00Z`},'Garmin Edge 530','{}'),
      (${copyId},${groupId},${TEST_USER_ID},'apple_health',${`selected-origin-copy-${filter}`},'cycling','cycling',
       ${`${date}T10:00:00Z`},${`${date}T11:00:00Z`},'Garmin','{}')`);
      const selection =
        filter === "id"
          ? sql`AND id=${groupId}::uuid`
          : sql`AND started_at >= ${date}::date AND started_at < ${date}::date + INTERVAL '1 day'`;
      const query = sql`SELECT id,primary_activity_id FROM fitness.v_activity
      WHERE user_id=${TEST_USER_ID}::uuid ${selection}`;
      const rows = z
        .array(z.object({ id: z.string(), primary_activity_id: z.string().nullable() }))
        .parse(await db.execute(query));
      expect(rows).toEqual([{ id: groupId, primary_activity_id: originalId }]);

      const [result] = z
        .array(z.object({ "QUERY PLAN": z.array(z.object({ Plan: explainNodeSchema })) }))
        .parse(await db.execute(sql`EXPLAIN (ANALYZE, VERBOSE, FORMAT JSON) ${query}`));
      const plan = result?.["QUERY PLAN"][0]?.Plan;
      if (!plan) throw new Error("PostgreSQL did not return an execution plan");
      const originAggregateInputs: number[] = [];
      const visit = (node: ExplainNode): void => {
        if (
          node["Node Type"] === "Aggregate" &&
          node.Output?.some((expression) => /jsonb_agg\(.*\braw\b/.test(expression))
        ) {
          const input = node.Plans?.find((child) => child["Parent Relationship"] === "Outer");
          if (!input) throw new Error("Origin aggregation has no input plan");
          originAggregateInputs.push(input["Actual Rows"] * input["Actual Loops"]);
        }
        for (const child of node.Plans ?? []) visit(child);
      };
      visit(plan);
      expect(originAggregateInputs).toEqual([2]);
    } finally {
      await scopedContext.cleanup();
    }
  });

  it.each(cases)("$name", async (fixture) => {
    const rows = await context.db.execute(sql`SELECT primary_activity_id::text AS primary,
      origin_candidate_member_ids::text[] AS candidates, origin_evidence
      FROM fitness.resolve_activity_origin(${JSON.stringify(fixture.members)}::jsonb)`);
    expect(
      z
        .array(
          z.object({
            primary: z.string().nullable(),
            candidates: z.array(z.string()),
            origin_evidence: z.array(z.record(z.string(), z.string())),
          }),
        )
        .parse(rows),
    ).toEqual([
      {
        primary: fixture.expectedPrimaryMemberId,
        candidates: fixture.expectedCandidateMemberIds,
        origin_evidence: fixture.expectedEvidence ?? expect.any(Array),
      },
    ]);
  });
});
