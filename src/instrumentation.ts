import { channel } from "node:diagnostics_channel";
import { AxiomLogExporter } from "@dofek/telemetry";
import { getNodeAutoInstrumentations } from "@opentelemetry/auto-instrumentations-node";
import { OTLPLogExporter } from "@opentelemetry/exporter-logs-otlp-http";
import { OTLPMetricExporter } from "@opentelemetry/exporter-metrics-otlp-proto";
import { OTLPTraceExporter } from "@opentelemetry/exporter-trace-otlp-proto";
import { resourceFromAttributes } from "@opentelemetry/resources";
import { BatchLogRecordProcessor, type LogRecordProcessor } from "@opentelemetry/sdk-logs";
import { PeriodicExportingMetricReader } from "@opentelemetry/sdk-metrics";
import { NodeSDK } from "@opentelemetry/sdk-node";
import { BatchSpanProcessor, type SpanProcessor } from "@opentelemetry/sdk-trace";
import { ATTR_SERVICE_NAME } from "@opentelemetry/semantic-conventions";
import { AiContextSpanProcessor, registerAiTelemetry } from "./lib/ai-observability.ts";
import { PostHogAiSpanProcessor } from "./lib/posthog-ai-observability.ts";
import {
  POSTHOG_API_KEY,
  POSTHOG_HOST,
  POSTHOG_LOGS_URL,
  POSTHOG_TRACES_URL,
} from "./lib/posthog-config.ts";
import { TELEMETRY_REDACTED_QUERY_PARAMS, telemetryHttpAttributes } from "./lib/telemetry-url.ts";

const brevoRequestChannel = channel("undici:client:sendHeaders");
const observedBrevoSockets = new WeakSet<object>();
const brevoRequestTimings = new WeakMap<object, { socketReused: boolean; startedAt: number }>();
let brevoRequestChannelSubscribed = false;

function recordBrevoRequestStart(message: unknown): void {
  if (
    typeof message !== "object" ||
    message === null ||
    !("request" in message) ||
    !("socket" in message)
  )
    return;
  const { request, socket } = message;
  if (
    typeof request !== "object" ||
    request === null ||
    typeof socket !== "object" ||
    socket === null
  ) {
    return;
  }
  if (!("origin" in request) || request.origin !== "https://api.brevo.com") return;

  const socketReused = observedBrevoSockets.has(socket);
  observedBrevoSockets.add(socket);
  brevoRequestTimings.set(request, { socketReused, startedAt: performance.now() });
}

function enableBrevoRequestTiming(): void {
  if (brevoRequestChannelSubscribed) return;
  brevoRequestChannel.subscribe(recordBrevoRequestStart);
  brevoRequestChannelSubscribed = true;
}

function isProductionDeployment(environment: string | undefined): boolean {
  return environment === "prod" || environment === "production";
}

function createSpanProcessors(
  env: Record<string, string | undefined>,
  exportPostHog: boolean,
): SpanProcessor[] {
  const endpoint = env.OTEL_EXPORTER_OTLP_ENDPOINT;
  const tracesEndpoint = env.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT;
  const hasAxiomTraceExport = Boolean(endpoint || tracesEndpoint);
  const hasPostHogTraceExport =
    exportPostHog &&
    (isProductionDeployment(env.DEPLOY_ENVIRONMENT) ||
      (env.NODE_ENV === "production" && hasAxiomTraceExport));

  if (!hasAxiomTraceExport && !hasPostHogTraceExport) {
    return [];
  }

  const processors: SpanProcessor[] = [new AiContextSpanProcessor()];

  if (hasAxiomTraceExport) {
    processors.push(new BatchSpanProcessor({ exporter: new OTLPTraceExporter() }));
  }

  if (hasPostHogTraceExport) {
    processors.push(
      new BatchSpanProcessor({
        exporter: new OTLPTraceExporter({
          url: POSTHOG_TRACES_URL,
          headers: {
            Authorization: `Bearer ${POSTHOG_API_KEY}`,
          },
        }),
      }),
    );
    processors.push(
      new PostHogAiSpanProcessor({
        projectToken: POSTHOG_API_KEY,
        host: POSTHOG_HOST,
      }),
    );
  }

  return processors;
}

function createLogRecordProcessors(
  env: Record<string, string | undefined>,
  exportPostHog: boolean,
): LogRecordProcessor[] {
  const endpoint = env.OTEL_EXPORTER_OTLP_ENDPOINT;
  const logsEndpoint = env.OTEL_EXPORTER_OTLP_LOGS_ENDPOINT;
  const hasAxiomLogExport = Boolean(endpoint || logsEndpoint);
  const hasPostHogLogExport = exportPostHog && isProductionDeployment(env.DEPLOY_ENVIRONMENT);

  const processors: LogRecordProcessor[] = [];

  if (hasAxiomLogExport) {
    processors.push(
      new BatchLogRecordProcessor({
        exporter: new AxiomLogExporter(new OTLPLogExporter()),
      }),
    );
  }

  if (hasPostHogLogExport) {
    processors.push(
      new BatchLogRecordProcessor({
        exporter: new OTLPLogExporter({
          url: POSTHOG_LOGS_URL,
          headers: {
            Authorization: `Bearer ${POSTHOG_API_KEY}`,
          },
        }),
      }),
    );
  }

  return processors;
}

/**
 * Starts OpenTelemetry instrumentation when a telemetry export is configured
 * (OTLP env vars or a production PostHog export). Returns the SDK instance for
 * shutdown, or undefined if OTel is disabled.
 */
export function startInstrumentation(
  env: Record<string, string | undefined> = process.env,
  {
    shutdownOnSignal = true,
    exportPostHog = true,
  }: { shutdownOnSignal?: boolean; exportPostHog?: boolean } = {},
): NodeSDK | undefined {
  const endpoint = env.OTEL_EXPORTER_OTLP_ENDPOINT;
  const metricsEndpoint = env.OTEL_EXPORTER_OTLP_METRICS_ENDPOINT;

  const spanProcessors = createSpanProcessors(env, exportPostHog);
  const hasTraceExport = spanProcessors.length > 0;
  const logRecordProcessors = createLogRecordProcessors(env, exportPostHog);
  const hasLogExport = logRecordProcessors.length > 0;
  const hasMetricExport = Boolean(endpoint || metricsEndpoint);
  if (!hasTraceExport && !hasLogExport && !hasMetricExport) {
    return undefined;
  }

  if (hasTraceExport) {
    registerAiTelemetry();
    enableBrevoRequestTiming();
  }

  const serviceName = env.OTEL_SERVICE_NAME ?? "dofek";

  const sdk = new NodeSDK({
    resource: resourceFromAttributes({
      [ATTR_SERVICE_NAME]: serviceName,
    }),
    spanProcessors,
    logRecordProcessors,
    metricReaders: hasMetricExport
      ? [
          new PeriodicExportingMetricReader({
            exporter: new OTLPMetricExporter(),
            exportIntervalMillis: 30_000,
          }),
        ]
      : [],
    instrumentations: [
      // Winston logs are bridged via @opentelemetry/winston-transport in logger.ts
      ...(hasTraceExport
        ? [
            getNodeAutoInstrumentations({
              "@opentelemetry/instrumentation-winston": { enabled: false },
              "@opentelemetry/instrumentation-http": {
                redactedQueryParams: TELEMETRY_REDACTED_QUERY_PARAMS,
                // The installed SDK's native redactedQueryParams covers client URLs only.
                startIncomingSpanHook: (request) => {
                  const scheme =
                    "encrypted" in request.socket && request.socket.encrypted ? "https" : "http";
                  const origin = request.headers.host ? `${scheme}://${request.headers.host}` : "";
                  return telemetryHttpAttributes(`${origin}${request.url ?? "/"}`);
                },
                startOutgoingSpanHook: (request) => {
                  const host = request.hostname ?? request.host ?? "";
                  const port = request.port ? `:${request.port}` : "";
                  return telemetryHttpAttributes(
                    `${request.protocol ?? "http:"}//${host}${port}${request.path ?? "/"}`,
                  );
                },
              },
              "@opentelemetry/instrumentation-undici": {
                startSpanHook: (request) =>
                  telemetryHttpAttributes(`${request.origin}${request.path}`),
                responseHook: (span, { request }) => {
                  const timing = brevoRequestTimings.get(request);
                  if (!timing) return;
                  brevoRequestTimings.delete(request);
                  span.setAttribute("http.request.socket_reused", timing.socketReused);
                  span.setAttribute(
                    "http.request.write_to_response_headers_ms",
                    performance.now() - timing.startedAt,
                  );
                },
              },
            }),
          ]
        : []),
    ],
  });

  sdk.start();

  if (shutdownOnSignal) {
    const shutdown = () => sdk.shutdown().catch(console.error);
    process.on("SIGTERM", shutdown);
    process.on("SIGINT", shutdown);
  }

  return sdk;
}
