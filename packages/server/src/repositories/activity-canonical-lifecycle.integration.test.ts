import { sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { setupTestDatabase, type TestContext } from "../../../../src/db/test-helpers.ts";
import type { AccessWindow } from "../billing/entitlement.ts";
import {
  createClickHouseTestActivitySensorReaderStore,
  executeClickHouseTestCommand,
  getClickHouseTestClient,
} from "../routers/clickhouse-integration-test-helpers.ts";
import { ActivityRepository, type ActivitySensorStore } from "./activity-repository.ts";
import { getActivityRoutePreviews } from "./activity-route-preview.ts";

const USER_ID = "a3b3c3d3-a3b3-4c3d-8e3f-a3b3c3d3e3f3";
const FULL_ACCESS: AccessWindow = { kind: "full", paid: true, reason: "paid_grant" };

const LIFECYCLE_CASES = [
  {
    name: "deleted omits the deleted UUID",
    lifecycle: "deleted",
    groupId: "b4c4d4e4-b4c4-4d4e-8f4a-b4c4d4e4f4a4",
    primaryId: "c5d5e5f5-c5d5-4e5f-8f5b-c5d5e5f5f5b5",
    secondaryId: "d6e6f6a6-d6e6-4f6a-8f6c-d6e6f6a6f6c6",
    primaryProvider: "lifecycle_primary_deleted",
    secondaryProvider: "lifecycle_secondary_deleted",
    secondaryExternalId: "deleted-secondary",
    hasAbsentLink: false,
  },
  {
    name: "provider absent with a named external ID retains provenance",
    lifecycle: "provider_absent",
    groupId: "b4c4d4e4-b4c4-4d4e-8f4b-b4c4d4e4f4b4",
    primaryId: "c5d5e5f5-c5d5-4e5f-8f5c-c5d5e5f5f5c5",
    secondaryId: "d6e6f6a6-d6e6-4f6a-8f6d-d6e6f6a6f6d6",
    primaryProvider: "lifecycle_primary_absent_named",
    secondaryProvider: "lifecycle_secondary_absent_named",
    secondaryExternalId: "absent-named",
    hasAbsentLink: true,
  },
  {
    name: "provider absent with a blank external ID has no absent link",
    lifecycle: "provider_absent",
    groupId: "b4c4d4e4-b4c4-4d4e-8f4d-b4c4d4e4f4d4",
    primaryId: "c5d5e5f5-c5d5-4e5f-8f5e-c5d5e5f5f5e5",
    secondaryId: "d6e6f6a6-d6e6-4f6a-8f6f-d6e6f6a6f6f6",
    primaryProvider: "lifecycle_primary_absent_blank",
    secondaryProvider: "lifecycle_secondary_absent_blank",
    secondaryExternalId: "",
    hasAbsentLink: false,
  },
] as const;

const REVIEW_PRIMARY_PROVIDER = "lifecycle_primary_review";
const REVIEW_SECONDARY_PROVIDER = "lifecycle_secondary_review";

const REVIEW_GROUP_ID = "b4c4d4e4-b4c4-4d4e-8f4c-b4c4d4e4f4c4";
const REVIEW_PRIMARY_ID = "c5d5e5f5-c5d5-4e5f-8f5d-c5d5e5f5f5d5";
const REVIEW_SECONDARY_ID = "d6e6f6a6-d6e6-4f6a-8f6e-d6e6f6a6f6e6";

const PAIRED_GROUP_A = "b4c4d4e4-b4c4-4d4e-8f4e-b4c4d4e4f4e4";
const PAIRED_GROUP_B = "b4c4d4e4-b4c4-4d4e-8f4f-b4c4d4e4f4f4";
const PAIRED_MEMBER_A = "c5d5e5f5-c5d5-4e5f-8f5f-c5d5e5f5f5f5";
const PAIRED_MEMBER_B = "c5d5e5f5-c5d5-4e5f-8f60-c5d5e5f5f560";

describe("canonical activity lifecycle fencing", () => {
  let testContext: TestContext;
  let sensorStore: ActivitySensorStore;

  beforeAll(async () => {
    testContext = await setupTestDatabase();
    await testContext.db.execute(sql`INSERT INTO fitness.user_profile (id, name)
      VALUES (${USER_ID}, 'Lifecycle Fence User')`);
    await testContext.db.execute(sql`INSERT INTO fitness.provider (id, name, user_id) VALUES
      ${sql.join(
        LIFECYCLE_CASES.flatMap((testCase) => [
          sql`(${testCase.primaryProvider}, ${testCase.primaryProvider}, ${USER_ID})`,
          sql`(${testCase.secondaryProvider}, ${testCase.secondaryProvider}, ${USER_ID})`,
        ]).concat([
          sql`(${REVIEW_PRIMARY_PROVIDER}, ${REVIEW_PRIMARY_PROVIDER}, ${USER_ID})`,
          sql`(${REVIEW_SECONDARY_PROVIDER}, ${REVIEW_SECONDARY_PROVIDER}, ${USER_ID})`,
        ]),
        sql`, `,
      )}`);
    sensorStore = await createClickHouseTestActivitySensorReaderStore(testContext);
  }, 60_000);

  afterAll(async () => {
    await testContext?.cleanup();
  });

  function repository() {
    return new ActivityRepository(testContext.db, USER_ID, "UTC", FULL_ACCESS, sensorStore);
  }

  const range = { startDate: "2026-04-01", endDate: "2026-04-05", limit: 10 };

  function seedCanonicalRow(input: {
    groupId: string;
    primaryId: string;
    secondaryId: string;
    refreshVersion: number;
    current: boolean;
    lifecycle: "deleted" | "provider_absent";
    primaryProvider: string;
    secondaryProvider: string;
    secondaryExternalId: string;
    hasAbsentLink: boolean;
  }) {
    // Pre-removal rows hash both members. A refresh hashes only the live member.
    // A deleted UUID leaves the member list; an absent UUID stays as provenance.
    const memberIds =
      input.current && input.lifecycle === "deleted"
        ? `[toUUID('${input.primaryId}')]`
        : `[toUUID('${input.primaryId}'), toUUID('${input.secondaryId}')]`;
    const activeMembers = input.current
      ? `[toUUID('${input.primaryId}')]`
      : `[toUUID('${input.primaryId}'), toUUID('${input.secondaryId}')]`;
    const absentProvenance =
      input.current && input.hasAbsentLink
        ? `[map('providerId', '${input.secondaryProvider}', 'externalId', '${input.secondaryExternalId}')]`
        : "[]";
    return executeClickHouseTestCommand(
      testContext,
      `INSERT INTO analytics.deduped_activities (
        activity_id, user_id, canonical_type, provider_type, started_at, ended_at, name,
        local_time_source, source_providers, member_activity_ids, active_member_activity_ids,
        absent_source_external_ids, refresh_version, is_deleted, refreshed_at
      ) VALUES (
        toUUID('${input.groupId}'), toUUID('${USER_ID}'), 'running', 'running',
        toDateTime64('2026-04-02 10:00:00', 6, 'UTC'), toDateTime64('2026-04-02 11:00:00', 6, 'UTC'),
        '${input.current ? "Current Primary Run" : "Stale Secondary Run"}', 'unknown',
        ['${input.current ? input.primaryProvider : input.secondaryProvider}'],
        ${memberIds}, ${activeMembers}, ${absentProvenance}, ${input.refreshVersion}, 0, now64(9))`,
    );
  }

  it.each(LIFECYCLE_CASES)(
    "serves the remaining source after $name",
    async ({
      lifecycle,
      groupId,
      primaryId,
      secondaryId,
      primaryProvider,
      secondaryProvider,
      secondaryExternalId,
      hasAbsentLink,
    }) => {
      await testContext.db.execute(sql`INSERT INTO fitness.activity_group
        (id, user_id, anchor_activity_id)
        VALUES (${groupId}::uuid, ${USER_ID}::uuid, ${primaryId}::uuid)`);
      await testContext.db.execute(sql`INSERT INTO fitness.activity (
        id, group_id, provider_id, user_id, external_id, canonical_type, provider_type,
        started_at, ended_at, name
      ) VALUES
        (${primaryId}::uuid, ${groupId}::uuid, ${primaryProvider}, ${USER_ID}::uuid,
          'primary-' || ${lifecycle}, 'running', 'running',
          '2026-04-02T10:00:00Z', '2026-04-02T11:00:00Z', 'Primary Run'),
        (${secondaryId}::uuid, ${groupId}::uuid, ${secondaryProvider}, ${USER_ID}::uuid,
          ${secondaryExternalId}, 'running', 'running',
          '2026-04-02T10:05:00Z', '2026-04-02T11:05:00Z', 'Secondary Run')`);

      // Pre-removal canonical facts list both members as active and carry the
      // secondary source's title and provenance.
      await seedCanonicalRow({
        groupId,
        primaryId,
        secondaryId,
        lifecycle,
        primaryProvider,
        secondaryProvider,
        secondaryExternalId,
        hasAbsentLink,
        refreshVersion: 1,
        current: false,
      });

      if (lifecycle === "deleted") {
        await testContext.db.execute(
          sql`UPDATE fitness.activity SET deleted_at = '2026-04-03T00:00:00Z'
              WHERE id = ${secondaryId}::uuid`,
        );
      } else {
        await testContext.db.execute(
          sql`UPDATE fitness.activity SET provider_absent_at = '2026-04-03T00:00:00Z'
              WHERE id = ${secondaryId}::uuid`,
        );
      }

      const [stored] = await testContext.db.execute<{ external_id: string }>(
        sql`SELECT external_id FROM fitness.activity WHERE id = ${secondaryId}::uuid`,
      );
      expect(stored?.external_id).toBe(secondaryExternalId);

      // The view retains a named absent member, but drops a deleted or blank-ID
      // absent member. The live intersection always contains only the survivor.
      const [groupState] = await testContext.db.execute<{ members: string[] }>(
        sql`SELECT (
              SELECT array_agg(member::text ORDER BY member::text)
              FROM unnest(g.member_activity_ids) AS member
            ) AS members
            FROM fitness.v_activity_group g
            WHERE g.id = ${groupId}::uuid`,
      );
      expect(groupState?.members ?? []).toEqual(
        lifecycle === "deleted" || secondaryExternalId === ""
          ? [primaryId]
          : [primaryId, secondaryId],
      );
      const [liveRow] = await testContext.db.execute<{ members: string[] }>(
        sql`SELECT (
              SELECT array_agg(live.id::text ORDER BY live.id::text)
              FROM unnest(g.member_activity_ids) AS member
              JOIN fitness.activity AS live
                ON live.id = member AND live.user_id = g.user_id
              WHERE live.deleted_at IS NULL AND live.provider_absent_at IS NULL
            ) AS members
            FROM fitness.v_activity_group g
            WHERE g.id = ${groupId}::uuid`,
      );
      expect(liveRow?.members).toEqual([primaryId]);

      await expect(repository().search({ ...range, query: "Stale" })).resolves.toMatchObject({
        totalCount: 0,
        items: [],
      });
      await expect(
        repository().search({ ...range, provider: secondaryProvider }),
      ).resolves.toMatchObject({ totalCount: 0, items: [] });

      // Refresh keeps both member IDs for provenance, hashes only the live member,
      // and records the absent source explicitly for the provider-absent case.
      await seedCanonicalRow({
        groupId,
        primaryId,
        secondaryId,
        lifecycle,
        primaryProvider,
        secondaryProvider,
        secondaryExternalId,
        hasAbsentLink,
        refreshVersion: 2,
        current: true,
      });
      await expect(
        repository().search({ ...range, provider: primaryProvider }),
      ).resolves.toMatchObject({
        totalCount: 1,
        items: [
          expect.objectContaining({
            id: groupId,
            name: "Current Primary Run",
          }),
        ],
      });

      const [canonicalRow] = await getClickHouseTestClient(testContext)
        .query<{
          member_activity_ids: string[];
          active_member_activity_ids: string[];
          absent_source_external_ids: Array<{ providerId: string; externalId: string }>;
        }>({
          query: `SELECT member_activity_ids, active_member_activity_ids,
                    absent_source_external_ids
                  FROM analytics.deduped_activities FINAL
                  WHERE activity_id = '${groupId}'`,
          format: "JSONEachRow",
        })
        .then((result) => result.json());
      expect(canonicalRow?.active_member_activity_ids).toEqual([primaryId]);
      expect(canonicalRow?.member_activity_ids).toEqual(
        lifecycle === "deleted" ? [primaryId] : [primaryId, secondaryId],
      );
      expect(canonicalRow?.absent_source_external_ids ?? []).toEqual(
        hasAbsentLink ? [{ providerId: secondaryProvider, externalId: secondaryExternalId }] : [],
      );
    },
    60_000,
  );

  it("matches group ID and authorized refresh version as a pair before member filtering", async () => {
    await executeClickHouseTestCommand(
      testContext,
      `INSERT INTO analytics.deduped_activities (
        activity_id, user_id, canonical_type, provider_type, started_at, ended_at, name,
        local_time_source, source_providers, member_activity_ids, active_member_activity_ids,
        absent_source_external_ids, refresh_version, is_deleted, refreshed_at
      ) VALUES
        (toUUID('${PAIRED_GROUP_A}'), toUUID('${USER_ID}'), 'running', 'running',
          toDateTime64('2026-04-02 10:00:00', 6, 'UTC'), toDateTime64('2026-04-02 11:00:00', 6, 'UTC'),
          'Paired A', 'unknown', ['${REVIEW_PRIMARY_PROVIDER}'], [toUUID('${PAIRED_MEMBER_A}')],
          [toUUID('${PAIRED_MEMBER_A}')], [], 2, 0, now64(9)),
        (toUUID('${PAIRED_GROUP_B}'), toUUID('${USER_ID}'), 'running', 'running',
          toDateTime64('2026-04-02 10:00:00', 6, 'UTC'), toDateTime64('2026-04-02 11:00:00', 6, 'UTC'),
          'Paired B', 'unknown', ['${REVIEW_PRIMARY_PROVIDER}'], [toUUID('${PAIRED_MEMBER_B}')],
          [toUUID('${PAIRED_MEMBER_B}')], [], 2, 0, now64(9))`,
    );
    await executeClickHouseTestCommand(
      testContext,
      `INSERT INTO analytics.activity_location_sample (
        activity_id, user_id, recorded_at, recorded_date, source_metric_stream_id,
        member_activity_id, provider_id, source_external_id, device_id, source_type,
        measurement_kind, lat, lng, refresh_version, is_deleted, source_refreshed_at, refreshed_at
      ) VALUES
        (toUUID('${PAIRED_GROUP_A}'), toUUID('${USER_ID}'),
          toDateTime64('2026-04-02 10:00:00', 9, 'UTC'), toDate('2026-04-02'),
          toUUID('dddddddd-dddd-4ddd-8ddd-dddddddddddd'), toUUID('${PAIRED_MEMBER_A}'),
          '${REVIEW_PRIMARY_PROVIDER}', '', '', '', 'recorded', 10.5, 20.5,
          1, 0, now64(9), now64(9)),
        (toUUID('${PAIRED_GROUP_B}'), toUUID('${USER_ID}'),
          toDateTime64('2026-04-02 10:00:00', 9, 'UTC'), toDate('2026-04-02'),
          toUUID('eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee'), toUUID('${PAIRED_MEMBER_B}'),
          '${REVIEW_PRIMARY_PROVIDER}', '', '', '', 'recorded', 30.5, 40.5,
          1, 0, now64(9), now64(9))`,
    );

    // Both current rows are version 2. A is authorized at version 1 and B at
    // version 2: independent ID/version checks would accept both.
    const previews = await getActivityRoutePreviews(
      sensorStore,
      USER_ID,
      [PAIRED_GROUP_A, PAIRED_GROUP_B],
      [
        { id: PAIRED_GROUP_A, refreshVersion: "1" },
        { id: PAIRED_GROUP_B, refreshVersion: "2" },
      ],
    );
    expect([...previews.keys()]).toEqual([PAIRED_GROUP_B]);
  }, 60_000);

  it("withholds the erased member's pre-removal aggregate and route after metadata refreshes", async () => {
    await testContext.db.execute(sql`INSERT INTO fitness.activity_group
      (id, user_id, anchor_activity_id)
      VALUES (${REVIEW_GROUP_ID}::uuid, ${USER_ID}::uuid, ${REVIEW_PRIMARY_ID}::uuid)`);
    await testContext.db.execute(sql`INSERT INTO fitness.activity (
      id, group_id, provider_id, user_id, external_id, canonical_type, provider_type,
      started_at, ended_at, name
    ) VALUES
      (${REVIEW_PRIMARY_ID}::uuid, ${REVIEW_GROUP_ID}::uuid, ${REVIEW_PRIMARY_PROVIDER}, ${USER_ID}::uuid,
        '', 'running', 'running',
        '2026-04-02T10:00:00Z', '2026-04-02T11:00:00Z', 'Review Primary Run'),
      (${REVIEW_SECONDARY_ID}::uuid, ${REVIEW_GROUP_ID}::uuid, ${REVIEW_SECONDARY_PROVIDER}, ${USER_ID}::uuid,
        '', 'running', 'running',
        '2026-04-02T10:05:00Z', '2026-04-02T11:05:00Z', 'Review Secondary Run')`);
    await seedCanonicalRow({
      groupId: REVIEW_GROUP_ID,
      primaryId: REVIEW_PRIMARY_ID,
      secondaryId: REVIEW_SECONDARY_ID,
      lifecycle: "provider_absent",
      primaryProvider: REVIEW_PRIMARY_PROVIDER,
      secondaryProvider: REVIEW_SECONDARY_PROVIDER,
      secondaryExternalId: "",
      hasAbsentLink: false,
      refreshVersion: 1,
      current: false,
    });
    // Pre-removal aggregate and GPS are keyed by the surviving canonical group,
    // as production projections are. B is the route's contributing member and
    // the metric is deliberately distinct from the remaining source. These rows
    // remain in ClickHouse after removal, so current serving still hydrates them.
    await executeClickHouseTestCommand(
      testContext,
      `INSERT INTO analytics.activity_summary_rows (
        activity_id, user_id, canonical_type, provider_type, started_at, ended_at,
        avg_hr, max_hr, total_distance, centroid_lat, centroid_lng,
        elevation_gain_m, elevation_loss_m, sample_count,
        activity_source_refresh_version, refresh_version, is_deleted, refreshed_at
      ) VALUES (
        toUUID('${REVIEW_GROUP_ID}'), toUUID('${USER_ID}'), 'running', 'running',
        toDateTime64('2026-04-02 10:00:00', 6, 'UTC'), toDateTime64('2026-04-02 11:00:00', 6, 'UTC'),
        188, 201, 12345, 1.25, 2.5, 100, 20, 3600,
        1, 1, 0, now64(9))`,
    );
    await executeClickHouseTestCommand(
      testContext,
      `INSERT INTO analytics.activity_location_sample (
        activity_id, user_id, recorded_at, recorded_date, source_metric_stream_id,
        member_activity_id, provider_id, source_external_id, device_id, source_type,
        measurement_kind, lat, lng, refresh_version, is_deleted, source_refreshed_at, refreshed_at
      ) VALUES (
        toUUID('${REVIEW_GROUP_ID}'), toUUID('${USER_ID}'),
        toDateTime64('2026-04-02 10:00:00', 9, 'UTC'), toDate('2026-04-02'),
        toUUID('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'), toUUID('${REVIEW_SECONDARY_ID}'),
        '${REVIEW_SECONDARY_PROVIDER}', '', '', '', 'recorded', 1.25, 2.5,
        1, 0, now64(9), now64(9))`,
    );

    const beforeRemoval = (await repository().search(range)).items.find(
      (item) => item.id === REVIEW_GROUP_ID,
    );
    expect(beforeRemoval).toMatchObject({ id: REVIEW_GROUP_ID, avg_hr: 188 });

    await testContext.db.execute(
      sql`UPDATE fitness.activity SET provider_absent_at = '2026-04-03T00:00:00Z'
          WHERE id = ${REVIEW_SECONDARY_ID}::uuid`,
    );
    await seedCanonicalRow({
      groupId: REVIEW_GROUP_ID,
      primaryId: REVIEW_PRIMARY_ID,
      secondaryId: REVIEW_SECONDARY_ID,
      lifecycle: "provider_absent",
      primaryProvider: REVIEW_PRIMARY_PROVIDER,
      secondaryProvider: REVIEW_SECONDARY_PROVIDER,
      secondaryExternalId: "",
      hasAbsentLink: false,
      refreshVersion: 2,
      current: true,
    });

    const [item] = (await repository().search({ ...range, provider: REVIEW_PRIMARY_PROVIDER }))
      .items;
    expect(item).toMatchObject({
      id: REVIEW_GROUP_ID,
      name: "Current Primary Run",
      avg_hr: null,
      distance_meters: null,
      // The stale route and its provider-absent GPS are both withheld: history
      // readiness uses only live members, so no map work is pending here.
      location: null,
    });

    // Compatible projections refresh with the remaining source's measurements.
    await executeClickHouseTestCommand(
      testContext,
      `INSERT INTO analytics.activity_summary_rows (
        activity_id, user_id, canonical_type, provider_type, started_at, ended_at,
        avg_hr, max_hr, total_distance, centroid_lat, centroid_lng,
        elevation_gain_m, elevation_loss_m, sample_count,
        activity_source_refresh_version, refresh_version, is_deleted, refreshed_at
      ) VALUES (
        toUUID('${REVIEW_GROUP_ID}'), toUUID('${USER_ID}'), 'running', 'running',
        toDateTime64('2026-04-02 10:00:00', 6, 'UTC'), toDateTime64('2026-04-02 11:00:00', 6, 'UTC'),
        142, 166, 8000, 3.5, 4.5, 80, 10, 3200,
        2, 2, 0, now64(9))`,
    );
    await executeClickHouseTestCommand(
      testContext,
      `INSERT INTO analytics.activity_location_sample (
        activity_id, user_id, recorded_at, recorded_date, source_metric_stream_id,
        member_activity_id, provider_id, source_external_id, device_id, source_type,
        measurement_kind, lat, lng, refresh_version, is_deleted, source_refreshed_at, refreshed_at
      ) VALUES (
        toUUID('${REVIEW_GROUP_ID}'), toUUID('${USER_ID}'),
        toDateTime64('2026-04-02 10:00:00', 9, 'UTC'), toDate('2026-04-02'),
        toUUID('bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'), toUUID('${REVIEW_PRIMARY_ID}'),
        '${REVIEW_PRIMARY_PROVIDER}', '', '', '', 'recorded', 3.5, 4.5,
        2, 0, now64(9), now64(9)),
        (toUUID('${REVIEW_GROUP_ID}'), toUUID('${USER_ID}'),
        toDateTime64('2026-04-02 10:20:00', 9, 'UTC'), toDate('2026-04-02'),
        toUUID('bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'), toUUID('${REVIEW_PRIMARY_ID}'),
        '${REVIEW_PRIMARY_PROVIDER}', '', '', '', 'recorded', 3.6, 4.6,
        2, 0, now64(9), now64(9)),
        (toUUID('${REVIEW_GROUP_ID}'), toUUID('${USER_ID}'),
        toDateTime64('2026-04-02 10:30:00', 9, 'UTC'), toDate('2026-04-02'),
        toUUID('cccccccc-cccc-4ccc-8ccc-cccccccccccc'), toUUID('${REVIEW_SECONDARY_ID}'),
        '${REVIEW_SECONDARY_PROVIDER}', '', '', '', 'recorded', 9.9, 9.9,
        2, 0, now64(9), now64(9))`,
    );

    const [refreshed] = (await repository().search({ ...range, provider: REVIEW_PRIMARY_PROVIDER }))
      .items;
    expect(refreshed).toMatchObject({
      id: REVIEW_GROUP_ID,
      name: "Current Primary Run",
      avg_hr: 142,
      distance_meters: 8000,
      location: { kind: "recorded_gps", centroidLat: 3.5, centroidLng: 4.5 },
    });
    expect(refreshed?.location).toMatchObject({
      mapPreview: {
        center: [expect.closeTo(4.55, 5), expect.closeTo(3.55, 5)],
      },
    });
    // Two live-member points produce a real path; the provider-absent member's
    // point is excluded, otherwise the path would contain three points.
    expect(
      refreshed?.location?.kind === "recorded_gps" && refreshed.location.mapPreview.routePath,
    ).toHaveLength(2);
  }, 60_000);
});
