import { once } from "node:events";
import type { AddressInfo } from "node:net";
import { healthExplorerSnapshotSchema } from "@dofek/mcp-contracts/health-explorer";
import { captureException } from "dofek/lib/error-reporting";
import { PgDialect } from "drizzle-orm/pg-core";
import express from "express";
import type { Options as RateLimitOptions } from "express-rate-limit";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { climbingAttemptFixture } from "../repositories/climbing-test-helpers.ts";
import { CyclingPerformanceRepository } from "../repositories/cycling-performance-repository.ts";
import { makeMockSensorStore } from "../routers/test-helpers.ts";
import { verifyMcpAccessToken } from "./access-token-verifier.ts";
import { getMcpResourceUrl } from "./oauth-config.ts";
import { mcpClientCorrelationId } from "./request-telemetry.ts";
import { createMcpRouter } from "./route.ts";
import { attachedRockClimbingObservationFixture, climbingSessionDetail } from "./test-helpers.ts";
import {
  activityDetailsOutputSchema,
  activitySummaryOutputSchema,
  activityTimeseriesOutputSchema,
  cyclingPowerCurveOutputSchema,
  healthTrendsOutputSchema,
  providersOutputSchema,
  searchActivitiesOutputSchema,
} from "./tool-output.ts";
import { createDofekMcpServer } from "./tools.ts";

const routeLoggerMocks = vi.hoisted(() => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn() }));
vi.mock("../logger.ts", () => ({ logger: routeLoggerMocks }));
const accessWindowMocks = vi.hoisted(() => ({ getAccessWindowForUser: vi.fn() }));
vi.mock("../billing/access-window-repository.ts", () => accessWindowMocks);

const toolTestMocks = vi.hoisted(() => {
  const mocks = {
    activityList: vi.fn(),
    activityListRange: vi.fn(),
    activitySearch: vi.fn(),
    activityFindById: vi.fn(),
    activityGetStream: vi.fn(),
    activityTimeseriesList: vi.fn(),
    bodyListReconciledRange: vi.fn(),
    climbingActivityLogEntries: vi.fn(),
    climbingActivityLogEntriesByActivityIds: vi.fn(),
    attachedRockClimbingObservations: vi.fn(),
    climbingProgressionListRange: vi.fn(),
    cyclingPerformanceListRange: vi.fn(),
    cyclingPowerCurveListRange: vi.fn(),
    cyclingTrainingMetricsListRange: vi.fn(),
    dailyMetricsList: vi.fn(),
    dailyMetricsListRange: vi.fn(),
    dataCoverageList: vi.fn(),
    ensureProvidersRegistered: vi.fn(),
    fingerLoadingRange: vi.fn(),
    fingerLoadingProgressionListRange: vi.fn(),
    foodDailyTotalsRange: vi.fn(),
    fingerLoadingActivity: vi.fn(),
    getAllProviders: vi.fn(),
    getConnectedProviderIds: vi.fn(),
    getLastSyncTimes: vi.fn(),
    getLatestErrors: vi.fn(),
    getScheduledSyncHealth: vi.fn(),
    getProviderSyncQueue: vi.fn(),
    getProviderRateLimitCooldown: vi.fn(),
    invalidateUserQueryDomains: vi.fn(),
    queueAdd: vi.fn(),
    sleepListRange: vi.fn(),
    strengthExercises: vi.fn(),
    trainingLoadListRange: vi.fn(),
    withUserWriteFence: vi.fn(),
  };
  return {
    ...mocks,
    activityRepository: vi.fn(function vitestConstructor() {
      return {
        findById: mocks.activityFindById,
        getStream: mocks.activityGetStream,
        list: mocks.activityList,
        listRange: mocks.activityListRange,
        search: mocks.activitySearch,
      };
    }),
    dailyMetricsRepository: vi.fn(function vitestConstructor() {
      return { list: mocks.dailyMetricsList, listRange: mocks.dailyMetricsListRange };
    }),
  };
});
vi.mock("./access-token-verifier.ts", async (importOriginal) => {
  const original = await importOriginal<typeof import("./access-token-verifier.ts")>();
  return {
    ...original,
    verifyMcpAccessToken: vi.fn(),
  };
});

vi.mock("../repositories/activity-repository.ts", () => ({
  ActivityRepository: toolTestMocks.activityRepository,
}));

vi.mock("../repositories/activity-timeseries-repository.ts", () => ({
  ActivityTimeseriesRepository: vi.fn(function vitestConstructor() {
    return { list: toolTestMocks.activityTimeseriesList };
  }),
}));

vi.mock("../repositories/climbing-repository.ts", () => ({
  ClimbingRepository: vi.fn(function vitestConstructor() {
    return {
      getActivityLogEntries: toolTestMocks.climbingActivityLogEntries,
      getActivityLogEntriesByActivityIds: toolTestMocks.climbingActivityLogEntriesByActivityIds,
      getAttachedRockObservations: toolTestMocks.attachedRockClimbingObservations,
    };
  }),
}));

vi.mock("../repositories/climbing-progression-repository.ts", () => ({
  ClimbingProgressionRepository: vi.fn(function vitestConstructor() {
    return { listRange: toolTestMocks.climbingProgressionListRange };
  }),
}));

vi.mock("../repositories/daily-metrics-repository.ts", () => ({
  DailyMetricsRepository: toolTestMocks.dailyMetricsRepository,
}));

vi.mock("../repositories/data-coverage-repository.ts", () => ({
  DataCoverageRepository: vi.fn(function vitestConstructor() {
    return { list: toolTestMocks.dataCoverageList };
  }),
}));

vi.mock("../repositories/cycling-performance-repository.ts", () => ({
  CyclingPerformanceRepository: vi.fn(function vitestConstructor() {
    return { listRange: toolTestMocks.cyclingPerformanceListRange };
  }),
}));

vi.mock("../repositories/cycling-power-curve-repository.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../repositories/cycling-power-curve-repository.ts")>()),
  CyclingPowerCurveRepository: vi.fn(function vitestConstructor() {
    return { listRange: toolTestMocks.cyclingPowerCurveListRange };
  }),
}));

vi.mock("../repositories/cycling-training-metrics-repository.ts", () => ({
  CyclingTrainingMetricsRepository: vi.fn(function vitestConstructor() {
    return { listRange: toolTestMocks.cyclingTrainingMetricsListRange };
  }),
}));

vi.mock("../repositories/training-load-repository.ts", () => ({
  TrainingLoadRepository: vi.fn(function vitestConstructor() {
    return { listRange: toolTestMocks.trainingLoadListRange };
  }),
}));

vi.mock("../repositories/food-repository.ts", () => ({
  FoodRepository: vi.fn(function vitestConstructor() {
    return { dailyTotalsRange: toolTestMocks.foodDailyTotalsRange };
  }),
}));

vi.mock("../repositories/sleep-episode-analysis.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../repositories/sleep-episode-analysis.ts")>()),
  listSleepEpisodes: toolTestMocks.sleepListRange,
}));

vi.mock("../repositories/body-repository.ts", () => ({
  BodyRepository: vi.fn(function vitestConstructor() {
    return { listReconciledRange: toolTestMocks.bodyListReconciledRange };
  }),
}));

vi.mock("../repositories/climbing-training-log-repository.ts", async (importOriginal) => {
  const original =
    await importOriginal<typeof import("../repositories/climbing-training-log-repository.ts")>();
  return {
    ...original,
    readFingerLoadingActivity: toolTestMocks.fingerLoadingActivity,
    readFingerLoadingRange: toolTestMocks.fingerLoadingRange,
  };
});

vi.mock("../repositories/finger-loading-progression-repository.ts", () => ({
  FingerLoadingProgressionRepository: vi.fn(function vitestConstructor() {
    return { listRange: toolTestMocks.fingerLoadingProgressionListRange };
  }),
}));

vi.mock("../repositories/strength-repository.ts", () => ({
  StrengthRepository: vi.fn(function vitestConstructor() {
    return { getExercisesForActivity: toolTestMocks.strengthExercises };
  }),
}));

vi.mock("../repositories/sync-repository.ts", () => ({
  SyncRepository: vi.fn(function vitestConstructor() {
    return {
      getConnectedProviderIds: toolTestMocks.getConnectedProviderIds,
      getLastSyncTimes: toolTestMocks.getLastSyncTimes,
      getLatestErrors: toolTestMocks.getLatestErrors,
      getScheduledSyncHealth: toolTestMocks.getScheduledSyncHealth,
    };
  }),
}));

vi.mock("../routers/sync-helpers.ts", async (importOriginal) => {
  const original = await importOriginal<typeof import("../routers/sync-helpers.ts")>();
  return {
    ...original,
    ensureProvidersRegistered: toolTestMocks.ensureProvidersRegistered,
  };
});

vi.mock("dofek/jobs/queues", async (importOriginal) => {
  const original = await importOriginal<typeof import("dofek/jobs/queues")>();
  return {
    ...original,
    getProviderSyncQueue: toolTestMocks.getProviderSyncQueue,
  };
});

vi.mock("dofek/providers/registry", () => ({
  getAllProviders: toolTestMocks.getAllProviders,
  registerProvider: vi.fn(),
}));

vi.mock("dofek/jobs/provider-rate-limit-cooldown", async (importOriginal) => ({
  ...(await importOriginal<typeof import("dofek/jobs/provider-rate-limit-cooldown")>()),
  providerRateLimitCooldownStore: {
    getActive: toolTestMocks.getProviderRateLimitCooldown,
  },
}));

import * as enqueueSyncJobModule from "dofek/jobs/enqueue-sync-job";

vi.mock("@sentry/node", () => ({
  captureException: vi.fn(),
}));

vi.mock("dofek/lib/error-reporting", async (importOriginal) => {
  const original = await importOriginal<typeof import("dofek/lib/error-reporting")>();
  return { ...original, captureException: vi.fn() };
});

vi.mock("dofek/db/account-erasure", () => ({
  withAccountErasureUserWriteFence: (...args: unknown[]) =>
    toolTestMocks.withUserWriteFence(...args),
}));

vi.mock("dofek/lib/cache", () => ({
  invalidateUserQueryDomains: toolTestMocks.invalidateUserQueryDomains,
}));

vi.mock("./tools.ts", async (importOriginal) => {
  const original = await importOriginal<typeof import("./tools.ts")>();
  return {
    ...original,
    createDofekMcpServer: vi.fn(original.createDofekMcpServer),
  };
});

function getPort(server: ReturnType<express.Express["listen"]>): number {
  const address = server.address();
  if (address !== null && typeof address === "object") {
    return (address satisfies AddressInfo).port;
  }
  throw new Error("Server address is not an object");
}

async function request(
  app: express.Express,
  input: {
    body?: unknown;
    authorization?: string;
    method?: "DELETE" | "GET" | "POST";
    rawBody?: string;
    timezone?: string;
  },
): Promise<{ headers: Headers; status: number; text: string }> {
  return new Promise((resolve, reject) => {
    const server = app.listen(0, () => {
      const port = getPort(server);
      fetch(`http://localhost:${port}/api/mcp`, {
        method: input.method ?? "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream",
          ...(input.authorization ? { Authorization: input.authorization } : {}),
          ...(input.timezone ? { "X-Timezone": input.timezone } : {}),
        },
        body: input.rawBody ?? JSON.stringify(input.body),
      })
        .then(async (response) => {
          const text = await response.text();
          resolve({
            headers: response.headers,
            status: response.status,
            text,
          });
          server.close();
        })
        .catch((error: unknown) => {
          server.close();
          reject(error);
        });
    });
  });
}

async function requestMany(app: express.Express, count: number): Promise<number[]> {
  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  try {
    const port = getPort(server);
    const statuses: number[] = [];
    for (let index = 0; index < count; index += 1) {
      const response = await fetch(`http://127.0.0.1:${port}/api/mcp`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(initializeRequest),
      });
      statuses.push(response.status);
    }
    return statuses;
  } finally {
    await new Promise<void>((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve())),
    );
  }
}

function createTestApp(
  sensorStore: Parameters<typeof createMcpRouter>[0]["sensorStore"] = undefined,
  rateLimit: Partial<RateLimitOptions> | false = false,
) {
  const app = express();
  app.use(
    "/api/mcp",
    createMcpRouter({
      provider: { AccessToken: { find: vi.fn() } },
      db: { execute: vi.fn().mockResolvedValue([]), select: vi.fn(), transaction: vi.fn() },
      rateLimit,
      sensorStore,
    }),
  );
  return app;
}

const mcpScopes = [
  "health:read",
  "activity:read",
  "nutrition:read",
  "providers:read",
  "sync:write",
] as const;

const jsonRpcEnvelopeSchema = z.object({
  error: z.unknown().optional(),
  id: z.number().nullable(),
  jsonrpc: z.literal("2.0"),
  result: z.unknown().optional(),
});

const toolListResponseSchema = z.object({
  id: z.number(),
  jsonrpc: z.literal("2.0"),
  result: z.object({
    tools: z.array(
      z.object({
        annotations: z
          .object({
            readOnlyHint: z.boolean().optional(),
            openWorldHint: z.boolean().optional(),
            destructiveHint: z.boolean().optional(),
          })
          .optional(),
        description: z.string(),
        inputSchema: z.object({}).passthrough(),
        name: z.string(),
        outputSchema: z.object({}).passthrough(),
        title: z.string(),
      }),
    ),
  }),
});

const toolCallResponseSchema = z.object({
  id: z.number(),
  jsonrpc: z.literal("2.0"),
  result: z.object({
    content: z.array(z.object({ text: z.string(), type: z.literal("text") })),
    isError: z.boolean().optional(),
    structuredContent: z.unknown().optional(),
  }),
});

function parseJsonRpcEvent(text: string): unknown {
  const dataLine = text.split("\n").find((line) => line.startsWith("data: "));
  if (!dataLine) {
    return jsonRpcEnvelopeSchema.parse(JSON.parse(text));
  }
  return JSON.parse(dataLine.slice("data: ".length));
}

function parseToolCallText(responseText: string): unknown {
  const response = toolCallResponseSchema.parse(parseJsonRpcEvent(responseText));
  if (response.result.isError) throw new Error(response.result.content[0]?.text);
  return JSON.parse(response.result.content[0]?.text ?? "null");
}

function authorizeMcpToken(scopes: readonly (typeof mcpScopes)[number][] = mcpScopes): void {
  vi.mocked(verifyMcpAccessToken).mockResolvedValue({
    kind: "personal_token",
    expiresAt: null,
    scopes: [...scopes],
    tokenId: "token-id",
    userId: "user-id",
  });
}

function createToolCallRequest(name: string, toolArguments: Record<string, unknown>) {
  return {
    id: 2,
    jsonrpc: "2.0",
    method: "tools/call",
    params: {
      arguments: toolArguments,
      name,
    },
  };
}

function makeActivitySearchItem(overrides: Record<string, unknown> = {}) {
  return {
    avg_hr: null,
    avg_power: null,
    canonical_type: "cycling",
    distance_meters: null,
    distance_state: { reason: "Distance not recorded", status: "missing" },
    elevation_gain_m: null,
    elevation_state: { reason: "Elevation gain not recorded", status: "missing" },
    end_utc_offset_minutes: 0,
    ended_at: null,
    id: "00000000-0000-4000-8000-000000000010",
    local_time_source: "provider_timezone",
    modality: null,
    max_hr: null,
    name: "Morning Ride",
    provider_id: "apple_health",
    provider_type: "cycling",
    raw_type: "cycling",
    source_providers: ["apple_health"],
    start_utc_offset_minutes: 0,
    started_at: "2026-05-18T10:00:00.000Z",
    timezone: "UTC",
    ...overrides,
  };
}

function makeActivityMapPreview() {
  return {
    height: 576,
    routePath: [
      { x: 120.5, y: 300.25 },
      { x: 640.75, y: 180.5 },
    ],
    center: [-122.34375, 37.74900069],
    zoom: 12,
    width: 1024,
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function resolveJsonSchemaReference(
  root: Record<string, unknown>,
  schema: Record<string, unknown>,
): Record<string, unknown> {
  const reference = schema.$ref;
  if (typeof reference !== "string" || !reference.startsWith("#/")) return schema;
  const resolved = reference
    .slice(2)
    .split("/")
    .map((segment) => segment.replaceAll("~1", "/").replaceAll("~0", "~"))
    .reduce<unknown>((value, segment) => (isRecord(value) ? value[segment] : undefined), root);
  return isRecord(resolved) ? resolved : schema;
}

function jsonSchemaVariants(
  root: Record<string, unknown>,
  schema: Record<string, unknown>,
): Record<string, unknown>[] {
  const resolved = resolveJsonSchemaReference(root, schema);
  return [
    resolved,
    ...["anyOf", "oneOf", "allOf"].flatMap((keyword) => {
      const alternatives = resolved[keyword];
      return Array.isArray(alternatives)
        ? alternatives.flatMap((alternative) =>
            isRecord(alternative) ? jsonSchemaVariants(root, alternative) : [],
          )
        : [];
    }),
  ];
}

function jsonSchemaAtPath(root: Record<string, unknown>, path: readonly string[]): unknown {
  let current: Record<string, unknown> = root;
  for (const segment of path) {
    const next = jsonSchemaVariants(root, current).flatMap((variant) => {
      if (segment === "[]") return isRecord(variant.items) ? [variant.items] : [];
      if (segment === "*") {
        return isRecord(variant.additionalProperties) ? [variant.additionalProperties] : [];
      }
      const properties = variant.properties;
      return isRecord(properties) && isRecord(properties[segment]) ? [properties[segment]] : [];
    })[0];
    if (!next) return undefined;
    current = next;
  }
  return current;
}

function findListedTool(
  tools: z.infer<typeof toolListResponseSchema>["result"]["tools"],
  name: string,
) {
  const tool = tools.find((candidate) => candidate.name === name);
  if (!tool) {
    throw new Error(`Expected MCP tool to be listed: ${name}`);
  }
  return tool;
}

const initializeRequest = {
  jsonrpc: "2.0",
  id: 1,
  method: "initialize",
  params: {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "vitest", version: "1.0.0" },
  },
};

describe("createMcpRouter", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    accessWindowMocks.getAccessWindowForUser.mockResolvedValue({
      kind: "full",
      paid: true,
      reason: "paid_grant",
    });
    vi.mocked(verifyMcpAccessToken).mockResolvedValue(null);
    toolTestMocks.activityList.mockResolvedValue({ items: [], totalCount: 0 });
    toolTestMocks.activityListRange.mockResolvedValue([]);
    toolTestMocks.activitySearch.mockResolvedValue({ items: [], totalCount: 0 });
    toolTestMocks.activityFindById.mockResolvedValue(null);
    toolTestMocks.activityTimeseriesList.mockResolvedValue({
      activity: {
        id: "00000000-0000-4000-8000-000000000001",
        startedAt: "2026-08-30T10:00:00.000Z",
        endedAt: "2026-08-30T11:00:00.000Z",
        sourceProviders: ["wahoo"],
        memberActivityIds: ["00000000-0000-4000-8000-000000000001"],
        localTimeContext: {
          timezone: "UTC",
          startUtcOffsetMinutes: 0,
          endUtcOffsetMinutes: 0,
          source: "provider_timezone",
        },
      },
      resolution: { requested: "raw", effectiveSeconds: null },
      offsetsSeconds: [],
      timestamps: [],
      streams: {},
      sources: [],
      nextCursor: null,
    });
    toolTestMocks.bodyListReconciledRange.mockResolvedValue([]);
    toolTestMocks.climbingActivityLogEntries.mockResolvedValue([]);
    toolTestMocks.climbingActivityLogEntriesByActivityIds.mockResolvedValue(new Map());
    toolTestMocks.attachedRockClimbingObservations.mockResolvedValue([]);
    toolTestMocks.dailyMetricsList.mockResolvedValue([]);
    toolTestMocks.dailyMetricsListRange.mockResolvedValue([]);
    toolTestMocks.dataCoverageList.mockResolvedValue([]);
    toolTestMocks.cyclingPowerCurveListRange.mockResolvedValue({
      start_date: "2026-08-01",
      end_date: "2026-09-01",
      durations_seconds: [300],
      bests: [],
      activity_curve: [],
      next_cursor: null,
    });
    toolTestMocks.ensureProvidersRegistered.mockResolvedValue(undefined);
    toolTestMocks.foodDailyTotalsRange.mockResolvedValue([]);
    toolTestMocks.fingerLoadingActivity.mockResolvedValue([]);
    toolTestMocks.fingerLoadingRange.mockResolvedValue([]);
    toolTestMocks.fingerLoadingProgressionListRange.mockResolvedValue({
      range: { start_date: "2026-07-01", end_date: "2026-07-31", timezone: "UTC" },
      channel: { id: "finger_loading", interchangeable_with: [], note: "Separate channel." },
      definitions: {
        effective_load: "Effective load.",
        time_under_tension: "Time under tension.",
        effective_load_kg_seconds: "Exposure.",
        high_intensity: "Threshold classification.",
        duplicate_handling: "Canonical deduplication.",
        consecutive_days: "Consecutive days.",
      },
      coverage: {
        sessions: 0,
        entries: 0,
        first_observed_date: null,
        timezone_assumed_sessions: 0,
        merged_exact_duplicate_records: 0,
        possible_duplicate_groups: 0,
        entries_excluded_from_aggregates: 0,
      },
      summary: {
        sessions: 0,
        entries: 0,
        total_time_under_tension_seconds: null,
        effective_load_kg_seconds: null,
        exposure_calculation: {
          status: "unavailable",
          reason: "Repetitions are unavailable.",
        },
        max_effective_load_kg: null,
        max_load_to_bodyweight_ratio: null,
      },
      high_intensity: {
        status: "unavailable",
        thresholds: {
          min_effective_load_kg: null,
          min_load_to_bodyweight_ratio: null,
          min_rpe: null,
        },
        matching_entries: null,
        days: null,
        reason: "Threshold required.",
      },
      daily: [],
      combined_climbing_finger_exposure: {
        definition: "Calendar exposure without numeric load combination.",
        first_joint_coverage_date: null,
        daily: [],
      },
      sessions: [],
      pagination: { limit: 100, has_more: false, next_cursor: null },
    });
    toolTestMocks.getAllProviders.mockReturnValue([]);
    toolTestMocks.getConnectedProviderIds.mockResolvedValue([]);
    toolTestMocks.getLastSyncTimes.mockResolvedValue([]);
    toolTestMocks.getLatestErrors.mockResolvedValue([]);
    toolTestMocks.getScheduledSyncHealth.mockResolvedValue([]);
    toolTestMocks.getProviderSyncQueue.mockReturnValue({
      add: toolTestMocks.queueAdd,
      getJob: vi.fn(),
    });
    toolTestMocks.getProviderRateLimitCooldown.mockResolvedValue(null);
    toolTestMocks.invalidateUserQueryDomains.mockResolvedValue(undefined);
    toolTestMocks.queueAdd.mockResolvedValue({ id: "job-123" });
    toolTestMocks.sleepListRange.mockResolvedValue([]);
    toolTestMocks.strengthExercises.mockResolvedValue([]);
    toolTestMocks.withUserWriteFence.mockImplementation(
      async (
        database: unknown,
        _userId: string,
        operation: (transaction: unknown) => Promise<unknown>,
      ) => operation(database),
    );
  });

  it("returns 401 with a bearer challenge when Authorization is missing", async () => {
    const response = await request(createTestApp(), { body: initializeRequest });

    expect(response.status).toBe(401);
    expect(response.headers.get("www-authenticate")).toBe(
      'Bearer realm="dofek", resource_metadata="https://app.example.test/.well-known/oauth-protected-resource/api/mcp"',
    );
    expect(jsonRpcEnvelopeSchema.parse(JSON.parse(response.text))).toEqual({
      error: { code: -32001, message: "MCP bearer token is required." },
      id: null,
      jsonrpc: "2.0",
    });
    expect(verifyMcpAccessToken).not.toHaveBeenCalled();
  });

  it("rate limits repeated requests before bearer authorization", async () => {
    const app = createTestApp(undefined, {
      limit: 1,
      windowMs: 60_000,
      standardHeaders: false,
      legacyHeaders: false,
    });

    const first = await request(app, { body: initializeRequest });
    const second = await request(app, { body: initializeRequest });

    expect(first.status).toBe(401);
    expect(second.status).toBe(429);
    expect(verifyMcpAccessToken).not.toHaveBeenCalled();
  });

  it("honors disabled rate limiting beyond the default request limit", async () => {
    const statuses = await requestMany(createTestApp(), 301);

    expect(statuses).toHaveLength(301);
    expect(new Set(statuses)).toEqual(new Set([401]));
  });

  it("uses the configured default rate-limit window", async () => {
    const app = createTestApp(undefined, {
      limit: 1,
      standardHeaders: false,
      legacyHeaders: false,
    });

    const first = await request(app, { body: initializeRequest });
    await new Promise((resolve) => setTimeout(resolve, 1_200));
    const second = await request(app, { body: initializeRequest });

    expect(first.status).toBe(401);
    expect(second.status).toBe(429);
  });

  it("returns 401 without validating non-bearer authorization", async () => {
    const response = await request(createTestApp(), {
      authorization: "Token good-token",
      body: initializeRequest,
    });

    expect(response.status).toBe(401);
    expect(jsonRpcEnvelopeSchema.parse(JSON.parse(response.text))).toEqual({
      error: { code: -32001, message: "MCP bearer token is required." },
      id: null,
      jsonrpc: "2.0",
    });
    expect(verifyMcpAccessToken).not.toHaveBeenCalled();
  });

  it("returns 401 without validating an empty bearer token", async () => {
    const response = await request(createTestApp(), {
      authorization: "Bearer ",
      body: initializeRequest,
    });

    expect(response.status).toBe(401);
    expect(jsonRpcEnvelopeSchema.parse(JSON.parse(response.text))).toEqual({
      error: { code: -32001, message: "MCP bearer token is required." },
      id: null,
      jsonrpc: "2.0",
    });
    expect(verifyMcpAccessToken).not.toHaveBeenCalled();
  });

  it("returns 401 before parsing JSON when Authorization is missing", async () => {
    const response = await request(createTestApp(), { rawBody: "{" });

    expect(response.status).toBe(401);
    expect(response.headers.get("www-authenticate")).toContain("resource_metadata=");
  });

  it("returns 401 when the bearer token is invalid", async () => {
    const database = { execute: vi.fn(), select: vi.fn(), transaction: vi.fn() };
    const app = express();
    app.use(
      "/api/mcp",
      createMcpRouter({
        provider: { AccessToken: { find: vi.fn() } },
        db: database,
        rateLimit: false,
      }),
    );
    const response = await request(app, {
      authorization: "Bearer bad-token",
      body: initializeRequest,
    });

    expect(response.status).toBe(401);
    expect(response.headers.get("www-authenticate")).toContain("resource_metadata=");
    expect(verifyMcpAccessToken).toHaveBeenCalledWith(
      "bad-token",
      expect.objectContaining({
        db: database,
        provider: expect.objectContaining({ AccessToken: expect.any(Object) }),
        resourceUrl: getMcpResourceUrl().href,
      }),
    );
  });

  it("returns JSON-RPC method errors for unsupported HTTP methods", async () => {
    const getResponse = await request(createTestApp(), { method: "GET" });
    const deleteResponse = await request(createTestApp(), { method: "DELETE" });

    expect(jsonRpcEnvelopeSchema.parse(JSON.parse(getResponse.text))).toEqual({
      error: { code: -32000, message: "Method not allowed." },
      id: null,
      jsonrpc: "2.0",
    });
    expect(getResponse.status).toBe(405);
    expect(jsonRpcEnvelopeSchema.parse(JSON.parse(deleteResponse.text))).toEqual({
      error: { code: -32000, message: "Method not allowed." },
      id: null,
      jsonrpc: "2.0",
    });
    expect(deleteResponse.status).toBe(405);
  });

  it("rejects an invalid analysis timezone before loading entitlement", async () => {
    authorizeMcpToken();
    const response = await request(createTestApp(), {
      authorization: "Bearer good-token",
      body: initializeRequest,
      timezone: "Invalid/Timezone",
    });
    expect(response.status).toBe(400);
    expect(JSON.parse(response.text)).toMatchObject({
      error: { code: -32602, message: "Invalid x-timezone header" },
    });
    expect(accessWindowMocks.getAccessWindowForUser).not.toHaveBeenCalled();
  });

  it("initializes MCP for a valid token", async () => {
    authorizeMcpToken();

    const response = await request(createTestApp(), {
      authorization: "Bearer good-token",
      body: initializeRequest,
    });

    expect(response.status).toBe(200);
    expect(response.text).toContain("dofek");
  });

  it("passes the request timezone into the MCP context", async () => {
    authorizeMcpToken();

    const response = await request(createTestApp(), {
      authorization: "Bearer good-token",
      body: initializeRequest,
      timezone: "America/Los_Angeles",
    });

    expect(response.status).toBe(200);
    expect(vi.mocked(createDofekMcpServer)).toHaveBeenCalledWith(
      expect.objectContaining({ timezone: "America/Los_Angeles" }),
    );
  });

  it("attributes direct MCP tokens with the validated token ID", async () => {
    authorizeMcpToken();

    const response = await request(createTestApp(), {
      authorization: "Bearer good-token",
      body: initializeRequest,
    });

    expect(response.status).toBe(200);
    expect(vi.mocked(createDofekMcpServer)).toHaveBeenCalledWith(
      expect.objectContaining({ clientId: "token:token-id" }),
    );
    expect(routeLoggerMocks.info).toHaveBeenCalledWith(
      "mcp.authentication",
      expect.objectContaining({
        client_id_hash: mcpClientCorrelationId("token-id"),
        client_kind: "personal_token",
      }),
    );
  });

  it("attributes OAuth MCP tokens with the validated client ID", async () => {
    vi.mocked(verifyMcpAccessToken).mockResolvedValue({
      kind: "oauth",
      expiresAt: null,
      clientId: "oauth-client-id",
      scopes: ["nutrition:read"],
      userId: "user-id",
    });

    const response = await request(createTestApp(), {
      authorization: "Bearer good-token",
      body: initializeRequest,
    });

    expect(response.status).toBe(200);
    expect(vi.mocked(createDofekMcpServer)).toHaveBeenCalledWith(
      expect.objectContaining({ clientId: "oauth:oauth-client-id" }),
    );
    expect(routeLoggerMocks.info).toHaveBeenCalledWith(
      "mcp.authentication",
      expect.objectContaining({
        client_id_hash: mcpClientCorrelationId("oauth-client-id"),
        client_kind: "oauth",
      }),
    );
  });

  it("lists Dofek MCP tools for a valid token", async () => {
    authorizeMcpToken();

    const response = await request(createTestApp(), {
      authorization: "Bearer good-token",
      body: {
        jsonrpc: "2.0",
        id: 2,
        method: "tools/list",
      },
    });

    expect(response.status).toBe(200);
    expect(response.text).toContain("get_daily_health_summary");
    expect(response.text).toContain("start_provider_sync");
  });

  it("keeps nutrition tools discoverable in a fresh cycle after a successful request", async () => {
    authorizeMcpToken(["nutrition:read", "nutrition:write"]);
    const app = createTestApp();
    const authorization = "Bearer good-token";

    expect((await request(app, { authorization, body: initializeRequest })).status).toBe(200);
    const firstList = await request(app, {
      authorization,
      body: { id: 2, jsonrpc: "2.0", method: "tools/list" },
    });
    expect(firstList.status).toBe(200);
    expect(firstList.text).toContain("search_food_entries");

    expect((await request(app, { authorization, body: initializeRequest })).status).toBe(200);
    const freshList = await request(app, {
      authorization,
      body: { id: 3, jsonrpc: "2.0", method: "tools/list" },
    });
    expect(freshList.status).toBe(200);
    expect(freshList.text).toContain("search_food_entries");
    expect(freshList.text).toContain("create_food_entry");
  });

  it("publishes OAuth scopes for every tool so automatic setup includes writes", async () => {
    authorizeMcpToken(["nutrition:read"]);
    const response = await request(createTestApp(), {
      authorization: "Bearer read-token",
      body: { id: 2, jsonrpc: "2.0", method: "tools/list" },
    });
    const tools = z
      .object({
        result: z.object({
          tools: z.array(
            z.object({
              name: z.string(),
              _meta: z.object({
                securitySchemes: z.array(
                  z.object({
                    type: z.literal("oauth2"),
                    scopes: z.array(z.string()),
                  }),
                ),
              }),
            }),
          ),
        }),
      })
      .parse(parseJsonRpcEvent(response.text)).result.tools;
    const scopeGroups = {
      "health:read": [
        "get_daily_health_summary",
        "get_data_coverage",
        "get_sleep_summary",
        "get_body_metrics",
        "get_health_trends",
        "render_health_explorer",
      ],
      "activity:read": [
        "get_climbing_catalogue_context",
        "get_climbing_progression",
        "get_strength_progression",
        "search_activities",
        "get_activity_summary",
        "get_finger_loading",
        "compare_performances",
        "get_cycling_performance",
        "get_activity_timeseries",
        "get_strength_sessions",
        "get_finger_loading_progression",
        "get_effort_trend",
        "get_activity_streams",
        "get_cycling_training_metrics",
        "find_repeated_efforts",
        "get_cycling_power_curve",
        "get_running_race_forecast",
        "get_activity_details",
        "get_climbing_sessions",
      ],
      "nutrition:read": [
        "search_food_entries",
        "get_food_entry",
        "get_food_entry_history",
        "get_nutrition_summary",
      ],
      "providers:read": ["list_providers"],
      "sync:write": ["start_provider_sync"],
    };
    const expectedSchemes = Object.fromEntries(
      Object.entries(scopeGroups).flatMap(([scope, names]) =>
        names.map((name) => [name, [{ type: "oauth2", scopes: [scope] }]]),
      ),
    );
    for (const name of [
      "create_food_entry",
      "update_food_entry",
      "delete_food_entry",
      "restore_food_entry",
    ]) {
      expectedSchemes[name] = [{ type: "oauth2", scopes: ["nutrition:read", "nutrition:write"] }];
    }
    expectedSchemes.get_cycling_power_profile = [
      { type: "oauth2", scopes: ["activity:read", "health:read"] },
    ];
    expectedSchemes.get_training_load = [
      { type: "oauth2", scopes: ["activity:read", "nutrition:read"] },
    ];
    expectedSchemes.get_recovery_training_series = [
      { type: "oauth2", scopes: ["health:read", "activity:read", "nutrition:read"] },
    ];
    expectedSchemes.get_overview_insights = [
      { type: "oauth2", scopes: ["health:read", "activity:read", "nutrition:read"] },
    ];
    expect(
      Object.fromEntries(tools.map((tool) => [tool.name, tool._meta.securitySchemes])),
    ).toEqual(expectedSchemes);
    expect(tools.find((tool) => tool.name === "create_food_entry")?._meta.securitySchemes).toEqual([
      { type: "oauth2", scopes: ["nutrition:read", "nutrition:write"] },
    ]);
    expect(
      new Set(
        tools.flatMap((tool) => tool._meta.securitySchemes.flatMap((scheme) => scheme.scopes)),
      ),
    ).toEqual(
      new Set([
        "health:read",
        "activity:read",
        "nutrition:read",
        "nutrition:write",
        "providers:read",
        "sync:write",
      ]),
    );
  });

  it("describes MCP tool input schemas for clients", async () => {
    authorizeMcpToken();

    const response = await request(createTestApp(), {
      authorization: "Bearer good-token",
      body: {
        id: 2,
        jsonrpc: "2.0",
        method: "tools/list",
      },
    });

    const parsedResponse = toolListResponseSchema.parse(parseJsonRpcEvent(response.text));
    const tools = parsedResponse.result.tools;
    for (const tool of tools) {
      expect(tool.outputSchema).toMatchObject({ type: "object" });
    }
    expect(findListedTool(tools, "get_activity_summary").outputSchema).toMatchObject({
      properties: {
        result: {
          properties: {
            summaries: { type: "array" },
            unclassified_pct: { type: "number" },
          },
          type: "object",
        },
      },
    });
    expect(findListedTool(tools, "get_health_trends").description).toContain("HRV and step");
    expect(findListedTool(tools, "render_health_explorer").description).toContain(
      "interactive Dofek Analytics Explorer",
    );
    expect(findListedTool(tools, "get_sleep_summary").description).toContain("Summarize sleep");
    expect(findListedTool(tools, "search_activities").description).toContain(
      "optional date range (defaulting to the last 30 days)",
    );
    expect(findListedTool(tools, "list_providers").description).toContain(
      "configured Dofek providers",
    );
    expect(findListedTool(tools, "list_providers").description).toContain("last-sync timestamps");
    expect(findListedTool(tools, "get_daily_health_summary").inputSchema).toMatchObject({
      properties: {
        date: { format: "date", type: "string" },
        timezone: { type: "string" },
      },
      required: ["date"],
      type: "object",
    });
    expect(findListedTool(tools, "search_activities").inputSchema).toMatchObject({
      properties: {
        from: { format: "date", type: "string" },
        limit: { maximum: 25, minimum: 1, type: "integer" },
        include: { type: "array" },
        query: { maxLength: 200, type: "string" },
        to: { format: "date", type: "string" },
      },
      type: "object",
    });
    expect(findListedTool(tools, "get_health_trends").inputSchema).toMatchObject({
      properties: {
        end_date: { format: "date", type: "string" },
        granularity: { enum: ["daily", "weekly"], type: "string" },
        metrics: { type: "array" },
        start_date: { format: "date", type: "string" },
        timezone: { type: "string" },
      },
      required: ["start_date", "end_date"],
      type: "object",
    });
    expect(findListedTool(tools, "get_data_coverage").inputSchema).toMatchObject({
      properties: {},
      type: "object",
    });
    expect(findListedTool(tools, "get_training_load").inputSchema).toMatchObject({
      properties: {
        detail: { enum: ["analytical"], type: "string" },
        end_date: { format: "date", type: "string" },
        include_nutrition: { type: "boolean" },
        start_date: { format: "date", type: "string" },
      },
      required: ["start_date", "end_date"],
      type: "object",
    });
    expect(findListedTool(tools, "get_recovery_training_series").inputSchema).toMatchObject({
      properties: {
        end_date: { format: "date", type: "string" },
        modalities: { type: "array" },
        providers: { type: "array" },
        start_date: { format: "date", type: "string" },
        streams: { type: "array" },
      },
      required: ["start_date", "end_date"],
      type: "object",
    });
    expect(findListedTool(tools, "compare_performances").inputSchema).toMatchObject({
      properties: {
        end_date: { format: "date", type: "string" },
        equivalence: { anyOf: expect.any(Array) },
        limit: { maximum: 100, minimum: 1, type: "integer" },
        modalities: { type: "array" },
        providers: { type: "array" },
        reference_activity_id: { format: "uuid", type: "string" },
        start_date: { format: "date", type: "string" },
      },
      required: ["start_date", "end_date"],
      type: "object",
    });
    expect(findListedTool(tools, "get_effort_trend").inputSchema).toMatchObject({
      properties: {
        end_date: { format: "date", type: "string" },
        effort_id: { minLength: 1, type: "string" },
        equivalence: { anyOf: expect.any(Array) },
        start_date: { format: "date", type: "string" },
      },
      required: ["start_date", "end_date"],
      type: "object",
    });
    expect(findListedTool(tools, "get_cycling_performance").inputSchema).toMatchObject({
      required: ["start_date", "end_date"],
      type: "object",
    });
    expect(findListedTool(tools, "get_cycling_power_curve").inputSchema).toMatchObject({
      properties: {
        start_date: { format: "date", type: "string" },
        end_date: { format: "date", type: "string" },
        durations_seconds: { maxItems: 32, minItems: 1, type: "array" },
        include_activity_curve: { type: "boolean" },
        limit: { maximum: 500, minimum: 1, type: "integer" },
        modalities: { type: "array" },
        providers: { type: "array" },
      },
      required: ["start_date", "end_date"],
      type: "object",
    });
    expect(findListedTool(tools, "get_cycling_training_metrics").inputSchema).toMatchObject({
      properties: {
        start_date: { format: "date", type: "string" },
        end_date: { format: "date", type: "string" },
        best_power_durations_seconds: { maxItems: 17, minItems: 1, type: "array" },
        limit: { maximum: 25, minimum: 1, type: "integer" },
        modalities: { type: "array" },
        providers: { type: "array" },
      },
      required: ["start_date", "end_date"],
      type: "object",
    });
    expect(findListedTool(tools, "render_health_explorer").inputSchema).toMatchObject({
      properties: {
        end_date: { format: "date", type: "string" },
        granularity: { enum: ["daily", "weekly"], type: "string" },
        metrics: { type: "array" },
        start_date: { format: "date", type: "string" },
      },
      required: ["start_date", "end_date"],
      type: "object",
    });
    expect(findListedTool(tools, "get_sleep_summary").inputSchema).toMatchObject({
      required: ["start_date", "end_date"],
      type: "object",
    });
    expect(findListedTool(tools, "get_activity_summary").inputSchema).toMatchObject({
      properties: {
        canonical_types: {
          type: "array",
          items: { enum: expect.arrayContaining(["yoga", "stretching", "other"]), type: "string" },
        },
        group_by: {
          enum: [
            "canonical_type",
            "week",
            "canonical_type_and_week",
            "canonical_type_and_modality",
            "canonical_type_and_purpose",
          ],
          type: "string",
        },
      },
      required: ["start_date", "end_date"],
      type: "object",
    });
    expect(findListedTool(tools, "get_finger_loading").inputSchema).toMatchObject({
      properties: {
        end_date: { format: "date", type: "string" },
        start_date: { format: "date", type: "string" },
        timezone: { type: "string" },
      },
      required: ["start_date", "end_date"],
      type: "object",
    });
    expect(findListedTool(tools, "get_finger_loading_progression").inputSchema).toMatchObject({
      properties: {
        providers: { type: "array" },
        protocols: { type: "array" },
        min_effective_load_kg: { exclusiveMinimum: 0, type: "number" },
        min_load_to_bodyweight_ratio: { exclusiveMinimum: 0, type: "number" },
        min_rpe: { maximum: 10, minimum: 0, type: "number" },
      },
      required: ["start_date", "end_date"],
      type: "object",
    });
    expect(findListedTool(tools, "get_climbing_sessions").inputSchema).toMatchObject({
      required: ["start_date", "end_date"],
      type: "object",
    });
    expect(findListedTool(tools, "get_climbing_progression").inputSchema).toMatchObject({
      properties: {
        filters: { type: "object" },
        grade_systems: { type: "array" },
        providers: { type: "array" },
      },
      required: ["start_date", "end_date"],
      type: "object",
    });
    expect(findListedTool(tools, "get_strength_sessions").inputSchema).toMatchObject({
      required: ["start_date", "end_date"],
      type: "object",
    });
    expect(findListedTool(tools, "get_strength_progression").inputSchema).toMatchObject({
      properties: {
        exercise_ids: { type: "array" },
        providers: { type: "array" },
      },
      required: ["start_date", "end_date"],
      type: "object",
    });
    expect(findListedTool(tools, "get_nutrition_summary").inputSchema).toMatchObject({
      required: ["start_date", "end_date"],
      type: "object",
    });
    expect(findListedTool(tools, "get_body_metrics").inputSchema).toMatchObject({
      required: ["start_date", "end_date"],
      type: "object",
    });
    expect(findListedTool(tools, "get_activity_details").inputSchema).toMatchObject({
      properties: { activity_id: { format: "uuid", type: "string" } },
      required: ["activity_id"],
      type: "object",
    });
    expect(findListedTool(tools, "get_activity_streams").inputSchema).toMatchObject({
      properties: {
        activity_id: { format: "uuid", type: "string" },
        channels: { type: "array" },
        downsample_to: { maximum: 2000, minimum: 1, type: "integer" },
      },
      required: ["activity_id"],
      type: "object",
    });
    expect(findListedTool(tools, "get_activity_timeseries").inputSchema).toMatchObject({
      properties: {
        activity_id: { format: "uuid", type: "string" },
        streams: { type: "array" },
        resolution: { enum: ["raw", "1s", "5s", "10s", "30s", "60s"] },
        fill: { enum: ["none", "linear"] },
        limit: { maximum: 2000, minimum: 1, type: "integer" },
      },
      required: ["activity_id", "streams"],
      type: "object",
    });
    expect(findListedTool(tools, "list_providers").inputSchema).toMatchObject({
      properties: {},
      type: "object",
    });

    expect(findListedTool(tools, "start_provider_sync").inputSchema).toMatchObject({
      properties: {
        providerId: { minLength: 1, type: "string" },
        sinceDays: { exclusiveMinimum: 0, type: "integer" },
      },
      required: ["providerId"],
      type: "object",
    });
    for (const name of [
      "get_daily_health_summary",
      "get_health_trends",
      "get_data_coverage",
      "get_training_load",
      "get_recovery_training_series",
      "find_repeated_efforts",
      "compare_performances",
      "get_effort_trend",
      "get_cycling_performance",
      "get_cycling_power_curve",
      "get_cycling_power_profile",
      "get_running_race_forecast",
      "get_cycling_training_metrics",
      "get_sleep_summary",
      "search_activities",
      "get_activity_details",
      "get_activity_streams",
      "get_activity_timeseries",
      "get_activity_summary",
      "get_finger_loading",
      "get_finger_loading_progression",
      "get_climbing_progression",
      "get_climbing_sessions",
      "get_climbing_catalogue_context",
      "get_strength_sessions",
      "get_strength_progression",
      "get_nutrition_summary",
      "get_overview_insights",
      "get_body_metrics",
      "list_providers",
      "render_health_explorer",
    ]) {
      expect(findListedTool(tools, name).annotations).toMatchObject({ readOnlyHint: true });
    }
    for (const name of ["search_food_entries", "get_food_entry", "get_food_entry_history"]) {
      expect(findListedTool(tools, name).annotations).toMatchObject({
        readOnlyHint: true,
        openWorldHint: false,
        destructiveHint: false,
      });
    }
    expect(findListedTool(tools, "start_provider_sync").annotations?.readOnlyHint).not.toBe(true);
  });

  it("advertises concrete sentinel properties for every output schema", async () => {
    authorizeMcpToken();

    const response = await request(createTestApp(), {
      authorization: "Bearer good-token",
      body: { id: 2, jsonrpc: "2.0", method: "tools/list" },
    });
    const tools = toolListResponseSchema.parse(parseJsonRpcEvent(response.text)).result.tools;
    const sentinels = [
      {
        name: "find_repeated_efforts",
        path: ["result", "groups", "[]", "identityEvidence", "[]", "method"],
      },
      { name: "get_daily_health_summary", path: ["result", "source_providers"] },
      {
        name: "get_climbing_catalogue_context",
        path: ["result", "sources", "[]", "matches", "[]", "confidence"],
      },
      {
        name: "get_health_trends",
        path: [
          "result",
          "series",
          "[]",
          "points",
          "[]",
          "baseline_relative",
          "baseline",
          "standardDeviation",
        ],
      },
      { name: "get_data_coverage", path: ["result", "[]", "total_days_observed"] },
      {
        name: "get_training_load",
        path: ["result", "rows", "[]", "coverage", "chronic_window_days"],
      },
      {
        name: "get_recovery_training_series",
        path: ["result", "rows", "[]", "health", "hrv", "source_providers"],
      },
      {
        name: "compare_performances",
        path: ["result", "performances", "[]", "delta_to_baseline", "average_power_watts"],
      },
      {
        name: "get_effort_trend",
        path: ["result", "repetitions", "[]", "delta_to_best", "average_power_watts"],
      },
      {
        name: "get_cycling_performance",
        path: ["result", "summary", "elevation_gain", "coverage", "activities_with_elevation"],
      },
      {
        name: "get_cycling_power_curve",
        path: ["result", "bests", "[]", "quality", "median_sample_interval_seconds"],
      },
      {
        name: "get_cycling_power_profile",
        path: ["result", "threshold", "effective_from"],
      },
      {
        name: "get_cycling_training_metrics",
        path: ["result", "activities", "[]", "metrics", "coverage", "power", "missing_seconds"],
      },
      { name: "get_running_race_forecast", path: ["result", "source", "distance_meters"] },
      { name: "render_health_explorer", path: ["coverage", "by_metric"] },
      {
        name: "get_sleep_summary",
        path: ["result", "[]", "local_time_context", "source"],
      },
      {
        name: "search_activities",
        path: ["result", "items", "[]", "location", "mapPreview", "routePath"],
      },
      {
        name: "get_activity_summary",
        path: ["result", "summaries", "[]", "power_by_modality", "indoor", "activities_with_power"],
      },
      {
        name: "get_finger_loading",
        path: ["result", "[]", "effective_load_formula"],
      },
      {
        name: "get_finger_loading_progression",
        path: ["result", "daily", "[]", "effective_load_kg_seconds"],
      },
      {
        name: "get_nutrition_summary",
        path: ["result", "[]", "excluded_providers"],
      },
      {
        name: "get_overview_insights",
        path: ["result", "insights", "[]", "effect_size"],
      },
      {
        name: "get_body_metrics",
        path: ["result", "[]", "source_provider_by_metric", "weight_kg"],
      },
      { name: "list_providers", path: ["result", "[]", "sync_health", "last_success"] },
      { name: "start_provider_sync", path: ["result", "queueName"] },
      {
        name: "get_activity_details",
        path: ["result", "activity", "source_external_ids"],
      },
      { name: "get_activity_streams", path: ["result", "points", "[]", "recorded_at"] },
      {
        name: "get_activity_timeseries",
        path: ["result", "streams", "*", "summary", "observed_samples"],
      },
      {
        name: "get_climbing_progression",
        path: ["result", "coverage", "entries_with_attempts"],
      },
      {
        name: "get_climbing_sessions",
        path: ["result", "aggregates", "grade_distribution"],
      },
      {
        name: "get_strength_sessions",
        path: ["result", "aggregates", "by_muscle_group"],
      },
      {
        name: "get_strength_progression",
        path: ["result", "sessions", "[]", "exercises", "[]", "sets", "[]", "original", "records"],
      },
      {
        name: "search_food_entries",
        path: ["result", "items", "[]", "provenance"],
      },
      { name: "get_food_entry", path: ["result", "source_entry_id"] },
      {
        name: "create_food_entry",
        path: ["result", "day_summary"],
      },
      {
        name: "update_food_entry",
        path: ["result", "record", "modification_unavailable_reason"],
      },
      {
        name: "delete_food_entry",
        path: ["result", "operation", "replayed"],
      },
      {
        name: "restore_food_entry",
        path: ["result", "record", "deleted"],
      },
      {
        name: "get_food_entry_history",
        path: ["result", "items", "[]", "predecessor_version"],
      },
    ] as const;

    expect(tools).toHaveLength(sentinels.length);
    for (const { name, path } of sentinels) {
      const outputSchema = findListedTool(tools, name).outputSchema;
      expect.soft(jsonSchemaAtPath(outputSchema, path), `${name}: ${path.join(".")}`).toBeDefined();
    }
    const activityDetailsSchema = findListedTool(tools, "get_activity_details").outputSchema;
    expect
      .soft(
        jsonSchemaAtPath(activityDetailsSchema, ["result", "activity", "distance_meters"]),
        "get_activity_details: result.activity.distance_meters",
      )
      .toBeDefined();
    expect
      .soft(
        jsonSchemaAtPath(activityDetailsSchema, ["result", "activity", "resolved_from"]),
        "get_activity_details: result.activity.resolved_from",
      )
      .toBeDefined();
    expect
      .soft(
        jsonSchemaAtPath(activityDetailsSchema, [
          "result",
          "activity",
          "location",
          "mapPreview",
          "routePath",
        ]),
        "get_activity_details: result.activity.location.mapPreview.routePath",
      )
      .toBeDefined();
  });

  it("returns object-root structured content for JSON tool calls", async () => {
    authorizeMcpToken();
    toolTestMocks.activityListRange.mockResolvedValue([
      {
        avg_hr: 140,
        avg_power: 220,
        canonical_type: "cycling",
        elevation_gain_m: 450,
        ended_at: "2026-08-01T11:00:00.000Z",
        max_hr: 168,
        max_power: 610,
        modality: "indoor",
        provider_type: "ride",
        started_at: "2026-08-01T10:00:00.000Z",
      },
    ]);

    const activitySummaryResponse = await request(createTestApp(), {
      authorization: "Bearer good-token",
      body: createToolCallRequest("get_activity_summary", {
        end_date: "2026-09-01",
        start_date: "2026-08-01",
      }),
    });
    const providersResponse = await request(createTestApp(), {
      authorization: "Bearer good-token",
      body: createToolCallRequest("list_providers", {}),
    });

    expect(
      activitySummaryOutputSchema.parse(
        toolCallResponseSchema.parse(parseJsonRpcEvent(activitySummaryResponse.text)).result
          .structuredContent,
      ),
    ).toEqual({
      result: {
        summaries: [
          {
            avg_duration_minutes: 60,
            avg_elevation_gain_m: 450,
            avg_hr: 140,
            canonical_type: "cycling",
            count: 1,
            max_hr_peak: 168,
            power_by_modality: {
              indoor: {
                activities_total: 1,
                activities_with_power: 1,
                avg_power: null,
                max_power_peak: null,
                pct: 100,
              },
              outdoor: {
                activities_total: 0,
                activities_with_power: 0,
                avg_power: null,
                max_power_peak: null,
                pct: 0,
              },
              unknown: {
                activities_total: 0,
                activities_with_power: 0,
                avg_power: null,
                max_power_peak: null,
                pct: 0,
              },
            },
            total_duration_minutes: 60,
            total_elevation_gain_m: 450,
          },
        ],
        unclassified_pct: 0,
      },
    });
    expect(
      providersOutputSchema.parse(
        toolCallResponseSchema.parse(parseJsonRpcEvent(providersResponse.text)).result
          .structuredContent,
      ),
    ).toEqual({ result: [] });
  });

  it("returns daily health summaries from the metrics repository", async () => {
    authorizeMcpToken();
    const sensorStore = makeMockSensorStore();
    toolTestMocks.dailyMetricsList.mockResolvedValue([
      {
        date: "2026-05-20",
        distance_km: null,
        exercise_minutes: null,
        flights_climbed: null,
        hrv: null,
        respiratory_rate_avg: null,
        skin_temp_c: null,
        source_providers: ["apple_health"],
        spo2_avg: null,
        stand_hours: null,
        steps: null,
        user_id: "user-id",
        walking_speed: null,
      },
    ]);

    const response = await request(createTestApp(sensorStore), {
      authorization: "Bearer good-token",
      body: createToolCallRequest("get_daily_health_summary", {
        date: "2026-05-20",
        timezone: "America/Los_Angeles",
      }),
    });

    expect(parseToolCallText(response.text)).toEqual({
      date: "2026-05-20",
      distance_km: null,
      exercise_minutes: null,
      flights_climbed: null,
      hrv: null,
      respiratory_rate_avg: null,
      skin_temp_c: null,
      source_providers: ["apple_health"],
      spo2_avg: null,
      stand_hours: null,
      steps: null,
      user_id: "user-id",
      walking_speed: null,
    });
    expect(toolTestMocks.dailyMetricsRepository).toHaveBeenCalledWith(
      expect.anything(),
      "user-id",
      "America/Los_Angeles",
      sensorStore,
      { kind: "full", paid: true, reason: "paid_grant" },
    );
    expect(toolTestMocks.dailyMetricsList).toHaveBeenCalledWith(1, "2026-05-20");
  });

  it("returns structured finger loading with server-computed effective load", async () => {
    authorizeMcpToken();
    toolTestMocks.fingerLoadingRange.mockResolvedValue([
      {
        activityId: "activity-1",
        bodyweightKg: 72,
        edgeSizeMm: 20,
        effectiveLoadKg: 90,
        exercise: "max_hang",
        externalLoadKg: 18,
        gripPosition: "half_crimp",
        holdDurationSeconds: 10,
        laterality: "both",
        notes: null,
        restIntervalSeconds: 180,
        rpe: 8,
        setCount: 5,
        startedAt: "2026-07-29T18:00:00.000Z",
      },
    ]);

    const response = await request(createTestApp(), {
      authorization: "Bearer good-token",
      body: createToolCallRequest("get_finger_loading", {
        end_date: "2026-07-29",
        start_date: "2026-07-29",
        timezone: "America/Los_Angeles",
      }),
    });

    expect(parseToolCallText(response.text)).toEqual([
      expect.objectContaining({
        activity_id: "activity-1",
        effective_load_kg: 90,
        effective_load_formula: "bodyweight_kg + external_load_kg",
        exercise: "max_hang",
        total_time_under_tension_seconds: null,
        total_time_under_tension_status: "unavailable",
        total_time_under_tension_reason:
          "Exact time under tension requires repetitions per set, which the canonical source schema does not record.",
      }),
    ]);
    expect(toolTestMocks.fingerLoadingRange).toHaveBeenCalledWith({
      database: expect.anything(),
      endDate: "2026-07-29",
      startDate: "2026-07-29",
      timezone: "America/Los_Angeles",
      userId: "user-id",
    });
  });

  it("returns climbing sessions with published-grade and confirmed-send aggregates", async () => {
    authorizeMcpToken();
    toolTestMocks.activityListRange.mockResolvedValue([
      {
        avg_hr: 126,
        ended_at: "2026-07-09T20:30:00.000Z",
        id: "activity-1",
        name: "Pacific Pipe",
        started_at: "2026-07-09T19:00:00.000Z",
        canonical_type: "climbing",
      },
    ]);
    const log = climbingSessionDetail();
    if (!log.climb) throw new Error("Expected catalogue fixture");
    log.climb.kind = "boulder";
    log.climb.name = "Blue Circuit";
    log.climb.publishedGrades = [{ value: "V5", system: "v_scale" }];
    log.wallAngle = { value: 30, unit: "degrees" };
    log.displayGrade = "V5";
    log.recordedClimbAttemptCount = 3;
    log.recordedClimbOutcome = "completed";
    log.attempts = [
      climbingAttemptFixture(log.id, {
        outcome: "completed",
        usedAid: false,
        fellOrHung: false,
        dabbed: false,
        rockResultLabels: ["sent"],
      }),
      climbingAttemptFixture(log.id),
      climbingAttemptFixture(log.id),
    ];
    toolTestMocks.climbingActivityLogEntriesByActivityIds.mockResolvedValue(
      new Map([["activity-1", [{ toDetail: () => log }]]]),
    );
    toolTestMocks.attachedRockClimbingObservations.mockResolvedValue([
      attachedRockClimbingObservationFixture(),
    ]);
    const response = await request(createTestApp(), {
      authorization: "Bearer good-token",
      body: createToolCallRequest("get_climbing_sessions", {
        end_date: "2026-07-10",
        start_date: "2026-07-01",
      }),
    });
    expect(parseToolCallText(response.text)).toMatchObject({
      aggregates: {
        coverage: {
          rock_log_entries: 1,
          observed_free_send_outcomes: 1,
          unknown_free_send_outcomes: 2,
        },
        grade_distribution: [
          {
            recorded_attempts: 3,
            climb_kind: "boulder",
            grade: "V5",
            grade_system: "v_scale",
            sends: 1,
          },
        ],
        max_grade_by_kind: { boulder: "V5", route: null },
        send_rate: 1,
        volume: { recorded_attempts: 3, rock_log_entries: 1, sends: 1 },
      },
      sessions: [
        {
          activity_id: "activity-1",
          avg_hr: 126,
          duration_minutes: 90,
          climbing_log_entries: [
            { climb: { name: "Blue Circuit" }, wallAngle: { value: 30, unit: "degrees" } },
          ],
        },
      ],
    });
    expect(toolTestMocks.activityListRange).toHaveBeenCalledWith("2026-07-01", "2026-07-10", [
      "climbing",
      "hiking",
    ]);
    expect(routeLoggerMocks.info).toHaveBeenCalledWith(
      "mcp.request",
      expect.objectContaining({
        climbing_list_ms: expect.any(Number),
        climbing_logs_ms: expect.any(Number),
        climbing_observations_ms: expect.any(Number),
      }),
    );
  });

  it("counts an occurrence while preserving unknown execution facts", async () => {
    authorizeMcpToken();
    toolTestMocks.activityListRange.mockResolvedValue([
      {
        avg_hr: null,
        ended_at: "2026-07-09T20:00:00.000Z",
        id: "activity-unknown",
        name: "Imported climbing",
        started_at: "2026-07-09T19:00:00.000Z",
        canonical_type: "climbing",
      },
    ]);
    const log = climbingSessionDetail();
    log.sourceName = null;
    log.attempts = [climbingAttemptFixture(log.id)];
    toolTestMocks.climbingActivityLogEntriesByActivityIds.mockResolvedValue(
      new Map([["activity-unknown", [{ toDetail: () => log }]]]),
    );
    toolTestMocks.attachedRockClimbingObservations.mockResolvedValue([
      attachedRockClimbingObservationFixture({
        activityId: "activity-unknown",
        recordedAttempts: 1,
        sends: 0,
        observedOutcomes: 0,
        unknownOutcomes: 1,
      }),
    ]);
    const response = await request(createTestApp(), {
      authorization: "Bearer good-token",
      body: createToolCallRequest("get_climbing_sessions", {
        end_date: "2026-07-09",
        start_date: "2026-07-09",
      }),
    });
    expect(parseToolCallText(response.text)).toMatchObject({
      aggregates: {
        coverage: {
          rock_log_entries: 1,
          observed_free_send_outcomes: 0,
          unknown_free_send_outcomes: 1,
        },
        grade_distribution: [{ recorded_attempts: 1, sends: 0 }],
        send_rate: null,
        volume: { recorded_attempts: 1, rock_log_entries: 1, sends: 0 },
      },
      sessions: [
        {
          climbing_log_entries: [
            {
              recordedClimbAttemptCount: 1,
              recordedClimbOutcome: null,
              sourceName: null,
              attempts: [{ outcome: null }],
            },
          ],
        },
      ],
    });
  });

  it("preserves independent route methods and unconvertible published text", async () => {
    authorizeMcpToken();
    toolTestMocks.activityListRange.mockResolvedValue([
      {
        avg_hr: null,
        ended_at: null,
        id: "activity-2",
        name: null,
        started_at: "2026-07-11T19:00:00.000Z",
        canonical_type: "climbing",
      },
    ]);
    const definitions = [
      { grade: "5.10", ropeMethod: "lead", outcome: "completed", free: true, count: 1 },
      { grade: "5.11", ropeMethod: "top_rope", outcome: "failed", free: false, count: 2 },
      { grade: "5.12", ropeMethod: null, outcome: "completed", free: true, count: 1 },
      { grade: "not-a-grade", ropeMethod: "lead", outcome: "completed", free: true, count: 1 },
      { grade: "5.10", ropeMethod: "lead", outcome: "failed", free: false, count: 1 },
    ] as const;
    const logs = definitions.map((definition, index) => {
      const log = climbingSessionDetail();
      if (!log.climb) throw new Error("Expected catalogue fixture");
      log.id = `20000000-0000-4000-8000-${String(index + 11).padStart(12, "0")}`;
      log.climb.publishedGrades = [{ value: definition.grade, system: index === 3 ? null : "yds" }];
      log.displayGrade = definition.grade;
      log.recordedClimbAttemptCount = definition.count;
      log.recordedClimbOutcome = definition.outcome;
      log.climb.areaPath = [];
      log.attempts = Array.from({ length: definition.count }, () =>
        climbingAttemptFixture(log.id, {
          ropeMethod: definition.ropeMethod,
          outcome: definition.outcome,
          usedAid: false,
          fellOrHung: !definition.free,
          rockResultLabels: definition.free ? ["sent"] : [],
        }),
      );
      return log;
    });
    toolTestMocks.climbingActivityLogEntriesByActivityIds.mockResolvedValue(
      new Map([["activity-2", logs.map((log) => ({ toDetail: () => log }))]]),
    );
    toolTestMocks.attachedRockClimbingObservations.mockResolvedValue(
      definitions.map((definition, index) =>
        attachedRockClimbingObservationFixture({
          activityId: "activity-2",
          date: "2026-07-11",
          climbKind: "route",
          displayGrade:
            index === 3
              ? null
              : {
                  grade: definition.grade,
                  gradeSystem: "yds",
                  gradeSortValue: index === 2 ? 85 : index === 1 ? 75 : 65,
                },
          recordedAttempts: definition.count,
          sends: definition.free ? 1 : 0,
          observedOutcomes: definition.count,
          unknownOutcomes: 0,
        }),
      ),
    );
    const response = await request(createTestApp(), {
      authorization: "Bearer good-token",
      body: createToolCallRequest("get_climbing_sessions", {
        end_date: "2026-07-11",
        start_date: "2026-07-11",
      }),
    });
    expect(parseToolCallText(response.text)).toMatchObject({
      aggregates: {
        coverage: {
          rock_log_entries: 5,
          observed_free_send_outcomes: 6,
          unknown_free_send_outcomes: 0,
        },
        grade_distribution: [
          { recorded_attempts: 2, climb_kind: "route", grade: "5.10", sends: 1 },
          { recorded_attempts: 2, climb_kind: "route", grade: "5.11", sends: 0 },
          { recorded_attempts: 1, climb_kind: "route", grade: "5.12", sends: 1 },
        ],
        max_grade_by_kind: { boulder: null, route: "5.12" },
        send_rate: 0.5,
        volume: { recorded_attempts: 6, rock_log_entries: 5, sends: 3 },
      },
      sessions: [
        {
          activity_id: "activity-2",
          duration_minutes: null,
          location: null,
          climbing_log_entries: [
            { attempts: [{ ropeMethod: "lead" }] },
            { attempts: [{ ropeMethod: "top_rope" }, { ropeMethod: "top_rope" }] },
            { attempts: [{ ropeMethod: null }] },
            { climb: { publishedGrades: [{ value: "not-a-grade", system: null }] } },
            { attempts: [{ outcome: "failed" }] },
          ],
        },
      ],
    });
  });

  it("returns strength sessions with volume-load by muscle group", async () => {
    authorizeMcpToken();
    toolTestMocks.activityListRange.mockResolvedValue([
      {
        avg_hr: 110,
        ended_at: "2026-07-09T20:00:00.000Z",
        id: "strength-1",
        name: "Upper Body",
        started_at: "2026-07-09T19:00:00.000Z",
      },
    ]);
    toolTestMocks.strengthExercises.mockResolvedValue([
      {
        toDetail: () => ({
          equipment: null,
          activityId: "10000000-0000-4000-8000-000000000001",
          exerciseIndex: 0,
          exerciseName: "Pull-up",
          exerciseType: "strength",
          muscleGroups: ["back"],
          sets: [
            {
              durationSeconds: null,
              notes: null,
              reps: 5,
              rpe: null,
              setIndex: 0,
              setType: null,
              weightKg: 20,
            },
          ],
        }),
      },
    ]);

    const response = await request(createTestApp(), {
      authorization: "Bearer good-token",
      body: createToolCallRequest("get_strength_sessions", {
        end_date: "2026-07-10",
        start_date: "2026-07-01",
      }),
    });

    expect(parseToolCallText(response.text)).toEqual({
      aggregates: {
        by_muscle_group: [{ muscle_group: "back", volume_load_kg: 100 }],
        volume_load_kg: 100,
      },
      sessions: [
        expect.objectContaining({
          activity_id: "strength-1",
          avg_hr: 110,
          duration_minutes: 60,
          volume_load_kg: 100,
        }),
      ],
    });
  });

  it("searches activities and applies the query filter", async () => {
    authorizeMcpToken();
    const fixture = { items: [makeActivitySearchItem()], totalCount: 1 };
    toolTestMocks.activitySearch.mockImplementationOnce(async (_input, timing) => {
      timing.prepareAt = performance.now();
      return fixture;
    });

    const response = await request(createTestApp(), {
      authorization: "Bearer good-token",
      body: createToolCallRequest("search_activities", {
        from: "2026-05-10",
        limit: 5,
        query: "cycling",
        to: "2026-05-18",
      }),
    });

    expect(parseToolCallText(response.text)).toMatchObject({
      items: [{ canonical_type: "cycling", name: "Morning Ride" }],
      totalCount: 1,
    });
    expect(toolTestMocks.activityRepository).toHaveBeenCalledWith(
      expect.anything(),
      "user-id",
      "UTC",
      { kind: "full", paid: true, reason: "paid_grant" },
      undefined,
    );
    expect(toolTestMocks.activitySearch).toHaveBeenCalledWith(
      {
        endDate: "2026-05-18",
        limit: 5,
        query: "cycling",
        startDate: "2026-05-10",
      },
      expect.objectContaining({ repositoryAt: expect.any(Number) }),
    );
    expect(routeLoggerMocks.info).toHaveBeenCalledWith(
      "mcp.request",
      expect.objectContaining({
        search_access_ms: expect.any(Number),
        search_repository_ms: expect.any(Number),
        search_prepare_ms: expect.any(Number),
      }),
    );
    expect(JSON.stringify(routeLoggerMocks.info.mock.calls)).not.toMatch(
      /cycling|Morning Ride|2026-05-10|2026-05-18|hasQuery/,
    );
  });

  it("returns compact canonical activity evidence and forwards its page and filters", async () => {
    authorizeMcpToken();
    const cursor = "00000000-0000-4000-8000-000000000011";
    const item = makeActivitySearchItem({ source_providers: ["apple_health", "garmin"] });
    toolTestMocks.activitySearch.mockResolvedValue({
      items: [item],
      nextCursor: item.id,
      totalCount: 26,
    });

    const response = await request(createTestApp(), {
      authorization: "Bearer good-token",
      body: createToolCallRequest("search_activities", {
        from: "2026-05-10",
        to: "2026-05-18",
        detail: "compact",
        canonical_type: "cycling",
        cursor,
        provider: "garmin",
      }),
    });

    expect(parseToolCallText(response.text)).toEqual({
      items: [
        {
          id: item.id,
          canonical_type: "cycling",
          started_at: item.started_at,
          ended_at: null,
          source_providers: ["apple_health", "garmin"],
        },
      ],
      next_cursor: item.id,
      totalCount: 26,
    });
    expect(toolTestMocks.activitySearch).toHaveBeenCalledWith(
      {
        canonicalType: "cycling",
        compact: true,
        cursor,
        provider: "garmin",
        endDate: "2026-05-18",
        limit: 10,
        startDate: "2026-05-10",
      },
      expect.objectContaining({ repositoryAt: expect.any(Number) }),
    );
  });

  it("reports search activity failures with safe tool context", async () => {
    authorizeMcpToken();
    const error = new Error("database search failed");
    toolTestMocks.activitySearch.mockRejectedValue(error);

    await request(createTestApp(), {
      authorization: "Bearer good-token",
      body: createToolCallRequest("search_activities", {
        from: "2026-05-10",
        query: "private activity text",
        to: "2026-05-18",
      }),
    });

    expect(captureException).toHaveBeenCalledTimes(1);
    expect(captureException).toHaveBeenCalledWith(error, {
      tags: { mcp_tool: "search_activities" },
    });
    expect(routeLoggerMocks.info).toHaveBeenCalledWith(
      "mcp.request",
      expect.objectContaining({
        search_access_ms: expect.any(Number),
        search_repository_ms: expect.any(Number),
      }),
    );
    expect(routeLoggerMocks.info).not.toHaveBeenCalledWith(
      "mcp.request",
      expect.objectContaining({ search_prepare_ms: expect.any(Number) }),
    );
  });

  it("omits map previews from activity search unless requested", async () => {
    authorizeMcpToken();
    toolTestMocks.activitySearch.mockResolvedValue({
      items: [
        {
          ...makeActivitySearchItem(),
          location: {
            kind: "recorded_gps",
            centroidLat: 37.8,
            centroidLng: -122.4,
            mapPreview: makeActivityMapPreview(),
          },
        },
      ],
      totalCount: 1,
    });

    const response = await request(createTestApp(), {
      authorization: "Bearer good-token",
      body: createToolCallRequest("search_activities", { to: "2026-05-18" }),
    });

    expect(parseToolCallText(response.text)).toMatchObject({
      items: [{ location: { centroidLat: 37.8, centroidLng: -122.4 }, name: "Morning Ride" }],
      totalCount: 1,
    });
  });

  it.each([{ include: undefined }, { include: ["mapPreview"] }])(
    "returns pending map status from activity search with include $include",
    async ({ include }) => {
      authorizeMcpToken();
      toolTestMocks.activitySearch.mockResolvedValue({
        items: [makeActivitySearchItem({ location: { kind: "processing" } })],
        totalCount: 1,
      });
      const response = await request(createTestApp(), {
        authorization: "Bearer good-token",
        body: createToolCallRequest("search_activities", {
          to: "2026-05-18",
          ...(include ? { include } : {}),
        }),
      });
      expect(parseToolCallText(response.text)).toMatchObject({
        items: [{ location: { kind: "processing" } }],
      });
      const structuredContent = toolCallResponseSchema.parse(parseJsonRpcEvent(response.text))
        .result.structuredContent;
      expect(
        searchActivitiesOutputSchema.parse(structuredContent).result.items[0]?.location,
      ).toEqual({ kind: "processing" });
    },
  );

  it("returns a complete map preview when activity search requests it", async () => {
    authorizeMcpToken();
    toolTestMocks.activitySearch.mockResolvedValue({
      items: [
        {
          ...makeActivitySearchItem(),
          location: {
            kind: "recorded_gps",
            centroidLat: 37.8,
            centroidLng: -122.4,
            mapPreview: makeActivityMapPreview(),
          },
        },
      ],
      totalCount: 1,
    });

    const response = await request(createTestApp(), {
      authorization: "Bearer good-token",
      body: createToolCallRequest("search_activities", {
        include: ["mapPreview"],
        to: "2026-05-18",
      }),
    });
    const structuredContent = toolCallResponseSchema.parse(parseJsonRpcEvent(response.text)).result
      .structuredContent;

    expect(searchActivitiesOutputSchema.parse(structuredContent)).toMatchObject({
      result: {
        items: [
          {
            location: {
              centroidLat: 37.8,
              centroidLng: -122.4,
              mapPreview: {
                height: 576,
                routePath: [
                  { x: 120.5, y: 300.25 },
                  { x: 640.75, y: 180.5 },
                ],
                center: [-122.34375, 37.74900069],
                zoom: 12,
                width: 1024,
              },
            },
          },
        ],
        totalCount: 1,
      },
    });
  });

  it("returns weekly health metric aggregates for an exact date range", async () => {
    authorizeMcpToken();
    toolTestMocks.dailyMetricsListRange.mockResolvedValue([
      { date: "2026-05-17", hrv: 40, resting_hr: 57, steps: 6_000 },
      { date: "2026-05-18", hrv: 50, resting_hr: 55, steps: 8_000 },
      { date: "2026-05-19", hrv: 60, resting_hr: 53, steps: 10_000 },
    ]);

    const response = await request(createTestApp(makeMockSensorStore()), {
      authorization: "Bearer good-token",
      body: createToolCallRequest("get_health_trends", {
        end_date: "2026-05-19",
        granularity: "weekly",
        metrics: ["hrv", "resting_hr", "steps"],
        start_date: "2026-05-18",
      }),
    });

    expect(parseToolCallText(response.text)).toMatchObject({
      range: {
        start_date: "2026-05-18",
        end_date: "2026-05-19",
        granularity: "weekly",
        timezone: "UTC",
      },
      requested_metrics: ["hrv", "resting_hr", "steps"],
      diagnostics: {
        metrics_with_no_data: [],
        range_clamped: false,
        earliest_available: null,
      },
      series: [
        expect.objectContaining({
          metric: "hrv",
          points: [
            expect.objectContaining({ key: "2026-W20", value: 40 }),
            expect.objectContaining({ key: "2026-W21", value: 55 }),
          ],
          summary: { average: 47.5, min: 40, max: 55 },
          coverage: expect.objectContaining({ observed_days: 2 }),
        }),
        expect.objectContaining({ metric: "resting_hr" }),
        expect.objectContaining({ metric: "steps" }),
      ],
    });
    expect(toolTestMocks.dailyMetricsListRange).toHaveBeenCalledWith(
      "2026-05-18",
      "2026-05-19",
      expect.anything(),
    );
  });

  it("returns default daily health trends with diagnostics for unavailable metrics", async () => {
    authorizeMcpToken();
    const sensorStore = makeMockSensorStore();
    toolTestMocks.dailyMetricsListRange.mockResolvedValue([
      { date: "2026-05-18", hrv: 50, steps: null },
      { date: "2026-05-19", hrv: null, steps: 10_000 },
    ]);

    const response = await request(createTestApp(sensorStore), {
      authorization: "Bearer good-token",
      body: createToolCallRequest("get_health_trends", {
        end_date: "2026-05-19",
        start_date: "2026-05-18",
        timezone: "America/Los_Angeles",
      }),
    });

    expect(parseToolCallText(response.text)).toMatchObject({
      range: {
        start_date: "2026-05-18",
        end_date: "2026-05-19",
        granularity: "daily",
        timezone: "America/Los_Angeles",
      },
      diagnostics: {
        metrics_with_no_data: [
          "resting_hr",
          "spo2",
          "respiratory_rate",
          "sleep_efficiency",
          "skin_temp",
          "distance_km",
          "exercise_minutes",
          "flights_climbed",
        ],
        range_clamped: false,
        earliest_available: "2026-05-18",
      },
      series: expect.arrayContaining([
        expect.objectContaining({
          metric: "hrv",
          points: [
            expect.objectContaining({ key: "2026-05-18", value: 50 }),
            expect.objectContaining({ key: "2026-05-19", value: null }),
          ],
          coverage: expect.objectContaining({ observed_days: 1 }),
        }),
        expect.objectContaining({
          metric: "resting_hr",
          points: [],
          note: "no_data_in_range",
        }),
        expect.objectContaining({
          metric: "steps",
          points: [
            expect.objectContaining({ key: "2026-05-18", value: null }),
            expect.objectContaining({ key: "2026-05-19", value: 10_000 }),
          ],
        }),
      ]),
    });
    expect(vi.mocked(sensorStore.query).mock.calls[0]?.[2]).toMatchObject({
      rhrEndDate: "2026-05-19",
      rhrWindowStart: "2026-05-17",
      timezone: "America/Los_Angeles",
    });
  });

  it("returns first and last observed dates for every health metric", async () => {
    authorizeMcpToken();
    toolTestMocks.dataCoverageList.mockResolvedValue([
      {
        metric: "resting_hr",
        first_observed: "2026-03-09",
        last_observed: "2026-09-01",
        total_days_observed: 170,
        source_providers: ["apple_health"],
      },
    ]);

    const response = await request(createTestApp(makeMockSensorStore()), {
      authorization: "Bearer good-token",
      body: createToolCallRequest("get_data_coverage", {}),
    });

    expect(parseToolCallText(response.text)).toEqual([
      {
        metric: "resting_hr",
        first_observed: "2026-03-09",
        last_observed: "2026-09-01",
        total_days_observed: 170,
        source_providers: ["apple_health"],
      },
    ]);
  });

  it("returns acute and chronic training load with window coverage", async () => {
    authorizeMcpToken();
    toolTestMocks.trainingLoadListRange.mockResolvedValue([
      {
        date: "2026-09-01",
        daily_load: 75,
        acute_load_7d: 420,
        chronic_load_28d: 350,
        workload_ratio: 1.2,
        coverage: { acute_window_days: 7, chronic_window_days: 28 },
      },
    ]);

    const response = await request(createTestApp(makeMockSensorStore()), {
      authorization: "Bearer good-token",
      body: createToolCallRequest("get_training_load", {
        start_date: "2026-08-01",
        end_date: "2026-09-01",
      }),
    });

    expect(parseToolCallText(response.text)).toEqual({
      range: {
        start_date: "2026-08-01",
        end_date: "2026-09-01",
        timezone: "UTC",
      },
      rows: [
        {
          date: "2026-09-01",
          daily_load: 75,
          acute_load_7d: 420,
          chronic_load_28d: 350,
          workload_ratio: 1.2,
          coverage: { acute_window_days: 7, chronic_window_days: 28 },
        },
      ],
    });
    expect(toolTestMocks.trainingLoadListRange).toHaveBeenCalledWith("2026-08-01", "2026-09-01");
  });

  it.each([
    {
      tier: "paid",
      window: { kind: "full", paid: true, reason: "paid_grant" },
      start: "2026-08-01",
      end: "2026-09-01",
    },
    {
      tier: "free",
      window: {
        kind: "limited",
        paid: false,
        reason: "free_recent_week",
        startDate: "2026-08-24",
        endDateExclusive: "2026-08-31",
      },
      start: "2026-08-24",
      end: "2026-08-30",
    },
  ])(
    "returns exact-range cycling performance for a $tier account",
    async ({ window, start, end }) => {
      authorizeMcpToken();
      accessWindowMocks.getAccessWindowForUser.mockResolvedValue(window);
      toolTestMocks.cyclingPerformanceListRange.mockResolvedValue({
        activities: [],
        rolling_90_day_best: { "5s": null, "1m": null, "5m": null, "20m": null },
        summary: {
          power_coverage: { activities_with_power: 0, activities_total: 0, pct: 0 },
          power_availability_by_modality: {
            indoor: {
              first_observed: "2026-08-01",
              last_observed: "2026-09-01",
              activities_with_power: 3,
              activities_total: 4,
              pct: 75,
              source_providers: ["peloton"],
            },
            outdoor: {
              first_observed: null,
              last_observed: null,
              activities_with_power: 0,
              activities_total: 2,
              pct: 0,
              source_providers: [],
            },
            unknown: {
              first_observed: null,
              last_observed: null,
              activities_with_power: 0,
              activities_total: 0,
              pct: 0,
              source_providers: [],
            },
          },
          elevation_gain: {
            total_elevation_gain_m: null,
            avg_elevation_gain_m: null,
            coverage: { activities_with_elevation: 0, activities_total: 0, pct: 0 },
          },
        },
      });

      const response = await request(createTestApp(makeMockSensorStore()), {
        authorization: "Bearer good-token",
        body: createToolCallRequest("get_cycling_performance", {
          start_date: "2026-08-01",
          end_date: "2026-09-01",
        }),
      });

      expect(parseToolCallText(response.text)).toEqual({
        range: { start_date: start, end_date: end, timezone: "UTC" },
        activities: [],
        rolling_90_day_best: { "5s": null, "1m": null, "5m": null, "20m": null },
        summary: {
          power_coverage: { activities_with_power: 0, activities_total: 0, pct: 0 },
          power_availability_by_modality: {
            indoor: {
              first_observed: "2026-08-01",
              last_observed: "2026-09-01",
              activities_with_power: 3,
              activities_total: 4,
              pct: 75,
              source_providers: ["peloton"],
            },
            outdoor: {
              first_observed: null,
              last_observed: null,
              activities_with_power: 0,
              activities_total: 2,
              pct: 0,
              source_providers: [],
            },
            unknown: {
              first_observed: null,
              last_observed: null,
              activities_with_power: 0,
              activities_total: 0,
              pct: 0,
              source_providers: [],
            },
          },
          elevation_gain: {
            total_elevation_gain_m: null,
            avg_elevation_gain_m: null,
            coverage: { activities_with_elevation: 0, activities_total: 0, pct: 0 },
          },
        },
      });
      expect(toolTestMocks.cyclingPerformanceListRange).toHaveBeenCalledWith(start, end);
      expect(CyclingPerformanceRepository).toHaveBeenCalledWith(
        expect.anything(),
        expect.anything(),
        "user-id",
        "UTC",
        window,
      );
    },
  );

  it("clamps the race forecast query to the free history dates", async () => {
    authorizeMcpToken(["activity:read"]);
    accessWindowMocks.getAccessWindowForUser.mockResolvedValue({
      kind: "limited",
      paid: false,
      reason: "free_recent_week",
      startDate: "2024-08-24",
      endDateExclusive: "2024-08-31",
    });

    const response = await request(createTestApp(), {
      authorization: "Bearer good-token",
      timezone: "UTC",
      body: createToolCallRequest("get_running_race_forecast", {
        start_date: "2024-08-01",
        end_date: "2024-09-01",
        target: "10k",
      }),
    });

    expect(parseToolCallText(response.text)).toMatchObject({
      status: "unavailable",
      reason: "no_eligible_race_result",
    });
    const context = vi.mocked(createDofekMcpServer).mock.calls[0]?.[0];
    const query = context && vi.mocked(context.db.execute).mock.calls[0]?.[0];
    if (!query) throw new Error("Expected the race forecast to query its source");
    expect(new PgDialect().sqlToQuery(query).params).toEqual(
      expect.arrayContaining(["2024-08-24", "2024-08-30"]),
    );
  });

  it("returns a compact provenance-rich cycling power curve through MCP transport", async () => {
    authorizeMcpToken(["activity:read"]);
    const activityId = "00000000-0000-4000-8000-000000000010";
    toolTestMocks.cyclingPowerCurveListRange.mockResolvedValue({
      start_date: "2026-03-01",
      end_date: "2026-08-28",
      durations_seconds: [300, 1200],
      bests: [
        {
          duration_seconds: 300,
          watts: 350,
          watts_per_kg: null,
          watts_per_kg_reason: "No directly measured body weight within 30 days of the effort",
          weight: {
            value_kg: null,
            reason: "No directly measured body weight within 30 days of the effort",
          },
          activity_id: activityId,
          date: "2026-08-01",
          started_at: "2026-08-01T15:00:00.000Z",
          start_offset_seconds: 30,
          canonical_type: "cycling",
          power_kind: "direct",
          source_providers: ["wahoo"],
          source_devices: ["elemnt-bolt"],
          member_activity_ids: [activityId],
          quality: {
            status: "high",
            reasons: [],
            observed_samples: 301,
            coverage_pct: 100,
            continuity_tolerance_seconds: 5,
            median_sample_interval_seconds: 1,
            largest_gap_seconds: 1,
          },
        },
      ],
      activity_curve: [],
      next_cursor: null,
    });

    const response = await request(createTestApp(makeMockSensorStore()), {
      authorization: "Bearer good-token",
      body: createToolCallRequest("get_cycling_power_curve", {
        start_date: "2026-03-01",
        end_date: "2026-08-28",
        durations_seconds: [1200, 300],
      }),
    });
    const parsedResponse = toolCallResponseSchema.parse(parseJsonRpcEvent(response.text));
    const structured = cyclingPowerCurveOutputSchema.parse(parsedResponse.result.structuredContent);

    expect(structured.result.bests[0]).toMatchObject({
      activity_id: activityId,
      source_providers: ["wahoo"],
      member_activity_ids: [activityId],
      duration_seconds: 300,
    });
    expect(parsedResponse.result.content[0]?.text.length).toBeLessThan(5_000);
    expect(toolTestMocks.cyclingPowerCurveListRange).toHaveBeenCalledWith({
      startDate: "2026-03-01",
      endDate: "2026-08-28",
      durationsSeconds: [300, 1200],
      modalities: [],
      providers: [],
      includeActivityCurve: false,
      cursor: null,
      limit: 100,
    });
  });

  it("returns the compact power profile within the user's access window", async () => {
    authorizeMcpToken(["activity:read", "health:read"]);
    accessWindowMocks.getAccessWindowForUser.mockResolvedValue({
      kind: "limited",
      paid: false,
      reason: "free_recent_week",
      startDate: "2026-10-25",
      endDateExclusive: "2026-11-01",
    });
    const sensorStore = makeMockSensorStore();
    const response = await request(createTestApp(sensorStore), {
      authorization: "Bearer good-token",
      body: createToolCallRequest("get_cycling_power_profile", {
        start_date: "2026-10-01",
        end_date: "2026-10-31",
      }),
    });
    const parsed = toolCallResponseSchema.parse(parseJsonRpcEvent(response.text));
    expect(parsed.result.structuredContent).toMatchObject({
      result: {
        range: { start_date: "2026-10-01", end_date: "2026-10-31" },
        maximal_test_status: "unverified",
        efforts: [
          { duration_seconds: 5, effort: null },
          { duration_seconds: 60, effort: null },
          { duration_seconds: 300, effort: null },
        ],
        threshold: { watts: null, method: "configured" },
      },
    });
    expect(accessWindowMocks.getAccessWindowForUser).toHaveBeenCalledWith(
      expect.anything(),
      "user-id",
      expect.any(String),
    );
    expect(vi.mocked(sensorStore.query).mock.calls[0]?.[2]).toMatchObject({
      accessStartDate: "2026-10-25",
      accessEndDateExclusive: "2026-11-01",
    });
  });

  it.each([
    ["get_daily_health_summary", "health:read", { date: "2026-10-30" }],
    [
      "get_nutrition_summary",
      "nutrition:read",
      { start_date: "2026-10-30", end_date: "2026-10-31" },
    ],
  ] as const)("uses the requested timezone for %s history access", async (tool, scope, input) => {
    authorizeMcpToken([scope]);
    accessWindowMocks.getAccessWindowForUser.mockResolvedValue({
      kind: "limited",
      paid: false,
      reason: "free_recent_week",
      startDate: "2026-10-25",
      endDateExclusive: "2026-11-01",
    });

    const response = await request(createTestApp(makeMockSensorStore()), {
      authorization: "Bearer good-token",
      timezone: "UTC",
      body: createToolCallRequest(tool, { ...input, timezone: "Pacific/Auckland" }),
    });

    expect(response.status).toBe(200);
    expect(accessWindowMocks.getAccessWindowForUser).toHaveBeenCalledWith(
      expect.anything(),
      "user-id",
      "Pacific/Auckland",
    );
  });

  it("does not read the power profile without health:read for its body-weight evidence", async () => {
    authorizeMcpToken(["activity:read"]);
    const sensorStore = makeMockSensorStore();
    const response = await request(createTestApp(sensorStore), {
      authorization: "Bearer good-token",
      body: createToolCallRequest("get_cycling_power_profile", {
        start_date: "2026-10-01",
        end_date: "2026-10-31",
      }),
    });
    expect(response.text).not.toContain("maximal_test_status");
    expect(sensorStore.query).not.toHaveBeenCalled();
  });

  it("distinguishes an out-of-range metric from a metric with no recorded history", async () => {
    authorizeMcpToken();
    toolTestMocks.dailyMetricsListRange.mockResolvedValue([]);
    toolTestMocks.dataCoverageList.mockResolvedValue([
      {
        metric: "resting_hr",
        first_observed: "2026-03-09",
        last_observed: "2026-09-01",
        total_days_observed: 170,
        source_providers: ["apple_health"],
      },
    ]);

    const response = await request(createTestApp(makeMockSensorStore()), {
      authorization: "Bearer good-token",
      body: createToolCallRequest("get_health_trends", {
        start_date: "2023-06-01",
        end_date: "2023-08-01",
        metrics: ["resting_hr"],
      }),
    });

    expect(parseToolCallText(response.text)).toMatchObject({
      requested_metrics: ["resting_hr"],
      series: [
        {
          metric: "resting_hr",
          label: "Resting heart rate",
          unit: "bpm",
          points: [],
          note: "no_data_in_range",
          summary: { average: null, min: null, max: null },
          coverage: {
            observed_days: 0,
            missing_days_truncated_count: 32,
          },
        },
      ],
      diagnostics: {
        metrics_with_no_data: ["resting_hr"],
        range_clamped: true,
        earliest_available: "2026-03-09",
      },
    });
  });

  it("returns a structured analytics snapshot for the interactive explorer", async () => {
    authorizeMcpToken();
    toolTestMocks.dailyMetricsListRange.mockResolvedValue([
      { date: "2026-05-18", hrv: 50 },
      { date: "2026-05-19", hrv: 55 },
    ]);

    const response = await request(createTestApp(makeMockSensorStore()), {
      authorization: "Bearer good-token",
      "x-timezone": "America/Los_Angeles",
      body: createToolCallRequest("render_health_explorer", {
        end_date: "2026-05-19",
        metrics: ["hrv"],
        start_date: "2026-05-18",
        timezone: "Asia/Tokyo",
      }),
    });

    const parsedResponse = z
      .object({
        result: z
          .object({
            structuredContent: z
              .object({
                coverage: z.object({
                  requested_days: z.number(),
                  by_metric: z.record(
                    z.string(),
                    z.object({
                      observed_days: z.number(),
                      missing_days: z.array(z.string()),
                      missing_days_truncated_count: z.number(),
                    }),
                  ),
                }),
                series: z.array(z.object({ metric: z.literal("hrv") }).passthrough()),
              })
              .passthrough(),
          })
          .passthrough(),
      })
      .parse(parseJsonRpcEvent(response.text));

    expect(parsedResponse.result).toMatchObject({
      content: [
        {
          type: "text",
          text: "Dofek Analytics Explorer coverage: hrv 2 of 2 days.",
        },
      ],
      _meta: { ui: { resourceUri: "ui://dofek/health-explorer.html" } },
    });
    expect(healthExplorerSnapshotSchema.parse(parsedResponse.result.structuredContent)).toEqual({
      coverage: {
        requested_days: 2,
        by_metric: {
          hrv: { observed_days: 2, missing_days: [], missing_days_truncated_count: 0 },
        },
      },
      range: {
        end_date: "2026-05-19",
        granularity: "daily",
        start_date: "2026-05-18",
        timezone: "Asia/Tokyo",
      },
      series: [
        {
          label: "Heart rate variability",
          metric: "hrv",
          note: null,
          points: [
            { key: "2026-05-18", value: 50 },
            { key: "2026-05-19", value: 55 },
          ],
          unit: "ms",
        },
      ],
      summary: [{ average: 52.5, max: 55, metric: "hrv", min: 50 }],
    });
  });

  it("returns server-computed baseline context for recovery health trends", async () => {
    authorizeMcpToken();
    const recoveryRow = {
      date: "2026-05-19",
      hrv: 72,
      resting_hr: 48,
      respiratory_rate: 14,
      efficiency_pct: 90,
      hrv_mean_30d: 60,
      hrv_sd_30d: 6,
      hrv_z_score: 2,
      hrv_baseline_sample_count: 24,
      hrv_baseline_coverage: 0.8,
      hrv_mean_7d: 66,
      hrv_mean_previous_28d: 61,
      rhr_mean_30d: 52,
      rhr_sd_30d: 2,
      resting_hr_z_score: -2,
      rhr_baseline_sample_count: 30,
      rhr_baseline_coverage: 1,
      rhr_mean_7d: 49,
      rhr_mean_previous_28d: 53,
      rr_mean_30d: 15,
      rr_sd_30d: 0.5,
      respiratory_rate_z_score: -2,
      rr_baseline_sample_count: 15,
      rr_baseline_coverage: 0.5,
      rr_mean_7d: 14.5,
      rr_mean_previous_28d: 15.2,
      efficiency_mean_30d: 85,
      efficiency_sd_30d: 2.5,
      efficiency_z_score: 2,
      efficiency_baseline_sample_count: 28,
      efficiency_baseline_coverage: 28 / 30,
      efficiency_mean_7d: 88,
      efficiency_mean_previous_28d: 84,
    };
    const sensorStore = makeMockSensorStore([[], [recoveryRow]]);
    toolTestMocks.dailyMetricsListRange.mockResolvedValue([
      { date: "2026-05-19", hrv: 72, resting_hr: 48 },
    ]);

    const response = await request(createTestApp(sensorStore), {
      authorization: "Bearer good-token",
      body: createToolCallRequest("get_health_trends", {
        end_date: "2026-05-19",
        metrics: ["hrv", "resting_hr", "sleep_efficiency"],
        start_date: "2026-05-19",
      }),
    });

    const structuredContent = toolCallResponseSchema.parse(parseJsonRpcEvent(response.text)).result
      .structuredContent;
    expect(healthTrendsOutputSchema.parse(structuredContent)).toMatchObject({
      result: {
        series: expect.arrayContaining([
          expect.objectContaining({
            metric: "hrv",
            points: [
              {
                baseline_relative: {
                  baseline: {
                    coverage: 0.8,
                    mean: 60,
                    sampleCount: 24,
                    standardDeviation: 6,
                    windowDays: 30,
                    zScore: 2,
                  },
                  comparison: {
                    baselineDays: 28,
                    baselineMean: 61,
                    delta: 5,
                    direction: "increasing",
                    recentDays: 7,
                    recentMean: 66,
                  },
                  label: "Heart Rate Variability (HRV)",
                  metric: "hrv",
                  value: 72,
                },
                key: "2026-05-19",
                value: 72,
              },
            ],
          }),
        ]),
      },
    });

    expect(parseToolCallText(response.text)).toMatchObject({
      series: [
        expect.objectContaining({
          metric: "hrv",
          points: [
            expect.objectContaining({
              key: "2026-05-19",
              value: 72,
              baseline_relative: expect.objectContaining({
                baseline: {
                  coverage: 0.8,
                  mean: 60,
                  sampleCount: 24,
                  standardDeviation: 6,
                  windowDays: 30,
                  zScore: 2,
                },
                comparison: expect.objectContaining({
                  delta: 5,
                  direction: "increasing",
                }),
              }),
            }),
          ],
        }),
        expect.objectContaining({
          metric: "resting_hr",
          points: [
            expect.objectContaining({
              baseline_relative: expect.objectContaining({
                baseline: expect.objectContaining({ mean: 52, zScore: -2 }),
              }),
            }),
          ],
        }),
        expect.objectContaining({
          metric: "sleep_efficiency",
          points: [
            expect.objectContaining({
              baseline_relative: expect.objectContaining({
                baseline: expect.objectContaining({ mean: 85, zScore: 2 }),
              }),
            }),
          ],
        }),
      ],
    });
  });

  it("rejects reversed longitudinal date ranges", async () => {
    authorizeMcpToken();

    const response = await request(createTestApp(), {
      authorization: "Bearer good-token",
      body: createToolCallRequest("get_health_trends", {
        end_date: "2026-05-18",
        start_date: "2026-05-19",
      }),
    });

    const parsedResponse = toolCallResponseSchema.parse(parseJsonRpcEvent(response.text));
    expect(parsedResponse.result.isError).toBe(true);
    expect(parsedResponse.result.content[0]?.text).toBe("start_date must be on or before end_date");
  });

  it("fails health trends explicitly when the analytics store is unavailable", async () => {
    authorizeMcpToken();

    const response = await request(createTestApp(), {
      authorization: "Bearer good-token",
      body: createToolCallRequest("get_health_trends", {
        end_date: "2026-05-19",
        start_date: "2026-05-18",
      }),
    });

    const parsedResponse = toolCallResponseSchema.parse(parseJsonRpcEvent(response.text));
    expect(parsedResponse.result.isError).toBe(true);
    expect(parsedResponse.result.content[0]?.text).toBe(
      "get_health_trends requires the ClickHouse analytics store",
    );
  });

  function makeSleepSummaryRow(timing: Record<string, unknown> = {}) {
    return {
      date: "2026-05-19",
      duration_minutes: 420,
      efficiency_pct: 90,
      stages_minutes: { awake: 30, deep: 80, light: 240, rem: 100 },
      staging_available: true,
      timing: {
        started_at: "2026-05-19T06:00:00.000Z",
        ended_at: "2026-05-19T14:00:00.000Z",
        local_start_date: "2026-05-18",
        local_start_time: "23:00:00",
        local_wake_date: "2026-05-19",
        local_wake_time: "07:00:00",
        display_timezone: "America/Los_Angeles",
        timezone_source: "source",
        local_time_context: {
          timezone: "America/Los_Angeles",
          startUtcOffsetMinutes: -420,
          endUtcOffsetMinutes: -420,
          source: "provider_timezone",
        },
        selected_session_id: "sleep-fixture",
        source_session_ids: ["sleep-fixture"],
        source_providers: ["whoop"],
        source_provider: "whoop",
        source_name: null,
        is_nap: false,
        sleep_kind_recorded: true,
        elapsed_minutes: 480,
        sleep_onset: {
          timestamp: "2026-05-19T06:20:00.000Z",
          method: "first_asleep_stage",
          source_session_id: "sleep-fixture",
          source_provider: "whoop",
          duration_minutes: null,
        },
        ...timing,
      },
    };
  }

  it("returns sleep summaries with stages, shared onset evidence and local sleep times", async () => {
    authorizeMcpToken();
    toolTestMocks.dailyMetricsListRange.mockResolvedValue([
      { date: "2026-05-19", respiratory_rate_avg: 14.2 },
    ]);
    toolTestMocks.sleepListRange.mockResolvedValue([
      {
        date: "2026-05-19",
        duration_minutes: 420,
        efficiency_pct: 90,
        stages_minutes: { awake: 30, deep: 80, light: 240, rem: 100 },
        staging_available: true,
        timing: {
          started_at: "2026-05-19T06:00:00.000Z",
          ended_at: "2026-05-19T14:00:00.000Z",
          local_start_date: "2026-05-18",
          local_start_time: "23:00:00",
          local_wake_date: "2026-05-19",
          local_wake_time: "07:00:00",
          display_timezone: "America/Los_Angeles",
          timezone_source: "caller",
          local_time_context: {
            timezone: null,
            startUtcOffsetMinutes: -420,
            endUtcOffsetMinutes: -420,
            source: "provider_offset",
          },
          selected_session_id: "sleep-fixture",
          source_session_ids: ["sleep-fixture"],
          source_providers: ["whoop"],
          source_provider: "whoop",
          source_name: null,
          is_nap: false,
          sleep_kind_recorded: true,
          elapsed_minutes: 480,
          sleep_onset: {
            timestamp: "2026-05-19T06:20:00.000Z",
            method: "first_asleep_stage",
            source_session_id: "sleep-fixture",
            source_provider: "whoop",
            duration_minutes: null,
          },
        },
      },
    ]);

    const response = await request(createTestApp(makeMockSensorStore()), {
      authorization: "Bearer good-token",
      body: createToolCallRequest("get_sleep_summary", {
        end_date: "2026-05-19",
        start_date: "2026-05-19",
        timezone: "America/Los_Angeles",
      }),
    });

    expect(parseToolCallText(response.text)).toMatchObject([
      {
        date: "2026-05-19",
        local_start_date: "2026-05-18",
        local_wake_date: "2026-05-19",
        timezone_source: "caller",
        started_at: "2026-05-19T06:00:00.000Z",
        recording_start_time: "11:00 PM",
        onset_time: "11:20 PM",
        sleep_onset: {
          timestamp: "2026-05-19T06:20:00.000Z",
          method: "first_asleep_stage",
          source_session_id: "sleep-fixture",
          source_provider: "whoop",
          duration_minutes: null,
        },
        respiratory_rate_avg: 14.2,
        sleep_consistency_pct: null,
        staging_available: true,
        source_provider: "whoop",
        stages: { awake_minutes: 30, light_minutes: 240, rem_minutes: 100, sws_minutes: 80 },
        sleep_efficiency_pct: 90,
        time_in_bed_minutes: 450,
        total_duration_minutes: 420,
        wake_time: "7:00 AM",
        local_time_context: {
          timezone: null,
          startUtcOffsetMinutes: -420,
          endUtcOffsetMinutes: -420,
          source: "provider_offset",
        },
      },
    ]);
  });

  it("reports a null onset but keeps the recording start in the requested timezone when evidence is missing", async () => {
    authorizeMcpToken();
    toolTestMocks.dailyMetricsListRange.mockResolvedValue([]);
    toolTestMocks.sleepListRange.mockResolvedValue([
      {
        date: "2026-05-18",
        duration_minutes: null,
        efficiency_pct: null,
        stages_minutes: { awake: null, deep: null, light: null, rem: null },
        staging_available: false,
        timing: {
          started_at: "2026-05-19T06:00:00.000Z",
          ended_at: null,
          local_start_date: "2026-05-18",
          local_start_time: "23:00:00",
          local_wake_date: null,
          local_wake_time: null,
          display_timezone: "America/Los_Angeles",
          timezone_source: "caller",
          local_time_context: {
            timezone: null,
            startUtcOffsetMinutes: null,
            endUtcOffsetMinutes: null,
            source: "unknown",
          },
          selected_session_id: "apple-fixture",
          source_session_ids: ["apple-fixture"],
          source_providers: ["apple_health"],
          source_provider: "apple_health",
          source_name: null,
          is_nap: false,
          sleep_kind_recorded: false,
          elapsed_minutes: null,
          sleep_onset: null,
        },
      },
    ]);

    const response = await request(createTestApp(makeMockSensorStore()), {
      authorization: "Bearer good-token",
      body: createToolCallRequest("get_sleep_summary", {
        end_date: "2026-05-18",
        start_date: "2026-05-18",
        timezone: "America/Los_Angeles",
      }),
    });

    expect(parseToolCallText(response.text)).toEqual([
      expect.objectContaining({
        started_at: "2026-05-19T06:00:00.000Z",
        recording_start_time: "11:00 PM",
        onset_time: null,
        sleep_onset: null,
        time_in_bed_minutes: null,
        total_duration_minutes: null,
        wake_time: null,
      }),
    ]);
  });

  it("formats onset on the named source clock when it differs from the profile clock", async () => {
    authorizeMcpToken();
    toolTestMocks.dailyMetricsListRange.mockResolvedValue([]);
    toolTestMocks.sleepListRange.mockResolvedValue([
      makeSleepSummaryRow({
        display_timezone: "Europe/Berlin",
        timezone_source: "source",
        local_start_date: "2026-05-19",
        local_start_time: "08:00:00",
        local_wake_time: "16:00:00",
        local_time_context: {
          timezone: "Europe/Berlin",
          startUtcOffsetMinutes: 120,
          endUtcOffsetMinutes: 120,
          source: "provider_timezone",
        },
      }),
    ]);

    const response = await request(createTestApp(makeMockSensorStore()), {
      authorization: "Bearer good-token",
      body: createToolCallRequest("get_sleep_summary", {
        end_date: "2026-05-19",
        start_date: "2026-05-18",
      }),
    });

    expect(parseToolCallText(response.text)).toEqual([
      expect.objectContaining({
        recording_start_time: "8:00 AM",
        onset_time: "8:20 AM",
        wake_time: "4:00 PM",
        sleep_onset: expect.objectContaining({
          timestamp: "2026-05-19T06:20:00.000Z",
          method: "first_asleep_stage",
        }),
      }),
    ]);
  });

  it("formats onset from the recorded offset when the source has no named zone", async () => {
    authorizeMcpToken();
    toolTestMocks.dailyMetricsListRange.mockResolvedValue([]);
    toolTestMocks.sleepListRange.mockResolvedValue([
      makeSleepSummaryRow({
        display_timezone: null,
        timezone_source: "source",
        local_start_date: "2026-05-19",
        local_start_time: "08:00:00",
        local_wake_time: "16:00:00",
        local_time_context: {
          timezone: null,
          startUtcOffsetMinutes: 120,
          endUtcOffsetMinutes: 120,
          source: "device_offset",
        },
      }),
    ]);

    const response = await request(createTestApp(makeMockSensorStore()), {
      authorization: "Bearer good-token",
      body: createToolCallRequest("get_sleep_summary", {
        end_date: "2026-05-19",
        start_date: "2026-05-18",
      }),
    });

    expect(parseToolCallText(response.text)).toEqual([
      expect.objectContaining({
        recording_start_time: "8:00 AM",
        onset_time: "8:20 AM",
        wake_time: "4:00 PM",
        sleep_onset: expect.objectContaining({
          timestamp: "2026-05-19T06:20:00.000Z",
        }),
      }),
    ]);
  });

  it("formats onset on an explicit timezone override rather than the recorded source zone", async () => {
    authorizeMcpToken();
    toolTestMocks.dailyMetricsListRange.mockResolvedValue([]);
    toolTestMocks.sleepListRange.mockResolvedValue([
      makeSleepSummaryRow({
        display_timezone: "Asia/Tokyo",
        timezone_source: "caller",
        local_start_date: "2026-05-19",
        local_start_time: "15:00:00",
        local_wake_date: "2026-05-19",
        local_wake_time: "23:00:00",
        local_time_context: {
          timezone: "Europe/Berlin",
          startUtcOffsetMinutes: 120,
          endUtcOffsetMinutes: 120,
          source: "provider_timezone",
        },
      }),
    ]);

    const response = await request(createTestApp(makeMockSensorStore()), {
      authorization: "Bearer good-token",
      body: createToolCallRequest("get_sleep_summary", {
        end_date: "2026-05-19",
        start_date: "2026-05-18",
        timezone: "Asia/Tokyo",
      }),
    });

    expect(parseToolCallText(response.text)).toEqual([
      expect.objectContaining({
        recording_start_time: "3:00 PM",
        onset_time: "3:20 PM",
        wake_time: "11:00 PM",
      }),
    ]);
  });

  it("publishes provenance-checked, modality-stratified power with a three-activity gate", async () => {
    authorizeMcpToken();
    const preGateRows = [
      {
        canonical_type: "cycling",
        avg_hr: 140,
        avg_power: 180,
        ended_at: "2026-05-18T11:00:00.000Z",
        max_hr: 170,
        max_power: 300,
        modality: "indoor",
        started_at: "2026-05-18T10:00:00.000Z",
      },
      {
        canonical_type: "cycling",
        avg_hr: 150,
        avg_power: 190,
        ended_at: "2026-05-19T11:00:00.000Z",
        max_hr: 175,
        max_power: 320,
        modality: "indoor",
        started_at: "2026-05-19T10:00:00.000Z",
      },
      {
        canonical_type: "cycling",
        avg_hr: 155,
        avg_power: 200,
        ended_at: "2026-05-20T11:00:00.000Z",
        max_hr: 178,
        max_power: 310,
        modality: "indoor",
        started_at: "2026-05-20T10:00:00.000Z",
      },
      {
        canonical_type: "cycling",
        avg_hr: 145,
        avg_power: 210,
        ended_at: "2026-05-21T11:00:00.000Z",
        max_hr: 176,
        max_power: 340,
        modality: "outdoor",
        started_at: "2026-05-21T10:00:00.000Z",
      },
      {
        canonical_type: "cycling",
        avg_hr: 148,
        avg_power: 220,
        ended_at: "2026-05-22T11:00:00.000Z",
        max_hr: 177,
        max_power: 350,
        modality: "outdoor",
        started_at: "2026-05-22T10:00:00.000Z",
      },
      {
        canonical_type: "cycling",
        avg_hr: 149,
        avg_power: 230,
        ended_at: "2026-05-23T11:00:00.000Z",
        max_hr: 179,
        max_power: 360,
        modality: null,
        started_at: "2026-05-23T10:00:00.000Z",
      },
      {
        canonical_type: "cycling",
        avg_hr: 147,
        avg_power: 225,
        ended_at: "2026-05-23T10:30:00.000Z",
        max_hr: 175,
        max_power: 355,
        modality: "road",
        started_at: "2026-05-23T09:30:00.000Z",
      },
      {
        canonical_type: "running",
        avg_hr: 160,
        avg_power: 250,
        ended_at: "2026-05-23T12:00:00.000Z",
        max_hr: 180,
        max_power: 380,
        modality: "outdoor",
        started_at: "2026-05-23T11:00:00.000Z",
      },
      {
        canonical_type: "other",
        avg_hr: null,
        avg_power: 260,
        elevation_gain_m: null,
        ended_at: "2026-05-23T13:00:00.000Z",
        max_hr: null,
        max_power: 390,
        modality: null,
        provider_type: "kayaking",
        started_at: "2026-05-23T12:00:00.000Z",
      },
    ];
    toolTestMocks.activityListRange.mockResolvedValue(preGateRows);

    const response = await request(createTestApp(), {
      authorization: "Bearer good-token",
      body: createToolCallRequest("get_activity_summary", {
        end_date: "2026-05-23",
        group_by: "canonical_type_and_week",
        start_date: "2026-05-18",
      }),
    });

    const responseBody = z
      .object({ summaries: z.array(z.record(z.string(), z.unknown())) })
      .parse(parseToolCallText(response.text));
    const summary = responseBody.summaries.find(
      (candidate) => candidate.canonical_type === "cycling",
    );
    expect(summary).toMatchObject({
      canonical_type: "cycling",
      power_by_modality: {
        indoor: {
          activities_total: 3,
          activities_with_power: 3,
          avg_power: 190,
          max_power_peak: 320,
          pct: 100,
        },
        outdoor: {
          activities_total: 2,
          activities_with_power: 2,
          avg_power: null,
          max_power_peak: null,
          pct: 100,
        },
        unknown: {
          activities_total: 2,
          activities_with_power: 2,
          avg_power: null,
          max_power_peak: null,
          pct: 100,
        },
      },
    });
    expect(summary).not.toHaveProperty("avg_power");
    expect(summary).not.toHaveProperty("max_power_peak");
    expect(summary).not.toHaveProperty("power_coverage");
    expect(
      responseBody.summaries.find((candidate) => candidate.canonical_type === "running"),
    ).toMatchObject({
      power_by_modality: {
        outdoor: {
          activities_total: 1,
          activities_with_power: 1,
          avg_power: null,
          max_power_peak: null,
          pct: 100,
        },
      },
    });
    const kayakingSummary = responseBody.summaries.find(
      (candidate) => candidate.canonical_type === "other",
    );
    expect(kayakingSummary).toMatchObject({
      total_elevation_gain_m: null,
      power_by_modality: {
        unknown: {
          activities_total: 1,
          activities_with_power: 1,
          avg_power: null,
          max_power_peak: null,
          pct: 100,
        },
      },
    });
  });

  it("separates activity summaries by modality and reports power and elevation coverage", async () => {
    authorizeMcpToken();
    toolTestMocks.activityListRange.mockResolvedValue([
      {
        canonical_type: "cycling",
        avg_hr: 138,
        avg_power: null,
        elevation_gain_m: 736,
        ended_at: "2026-08-30T11:00:00.000Z",
        max_hr: 170,
        max_power: null,
        modality: "outdoor",
        started_at: "2026-08-30T10:00:00.000Z",
      },
      {
        canonical_type: "cycling",
        avg_hr: 145,
        avg_power: 142,
        elevation_gain_m: 0,
        ended_at: "2026-08-31T11:00:00.000Z",
        max_hr: 175,
        max_power: 260,
        modality: "indoor",
        started_at: "2026-08-31T10:00:00.000Z",
      },
    ]);

    const response = await request(createTestApp(), {
      authorization: "Bearer good-token",
      body: createToolCallRequest("get_activity_summary", {
        end_date: "2026-08-31",
        group_by: "canonical_type_and_modality",
        start_date: "2026-08-30",
      }),
    });

    expect(parseToolCallText(response.text)).toEqual({
      unclassified_pct: 0,
      summaries: [
        expect.objectContaining({
          canonical_type: "cycling",
          modality: "indoor",
          power_by_modality: expect.objectContaining({
            indoor: {
              activities_total: 1,
              activities_with_power: 1,
              avg_power: null,
              max_power_peak: null,
              pct: 100,
            },
          }),
          total_elevation_gain_m: 0,
          avg_elevation_gain_m: 0,
        }),
        expect.objectContaining({
          canonical_type: "cycling",
          modality: "outdoor",
          power_by_modality: expect.objectContaining({
            outdoor: {
              activities_total: 1,
              activities_with_power: 0,
              avg_power: null,
              max_power_peak: null,
              pct: 0,
            },
          }),
          total_elevation_gain_m: 736,
          avg_elevation_gain_m: 736,
        }),
      ],
    });
  });

  it("separates commute cycling from training cycling by purpose", async () => {
    authorizeMcpToken();
    toolTestMocks.activityListRange.mockResolvedValue([
      {
        canonical_type: "cycling",
        avg_hr: 114,
        avg_power: null,
        elevation_gain_m: null,
        ended_at: "2026-08-30T10:22:00.000Z",
        max_hr: 130,
        max_power: null,
        modality: "outdoor",
        provider_type: "commuting",
        started_at: "2026-08-30T10:00:00.000Z",
      },
      {
        canonical_type: "cycling",
        avg_hr: 114,
        avg_power: null,
        elevation_gain_m: null,
        ended_at: "2026-08-30T09:22:00.000Z",
        max_hr: 130,
        max_power: null,
        modality: "outdoor",
        provider_type: "89",
        started_at: "2026-08-30T09:00:00.000Z",
      },
      {
        canonical_type: "cycling",
        avg_hr: 136,
        avg_power: 180,
        elevation_gain_m: 310,
        ended_at: "2026-08-31T11:02:00.000Z",
        max_hr: 168,
        max_power: 280,
        modality: "outdoor",
        provider_type: "cycling",
        started_at: "2026-08-31T10:00:00.000Z",
      },
      {
        canonical_type: "running",
        avg_hr: 150,
        avg_power: null,
        elevation_gain_m: null,
        ended_at: "2026-08-31T12:30:00.000Z",
        max_hr: 172,
        max_power: null,
        modality: "outdoor",
        provider_type: "running",
        started_at: "2026-08-31T12:00:00.000Z",
      },
    ]);

    const response = await request(createTestApp(), {
      authorization: "Bearer good-token",
      body: createToolCallRequest("get_activity_summary", {
        end_date: "2026-08-31",
        group_by: "canonical_type_and_purpose",
        start_date: "2026-08-30",
      }),
    });

    expect(parseToolCallText(response.text)).toEqual({
      unclassified_pct: 0,
      summaries: [
        expect.objectContaining({
          canonical_type: "cycling",
          purpose: "commute",
          count: 2,
          avg_duration_minutes: 22,
          avg_hr: 114,
        }),
        expect.objectContaining({
          canonical_type: "cycling",
          purpose: "training",
          count: 1,
          avg_duration_minutes: 62,
          avg_hr: 136,
        }),
        expect.objectContaining({
          canonical_type: "running",
          purpose: null,
          count: 1,
        }),
      ],
    });
  });

  it("rejects unsupported activity summary filters before looking up activities", async () => {
    authorizeMcpToken();

    const response = await request(createTestApp(), {
      authorization: "Bearer good-token",
      body: createToolCallRequest("get_activity_summary", {
        canonical_types: ["yoga", "flexibility", "mobility"],
        end_date: "2026-11-28",
        start_date: "2026-11-05",
      }),
    });

    const { result } = toolCallResponseSchema.parse(parseJsonRpcEvent(response.text));
    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toContain(
      "Input validation error: Invalid arguments for tool get_activity_summary",
    );
    expect(toolTestMocks.activityListRange).not.toHaveBeenCalled();
  });

  it("reports the percentage of activities that remain unclassified", async () => {
    authorizeMcpToken();
    toolTestMocks.activityListRange.mockResolvedValue([
      ...Array.from({ length: 9 }, (_, index) => ({
        canonical_type: "cycling",
        provider_type: "cycling",
        avg_hr: 136,
        avg_power: null,
        elevation_gain_m: null,
        ended_at: `2026-08-${String(index + 2).padStart(2, "0")}T11:00:00.000Z`,
        max_hr: 160,
        max_power: null,
        started_at: `2026-08-${String(index + 2).padStart(2, "0")}T10:00:00.000Z`,
      })),
      {
        canonical_type: "other",
        provider_type: "",
        avg_hr: 114,
        avg_power: null,
        elevation_gain_m: null,
        ended_at: "2026-08-21T11:00:00.000Z",
        max_hr: 130,
        max_power: null,
        started_at: "2026-08-21T10:00:00.000Z",
      },
    ]);

    const response = await request(createTestApp(), {
      authorization: "Bearer good-token",
      body: createToolCallRequest("get_activity_summary", {
        canonical_types: ["cycling", "other"],
        end_date: "2026-08-21",
        start_date: "2026-08-02",
      }),
    });

    expect(toolTestMocks.activityListRange).toHaveBeenCalledWith("2026-08-02", "2026-08-21", [
      "cycling",
      "other",
    ]);
    expect(parseToolCallText(response.text)).toMatchObject({
      unclassified_pct: 10,
      summaries: expect.arrayContaining([
        expect.objectContaining({ canonical_type: "cycling", count: 9 }),
        expect.objectContaining({ canonical_type: "other", count: 1 }),
      ]),
    });
  });

  it("supports activity-type and week grouping with missing measurements", async () => {
    authorizeMcpToken();
    toolTestMocks.activityListRange.mockResolvedValue([
      {
        canonical_type: "running",
        avg_hr: null,
        avg_power: null,
        ended_at: null,
        max_hr: null,
        max_power: null,
        started_at: "2026-05-18T10:00:00.000Z",
      },
    ]);

    const activityTypeResponse = await request(createTestApp(), {
      authorization: "Bearer good-token",
      body: createToolCallRequest("get_activity_summary", {
        end_date: "2026-05-18",
        start_date: "2026-05-18",
      }),
    });
    expect(parseToolCallText(activityTypeResponse.text)).toEqual({
      unclassified_pct: 0,
      summaries: [
        {
          canonical_type: "running",
          avg_duration_minutes: null,
          avg_hr: null,
          count: 1,
          max_hr_peak: null,
          power_by_modality: {
            indoor: {
              activities_total: 0,
              activities_with_power: 0,
              avg_power: null,
              max_power_peak: null,
              pct: 0,
            },
            outdoor: {
              activities_total: 0,
              activities_with_power: 0,
              avg_power: null,
              max_power_peak: null,
              pct: 0,
            },
            unknown: {
              activities_total: 1,
              activities_with_power: 0,
              avg_power: null,
              max_power_peak: null,
              pct: 0,
            },
          },
          total_elevation_gain_m: null,
          avg_elevation_gain_m: null,
          total_duration_minutes: 0,
        },
      ],
    });

    const weekResponse = await request(createTestApp(), {
      authorization: "Bearer good-token",
      body: createToolCallRequest("get_activity_summary", {
        end_date: "2026-05-18",
        group_by: "week",
        start_date: "2026-05-18",
      }),
    });
    expect(parseToolCallText(weekResponse.text)).toEqual({
      unclassified_pct: 0,
      summaries: [expect.objectContaining({ week: "2026-W21" })],
    });
  });

  it("returns daily nutrition totals using the nutrition read scope", async () => {
    authorizeMcpToken(["nutrition:read"]);
    const contributionCoverage = {
      food_entry_count: 4,
      recorded_meal_labels: ["dinner", "lunch"],
      timed_food_entry_count: 0,
      first_consumed_at: null,
      last_consumed_at: null,
      missing_nutrient_inputs: [],
    };
    toolTestMocks.foodDailyTotalsRange.mockResolvedValue([
      {
        calories: 2_450,
        carbsGrams: 280,
        date: "2026-05-18",
        fatGrams: 85,
        fiberGrams: 32,
        mealCount: 4,
        contributionCoverage,
        loggingCompleteness: "unknown_completeness",
        loggingCompletenessReason:
          "Nutrition was logged, but no source explicitly reported whether the day was complete.",
        proteinGrams: 165,
        sourceProviders: ["fatsecret"],
        resolutionStatus: "available",
        resolutionMessage: "Totals use the only available nutrition source.",
        contributingProviders: ["fatsecret"],
        excludedProviders: [],
      },
    ]);

    const response = await request(createTestApp(), {
      authorization: "Bearer good-token",
      body: createToolCallRequest("get_nutrition_summary", {
        end_date: "2026-05-18",
        start_date: "2026-05-18",
      }),
    });

    expect(parseToolCallText(response.text)).toEqual([
      {
        carbs_g: 280,
        date: "2026-05-18",
        fat_g: 85,
        fiber_g: 32,
        meal_count: 4,
        ...contributionCoverage,
        logging_completeness: "unknown_completeness",
        logging_completeness_reason:
          "Nutrition was logged, but no source explicitly reported whether the day was complete.",
        protein_g: 165,
        resolution_message: "Totals use the only available nutrition source.",
        resolution_status: "available",
        source_provider: "fatsecret",
        source_providers: ["fatsecret"],
        contributing_providers: ["fatsecret"],
        excluded_providers: [],
        total_calories: 2_450,
      },
    ]);
  });

  it("reports an explicit conflict instead of totals when a day combines sources", async () => {
    authorizeMcpToken(["nutrition:read"]);
    toolTestMocks.foodDailyTotalsRange.mockResolvedValue([
      {
        calories: null,
        carbsGrams: null,
        date: "2026-05-18",
        fatGrams: null,
        fiberGrams: null,
        mealCount: 4,
        contributionCoverage: {
          food_entry_count: 0,
          recorded_meal_labels: [],
          timed_food_entry_count: 0,
          first_consumed_at: null,
          last_consumed_at: null,
          missing_nutrient_inputs: ["total_calories", "protein_g", "carbs_g", "fat_g", "fiber_g"],
        },
        loggingCompleteness: "unknown_completeness",
        loggingCompletenessReason:
          "Nutrition was logged, but no source explicitly reported whether the day was complete.",
        proteinGrams: null,
        sourceProviders: ["cronometer", "fatsecret"],
        resolutionStatus: "source_conflict",
        resolutionMessage: "Totals are unavailable because nutrition sources overlap.",
        contributingProviders: [],
        excludedProviders: ["cronometer", "fatsecret"],
      },
    ]);

    const response = await request(createTestApp(), {
      authorization: "Bearer good-token",
      body: createToolCallRequest("get_nutrition_summary", {
        end_date: "2026-05-18",
        start_date: "2026-05-18",
        timezone: "America/Los_Angeles",
      }),
    });

    expect(parseToolCallText(response.text)).toEqual([
      expect.objectContaining({
        resolution_status: "source_conflict",
        total_calories: null,
        source_provider: null,
        source_providers: ["cronometer", "fatsecret"],
        contributing_providers: [],
        excluded_providers: ["cronometer", "fatsecret"],
      }),
    ]);
  });

  it("bounds the dense nutrition date spine", async () => {
    authorizeMcpToken(["nutrition:read"]);

    const response = await request(createTestApp(), {
      authorization: "Bearer good-token",
      body: createToolCallRequest("get_nutrition_summary", {
        end_date: "2026-01-02",
        start_date: "2025-01-01",
      }),
    });

    const parsed = toolCallResponseSchema.parse(parseJsonRpcEvent(response.text));
    expect(parsed.result.isError).toBe(true);
    expect(parsed.result.content[0]?.text).toContain("at most 366 inclusive days");
    expect(toolTestMocks.foodDailyTotalsRange).not.toHaveBeenCalled();
  });

  it("returns body metrics and computes lean mass on the server", async () => {
    authorizeMcpToken();
    toolTestMocks.bodyListReconciledRange.mockResolvedValue([
      {
        date: "2026-05-18",
        weightKg: 80,
        weightMeasurementKind: "direct",
        bodyFatPct: 20,
        bodyFatMeasurementKind: "unknown",
        leanMassKg: 64,
        leanMassMeasurementKind: "calculated_from_unknown_composition",
        bmi: 24.5,
        weightRolling: {
          average7dKg: 80,
          average28dKg: 80,
          observedDays7d: 1,
          observedDays28d: 1,
        },
        sourceProviderByMetric: {
          weightKg: "withings",
          bodyFatPct: "withings",
          bmi: "withings",
        },
        sources: [
          {
            sourceProvider: "withings",
            recordedAt: "2026-05-18T08:00:00.000Z",
            weightKg: 80,
            bodyFatPct: 20,
            bmi: 24.5,
          },
        ],
        coverage: { sourceCount: 1 },
      },
    ]);

    const response = await request(createTestApp(makeMockSensorStore()), {
      authorization: "Bearer good-token",
      body: createToolCallRequest("get_body_metrics", {
        end_date: "2026-05-18",
        start_date: "2026-05-18",
      }),
    });

    expect(parseToolCallText(response.text)).toEqual([
      {
        bmi: 24.5,
        body_fat_pct: 20,
        body_fat_measurement_kind: "unknown",
        date: "2026-05-18",
        lean_mass_kg: 64,
        lean_mass_measurement_kind: "calculated_from_unknown_composition",
        source_provider_by_metric: {
          weight_kg: "withings",
          body_fat_pct: "withings",
          bmi: "withings",
        },
        sources: [
          {
            source_provider: "withings",
            recorded_at: "2026-05-18T08:00:00.000Z",
            weight_kg: 80,
            body_fat_pct: 20,
            bmi: 24.5,
          },
        ],
        coverage: { source_count: 1 },
        weight_kg: 80,
        weight_measurement_kind: "direct",
        weight_rolling: {
          average_7d_kg: 80,
          average_28d_kg: 80,
          observed_days_7d: 1,
          observed_days_28d: 1,
        },
      },
    ]);
  });

  it("requires the body analytics store and preserves unavailable composition", async () => {
    authorizeMcpToken();
    const missingStoreResponse = await request(createTestApp(), {
      authorization: "Bearer good-token",
      body: createToolCallRequest("get_body_metrics", {
        end_date: "2026-05-18",
        start_date: "2026-05-18",
      }),
    });
    const parsedError = toolCallResponseSchema.parse(parseJsonRpcEvent(missingStoreResponse.text));
    expect(parsedError.result.isError).toBe(true);
    expect(parsedError.result.content[0]?.text).toBe(
      "get_body_metrics requires the ClickHouse analytics store",
    );

    toolTestMocks.bodyListReconciledRange.mockResolvedValue([
      {
        date: "2026-05-18",
        weightKg: 80,
        weightMeasurementKind: "direct",
        bmi: null,
        bodyFatPct: null,
        bodyFatMeasurementKind: "unavailable",
        leanMassKg: null,
        leanMassMeasurementKind: "unavailable",
        weightRolling: {
          average7dKg: 80,
          average28dKg: 80,
          observedDays7d: 1,
          observedDays28d: 1,
        },
        sourceProviderByMetric: {
          weightKg: "withings",
          bodyFatPct: null,
          bmi: null,
        },
        sources: [],
        coverage: { sourceCount: 1 },
      },
    ]);
    const response = await request(createTestApp(makeMockSensorStore()), {
      authorization: "Bearer good-token",
      body: createToolCallRequest("get_body_metrics", {
        end_date: "2026-05-18",
        start_date: "2026-05-18",
      }),
    });
    expect(parseToolCallText(response.text)).toEqual([
      expect.objectContaining({ body_fat_pct: null, lean_mass_kg: null, weight_kg: 80 }),
    ]);
  });

  it("returns unfiltered activities when no search query is provided", async () => {
    authorizeMcpToken();
    toolTestMocks.activitySearch.mockResolvedValue({
      items: [
        makeActivitySearchItem(),
        makeActivitySearchItem({
          canonical_type: "swim",
          id: "00000000-0000-4000-8000-000000000011",
          name: "Pool",
        }),
      ],
      totalCount: 2,
    });

    const response = await request(createTestApp(), {
      authorization: "Bearer good-token",
      body: createToolCallRequest("search_activities", {
        to: "2026-05-18",
      }),
    });

    expect(parseToolCallText(response.text)).toMatchObject({
      items: [
        { canonical_type: "cycling", name: "Morning Ride" },
        { canonical_type: "swim", name: "Pool" },
      ],
      totalCount: 2,
    });
  });

  it("matches activity searches against activity names", async () => {
    authorizeMcpToken();
    toolTestMocks.activitySearch.mockResolvedValue({
      items: [makeActivitySearchItem()],
      totalCount: 2,
    });

    const response = await request(createTestApp(), {
      authorization: "Bearer good-token",
      body: createToolCallRequest("search_activities", {
        query: "ride",
        to: "2026-05-18",
      }),
    });

    expect(parseToolCallText(response.text)).toMatchObject({
      items: [{ canonical_type: "cycling", name: "Morning Ride" }],
      totalCount: 2,
    });
  });

  it.each(["recorded_gps", "processing"] as const)(
    "returns an activity with its strength, climbing, and finger-loading details while map is %s",
    async (mapState) => {
      authorizeMcpToken();
      const activityId = "00000000-0000-4000-8000-000000000001";
      toolTestMocks.activityFindById.mockResolvedValue({
        absent_source_external_ids: null,
        avg_cadence: 60,
        avg_hr: 140,
        avg_power: 250,
        avg_speed: 3,
        canonical_type: "strength",
        distance_meters: 1000,
        elevation_gain_m: 100,
        elevation_loss_m: 100,
        ended_at: "2026-08-01T11:00:00.000Z",
        end_utc_offset_minutes: 0,
        id: activityId,
        local_time_source: "provider_timezone",
        location:
          mapState === "processing"
            ? { kind: "processing" }
            : {
                kind: "recorded_gps",
                centroidLat: 37.8,
                centroidLng: -122.4,
                mapPreview: makeActivityMapPreview(),
              },
        max_hr: 170,
        max_power: 500,
        max_speed: 5,
        modality: null,
        name: "Training",
        notes: null,
        perceived_exertion: null,
        provider_absent_at: null,
        primary_activity_id: null,
        primary_provider_id: null,
        primary_source_name: null,
        origin_candidate_member_ids: [],
        provider_id: "apple_health",
        raw_type: "strength",
        sample_count: 10,
        origin_evidence: [],
        source_external_ids: [],
        source_providers: ["apple_health"],
        start_utc_offset_minutes: 0,
        started_at: "2026-08-01T10:00:00.000Z",
        subsource: null,
        timezone: "UTC",
        total_distance: 1000,
      });
      toolTestMocks.strengthExercises.mockResolvedValue([
        {
          toDetail: () => ({
            equipment: null,
            activityId: "10000000-0000-4000-8000-000000000001",
            exerciseIndex: 0,
            exerciseName: "Pull-up",
            exerciseType: "strength",
            muscleGroups: ["back"],
            sets: [],
          }),
        },
      ]);
      toolTestMocks.climbingActivityLogEntries.mockResolvedValue([
        { toDetail: () => climbingSessionDetail() },
      ]);
      toolTestMocks.fingerLoadingActivity.mockResolvedValue([
        {
          activityId,
          bodyweightKg: 80,
          edgeSizeMm: 20,
          effectiveLoadKg: 95,
          exercise: "max_hang",
          externalLoadKg: 15,
          gripPosition: "half_crimp",
          holdDurationSeconds: 10,
          laterality: "both",
          notes: null,
          restIntervalSeconds: 180,
          rpe: null,
          setCount: 5,
          startedAt: "2026-08-01T10:00:00.000Z",
        },
      ]);

      const response = await request(createTestApp(), {
        authorization: "Bearer good-token",
        body: createToolCallRequest("get_activity_details", { activity_id: activityId }),
      });
      const structuredContent = toolCallResponseSchema.parse(parseJsonRpcEvent(response.text))
        .result.structuredContent;

      expect(parseToolCallText(response.text)).toMatchObject({
        activity: { canonical_type: "strength", id: activityId, name: "Training" },
        climbing_log_entries: [{ displayGrade: "5.10a", climb: { name: "Corner" } }],
        finger_loading: [{ exercise: "max_hang", effectiveLoadKg: 95 }],
        strength_exercises: [{ exerciseName: "Pull-up", muscleGroups: ["back"] }],
      });
      expect(activityDetailsOutputSchema.parse(structuredContent)).toMatchObject({
        result: {
          activity: {
            distance_meters: 1000,
            location:
              mapState === "processing"
                ? { kind: "processing" }
                : {
                    kind: "recorded_gps",
                    centroidLat: 37.8,
                    centroidLng: -122.4,
                    mapPreview: makeActivityMapPreview(),
                  },
          },
        },
      });
      expect(
        activityDetailsOutputSchema.parse(structuredContent).result.activity,
      ).not.toHaveProperty("resolved_from");
      expect(toolTestMocks.activityFindById).toHaveBeenCalledWith(activityId);
    },
  );

  it("hydrates a non-representative Strong member from the stable group", async () => {
    authorizeMcpToken();
    const requestedMemberId = "00000000-0000-4000-8000-000000000011";
    const stableGroupId = "00000000-0000-4000-8000-000000000012";
    toolTestMocks.activityFindById.mockResolvedValue({
      absent_source_external_ids: null,
      avg_cadence: null,
      avg_hr: 77,
      avg_power: null,
      avg_speed: null,
      canonical_type: "strength",
      elevation_gain_m: null,
      elevation_loss_m: null,
      ended_at: "2099-05-20T11:00:00.000Z",
      end_utc_offset_minutes: 0,
      id: stableGroupId,
      local_time_source: "provider_timezone",
      max_hr: null,
      max_power: null,
      max_speed: null,
      modality: null,
      name: "Fixture Session Gamma",
      notes: null,
      perceived_exertion: null,
      provider_absent_at: null,
      primary_activity_id: null,
      primary_provider_id: null,
      primary_source_name: null,
      origin_candidate_member_ids: [],
      provider_id: "apple_health",
      raw_type: "strength",
      resolved_from: requestedMemberId,
      sample_count: null,
      origin_evidence: [],
      source_external_ids: [
        {
          providerId: "apple_health",
          externalId: "synthetic-apple-member",
          memberActivityId: stableGroupId,
          subsource: "Strong",
        },
        {
          providerId: "strong-csv",
          externalId: "synthetic-strong-member",
          memberActivityId: requestedMemberId,
          subsource: null,
        },
        {
          providerId: "whoop",
          externalId: "synthetic-whoop-member",
          memberActivityId: "00000000-0000-4000-8000-000000000013",
          subsource: "WHOOP",
        },
      ],
      source_providers: ["apple_health", "strong-csv", "whoop"],
      start_utc_offset_minutes: 0,
      started_at: "2099-05-20T10:00:00.000Z",
      subsource: null,
      timezone: "UTC",
      total_distance: null,
    });
    toolTestMocks.strengthExercises.mockResolvedValue([
      {
        toDetail: () => ({
          activityId: requestedMemberId,
          equipment: "BARBELL",
          exerciseIndex: 0,
          exerciseName: "Fixture Movement Gamma",
          exerciseType: "STRENGTH",
          muscleGroups: ["BACK", "GLUTES", "HAMSTRINGS"],
          sets: [
            {
              durationSeconds: null,
              notes: null,
              reps: 1,
              rpe: null,
              setIndex: 0,
              setType: "working",
              weightKg: 13.579,
            },
            {
              durationSeconds: 41,
              notes: null,
              reps: 0,
              rpe: null,
              setIndex: 1,
              setType: "rest",
              weightKg: 0,
            },
            {
              durationSeconds: null,
              notes: null,
              reps: 3,
              rpe: null,
              setIndex: 2,
              setType: "working",
              weightKg: 24.68,
            },
            {
              durationSeconds: null,
              notes: null,
              reps: 5,
              rpe: null,
              setIndex: 3,
              setType: "working",
              weightKg: 35.791,
            },
            {
              durationSeconds: null,
              notes: null,
              reps: 7,
              rpe: null,
              setIndex: 4,
              setType: "working",
              weightKg: 46.802,
            },
            {
              durationSeconds: 67,
              notes: null,
              reps: 0,
              rpe: null,
              setIndex: 5,
              setType: "rest",
              weightKg: 0,
            },
            {
              durationSeconds: null,
              notes: null,
              reps: 9,
              rpe: null,
              setIndex: 6,
              setType: "working",
              weightKg: 57.913,
            },
          ],
        }),
      },
    ]);

    const response = await request(createTestApp(), {
      authorization: "Bearer good-token",
      body: createToolCallRequest("get_activity_details", { activity_id: requestedMemberId }),
    });

    const structuredContent = toolCallResponseSchema.parse(parseJsonRpcEvent(response.text)).result
      .structuredContent;
    const parsed = activityDetailsOutputSchema.parse(structuredContent).result;

    expect(parsed).toMatchObject({
      activity: {
        id: stableGroupId,
        resolved_from: requestedMemberId,
        avg_hr: 77,
        source_providers: ["apple_health", "strong-csv", "whoop"],
      },
      strength_exercises: [
        {
          activityId: requestedMemberId,
          exerciseName: "Fixture Movement Gamma",
          sets: [
            { setIndex: 0, setType: "working", reps: 1, weightKg: 13.579 },
            { setIndex: 1, setType: "rest", durationSeconds: 41 },
            { setIndex: 2, setType: "working", reps: 3, weightKg: 24.68 },
            { setIndex: 3, setType: "working", reps: 5, weightKg: 35.791 },
            { setIndex: 4, setType: "working", reps: 7, weightKg: 46.802 },
            { setIndex: 5, setType: "rest", durationSeconds: 67 },
            { setIndex: 6, setType: "working", reps: 9, weightKg: 57.913 },
          ],
        },
      ],
    });
    expect(toolTestMocks.strengthExercises).toHaveBeenCalledWith(stableGroupId);
    expect(toolTestMocks.climbingActivityLogEntries).toHaveBeenCalledWith(stableGroupId);
    expect(toolTestMocks.fingerLoadingActivity).toHaveBeenCalledWith(
      expect.objectContaining({ activityId: stableGroupId }),
    );
  });

  it("returns a capped, channel-filtered activity stream", async () => {
    authorizeMcpToken();
    const activityId = "00000000-0000-4000-8000-000000000001";
    toolTestMocks.activityGetStream.mockResolvedValue([
      {
        toDetail: () => ({
          altitude: 30,
          cadence: 90,
          heartRate: 145,
          lat: 37.8,
          lng: -122.4,
          power: 250,
          recordedAt: "2026-08-30T10:00:00.000Z",
          speed: 8.5,
        }),
      },
    ]);

    const response = await request(createTestApp(makeMockSensorStore()), {
      authorization: "Bearer good-token",
      body: createToolCallRequest("get_activity_streams", {
        activity_id: activityId,
        channels: ["heart_rate", "position", "power"],
        downsample_to: 750,
      }),
    });

    expect(parseToolCallText(response.text)).toEqual({
      channels: ["heart_rate", "position", "power"],
      points: [
        {
          heart_rate: 145,
          latitude: 37.8,
          longitude: -122.4,
          power: 250,
          recorded_at: "2026-08-30T10:00:00.000Z",
        },
      ],
    });
    expect(toolTestMocks.activityGetStream).toHaveBeenCalledWith(activityId, 750);
  });

  it("returns every stream channel with the default downsample cap", async () => {
    authorizeMcpToken();
    const activityId = "00000000-0000-4000-8000-000000000002";
    toolTestMocks.activityGetStream.mockResolvedValue([
      {
        toDetail: () => ({
          altitude: 30,
          cadence: 90,
          heartRate: 145,
          lat: 37.8,
          lng: -122.4,
          power: 250,
          recordedAt: "2026-08-30T10:00:00.000Z",
          speed: 8.5,
        }),
      },
    ]);

    const response = await request(createTestApp(makeMockSensorStore()), {
      authorization: "Bearer good-token",
      body: createToolCallRequest("get_activity_streams", { activity_id: activityId }),
    });

    expect(parseToolCallText(response.text)).toEqual({
      channels: ["power", "heart_rate", "cadence", "altitude", "speed", "position"],
      points: [
        {
          altitude: 30,
          cadence: 90,
          heart_rate: 145,
          latitude: 37.8,
          longitude: -122.4,
          power: 250,
          recorded_at: "2026-08-30T10:00:00.000Z",
          speed: 8.5,
        },
      ],
    });
    expect(toolTestMocks.activityGetStream).toHaveBeenCalledWith(activityId, 500);
  });

  it("returns synchronized provenance-rich activity time series", async () => {
    authorizeMcpToken();
    const activityId = "00000000-0000-4000-8000-000000000001";
    toolTestMocks.activityTimeseriesList.mockResolvedValue({
      activity: {
        id: activityId,
        startedAt: "2026-08-30T10:00:00.000Z",
        endedAt: "2026-08-30T11:00:00.000Z",
        sourceProviders: ["wahoo"],
        memberActivityIds: [activityId],
        localTimeContext: {
          timezone: "UTC",
          startUtcOffsetMinutes: 0,
          endUtcOffsetMinutes: 0,
          source: "provider_timezone",
        },
      },
      resolution: { requested: "5s", effectiveSeconds: 5 },
      offsetsSeconds: [0, 5, 10],
      timestamps: [
        "2026-08-30T10:00:00.000Z",
        "2026-08-30T10:00:05.000Z",
        "2026-08-30T10:00:10.000Z",
      ],
      streams: {
        power: {
          values: [0, null, 225],
          states: ["aggregated_zero", "missing", "aggregated"],
          sourceIndexes: [[0], null, [0]],
          unit: "W",
          summary: {
            min: 0,
            max: 225,
            average: 112.5,
            observedSamples: 2,
            missingPoints: 1,
            zeroPoints: 1,
            largestGapSeconds: 10,
          },
          availabilityReason: null,
        },
      },
      sources: [
        {
          provider_id: "wahoo",
          device_id: "KICKR",
          source_type: "fit",
          source_record_id: "power-stream",
          activity_id: activityId,
          member_activity_id: activityId,
          measurement_kind: "direct",
        },
      ],
      nextCursor: null,
    });

    const response = await request(createTestApp(makeMockSensorStore()), {
      authorization: "Bearer good-token",
      body: createToolCallRequest("get_activity_timeseries", {
        activity_id: activityId,
        streams: ["power"],
        resolution: "5s",
      }),
    });
    const parsedResponse = toolCallResponseSchema.parse(parseJsonRpcEvent(response.text));
    const structured = activityTimeseriesOutputSchema.parse(
      parsedResponse.result.structuredContent,
    );

    expect(structured.result.streams.power?.values).toEqual([0, null, 225]);
    expect(structured.result.streams.power?.states).toEqual([
      "aggregated_zero",
      "missing",
      "aggregated",
    ]);
    expect(toolTestMocks.activityTimeseriesList).toHaveBeenCalledWith({
      activityId,
      streams: ["power"],
      resolution: "5s",
      fill: "none",
      cursor: null,
      limit: 500,
    });
  });

  it("omits every unselected stream channel", async () => {
    authorizeMcpToken();
    const activityId = "00000000-0000-4000-8000-000000000003";
    toolTestMocks.activityGetStream.mockResolvedValue([
      {
        toDetail: () => ({
          altitude: 30,
          cadence: 90,
          heartRate: 145,
          lat: 37.8,
          lng: -122.4,
          power: 250,
          recordedAt: "2026-08-30T10:00:00.000Z",
          speed: 8.5,
        }),
      },
    ]);

    const response = await request(createTestApp(makeMockSensorStore()), {
      authorization: "Bearer good-token",
      body: createToolCallRequest("get_activity_streams", {
        activity_id: activityId,
        channels: ["cadence"],
      }),
    });

    expect(parseToolCallText(response.text)).toEqual({
      channels: ["cadence"],
      points: [{ cadence: 90, recorded_at: "2026-08-30T10:00:00.000Z" }],
    });
  });

  it.each([
    ["missing", "00000000-0000-4000-8000-000000000091"],
    ["owned by another user", "00000000-0000-4000-8000-000000000092"],
  ])("returns the same activity-stream error for an activity that is %s", async (_case, id) => {
    authorizeMcpToken();
    toolTestMocks.activityGetStream.mockRejectedValueOnce(new Error("Activity not found"));

    const response = await request(createTestApp(makeMockSensorStore()), {
      authorization: "Bearer good-token",
      body: createToolCallRequest("get_activity_streams", { activity_id: id }),
    });

    const parsedResponse = toolCallResponseSchema.parse(parseJsonRpcEvent(response.text));
    expect(parsedResponse.result.isError).toBe(true);
    expect(parsedResponse.result.content[0]?.text).toBe("Activity not found");
  });

  it("requires the analytics store for activity streams", async () => {
    authorizeMcpToken();
    const response = await request(createTestApp(), {
      authorization: "Bearer good-token",
      body: createToolCallRequest("get_activity_streams", {
        activity_id: "00000000-0000-4000-8000-000000000004",
      }),
    });

    const parsedResponse = toolCallResponseSchema.parse(parseJsonRpcEvent(response.text));
    expect(parsedResponse.result.isError).toBe(true);
    expect(parsedResponse.result.content[0]?.text).toBe(
      "get_activity_streams requires the ClickHouse analytics store",
    );
  });

  it("lists configured providers with connection and reauth state", async () => {
    authorizeMcpToken();
    toolTestMocks.getConnectedProviderIds.mockResolvedValue([
      {
        providerId: "fitbit",
        updatedAt: new Date("2026-05-20T11:00:00.000Z"),
        hasTokens: true,
      },
      {
        providerId: "strava",
        updatedAt: new Date("2026-05-20T11:00:00.000Z"),
        hasTokens: false,
      },
      {
        providerId: "wahoo",
        updatedAt: new Date("2026-05-20T11:00:00.000Z"),
        hasTokens: true,
      },
    ]);
    toolTestMocks.getLastSyncTimes.mockResolvedValue([
      { lastSynced: "2026-05-20T12:00:00.000Z", providerId: "wahoo" },
    ]);
    toolTestMocks.getScheduledSyncHealth.mockResolvedValue([
      {
        providerId: "wahoo",
        lastSuccess: "2026-05-20T11:00:00.000Z",
        lastAttempt: "2026-05-20T12:00:00.000Z",
        lastError: "Wahoo access token expired.",
        consecutiveFailures: 2,
      },
    ]);
    toolTestMocks.getLatestErrors.mockResolvedValue([
      {
        authFailureReason: null,
        errorMessage: "rate limit exceeded",
        providerId: "fitbit",
        syncedAt: new Date("2026-05-20T12:00:00.000Z"),
      },
      {
        authFailureReason: null,
        errorMessage: "token expired",
        providerId: "strava",
        syncedAt: new Date("2026-05-20T12:00:00.000Z"),
      },
      {
        authFailureReason: "access_token_expired",
        errorMessage: "Wahoo access token expired.",
        providerId: "wahoo",
        syncedAt: new Date("2026-05-20T12:00:00.000Z"),
      },
    ]);
    toolTestMocks.getAllProviders.mockReturnValue([
      {
        authSetup: () => ({ oauthConfig: {}, exchangeCode: async () => ({}) }),
        id: "fitbit",
        name: "Fitbit",
        validate: () => null,
      },
      {
        authSetup: () => ({ oauthConfig: {}, exchangeCode: async () => ({}) }),
        id: "strava",
        name: "Strava",
        validate: () => null,
      },
      {
        authSetup: () => ({ oauthConfig: {}, exchangeCode: async () => ({}) }),
        id: "wahoo",
        name: "Wahoo",
        validate: () => null,
      },
      {
        id: "missing",
        name: "Missing",
        validate: () => "missing credentials",
      },
    ]);

    const response = await request(createTestApp(), {
      authorization: "Bearer good-token",
      body: createToolCallRequest("list_providers", {}),
    });

    expect(parseToolCallText(response.text)).toEqual([
      {
        authType: "oauth",
        authorized: true,
        id: "fitbit",
        importOnly: false,
        lastSyncedAt: null,
        name: "Fitbit",
        needsReauth: false,
        sync_health: {
          consecutive_failures: 0,
          expected_sync_interval_minutes: 30,
          last_attempt: null,
          last_error: null,
          last_success: null,
          stale: true,
        },
      },
      {
        authType: "oauth",
        authorized: false,
        id: "strava",
        importOnly: false,
        lastSyncedAt: null,
        name: "Strava",
        needsReauth: false,
        sync_health: null,
      },
      {
        authType: "oauth",
        authorized: true,
        id: "wahoo",
        importOnly: false,
        lastSyncedAt: "2026-05-20T12:00:00.000Z",
        name: "Wahoo",
        needsReauth: true,
        sync_health: {
          consecutive_failures: 2,
          expected_sync_interval_minutes: 30,
          last_attempt: "2026-05-20T12:00:00.000Z",
          last_error: "Wahoo access token expired.",
          last_success: "2026-05-20T11:00:00.000Z",
          stale: true,
        },
      },
    ]);
  });

  it("clears MCP provider reauth state when tokens were updated after the latest auth error", async () => {
    authorizeMcpToken();
    toolTestMocks.getConnectedProviderIds.mockResolvedValue([
      {
        providerId: "wahoo",
        updatedAt: new Date("2026-05-20T12:05:00.000Z"),
        hasTokens: true,
      },
    ]);
    toolTestMocks.getLastSyncTimes.mockResolvedValue([
      { lastSynced: "2026-05-20T12:00:00.000Z", providerId: "wahoo" },
    ]);
    toolTestMocks.getLatestErrors.mockResolvedValue([
      {
        authFailureReason: "access_token_expired",
        errorMessage: "Wahoo access token expired.",
        providerId: "wahoo",
        syncedAt: new Date("2026-05-20T12:00:00.000Z"),
      },
    ]);
    toolTestMocks.getAllProviders.mockReturnValue([
      {
        authSetup: () => ({ oauthConfig: {}, exchangeCode: async () => ({}) }),
        id: "wahoo",
        name: "Wahoo",
        validate: () => null,
      },
    ]);

    const response = await request(createTestApp(), {
      authorization: "Bearer good-token",
      body: createToolCallRequest("list_providers", {}),
    });

    expect(parseToolCallText(response.text)).toEqual([
      {
        authType: "oauth",
        authorized: true,
        id: "wahoo",
        importOnly: false,
        lastSyncedAt: "2026-05-20T12:00:00.000Z",
        name: "Wahoo",
        needsReauth: false,
        sync_health: {
          consecutive_failures: 0,
          expected_sync_interval_minutes: 30,
          last_attempt: null,
          last_error: null,
          last_success: null,
          stale: true,
        },
      },
    ]);
  });

  it("explains a previously misclassified theCrag access denial in MCP sync health", async () => {
    authorizeMcpToken();
    toolTestMocks.getConnectedProviderIds.mockResolvedValue([
      { providerId: "thecrag", updatedAt: new Date("2026-09-04T02:00:00Z"), hasTokens: true },
    ]);
    toolTestMocks.getLatestErrors.mockResolvedValue([
      {
        authFailureReason: "authorization_failed",
        errorMessage:
          "theCrag requires logbook access for this key (400). Check the key's access in theCrag Settings > API Keys.",
        providerId: "thecrag",
        syncedAt: new Date("2026-09-04T02:30:00Z"),
      },
    ]);
    toolTestMocks.getAllProviders.mockReturnValue([
      {
        authSetup: () => ({ automatedLogin: async () => ({}) }),
        id: "thecrag",
        name: "theCrag",
        validate: () => null,
      },
    ]);

    const response = await request(createTestApp(), {
      authorization: "Bearer good-token",
      body: createToolCallRequest("list_providers", {}),
    });

    expect(parseToolCallText(response.text)).toEqual([
      expect.objectContaining({
        id: "thecrag",
        authorized: true,
        needsReauth: false,
        sync_health: expect.objectContaining({
          expected_sync_interval_minutes: 1440,
          last_error: expect.stringContaining("https://www.thecrag.com/settings/apikey/"),
        }),
      }),
    ]);
  });

  it("explains an active provider rate-limit cooldown in MCP sync health", async () => {
    authorizeMcpToken();
    toolTestMocks.getConnectedProviderIds.mockResolvedValue([
      {
        providerId: "thecrag",
        updatedAt: new Date("2026-09-04T02:32:46.000Z"),
        hasTokens: true,
      },
    ]);
    toolTestMocks.getProviderRateLimitCooldown.mockResolvedValue({
      providerId: "thecrag",
      scope: "user",
      userId: "00000000-0000-0000-0000-000000000001",
      expiresAt: new Date("2026-09-04T04:32:46.000Z"),
    });
    toolTestMocks.getAllProviders.mockReturnValue([
      {
        authSetup: () => ({ automatedLogin: async () => ({}) }),
        id: "thecrag",
        name: "theCrag",
        validate: () => null,
      },
    ]);

    const response = await request(createTestApp(), {
      authorization: "Bearer good-token",
      body: createToolCallRequest("list_providers", {}),
    });

    expect(parseToolCallText(response.text)).toEqual([
      expect.objectContaining({
        id: "thecrag",
        authorized: true,
        sync_health: expect.objectContaining({
          expected_sync_interval_minutes: 1440,
          last_error: "Rate limited; sync deferred until 2026-09-04T04:32:46.000Z",
        }),
      }),
    ]);
  });

  it("enqueues provider sync jobs for configured providers", async () => {
    vi.setSystemTime(new Date("2026-09-03T23:59:59.999Z"));
    authorizeMcpToken();
    const enqueueSpy = vi.spyOn(enqueueSyncJobModule, "enqueueSyncJob");
    toolTestMocks.getProviderRateLimitCooldown.mockImplementation(async () => {
      vi.setSystemTime(new Date("2026-09-04T00:00:00.001Z"));
      return null;
    });
    toolTestMocks.getAllProviders.mockReturnValue([
      {
        id: "strava",
        name: "Strava",
        validate: () => "wrong provider selected",
      },
      { id: "wahoo", name: "Wahoo", validate: () => null },
    ]);

    let response: Awaited<ReturnType<typeof request>>;
    try {
      response = await request(createTestApp(), {
        authorization: "Bearer good-token",
        body: createToolCallRequest("start_provider_sync", {
          providerId: "wahoo",
          sinceDays: 7,
        }),
      });
    } finally {
      vi.useRealTimers();
    }

    expect(enqueueSpy).toHaveBeenCalledWith(
      "wahoo",
      expect.objectContaining({
        providerId: "wahoo",
        sinceDays: 7,
        userId: "user-id",
      }),
      { skipWhenRateLimited: true },
    );
    expect(toolTestMocks.withUserWriteFence).toHaveBeenCalledWith(
      expect.anything(),
      "user-id",
      expect.any(Function),
    );
    expect(toolTestMocks.getProviderSyncQueue).toHaveBeenCalledWith("wahoo");
    expect(toolTestMocks.queueAdd).toHaveBeenCalledWith(
      "sync",
      {
        origin: "manual",
        providerId: "wahoo",
        requestedAtIso: "2026-09-03T23:59:59.999Z",
        sinceDays: 7,
        sinceIso: "2026-08-27T00:00:00.000Z",
        targetRefreshWindow: { days: 7, type: "days" },
        untilIso: "2026-09-03T23:59:59.999Z",
        userId: "user-id",
      },
      expect.objectContaining({ attempts: expect.any(Number) }),
    );
    expect(parseToolCallText(response.text)).toEqual({
      jobId: "wahoo:job-123",
      providerId: "wahoo",
      queueName: "sync-wahoo",
      status: "queued",
    });
  });

  it("rejects a token-backed provider whose connection has no tokens", async () => {
    authorizeMcpToken();
    toolTestMocks.getAllProviders.mockReturnValue([
      {
        id: "strava",
        name: "Strava",
        validate: () => null,
        authSetup: () => ({ oauthConfig: {}, exchangeCode: async () => ({}) }),
      },
    ]);
    toolTestMocks.getConnectedProviderIds.mockResolvedValue([
      {
        providerId: "strava",
        updatedAt: new Date("2026-09-03T04:00:00.000Z"),
        hasTokens: false,
      },
    ]);

    const response = await request(createTestApp(), {
      authorization: "Bearer good-token",
      body: createToolCallRequest("start_provider_sync", { providerId: "strava" }),
    });

    const parsedResponse = toolCallResponseSchema.parse(parseJsonRpcEvent(response.text));
    expect(parsedResponse.result.isError).toBe(true);
    expect(parsedResponse.result.content[0]?.text).toBe("Provider not connected: strava");
    expect(toolTestMocks.queueAdd).not.toHaveBeenCalled();
  });

  it("rejects provider sync dispatch before queueing when account erasure is active", async () => {
    authorizeMcpToken();
    toolTestMocks.getAllProviders.mockReturnValue([
      { id: "wahoo", name: "Wahoo", validate: () => null },
    ]);
    toolTestMocks.withUserWriteFence.mockRejectedValueOnce(new Error("Account erasure is active"));

    const response = await request(createTestApp(), {
      authorization: "Bearer good-token",
      body: createToolCallRequest("start_provider_sync", {
        providerId: "wahoo",
        sinceDays: 7,
      }),
    });

    const parsedResponse = toolCallResponseSchema.parse(parseJsonRpcEvent(response.text));
    expect(parsedResponse.result.isError).toBe(true);
    expect(parsedResponse.result.content[0]?.text).toBe("Account erasure is active");
    expect(toolTestMocks.queueAdd).not.toHaveBeenCalled();
  });

  it("explains an outage cooldown when an MCP manual sync is deferred", async () => {
    authorizeMcpToken();
    toolTestMocks.getProviderRateLimitCooldown.mockResolvedValueOnce({
      providerId: "wahoo",
      scope: "provider",
      userId: null,
      reason: "service_unavailable",
      expiresAt: new Date("2026-11-25T12:00:00Z"),
    });
    vi.spyOn(enqueueSyncJobModule, "enqueueSyncJob").mockResolvedValueOnce(null);
    toolTestMocks.getAllProviders.mockReturnValue([
      { id: "wahoo", name: "Wahoo", validate: () => null },
    ]);

    const response = await request(createTestApp(), {
      authorization: "Bearer good-token",
      body: createToolCallRequest("start_provider_sync", {
        providerId: "wahoo",
        sinceDays: 7,
      }),
    });

    const parsedResponse = toolCallResponseSchema.parse(parseJsonRpcEvent(response.text));
    expect(parsedResponse.result.isError).toBe(true);
    expect(parsedResponse.result.content[0]?.text).toBe(
      "Service unavailable; sync deferred until 2026-11-25T12:00:00.000Z",
    );
    expect(toolTestMocks.queueAdd).not.toHaveBeenCalled();
  });

  it("returns tool errors for unknown providers", async () => {
    authorizeMcpToken();

    const response = await request(createTestApp(), {
      authorization: "Bearer good-token",
      body: createToolCallRequest("start_provider_sync", {
        providerId: "missing",
      }),
    });

    const parsedResponse = toolCallResponseSchema.parse(parseJsonRpcEvent(response.text));
    expect(parsedResponse.result.isError).toBe(true);
    expect(parsedResponse.result.content[0]?.text).toBe("Unknown provider: missing");
  });

  it("returns tool errors for unconfigured providers", async () => {
    authorizeMcpToken();
    toolTestMocks.getAllProviders.mockReturnValue([
      {
        id: "wahoo",
        name: "Wahoo",
        validate: () => "missing API key",
      },
    ]);

    const response = await request(createTestApp(), {
      authorization: "Bearer good-token",
      body: createToolCallRequest("start_provider_sync", {
        providerId: "wahoo",
      }),
    });

    const parsedResponse = toolCallResponseSchema.parse(parseJsonRpcEvent(response.text));
    expect(parsedResponse.result.isError).toBe(true);
    expect(parsedResponse.result.content[0]?.text).toBe("Provider not configured: missing API key");
  });

  it("returns tool errors for incomplete date ranges", async () => {
    authorizeMcpToken();
    toolTestMocks.getAllProviders.mockReturnValue([
      { id: "wahoo", name: "Wahoo", validate: () => null },
    ]);

    const response = await request(createTestApp(), {
      authorization: "Bearer good-token",
      body: createToolCallRequest("start_provider_sync", {
        providerId: "wahoo",
        sinceDate: "2026-06-01",
      }),
    });

    const parsedResponse = toolCallResponseSchema.parse(parseJsonRpcEvent(response.text));
    expect(parsedResponse.result.isError).toBe(true);
    expect(parsedResponse.result.content[0]?.text).toBe(
      "sinceDate and untilDate must be provided together",
    );
  });

  it("returns tool errors when sinceDays is combined with explicit dates", async () => {
    authorizeMcpToken();
    toolTestMocks.getAllProviders.mockReturnValue([
      { id: "wahoo", name: "Wahoo", validate: () => null },
    ]);

    const response = await request(createTestApp(), {
      authorization: "Bearer good-token",
      body: createToolCallRequest("start_provider_sync", {
        providerId: "wahoo",
        sinceDays: 7,
        sinceDate: "2026-06-01",
        untilDate: "2026-06-07",
      }),
    });

    const parsedResponse = toolCallResponseSchema.parse(parseJsonRpcEvent(response.text));
    expect(parsedResponse.result.isError).toBe(true);
    expect(parsedResponse.result.content[0]?.text).toBe(
      "sinceDays cannot be combined with sinceDate/untilDate",
    );
  });

  it("returns tool-level insufficient scope errors", async () => {
    authorizeMcpToken(["health:read"]);

    const response = await request(createTestApp(), {
      authorization: "Bearer read-only-token",
      body: {
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: {
          name: "start_provider_sync",
          arguments: { providerId: "wahoo" },
        },
      },
    });

    expect(response.status).toBe(200);
    expect(response.text).toContain("requires scope: sync:write");
  });
});
