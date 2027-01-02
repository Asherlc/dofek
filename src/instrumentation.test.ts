import { channel } from "node:diagnostics_channel";
import { IncomingMessage } from "node:http";
import { createRequire } from "node:module";
import { Socket } from "node:net";
import { dirname, join } from "node:path";
import { AxiomLogExporter } from "@dofek/telemetry";
import { INVALID_SPAN_CONTEXT, ROOT_CONTEXT, TraceFlags, trace } from "@opentelemetry/api";
import { getNodeAutoInstrumentations } from "@opentelemetry/auto-instrumentations-node";
import { OTLPLogExporter } from "@opentelemetry/exporter-logs-otlp-http";
import { OTLPMetricExporter } from "@opentelemetry/exporter-metrics-otlp-proto";
import { OTLPTraceExporter } from "@opentelemetry/exporter-trace-otlp-proto";
import {
  BatchLogRecordProcessor,
  type LogRecordExporter,
  type ReadableLogRecord,
} from "@opentelemetry/sdk-logs";
import { PeriodicExportingMetricReader } from "@opentelemetry/sdk-metrics";
import { NodeSDK } from "@opentelemetry/sdk-node";
import { BatchSpanProcessor } from "@opentelemetry/sdk-trace";
import { PostHogSpanProcessor } from "@posthog/ai/otel";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PostHogAiSpanProcessor } from "./lib/posthog-ai-observability.ts";
import { POSTHOG_API_KEY, POSTHOG_HOST, POSTHOG_TRACES_URL } from "./lib/posthog-config.ts";

const mockStart = vi.fn();
const mockShutdown = vi.fn().mockResolvedValue(undefined);
const mockAutoInstrumentations = { bundle: "auto" };
const exportedLogRecords: ReadableLogRecord[][] = [];
const response = { headers: [], statusCode: 201, statusText: "Created" };

function createUndiciRequest(origin: string, path: string, method = "POST") {
  return {
    origin,
    path,
    method,
    headers: [],
    addHeader: vi.fn(),
    throwOnError: false,
    completed: false,
    aborted: false,
    idempotent: true,
    contentLength: null,
    contentType: null,
    body: null,
  };
}

function createTestSpan() {
  return trace.wrapSpanContext(INVALID_SPAN_CONTEXT);
}

const require = createRequire(import.meta.url);
const instrumentationRequire = createRequire(
  require.resolve("@opentelemetry/auto-instrumentations-node"),
);
const httpUtils = require(
  join(dirname(instrumentationRequire.resolve("@opentelemetry/instrumentation-http")), "utils.cjs"),
);
const aiTelemetryMocks = vi.hoisted(() => ({
  registerTelemetry: vi.fn(),
  OpenTelemetry: vi.fn(function vitestConstructor() {
    return {};
  }),
}));

vi.mock("ai", () => ({
  registerTelemetry: aiTelemetryMocks.registerTelemetry,
}));

vi.mock("@ai-sdk/otel", () => ({
  OpenTelemetry: aiTelemetryMocks.OpenTelemetry,
}));

vi.mock("@opentelemetry/sdk-node", () => ({
  NodeSDK: vi.fn(function vitestConstructor() {
    return { start: mockStart, shutdown: mockShutdown };
  }),
}));

vi.mock("@opentelemetry/exporter-trace-otlp-proto", () => ({
  OTLPTraceExporter: vi.fn(),
}));

vi.mock("@opentelemetry/exporter-logs-otlp-http", () => ({
  OTLPLogExporter: vi.fn(function vitestConstructor() {
    return {
      export: (
        records: ReadableLogRecord[],
        callback: Parameters<LogRecordExporter["export"]>[1],
      ) => {
        exportedLogRecords.push(records);
        callback({ code: 0 });
      },
      forceFlush: vi.fn().mockResolvedValue(undefined),
      shutdown: vi.fn().mockResolvedValue(undefined),
    };
  }),
}));

vi.mock("@opentelemetry/resources", () => ({
  resourceFromAttributes: vi.fn().mockReturnValue({}),
}));

vi.mock("@opentelemetry/semantic-conventions", () => ({
  ATTR_SERVICE_NAME: "service.name",
}));

vi.mock("@opentelemetry/exporter-metrics-otlp-proto", () => ({
  OTLPMetricExporter: vi.fn(),
}));

vi.mock("@opentelemetry/sdk-trace", () => ({
  BatchSpanProcessor: vi.fn(),
}));

vi.mock("@posthog/ai/otel", () => ({
  PostHogSpanProcessor: vi.fn(function vitestConstructor() {
    return {
      forceFlush: vi.fn().mockResolvedValue(undefined),
      onEnd: vi.fn(),
      onStart: vi.fn(),
      shutdown: vi.fn().mockResolvedValue(undefined),
    };
  }),
}));

vi.mock("@opentelemetry/sdk-logs", () => ({
  BatchLogRecordProcessor: vi.fn(),
}));

vi.mock("@opentelemetry/sdk-metrics", () => ({
  PeriodicExportingMetricReader: vi.fn(),
}));

vi.mock("@opentelemetry/auto-instrumentations-node", () => ({
  getNodeAutoInstrumentations: vi.fn(() => mockAutoInstrumentations),
}));

function removeExtraListeners(signal: NodeJS.Signals, countBefore: number): void {
  while (process.listenerCount(signal) > countBefore) {
    const listeners = process.listeners(signal);
    const last = listeners[listeners.length - 1];
    if (last) {
      process.removeListener(signal, last);
    } else {
      break;
    }
  }
}

describe("instrumentation", () => {
  let originalEndpoint: string | undefined;
  let originalTracesEndpoint: string | undefined;
  let originalLogsEndpoint: string | undefined;
  let originalMetricsEndpoint: string | undefined;
  let originalDeploymentEnvironment: string | undefined;
  let sigTermCountBefore: number;
  let sigIntCountBefore: number;

  beforeEach(() => {
    originalEndpoint = process.env.OTEL_EXPORTER_OTLP_ENDPOINT;
    originalTracesEndpoint = process.env.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT;
    originalLogsEndpoint = process.env.OTEL_EXPORTER_OTLP_LOGS_ENDPOINT;
    originalMetricsEndpoint = process.env.OTEL_EXPORTER_OTLP_METRICS_ENDPOINT;
    originalDeploymentEnvironment = process.env.DEPLOY_ENVIRONMENT;
    sigTermCountBefore = process.listenerCount("SIGTERM");
    sigIntCountBefore = process.listenerCount("SIGINT");
    vi.mocked(NodeSDK).mockClear();
    vi.mocked(OTLPTraceExporter).mockClear();
    vi.mocked(OTLPLogExporter).mockClear();
    vi.mocked(OTLPMetricExporter).mockClear();
    vi.mocked(BatchSpanProcessor).mockClear();
    vi.mocked(PostHogSpanProcessor).mockClear();
    vi.mocked(BatchLogRecordProcessor).mockClear();
    vi.mocked(PeriodicExportingMetricReader).mockClear();
    vi.mocked(getNodeAutoInstrumentations).mockClear();
    aiTelemetryMocks.registerTelemetry.mockClear();
    aiTelemetryMocks.OpenTelemetry.mockClear();
    mockStart.mockClear();
    mockShutdown.mockClear();
    exportedLogRecords.length = 0;
  });

  afterEach(() => {
    if (originalEndpoint === undefined) {
      delete process.env.OTEL_EXPORTER_OTLP_ENDPOINT;
    } else {
      process.env.OTEL_EXPORTER_OTLP_ENDPOINT = originalEndpoint;
    }
    if (originalTracesEndpoint === undefined) {
      delete process.env.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT;
    } else {
      process.env.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT = originalTracesEndpoint;
    }
    if (originalLogsEndpoint === undefined) {
      delete process.env.OTEL_EXPORTER_OTLP_LOGS_ENDPOINT;
    } else {
      process.env.OTEL_EXPORTER_OTLP_LOGS_ENDPOINT = originalLogsEndpoint;
    }
    if (originalMetricsEndpoint === undefined) {
      delete process.env.OTEL_EXPORTER_OTLP_METRICS_ENDPOINT;
    } else {
      process.env.OTEL_EXPORTER_OTLP_METRICS_ENDPOINT = originalMetricsEndpoint;
    }
    if (originalDeploymentEnvironment === undefined) {
      delete process.env.DEPLOY_ENVIRONMENT;
    } else {
      process.env.DEPLOY_ENVIRONMENT = originalDeploymentEnvironment;
    }
    removeExtraListeners("SIGTERM", sigTermCountBefore);
    removeExtraListeners("SIGINT", sigIntCountBefore);
  });

  it("exports startInstrumentation function", async () => {
    const mod = await import("./instrumentation.ts");
    expect(typeof mod.startInstrumentation).toBe("function");
  });

  it("returns undefined when no OTLP endpoints are set and not in production", async () => {
    delete process.env.OTEL_EXPORTER_OTLP_ENDPOINT;
    delete process.env.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT;
    delete process.env.OTEL_EXPORTER_OTLP_LOGS_ENDPOINT;
    delete process.env.OTEL_EXPORTER_OTLP_METRICS_ENDPOINT;
    const { startInstrumentation } = await import("./instrumentation.ts");

    const sdk = startInstrumentation({});

    expect(sdk).toBeUndefined();
  });

  it("returns an SDK instance when OTEL_EXPORTER_OTLP_ENDPOINT is set", async () => {
    const { startInstrumentation } = await import("./instrumentation.ts");

    const sdk = startInstrumentation({
      OTEL_EXPORTER_OTLP_ENDPOINT: "http://localhost:4318",
    });

    expect(sdk).toBeDefined();
    expect(mockStart).toHaveBeenCalled();
    await sdk?.shutdown();
  });

  it("lets a draining worker take ownership of SDK shutdown", async () => {
    const { startInstrumentation } = await import("./instrumentation.ts");
    const before = process.listenerCount("SIGTERM");

    const sdk = startInstrumentation(
      { OTEL_EXPORTER_OTLP_LOGS_ENDPOINT: "http://localhost:4318/v1/logs" },
      { shutdownOnSignal: false },
    );

    expect(process.listenerCount("SIGTERM")).toBe(before);
    await sdk?.shutdown();
    expect(mockShutdown).toHaveBeenCalledOnce();
  });

  it("returns an SDK instance when OTEL_EXPORTER_OTLP_TRACES_ENDPOINT is set", async () => {
    const { startInstrumentation } = await import("./instrumentation.ts");

    const sdk = startInstrumentation({
      OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: "http://localhost:4318/v1/traces",
    });

    expect(sdk).toBeDefined();
    expect(mockStart).toHaveBeenCalled();
    await sdk?.shutdown();
  });

  it("constructs NodeSDK with span processors, log processors, metric reader, and auto instrumentations", async () => {
    const { startInstrumentation } = await import("./instrumentation.ts");

    startInstrumentation({ OTEL_EXPORTER_OTLP_ENDPOINT: "http://localhost:4318" });

    expect(NodeSDK).toHaveBeenCalledOnce();
    const config = vi.mocked(NodeSDK).mock.calls.at(-1)?.[0];
    expect(config?.spanProcessors).toHaveLength(2);
    expect(config?.logRecordProcessors).toHaveLength(1);
    expect(config?.metricReaders).toHaveLength(1);
    expect(config?.instrumentations).toEqual([mockAutoInstrumentations]);
    expect(BatchSpanProcessor).toHaveBeenCalledWith({ exporter: expect.any(OTLPTraceExporter) });
    expect(PostHogSpanProcessor).not.toHaveBeenCalled();
    expect(BatchLogRecordProcessor).toHaveBeenCalledWith({
      exporter: expect.any(AxiomLogExporter),
    });
    expect(PeriodicExportingMetricReader).toHaveBeenCalledWith(
      expect.objectContaining({ exporter: expect.any(OTLPMetricExporter) }),
    );
    expect(getNodeAutoInstrumentations).toHaveBeenCalledWith(
      expect.objectContaining({
        "@opentelemetry/instrumentation-winston": { enabled: false },
      }),
    );
  });

  it.each([
    { connection: "plain HTTP", encrypted: undefined, scheme: "http" },
    { connection: "explicitly unencrypted HTTP", encrypted: false, scheme: "http" },
    { connection: "encrypted HTTPS", encrypted: true, scheme: "https" },
  ])(
    "redacts incoming receiver credentials and preserves the $connection URL",
    async ({ encrypted, scheme }) => {
      const { startInstrumentation } = await import("./instrumentation.ts");
      startInstrumentation({
        OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: "https://collector.example/v1/traces",
      });
      const config = vi.mocked(getNodeAutoInstrumentations).mock.calls.at(-1)?.[0]?.[
        "@opentelemetry/instrumentation-http"
      ];
      const request = new IncomingMessage(new Socket());
      if (encrypted !== undefined) Object.assign(request.socket, { encrypted });
      request.url = "/api/webhooks/garmin?token=synthetic-receiver-secret&feed=dailies";
      request.method = "POST";
      request.headers = { host: "dofek.example" };
      const attributes = httpUtils.getIncomingRequestAttributes(
        request,
        {
          component: scheme,
          enableSyntheticSourceDetection: false,
          hookAttributes: config?.startIncomingSpanHook?.(request),
        },
        console,
      );
      request.destroy();

      expect(attributes["url.query"]).toContain("token=REDACTED");
      expect(attributes["url.query"]).toContain("feed=dailies");
      expect(JSON.stringify(attributes)).not.toContain("synthetic-receiver-secret");
      expect(attributes["http.url"]).toContain("token=REDACTED");
      expect(attributes["http.target"]).toContain("feed=dailies");
      expect(attributes["url.full"]).toBe(
        `${scheme}://dofek.example/api/webhooks/garmin?token=REDACTED&feed=dailies`,
      );
      expect(attributes["http.url"]).toBe(attributes["url.full"]);
      expect(attributes["http.target"]).toBe("/api/webhooks/garmin?token=REDACTED&feed=dailies");
    },
  );

  it("adds only observed socket reuse and write-to-headers timing to Undici spans", async () => {
    const { startInstrumentation } = await import("./instrumentation.ts");
    startInstrumentation({
      OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: "https://collector.example/v1/traces",
    });
    const config = vi.mocked(getNodeAutoInstrumentations).mock.calls.at(-1)?.[0]?.[
      "@opentelemetry/instrumentation-undici"
    ];
    const responseHook = config?.responseHook;
    expect(responseHook).toBeTypeOf("function");
    if (!responseHook) return;

    const request = createUndiciRequest("https://api.brevo.com", "/v3/smtp/email");
    const socket = new Socket();
    const now = vi.spyOn(performance, "now").mockReturnValue(100);
    channel("undici:client:sendHeaders").publish({ request, socket });
    now.mockReturnValue(137.25);
    const span = createTestSpan();
    const setAttribute = vi.spyOn(span, "setAttribute");
    responseHook(span, { request, response });

    expect(setAttribute).toHaveBeenCalledWith("http.request.socket_reused", false);
    expect(setAttribute).toHaveBeenCalledWith("http.request.write_to_response_headers_ms", 37.25);
    expect(setAttribute).toHaveBeenCalledTimes(2);
    now.mockRestore();
    setAttribute.mockRestore();
  });

  it("marks reuse only after the same Brevo socket was observed and ignores unrelated requests", async () => {
    const { startInstrumentation } = await import("./instrumentation.ts");
    startInstrumentation({
      OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: "https://collector.example/v1/traces",
    });
    const responseHook = vi.mocked(getNodeAutoInstrumentations).mock.calls.at(-1)?.[0]?.[
      "@opentelemetry/instrumentation-undici"
    ]?.responseHook;
    if (!responseHook) throw new Error("Undici responseHook was not configured");

    const diagnosticChannel = channel("undici:client:sendHeaders");
    const socket = new Socket();
    const first = createUndiciRequest("https://api.brevo.com", "/v3/smtp/email");
    const unrelated = createUndiciRequest("https://example.com", "/", "GET");
    const second = createUndiciRequest("https://api.brevo.com", "/v3/smtp/email");
    diagnosticChannel.publish(null);
    diagnosticChannel.publish({});
    diagnosticChannel.publish({ request: first });
    diagnosticChannel.publish({ socket });
    diagnosticChannel.publish({ request: first, socket: null });
    diagnosticChannel.publish({ request: null, socket });
    diagnosticChannel.publish({ request: first, socket: "invalid socket" });
    diagnosticChannel.publish({ request: first, socket });
    diagnosticChannel.publish({ request: unrelated, socket });
    diagnosticChannel.publish({ request: second, socket });

    const firstSpan = createTestSpan();
    const secondSpan = createTestSpan();
    const firstAttributes = vi.spyOn(firstSpan, "setAttribute");
    const secondAttributes = vi.spyOn(secondSpan, "setAttribute");
    responseHook(firstSpan, { request: first, response });
    responseHook(secondSpan, { request: second, response });
    responseHook(firstSpan, { request: first, response });
    expect(firstAttributes).toHaveBeenCalledWith("http.request.socket_reused", false);
    expect(secondAttributes).toHaveBeenCalledWith("http.request.socket_reused", true);
    expect(firstAttributes).toHaveBeenCalledTimes(2);
    expect(secondAttributes).toHaveBeenCalledTimes(2);

    const unrelatedSpan = createTestSpan();
    const unrelatedAttributes = vi.spyOn(unrelatedSpan, "setAttribute");
    responseHook(unrelatedSpan, { request: unrelated, response });
    expect(unrelatedAttributes).not.toHaveBeenCalled();
    const missingAttributes = vi.spyOn(unrelatedSpan, "setAttribute");
    responseHook(unrelatedSpan, { request: first, response });
    expect(missingAttributes).not.toHaveBeenCalled();
  });

  it("redacts outgoing full URLs and legacy HTTP attributes while retaining feed parameters", async () => {
    const { startInstrumentation } = await import("./instrumentation.ts");
    startInstrumentation({
      OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: "https://collector.example/v1/traces",
    });
    const config = vi.mocked(getNodeAutoInstrumentations).mock.calls.at(-1)?.[0]?.[
      "@opentelemetry/instrumentation-http"
    ];
    const request = {
      protocol: "https:",
      hostname: "apis.garmin.com",
      path: "/file?token=synthetic-download-secret&feed=fit",
    };
    const nativeAttributes = httpUtils.getOutgoingRequestAttributes(
      request,
      {
        component: "https",
        hostname: request.hostname,
        port: 443,
        redactedQueryParams: config?.redactedQueryParams,
      },
      false,
    );
    expect(nativeAttributes["url.full"]).toContain("token=REDACTED");
    const attributes = httpUtils.getOutgoingRequestAttributes(
      request,
      {
        component: "https",
        hostname: request.hostname,
        port: 443,
        redactedQueryParams: config?.redactedQueryParams,
        hookAttributes: config?.startOutgoingSpanHook?.(request),
      },
      false,
    );

    expect(attributes["url.full"]).toContain("token=REDACTED");
    expect(attributes["url.full"]).toContain("feed=fit");
    expect(attributes["http.url"]).toContain("token=REDACTED");
    expect(JSON.stringify(attributes)).not.toContain("synthetic-download-secret");
    expect(attributes["url.full"]).toBe("https://apis.garmin.com/file?token=REDACTED&feed=fit");
    expect(attributes["http.url"]).toBe(attributes["url.full"]);
    expect(attributes["http.target"]).toBe("/file?token=REDACTED&feed=fit");
  });

  it.each([
    {
      request: {
        protocol: "https:",
        host: "apis.garmin.com",
        port: 8443,
        path: "/file?token=synthetic-host-secret",
      },
      expectedUrl: "https://apis.garmin.com:8443/file?token=REDACTED",
    },
    { request: { host: "api.example.test" }, expectedUrl: "http://api.example.test/" },
    {
      request: {
        protocol: "https:",
        hostname: "clickhouse.example",
        path: `/?param_activityIds=${encodeURIComponent("[private-id]")}&param_latitude=37.8`,
      },
      expectedUrl: "https://clickhouse.example/?param_activityIds=REDACTED&param_latitude=REDACTED",
    },
  ])(
    "preserves legacy host and default HTTP request options: $expectedUrl",
    async ({ request, expectedUrl }) => {
      const { startInstrumentation } = await import("./instrumentation.ts");
      startInstrumentation({
        OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: "https://collector.example/v1/traces",
      });
      const config = vi.mocked(getNodeAutoInstrumentations).mock.calls.at(-1)?.[0]?.[
        "@opentelemetry/instrumentation-http"
      ];
      const attributes = config?.startOutgoingSpanHook?.(request);
      expect(attributes?.["url.full"]).toBe(expectedUrl);
      expect(attributes?.["http.url"]).toBe(expectedUrl);
    },
  );

  it.each([
    {
      origin: "https://apis.garmin.com",
      path: "/file?token=synthetic-fetch-secret&feed=fit",
      expectedUrl: "https://apis.garmin.com/file?token=REDACTED&feed=fit",
    },
    {
      origin: "https://api.geoapify.com",
      path: "/v1/geocode/search?apiKey=synthetic-fetch-secret&text=Private+Gym",
      expectedUrl: "https://api.geoapify.com/v1/geocode/search?apiKey=REDACTED&text=REDACTED",
    },
  ])(
    "redacts fetch span attributes through the Undici hook for $origin",
    async ({ origin, path, expectedUrl }) => {
      const { startInstrumentation } = await import("./instrumentation.ts");
      startInstrumentation({
        OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: "https://collector.example/v1/traces",
      });
      const config = vi.mocked(getNodeAutoInstrumentations).mock.calls.at(-1)?.[0]?.[
        "@opentelemetry/instrumentation-undici"
      ];
      const attributes = config?.startSpanHook?.({
        origin,
        path,
        method: "GET",
        headers: [],
        addHeader: vi.fn(),
        throwOnError: false,
        completed: false,
        aborted: false,
        idempotent: true,
        contentLength: null,
        contentType: null,
        body: null,
      });

      expect(attributes?.["url.full"]).toBe(expectedUrl);
      expect(attributes?.["url.query"]).toBe(new URL(expectedUrl).search.slice(1));
      expect(JSON.stringify(attributes)).not.toContain("synthetic-fetch-secret");
    },
  );

  it("adds the PostHog trace and AI processors in production", async () => {
    const { startInstrumentation } = await import("./instrumentation.ts");

    startInstrumentation({ DEPLOY_ENVIRONMENT: "production" });

    const config = vi.mocked(NodeSDK).mock.calls.at(-1)?.[0];
    expect(config?.spanProcessors).toHaveLength(3);
    expect(config?.instrumentations).toEqual([mockAutoInstrumentations]);
    expect(BatchSpanProcessor).toHaveBeenCalledWith({ exporter: expect.any(OTLPTraceExporter) });
    expect(PostHogSpanProcessor).toHaveBeenCalledWith({
      projectToken: POSTHOG_API_KEY,
      host: POSTHOG_HOST,
    });
    expect(config?.spanProcessors?.[2]).toBeInstanceOf(PostHogAiSpanProcessor);
    expect(getNodeAutoInstrumentations).toHaveBeenCalledOnce();
  });

  it("keeps Axiom and PostHog AI processors together in production", async () => {
    const { startInstrumentation } = await import("./instrumentation.ts");

    startInstrumentation({
      DEPLOY_ENVIRONMENT: "production",
      OTEL_EXPORTER_OTLP_ENDPOINT: "http://localhost:4318",
    });

    const config = vi.mocked(NodeSDK).mock.calls.at(-1)?.[0];
    expect(config?.spanProcessors).toHaveLength(4);
    expect(BatchSpanProcessor).toHaveBeenCalledTimes(2);
    expect(PostHogSpanProcessor).toHaveBeenCalledOnce();
  });

  it("adds a PostHog log exporter in production even without Axiom endpoints", async () => {
    const { startInstrumentation } = await import("./instrumentation.ts");

    startInstrumentation({
      DEPLOY_ENVIRONMENT: "production",
    });

    const config = vi.mocked(NodeSDK).mock.calls.at(-1)?.[0];
    expect(config?.logRecordProcessors).toHaveLength(1);
    expect(BatchLogRecordProcessor).toHaveBeenCalledWith({
      exporter: vi.mocked(OTLPLogExporter).mock.results.at(-1)?.value,
    });
    expect(OTLPLogExporter).toHaveBeenCalledWith(
      expect.objectContaining({
        url: expect.any(String),
        headers: expect.objectContaining({
          Authorization: expect.stringContaining("Bearer "),
        }),
      }),
    );
  });

  it("exports Axiom metadata in one map while preserving the emitted record and PostHog attributes", async () => {
    const { startInstrumentation } = await import("./instrumentation.ts");
    const { LoggerProvider, SimpleLogRecordProcessor } =
      await vi.importActual<typeof import("@opentelemetry/sdk-logs")>("@opentelemetry/sdk-logs");
    startInstrumentation({
      DEPLOY_ENVIRONMENT: "production",
      OTEL_EXPORTER_OTLP_LOGS_ENDPOINT: "https://api.axiom.co/v1/logs",
    });
    const exporters = vi
      .mocked(BatchLogRecordProcessor)
      .mock.calls.map(([options]) => options.exporter);
    const provider = new LoggerProvider({
      processors: exporters.map((exporter) => new SimpleLogRecordProcessor({ exporter })),
    });
    const attributes = { category: "sync", provider: "garmin", count: 4 };
    const spanContext = {
      traceId: "12345678901234567890123456789012",
      spanId: "1234567890123456",
      traceFlags: TraceFlags.SAMPLED,
    };
    provider.getLogger("instrumentation-test").emit({
      body: "Sync complete",
      severityNumber: 9,
      severityText: "INFO",
      eventName: "sync.completed",
      attributes,
      timestamp: new Date("2026-10-23T00:00:00Z"),
      observedTimestamp: new Date("2026-10-23T00:00:01Z"),
      context: trace.setSpanContext(ROOT_CONTEXT, spanContext),
    });
    await provider.forceFlush();

    expect(exportedLogRecords[0]?.[0]).toMatchObject({
      body: "Sync complete",
      severityNumber: 9,
      severityText: "INFO",
      eventName: "sync.completed",
      attributes: { custom: attributes },
      spanContext,
      hrTime: [1792713600, 0],
      hrTimeObserved: [1792713601, 0],
      instrumentationScope: { name: "instrumentation-test" },
      droppedAttributesCount: 0,
    });
    expect(exportedLogRecords[1]?.[0]?.attributes).toEqual(attributes);
    expect(exportedLogRecords[0]?.[0]?.resource).toBe(exportedLogRecords[1]?.[0]?.resource);
    await provider.shutdown();
  });

  it.each(["prod", "production"])(
    "adds a PostHog trace exporter in production even without Axiom endpoints (DEPLOY_ENVIRONMENT=%s)",
    async (deploymentEnvironment) => {
      const { startInstrumentation } = await import("./instrumentation.ts");

      startInstrumentation({
        DEPLOY_ENVIRONMENT: deploymentEnvironment,
      });

      const config = vi.mocked(NodeSDK).mock.calls.at(-1)?.[0];
      expect(config?.spanProcessors).toHaveLength(3);
      expect(config?.instrumentations).toEqual([mockAutoInstrumentations]);
      expect(BatchSpanProcessor).toHaveBeenCalledWith({ exporter: expect.any(OTLPTraceExporter) });
      expect(OTLPTraceExporter).toHaveBeenCalledWith(
        expect.objectContaining({
          url: POSTHOG_TRACES_URL,
          headers: expect.objectContaining({
            Authorization: `Bearer ${POSTHOG_API_KEY}`,
          }),
        }),
      );
    },
  );

  it("keeps Axiom and PostHog trace exporters alongside each other in production with an Axiom endpoint", async () => {
    const { startInstrumentation } = await import("./instrumentation.ts");

    startInstrumentation({
      DEPLOY_ENVIRONMENT: "production",
      OTEL_EXPORTER_OTLP_ENDPOINT: "http://localhost:4318",
    });

    const config = vi.mocked(NodeSDK).mock.calls.at(-1)?.[0];
    expect(config?.spanProcessors).toHaveLength(4);
    expect(BatchSpanProcessor).toHaveBeenCalledTimes(2);
  });

  it("adds PostHog traces without PostHog logs for production services configured with explicit OTLP endpoints", async () => {
    const { startInstrumentation } = await import("./instrumentation.ts");

    startInstrumentation({
      NODE_ENV: "production",
      OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: "http://collector:4318/v1/traces",
      OTEL_EXPORTER_OTLP_LOGS_ENDPOINT: "http://collector:4318/v1/logs",
    });

    const config = vi.mocked(NodeSDK).mock.calls.at(-1)?.[0];
    expect(config?.spanProcessors).toHaveLength(4);
    expect(config?.logRecordProcessors).toHaveLength(1);
    expect(OTLPTraceExporter).toHaveBeenCalledTimes(2);
    expect(OTLPTraceExporter).toHaveBeenLastCalledWith({
      url: POSTHOG_TRACES_URL,
      headers: {
        Authorization: `Bearer ${POSTHOG_API_KEY}`,
      },
    });
    expect(OTLPLogExporter).toHaveBeenCalledOnce();
    expect(OTLPLogExporter).toHaveBeenCalledWith();
  });

  it("only configures trace processors and auto instrumentations when only traces endpoint exists", async () => {
    const { startInstrumentation } = await import("./instrumentation.ts");

    startInstrumentation({
      OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: "http://localhost:4318/v1/traces",
    });

    const config = vi.mocked(NodeSDK).mock.calls.at(-1)?.[0];
    expect(config?.spanProcessors).toHaveLength(2);
    expect(config?.logRecordProcessors).toHaveLength(0);
    expect(config?.metricReaders).toEqual([]);
    expect(config?.instrumentations).toEqual([mockAutoInstrumentations]);
    expect(getNodeAutoInstrumentations).toHaveBeenCalledOnce();
  });

  it("only configures log processors when only logs endpoint exists", async () => {
    const { startInstrumentation } = await import("./instrumentation.ts");

    startInstrumentation({
      OTEL_EXPORTER_OTLP_LOGS_ENDPOINT: "http://localhost:4318/v1/logs",
    });

    const config = vi.mocked(NodeSDK).mock.calls.at(-1)?.[0];
    expect(config?.spanProcessors).toHaveLength(0);
    expect(config?.logRecordProcessors).toHaveLength(1);
    expect(config?.instrumentations).toEqual([]);
    expect(getNodeAutoInstrumentations).not.toHaveBeenCalled();
  });

  it("configures metric reader when only metrics endpoint exists", async () => {
    const { startInstrumentation } = await import("./instrumentation.ts");

    const sdk = startInstrumentation({
      OTEL_EXPORTER_OTLP_METRICS_ENDPOINT: "http://localhost:4318/v1/metrics",
    });

    const config = vi.mocked(NodeSDK).mock.calls.at(-1)?.[0];
    expect(config?.spanProcessors).toHaveLength(0);
    expect(config?.logRecordProcessors).toHaveLength(0);
    expect(config?.metricReaders).toHaveLength(1);
    expect(config?.instrumentations).toEqual([]);
    expect(PeriodicExportingMetricReader).toHaveBeenCalledWith(
      expect.objectContaining({
        exporter: expect.any(OTLPMetricExporter),
        exportIntervalMillis: 30_000,
      }),
    );
    await sdk?.shutdown();
  });

  it("registers SIGTERM and SIGINT handlers that call sdk.shutdown", async () => {
    const { startInstrumentation } = await import("./instrumentation.ts");

    startInstrumentation({ OTEL_EXPORTER_OTLP_ENDPOINT: "http://localhost:4318" });

    expect(process.listenerCount("SIGTERM")).toBe(sigTermCountBefore + 1);
    expect(process.listenerCount("SIGINT")).toBe(sigIntCountBefore + 1);

    const sigTermHandler = process.listeners("SIGTERM").at(-1);
    expect(sigTermHandler).toBeDefined();
    if (typeof sigTermHandler === "function") {
      sigTermHandler("SIGTERM");
    }
    expect(mockShutdown).toHaveBeenCalledOnce();
  });
});
