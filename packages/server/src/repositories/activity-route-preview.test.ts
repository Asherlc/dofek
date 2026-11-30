import { describe, expect, it } from "vitest";
import { z } from "zod";
import { getActivityMapReadiness, getActivityRoutePreviews } from "./activity-route-preview.ts";

const readinessParamsSchema = z.object({
  userId: z.string(),
  activityIds: z.array(z.string()),
  routeActivityIds: z.array(z.string()),
  memberActivityIds: z.array(z.string()),
});

const epoch = "1970-01-01 00:00:00.000000000";
const locationChangedAt = "2026-10-02 16:00:00.000000001";

describe("getActivityMapReadiness", () => {
  it("keeps each record, canonical route, and member associated in the user-scoped request", async () => {
    let capturedParams: Record<string, unknown> | undefined;
    const sensorStore = {
      query: async <TSchema extends z.ZodType>(
        schema: TSchema,
        _query: string,
        params?: Record<string, unknown>,
      ): Promise<z.infer<TSchema>[]> => {
        capturedParams = params;
        return [
          {
            activity_id: "record-a",
            changed_at: locationChangedAt,
            refreshed_at: epoch,
            has_gps: false,
          },
          {
            activity_id: "record-b",
            changed_at: locationChangedAt,
            refreshed_at: locationChangedAt,
            has_gps: true,
          },
          { activity_id: "record-c", changed_at: epoch, refreshed_at: epoch, has_gps: false },
        ].map((row) => schema.parse(row));
      },
    };

    const result = await getActivityMapReadiness(sensorStore, "requested-user", [
      { id: "record-a", routeActivityId: "route-a", memberActivityIds: ["member-a1", "member-a2"] },
      { id: "record-b", routeActivityId: "route-b", memberActivityIds: ["member-b1"] },
      { id: "record-c", routeActivityId: "route-c", memberActivityIds: ["member-c1"] },
      { id: "empty-record", routeActivityId: "empty-route", memberActivityIds: [] },
    ]);

    expect(capturedParams).toEqual({
      userId: "requested-user",
      activityIds: ["record-a", "record-a", "record-b", "record-c"],
      routeActivityIds: ["route-a", "route-a", "route-b", "route-c"],
      memberActivityIds: ["member-a1", "member-a2", "member-b1", "member-c1"],
    });
    expect(result).toEqual(
      new Map([
        ["record-a", "processing"],
        ["record-b", "awaiting_summary"],
        ["record-c", "unavailable"],
      ]),
    );
  });

  it("scopes history readiness to live members and their GPS points", async () => {
    let capturedQuery = "";
    let capturedParams: Record<string, unknown> | undefined;
    const sensorStore = {
      query: async <TSchema extends z.ZodType>(
        schema: TSchema,
        query: string,
        params?: Record<string, unknown>,
      ): Promise<z.infer<TSchema>[]> => {
        capturedQuery = query;
        capturedParams = params;
        return [
          schema.parse({
            activity_id: "record-a",
            changed_at: epoch,
            refreshed_at: locationChangedAt,
            has_gps: true,
          }),
        ];
      },
    };

    await getActivityMapReadiness(sensorStore, "requested-user", [
      {
        id: "record-a",
        routeActivityId: "route-a",
        memberActivityIds: ["member-a-live", "member-a-absent"],
        activeMemberActivityIds: ["member-a-live"],
      },
    ]);

    expect(capturedParams?.memberActivityIds).toEqual(["member-a-live"]);
    expect(capturedQuery).toContain(
      "location.member_activity_id = activity_members.member_activity_id",
    );
  });

  it("bounds each request to 1,000 flattened member rows across large histories", async () => {
    const activities = Array.from({ length: 1_001 }, (_, index) => {
      const suffix = index + 1;
      return {
        id: `record-${suffix}`,
        routeActivityId: `route-${suffix}`,
        memberActivityIds: [
          `member-${suffix}-1`,
          `member-${suffix}-2`,
          `member-${suffix}-3`,
          `member-${suffix}-4`,
        ],
      };
    });
    const captured: Array<Record<string, unknown>> = [];
    const sensorStore = {
      query: async <TSchema extends z.ZodType>(
        _schema: TSchema,
        _query: string,
        params?: Record<string, unknown>,
      ): Promise<z.infer<TSchema>[]> => {
        captured.push(params ?? {});
        return [];
      },
    };

    await getActivityMapReadiness(sensorStore, "requested-user", activities);

    expect(captured).toHaveLength(5);
    const parsedChunks = captured.map((params) => readinessParamsSchema.parse(params));
    for (const params of parsedChunks) {
      expect(params.activityIds.length).toBeLessThanOrEqual(1_000);
      expect(params.routeActivityIds.length).toBeLessThanOrEqual(1_000);
      expect(params.memberActivityIds.length).toBeLessThanOrEqual(1_000);
    }
    const allMembers = parsedChunks.flatMap((params) => params.memberActivityIds);
    expect(allMembers).toHaveLength(4_004);
    expect(allMembers[0]).toBe("member-1-1");
    expect(allMembers.at(-1)).toBe("member-1001-4");
  });

  it.each([
    ["2026-10-02 16:00:00.000000000", "processing"],
    ["2026-10-02 16:00:00.000000002", "awaiting_summary"],
  ] as const)("compares a split group's evidence at refresh %s", async (refreshedAt, status) => {
    const groupId = "split-group";
    const members = [
      "changed-member",
      ...Array.from({ length: 999 }, (_, index) => `member-${index}`),
      "projected-member",
    ];
    const sensorStore = {
      query: async <TSchema extends z.ZodType>(
        schema: TSchema,
        _query: string,
        params?: Record<string, unknown>,
      ): Promise<z.infer<TSchema>[]> => {
        const { memberActivityIds } = readinessParamsSchema.parse(params);
        const hasGps = memberActivityIds.includes("projected-member");
        return [
          schema.parse({
            activity_id: groupId,
            changed_at: memberActivityIds.includes("changed-member") ? locationChangedAt : epoch,
            refreshed_at: hasGps ? refreshedAt : epoch,
            has_gps: hasGps,
          }),
        ];
      },
    };

    for (const memberActivityIds of [members, [...members].reverse()]) {
      const readiness = await getActivityMapReadiness(sensorStore, "requested-user", [
        { id: groupId, routeActivityId: groupId, memberActivityIds },
      ]);
      expect(readiness.get(groupId)).toBe(status);
    }
  });

  it("keeps a canonical activity's members together when a chunk boundary falls inside it", async () => {
    const splitGroup = "split-group";
    const activities = [
      ...Array.from({ length: 249 }, (_, index) => {
        const suffix = index + 1;
        return {
          id: `record-${suffix}`,
          routeActivityId: `route-${suffix}`,
          memberActivityIds: [
            `member-${suffix}-1`,
            `member-${suffix}-2`,
            `member-${suffix}-3`,
            `member-${suffix}-4`,
          ],
        };
      }),
      {
        id: splitGroup,
        routeActivityId: "split-route",
        memberActivityIds: Array.from({ length: 8 }, (_, index) => `split-member-${index + 1}`),
      },
    ];
    const captured: Array<Record<string, unknown>> = [];
    const sensorStore = {
      query: async <TSchema extends z.ZodType>(
        schema: TSchema,
        _query: string,
        params?: Record<string, unknown>,
      ): Promise<z.infer<TSchema>[]> => {
        captured.push(params ?? {});
        return [
          schema.parse({
            activity_id: splitGroup,
            changed_at: locationChangedAt,
            refreshed_at: epoch,
            has_gps: false,
          }),
        ];
      },
    };

    await getActivityMapReadiness(sensorStore, "requested-user", activities);

    const parsedChunks = captured.map((params) => readinessParamsSchema.parse(params));
    expect(parsedChunks).toHaveLength(2);
    expect(parsedChunks[0]?.memberActivityIds).not.toContain("split-member-1");
    expect(parsedChunks[1]?.memberActivityIds).toEqual(
      Array.from({ length: 8 }, (_, index) => `split-member-${index + 1}`),
    );
  });

  it.each([
    { name: "no activities", activities: [] },
    {
      name: "activities without members",
      activities: [
        { id: "record-a", routeActivityId: "route-a", memberActivityIds: [] },
        { id: "record-b", routeActivityId: "route-b", memberActivityIds: [] },
      ],
    },
  ])("returns no map states without querying for $name", async ({ activities }) => {
    const sensorStore = {
      query: async () => {
        throw new Error("Empty activity members must not query the sensor store");
      },
    };

    await expect(
      getActivityMapReadiness(sensorStore, "requested-user", activities),
    ).resolves.toEqual(new Map());
  });
});

describe("getActivityRoutePreviews", () => {
  it("requests enough sampled points for a detailed route preview", async () => {
    let capturedParams: Record<string, unknown> | undefined;
    const sensorStore = {
      query: async <TSchema extends z.ZodType>(
        _schema: TSchema,
        _query: string,
        params?: Record<string, unknown>,
      ): Promise<z.infer<TSchema>[]> => {
        capturedParams = params;
        return [];
      },
    };

    await getActivityRoutePreviews(sensorStore, "user-1", ["activity-1"]);

    expect(capturedParams).toMatchObject({ maxPoints: 96 });
  });

  it("fences history previews by authorized canonical version and active members", async () => {
    const captured: Array<{ query: string; params: Record<string, unknown> }> = [];
    const sensorStore = {
      query: async <TSchema extends z.ZodType>(
        _schema: TSchema,
        query: string,
        params?: Record<string, unknown>,
      ): Promise<z.infer<TSchema>[]> => {
        captured.push({ query, params: params ?? {} });
        return [];
      },
    };

    await getActivityRoutePreviews(
      sensorStore,
      "user-1",
      ["activity-1"],
      [
        {
          id: "activity-1",
          refreshVersion: "18446744073709551615",
        },
      ],
    );

    expect(captured).toHaveLength(1);
    const { query, params } = captured[0] ?? { query: "", params: {} };
    expect(query).toContain("analytics.deduped_activities AS deduped FINAL");
    expect(query).toContain("arrayZip({activityIds:Array(UUID)}, {refreshVersions:Array(String)})");
    expect(query).toContain("ARRAY JOIN authorized.active_member_activity_ids AS member");
    expect(query).toContain("analytics.activity_location_sample AS location FINAL");
    expect(query).toContain("eligible_members.member = location.member_activity_id");
    expect(query).toContain("location.is_deleted = 0");
    expect(params.refreshVersions).toEqual(["18446744073709551615"]);
    expect(params.activityIds).toEqual(["activity-1"]);
  });

  it("bounds history preview parameter arrays to 1,000 entries per request", async () => {
    const captured: Array<Record<string, unknown>> = [];
    const sensorStore = {
      query: async <TSchema extends z.ZodType>(
        _schema: TSchema,
        _query: string,
        params?: Record<string, unknown>,
      ): Promise<z.infer<TSchema>[]> => {
        captured.push(params ?? {});
        return [];
      },
    };
    const entries = Array.from({ length: 1_001 }, (_, index) => ({
      id: `activity-${index + 1}`,
      refreshVersion: "1",
    }));

    await getActivityRoutePreviews(
      sensorStore,
      "user-1",
      entries.map((entry) => entry.id),
      entries,
    );

    const parsed = captured.map((params) => historyPreviewParamsSchema.parse(params));
    expect(parsed).toHaveLength(2);
    expect(parsed[0]?.activityIds).toHaveLength(1_000);
    expect(parsed[1]?.activityIds).toHaveLength(1);
  });
});

const historyPreviewParamsSchema = z.object({
  userId: z.string(),
  activityIds: z.array(z.string()),
  refreshVersions: z.array(z.string()),
  maxPoints: z.number(),
});
