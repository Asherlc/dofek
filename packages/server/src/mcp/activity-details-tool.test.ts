import { Client } from "@modelcontextprotocol/client";
import { InMemoryTransport, McpServer } from "@modelcontextprotocol/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { mcpToolTiming } from "./request-telemetry.ts";
import { climbingSessionDetail } from "./test-helpers.ts";
import { activityDetailsOutputSchema } from "./tool-output.ts";

const mocks = vi.hoisted(() => ({
  activity: vi.fn(),
  exercises: vi.fn(),
  fingerLoading: vi.fn(),
  gradePreference: vi.fn(),
  logs: vi.fn(),
}));
vi.mock("../repositories/activity-repository.ts", () => ({
  ActivityRepository: vi.fn(
    class {
      findById = mocks.activity;
    },
  ),
}));
vi.mock("../repositories/climbing-repository.ts", () => ({
  ClimbingRepository: vi.fn(
    class {
      getActivityLogEntries = mocks.logs;
    },
  ),
}));
vi.mock("../repositories/strength-repository.ts", () => ({
  StrengthRepository: vi.fn(
    class {
      getExercisesForActivity = mocks.exercises;
    },
  ),
}));
vi.mock("../repositories/climbing-training-log-repository.ts", async (original) => ({
  ...(await original<typeof import("../repositories/climbing-training-log-repository.ts")>()),
  readFingerLoadingActivity: mocks.fingerLoading,
}));
vi.mock("../climbing-grade-preferences.ts", () => ({
  loadClimbingGradePreference: mocks.gradePreference,
}));

import { registerActivityDetailsTool } from "./activity-details-tool.ts";

const activity = {
  absent_source_external_ids: null,
  avg_cadence: null,
  avg_hr: null,
  avg_power: null,
  avg_speed: null,
  canonical_type: "climbing",
  distance_meters: null,
  elevation_gain_m: null,
  elevation_loss_m: null,
  ended_at: null,
  end_utc_offset_minutes: null,
  id: "00000000-0000-4000-8000-000000000001",
  local_time_source: "unknown",
  location: null,
  max_hr: null,
  max_power: null,
  max_speed: null,
  modality: null,
  name: "Climbing",
  notes: null,
  perceived_exertion: null,
  provider_absent_at: null,
  primary_activity_id: null,
  primary_provider_id: null,
  primary_source_name: null,
  origin_candidate_member_ids: [],
  provider_id: "kaya",
  raw_type: "climbing",
  sample_count: 0,
  origin_evidence: [],
  source_external_ids: [],
  source_providers: ["kaya"],
  start_utc_offset_minutes: null,
  started_at: "2026-09-29T10:00:00Z",
  subsource: null,
  timezone: null,
  total_distance: null,
};

function connectTool() {
  const server = new McpServer({ name: "activity-details", version: "1.0.0" });
  registerActivityDetailsTool(server, {
    db: { execute: vi.fn().mockResolvedValue([]), select: vi.fn(), transaction: vi.fn() },
    userId: activity.id,
    scopes: ["activity:read"],
    timezone: "UTC",
  });
  const client = new Client({ name: "activity-details-client", version: "1.0.0" });
  return { server, client };
}

async function callDetails(server: McpServer, client: Client, version?: 1 | 2 | 3) {
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  return client.callTool({
    name: "get_activity_details",
    arguments: {
      activity_id: activity.id,
      ...(version === undefined ? {} : { response_version: version }),
    },
  });
}

describe("get_activity_details response versions", () => {
  let server: McpServer;
  let client: Client;
  afterEach(async () => {
    await client?.close();
    await server?.close();
    vi.clearAllMocks();
    vi.restoreAllMocks();
  });

  it.each([undefined, 1, 2, 3] as const)(
    "negotiates version %s before producing text and structured data",
    async (version) => {
      mocks.activity.mockResolvedValue(activity);
      mocks.gradePreference.mockResolvedValue(null);
      mocks.exercises.mockResolvedValue([]);
      mocks.fingerLoading.mockResolvedValue([]);
      const base = climbingSessionDetail();
      const traits = [
        { holdTypes: ["crimp"], wallAngle: { value: 40, unit: "degrees" } },
        { holdTypes: ["crimp", "jug"], wallAngle: { category: "slab" } },
        { holdTypes: ["volume"], wallAngle: { value: -120, unit: null } },
        { holdTypes: ["jam"], wallAngle: null },
        { holdTypes: ["no_grips"], wallAngle: null },
      ];
      const tags = [
        {
          providerId: "kaya",
          sourceKey: "move-1",
          label: "Source movement",
          categoryKey: "2",
          categoryLabel: "Movement",
        },
      ];
      const logs = traits.map((trait) => ({ ...base, ...trait, tags }));
      mocks.logs.mockResolvedValue(logs.map((log) => ({ toDetail: () => log })));
      ({ server, client } = connectTool());
      const result = await callDetails(server, client, version);
      expect(result.isError, JSON.stringify(result.content)).not.toBe(true);
      const output = activityDetailsOutputSchema.parse(result.structuredContent).result;
      const { holdTypes: _holds, ...legacyBase } = base;
      expect(output.climbing_log_entries).toEqual(
        version === 3
          ? logs
          : version === 2
            ? logs.map(({ tags: _tags, ...entry }) => entry)
            : [
                { ...legacyBase, holdType: "crimp", wallAngle: { value: 40, unit: "degrees" } },
                { ...legacyBase, holdType: null, wallAngle: null },
                { ...legacyBase, holdType: null, wallAngle: { value: -120, unit: null } },
                { ...legacyBase, holdType: null, wallAngle: null },
                { ...legacyBase, holdType: null, wallAngle: null },
              ],
      );
      const text = result.content[0];
      if (text?.type !== "text") throw new Error("Expected JSON text");
      expect({ result: JSON.parse(String(text.text)) }).toEqual(result.structuredContent);
    },
  );

  it("reports bounded stage timings and measures parallel reads by their overlapping duration", async () => {
    let clock = 100;
    vi.spyOn(performance, "now").mockImplementation(() => clock);
    mocks.activity.mockImplementation(async () => {
      clock = 110;
      return activity;
    });
    mocks.gradePreference.mockImplementation(async () => {
      clock = 140;
      return null;
    });
    const strengthRead = Promise.withResolvers<never[]>();
    const climbingRead =
      Promise.withResolvers<{ toDetail: () => ReturnType<typeof climbingSessionDetail> }[]>();
    const fingerLoadingRead = Promise.withResolvers<never[]>();
    const strengthStarted = Promise.withResolvers<void>();
    const climbingStarted = Promise.withResolvers<void>();
    const fingerLoadingStarted = Promise.withResolvers<void>();
    mocks.exercises.mockImplementation(() => {
      strengthStarted.resolve();
      return strengthRead.promise;
    });
    mocks.logs.mockImplementation(() => {
      climbingStarted.resolve();
      return climbingRead.promise;
    });
    mocks.fingerLoading.mockImplementation(() => {
      fingerLoadingStarted.resolve();
      return fingerLoadingRead.promise;
    });
    ({ server, client } = connectTool());

    const resultPromise = callDetails(server, client);
    await Promise.all([
      strengthStarted.promise,
      climbingStarted.promise,
      fingerLoadingStarted.promise,
    ]);
    clock = 220;
    strengthRead.resolve([]);
    await Promise.resolve();
    clock = 235;
    climbingRead.resolve([
      {
        toDetail: () => {
          clock = 280;
          return climbingSessionDetail();
        },
      },
    ]);
    await Promise.resolve();
    clock = 260;
    fingerLoadingRead.resolve([]);
    const result = await resultPromise;
    expect(result.isError).not.toBe(true);

    const timing = mcpToolTiming(server, 90, 310);
    expect(timing).toEqual({
      pre_tool_ms: 10,
      tool_ms: 180,
      post_tool_ms: 30,
      details_lookup_ms: 10,
      details_preference_ms: 30,
      details_strength_ms: 80,
      details_climbing_ms: 95,
      details_finger_loading_ms: 120,
      details_prepare_ms: 20,
    });
  });

  it("reports only reached stages after an early read failure without retaining error text", async () => {
    let clock = 100;
    vi.spyOn(performance, "now").mockImplementation(() => clock);
    mocks.activity.mockImplementation(() => {
      clock = 125;
      return Promise.reject(new Error("synthetic private activity detail"));
    });
    ({ server, client } = connectTool());

    const result = await callDetails(server, client);
    expect(result.isError).toBe(true);

    expect(mcpToolTiming(server, 90, 160)).toEqual({
      pre_tool_ms: 10,
      tool_ms: 25,
      post_tool_ms: 35,
      details_lookup_ms: 25,
    });
  });
});
