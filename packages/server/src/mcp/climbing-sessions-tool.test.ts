import type { ClimbingResponseVersion } from "@dofek/training/climbing-log-response";
import { Client } from "@modelcontextprotocol/client";
import { InMemoryTransport, McpServer } from "@modelcontextprotocol/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { mcpToolTiming } from "./request-telemetry.ts";
import {
  climbingSessionDetail,
  attachedRockClimbingObservationFixture as observation,
} from "./test-helpers.ts";
import { climbingSessionsOutputSchema } from "./tool-output.ts";

const mocks = vi.hoisted(() => ({
  listRange: vi.fn(),
  getActivityLogEntries: vi.fn(),
  getActivityLogEntriesByActivityIds: vi.fn(),
  getAttachedRockObservations: vi.fn(),
}));
vi.mock("../repositories/activity-repository.ts", () => ({
  ActivityRepository: vi.fn(
    class {
      listRange = mocks.listRange;
    },
  ),
}));
vi.mock("../repositories/climbing-repository.ts", () => ({
  ClimbingRepository: vi.fn(
    class {
      getActivityLogEntries = mocks.getActivityLogEntries;
      getActivityLogEntriesByActivityIds = mocks.getActivityLogEntriesByActivityIds;
      getAttachedRockObservations = mocks.getAttachedRockObservations;
    },
  ),
}));

import { registerClimbingSessionsTool } from "./climbing-sessions-tool.ts";

describe("get_climbing_sessions context", () => {
  let client: Client;
  let server: McpServer;
  async function callTool(responseVersion?: ClimbingResponseVersion) {
    server = new McpServer({ name: "climbing-context", version: "1.0.0" });
    registerClimbingSessionsTool(server, {
      db: { execute: vi.fn().mockResolvedValue([]), select: vi.fn(), transaction: vi.fn() },
      userId: "user-1",
      scopes: ["activity:read"],
      timezone: "UTC",
    });
    client = new Client({ name: "climbing-context-client", version: "1.0.0" });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    await client.connect(clientTransport);
    const result = await client.callTool({
      name: "get_climbing_sessions",
      arguments: {
        start_date: "2026-09-01",
        end_date: "2026-09-30",
        ...(responseVersion === undefined ? {} : { response_version: responseVersion }),
      },
    });
    expect(result.isError, JSON.stringify(result.content)).not.toBe(true);
    const output = climbingSessionsOutputSchema.parse(result.structuredContent).result;
    const text = result.content[0];
    if (text?.type !== "text") throw new Error("Expected JSON text");
    expect(JSON.parse(String(text.text))).toEqual(output);
    return output;
  }
  afterEach(async () => {
    await client?.close();
    await server?.close();
    vi.clearAllMocks();
  });
  it("reports the logged gym instead of the shared problem location", async () => {
    mocks.listRange.mockResolvedValue([
      {
        id: "activity-1",
        avg_hr: null,
        ended_at: null,
        started_at: "2026-09-29T10:00:00Z",
        name: "Board session",
        canonical_type: "climbing",
      },
    ]);
    const detail = climbingSessionDetail();
    const sourceArea = detail.climb?.areaPath[0];
    if (!sourceArea) throw new Error("Expected source Area fixture");
    const log = { ...detail, areaPath: [{ ...sourceArea, name: "Visited gym" }] };
    mocks.getActivityLogEntriesByActivityIds.mockResolvedValue(
      new Map([["activity-1", [{ toDetail: () => log }]]]),
    );
    mocks.getAttachedRockObservations.mockResolvedValue([]);
    const output = await callTool(4);
    expect(output.sessions[0]?.location).toBe("Visited gym");
    expect(output.sessions[0]?.climbing_log_entries[0]).toMatchObject({
      areaPath: [{ name: "Visited gym" }],
    });
  });
  it.each([undefined, 1, 2] as const)("negotiates log traits for version %s", async (version) => {
    mocks.listRange.mockResolvedValue([
      {
        id: "activity-1",
        avg_hr: null,
        ended_at: null,
        started_at: "2026-09-29T10:00:00Z",
        name: null,
        canonical_type: "climbing",
      },
    ]);
    const detail = {
      ...climbingSessionDetail(),
      holdTypes: ["crimp", "jug"],
      wallAngle: { category: "slab" },
    };
    mocks.getActivityLogEntriesByActivityIds.mockResolvedValue(
      new Map([["activity-1", [{ toDetail: () => detail }]]]),
    );
    mocks.getAttachedRockObservations.mockResolvedValue([]);
    const output = await callTool(version);
    const { holdTypes: _holds, ...rest } = detail;
    expect(output.sessions[0]?.climbing_log_entries[0]).toEqual(
      version === 2 ? detail : { ...rest, holdType: null, wallAngle: null },
    );
  });
  it("retains climbing sessions and logged hikes, using the leaf shared area", async () => {
    const activity = {
      avg_hr: "120",
      ended_at: "2026-09-29T11:30:00Z",
      started_at: "2026-09-29T10:00:00Z",
      name: "Outing",
    };
    mocks.listRange.mockResolvedValue([
      { ...activity, id: "climb", canonical_type: "climbing" },
      { ...activity, id: "unlogged-hike", canonical_type: "hiking" },
      { ...activity, id: "logged-hike", canonical_type: "hiking" },
      { ...activity, id: "empty-path", canonical_type: "climbing" },
    ]);
    const detail = climbingSessionDetail();
    if (!detail.climb) throw new Error("Expected climb fixture");
    const area = detail.climb.areaPath[0];
    if (!area) throw new Error("Expected area fixture");
    const noClimb = { ...detail, climb: null, climbId: null };
    const noPath = { ...detail, climb: { ...detail.climb, areaPath: [] } };
    const deepPath = {
      ...detail,
      climb: {
        ...detail.climb,
        areaPath: ["Country", "Region", "Crag"].map((name) => ({ ...area, name })),
      },
    };
    mocks.getActivityLogEntriesByActivityIds.mockResolvedValue(
      new Map([
        ["climb", []],
        ["unlogged-hike", []],
        ["logged-hike", [noClimb, noPath, deepPath].map((log) => ({ toDetail: () => log }))],
        ["empty-path", [{ toDetail: () => noPath }]],
      ]),
    );
    mocks.getAttachedRockObservations.mockResolvedValue([]);
    const output = await callTool();
    expect(
      output.sessions.map(({ activity_id, location, avg_hr, duration_minutes, name }) => ({
        activity_id,
        location,
        avg_hr,
        duration_minutes,
        name,
      })),
    ).toEqual([
      { activity_id: "climb", location: null, avg_hr: 120, duration_minutes: 90, name: "Outing" },
      {
        activity_id: "logged-hike",
        location: "Crag",
        avg_hr: 120,
        duration_minutes: 90,
        name: "Outing",
      },
      {
        activity_id: "empty-path",
        location: null,
        avg_hr: 120,
        duration_minutes: 90,
        name: "Outing",
      },
    ]);
  });
  it("loads mixed climbing and hiking logs in one batch and preserves activity association and order", async () => {
    const activity = {
      avg_hr: null,
      ended_at: null,
      started_at: "2026-09-29T10:00:00Z",
      name: null,
    };
    mocks.listRange.mockResolvedValue([
      { ...activity, id: "10000000-0000-4000-8000-000000000001", canonical_type: "climbing" },
      { ...activity, id: "10000000-0000-4000-8000-000000000002", canonical_type: "hiking" },
      { ...activity, id: "10000000-0000-4000-8000-000000000003", canonical_type: "hiking" },
      { ...activity, id: "10000000-0000-4000-8000-000000000004", canonical_type: "climbing" },
    ]);
    const first = climbingSessionDetail();
    const second = { ...climbingSessionDetail(), id: "20000000-0000-4000-8000-000000000012" };
    const hike = { ...climbingSessionDetail(), id: "20000000-0000-4000-8000-000000000013" };
    mocks.getActivityLogEntries.mockResolvedValue([]);
    mocks.getActivityLogEntriesByActivityIds.mockResolvedValue(
      new Map([
        [
          "10000000-0000-4000-8000-000000000001",
          [{ toDetail: () => first }, { toDetail: () => second }],
        ],
        ["10000000-0000-4000-8000-000000000003", [{ toDetail: () => hike }]],
      ]),
    );
    mocks.getAttachedRockObservations.mockResolvedValue([]);

    const output = await callTool(4);

    expect(mocks.getActivityLogEntries).not.toHaveBeenCalled();
    expect(mocks.getActivityLogEntriesByActivityIds).toHaveBeenCalledTimes(1);
    expect(mocks.getActivityLogEntriesByActivityIds).toHaveBeenCalledWith([
      "10000000-0000-4000-8000-000000000001",
      "10000000-0000-4000-8000-000000000002",
      "10000000-0000-4000-8000-000000000003",
      "10000000-0000-4000-8000-000000000004",
    ]);
    expect(output.sessions.map((session) => session.activity_id)).toEqual([
      "10000000-0000-4000-8000-000000000001",
      "10000000-0000-4000-8000-000000000003",
      "10000000-0000-4000-8000-000000000004",
    ]);
    expect(
      output.sessions.map((session) => session.climbing_log_entries.map((log) => log.id)),
    ).toEqual([[first.id, second.id], [hike.id], []]);
  });
  it("keeps an unknown total unknown across repeated grade buckets", async () => {
    mocks.listRange.mockResolvedValue([]);
    mocks.getAttachedRockObservations.mockResolvedValue([
      observation({ recordedAttempts: 2, sends: 1, observedOutcomes: 2, unknownOutcomes: 0 }),
      observation({ recordedAttempts: null, sends: 0, observedOutcomes: 0, unknownOutcomes: 1 }),
      observation({ recordedAttempts: 3, sends: 2, observedOutcomes: 3, unknownOutcomes: 0 }),
      observation({
        climbKind: "route",
        displayGrade: { grade: "5.10a", gradeSystem: "yds", gradeSortValue: 59 },
        recordedAttempts: 4,
        sends: 1,
        observedOutcomes: 4,
        unknownOutcomes: 0,
      }),
      observation({
        displayGrade: null,
        recordedAttempts: 1,
        sends: 0,
        observedOutcomes: 0,
        unknownOutcomes: 1,
      }),
    ]);
    expect((await callTool()).aggregates).toEqual({
      grade_distribution: [
        {
          climb_kind: "boulder",
          grade: "V5",
          grade_system: "v_scale",
          recorded_attempts: null,
          sends: 3,
        },
        {
          climb_kind: "route",
          grade: "5.10a",
          grade_system: "yds",
          recorded_attempts: 4,
          sends: 1,
        },
      ],
      send_rate: 4 / 9,
      max_grade_by_kind: { boulder: "V5", route: "5.10a" },
      volume: { rock_log_entries: 5, recorded_attempts: null, sends: 4 },
      coverage: {
        rock_log_entries: 5,
        observed_free_send_outcomes: 9,
        unknown_free_send_outcomes: 2,
      },
    });
  });
  it("chooses the hardest confirmed sends without counting harder failed climbs", async () => {
    mocks.listRange.mockResolvedValue([]);
    mocks.getAttachedRockObservations.mockResolvedValue([
      ...[
        { grade: "V9", gradeSortValue: 90, sends: 0 },
        { grade: "V6", gradeSortValue: 75, sends: 1 },
        { grade: "V4", gradeSortValue: 65, sends: 1 },
        { grade: "V10", gradeSortValue: 95, sends: 0 },
      ].map(({ grade, gradeSortValue, sends }) =>
        observation({ displayGrade: { grade, gradeSystem: "v_scale", gradeSortValue }, sends }),
      ),
      observation({
        climbKind: "route",
        displayGrade: { grade: "5.10a", gradeSystem: "yds", gradeSortValue: 59 },
        sends: 0,
      }),
    ]);
    expect((await callTool()).aggregates.max_grade_by_kind).toEqual({ boulder: "V6", route: null });
  });
  it("returns zero participation and unavailable send rate for no observations", async () => {
    mocks.listRange.mockResolvedValue([]);
    mocks.getAttachedRockObservations.mockResolvedValue([]);
    expect((await callTool()).aggregates).toEqual({
      grade_distribution: [],
      send_rate: null,
      max_grade_by_kind: { boulder: null, route: null },
      volume: { rock_log_entries: 0, recorded_attempts: 0, sends: 0 },
      coverage: {
        rock_log_entries: 0,
        observed_free_send_outcomes: 0,
        unknown_free_send_outcomes: 0,
      },
    });
  });
  it("returns the same context as activity details after MCP output validation", async () => {
    mocks.listRange.mockResolvedValue([
      {
        id: "activity-1",
        avg_hr: null,
        ended_at: null,
        started_at: "2026-09-29T10:00:00Z",
        name: null,
        canonical_type: "climbing",
      },
    ]);
    mocks.getActivityLogEntriesByActivityIds.mockResolvedValue(
      new Map([["activity-1", [{ toDetail: () => climbingSessionDetail() }]]]),
    );
    mocks.getAttachedRockObservations.mockResolvedValue([
      {
        activityId: "activity-1",
        date: "2026-09-29",
        climbKind: "route",
        attemptScope: "climb",
        displayGrade: { grade: "5.10a", gradeSystem: "yds", gradeSortValue: 61 },
        recordedAttempts: 1,
        sends: 0,
        observedOutcomes: 1,
        unknownOutcomes: 0,
      },
    ]);
    server = new McpServer({ name: "climbing-context", version: "1.0.0" });
    registerClimbingSessionsTool(server, {
      db: { execute: vi.fn().mockResolvedValue([]), select: vi.fn(), transaction: vi.fn() },
      userId: "user-1",
      scopes: ["activity:read"],
      timezone: "UTC",
    });
    client = new Client({ name: "climbing-context-client", version: "1.0.0" });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    await client.connect(clientTransport);
    const result = await client.callTool({
      name: "get_climbing_sessions",
      arguments: { start_date: "2026-09-01", end_date: "2026-09-30", response_version: 2 },
    });
    expect(result.isError, JSON.stringify(result.content)).not.toBe(true);
    const output = climbingSessionsOutputSchema.parse(result.structuredContent);
    expect(output.result.sessions[0]?.climbing_log_entries[0]).toEqual(climbingSessionDetail());
    expect(output.result.aggregates.volume).toEqual({
      rock_log_entries: 1,
      recorded_attempts: 1,
      sends: 0,
    });
    expect(mocks.getActivityLogEntriesByActivityIds).toHaveBeenCalledWith(["activity-1"]);
    expect(mocks.getAttachedRockObservations).toHaveBeenCalledWith("2026-09-01", "2026-09-30");
  });
  it("records exact elapsed times for the completed climbing session reads", async () => {
    let now = 100;
    const nowSpy = vi.spyOn(performance, "now").mockImplementation(() => now);
    try {
      mocks.listRange.mockImplementationOnce(async () => {
        now += 5;
        return [
          {
            id: "10000000-0000-4000-8000-000000000001",
            avg_hr: null,
            ended_at: null,
            started_at: "2026-09-29T10:00:00Z",
            name: null,
            canonical_type: "climbing",
          },
        ];
      });
      mocks.getActivityLogEntriesByActivityIds.mockImplementationOnce(async () => {
        now += 11;
        return new Map([["10000000-0000-4000-8000-000000000001", []]]);
      });
      mocks.getAttachedRockObservations.mockImplementationOnce(async () => {
        now += 17;
        return [];
      });

      await callTool(4);
      if (!server) throw new Error("Expected MCP server after tool call");
      expect(mcpToolTiming(server, 100, now)).toStrictEqual({
        pre_tool_ms: 0,
        tool_ms: 33,
        post_tool_ms: 0,
        climbing_list_ms: 5,
        climbing_logs_ms: 11,
        climbing_observations_ms: 17,
      });
    } finally {
      nowSpy.mockRestore();
    }
  });
});
