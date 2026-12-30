import { AxiomLogExporter } from "@dofek/telemetry";
import type { DisplayWaitEvent } from "@dofek/telemetry/display-wait";
import { classifyHandledFailure } from "@dofek/telemetry/handled-failure";
import { SeverityNumber } from "@opentelemetry/api-logs";
import { OTLPLogExporter } from "@opentelemetry/exporter-logs-otlp-http";
import { resourceFromAttributes } from "@opentelemetry/resources";
import { BatchLogRecordProcessor, LoggerProvider } from "@opentelemetry/sdk-logs";
import { ATTR_SERVICE_NAME } from "@opentelemetry/semantic-conventions";
import * as Sentry from "@sentry/react-native";
import Constants from "expo-constants";
import { randomUUID } from "expo-crypto";
import * as Device from "expo-device";
import * as Updates from "expo-updates";
import PostHog from "posthog-react-native";
import { Platform } from "react-native";
import { shouldSuppressBackgroundTransientNetworkError } from "./health-kit-errors";
import type { OverviewDisplayTimingFields } from "./overview-display-timing";
import type { BillingBatchLabel } from "./settings-billing-display-timing";
import { syncLogDiagnostics } from "./sync-log-diagnostics";
import { getVersionHeaders } from "./version-headers";

const SENTRY_DSN: string | undefined = process.env.EXPO_PUBLIC_SENTRY_DSN;
const SENTRY_RELEASE: string | undefined = process.env.EXPO_PUBLIC_SENTRY_RELEASE;
const SENTRY_DIST: string | undefined = process.env.EXPO_PUBLIC_SENTRY_DIST;
const OTEL_ENDPOINT: string | undefined = process.env.EXPO_PUBLIC_OTEL_ENDPOINT;
const OTEL_HEADERS: string | undefined = process.env.EXPO_PUBLIC_OTEL_HEADERS;
const POSTHOG_API_KEY = "phc_GsvyihTLSXrWGKYYGz84m44nuT59kYEwEXNnI0JICtg";
const POSTHOG_HOST = "https://us.i.posthog.com";
const POSTHOG_LOGS_URL = `${POSTHOG_HOST}/i/v1/logs`;

let initialized = false;
let loggerProvider: LoggerProvider | undefined;
let posthogClient: PostHog | undefined;
let currentTelemetryRoute: string | undefined;
let currentTelemetryUserId: string | undefined;
let telemetrySessionGeneration = 0;
let runtimeContext: Record<string, string> | undefined;

function getRuntimeContext(): Record<string, string> {
  if (!runtimeContext) {
    const versionHeaders = getVersionHeaders();
    runtimeContext = {
      appVersion: versionHeaders["x-app-version"],
      appBuild:
        Constants.platform?.ios?.buildNumber ??
        Constants.platform?.android?.versionCode?.toString() ??
        "unknown",
      assetsVersion: versionHeaders["x-assets-version"],
      runtimeVersion: Updates.runtimeVersion ?? "unknown",
      runtimeId: randomUUID(),
    };
  }
  return runtimeContext;
}

function correlateContext(data: Record<string, unknown> = {}): Record<string, unknown> {
  const context = { ...data, ...getRuntimeContext() };
  if (data.anonymous === true) {
    delete context.userId;
    delete context.route;
    delete context.runtimeId;
    return context;
  }
  if (currentTelemetryUserId && data.retiredLifetime !== true) {
    context.userId = currentTelemetryUserId;
  } else {
    delete context.userId;
  }
  return context;
}

const uuidRouteSegment =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const numericRouteSegment = /^\d+$/;

function normalizeTelemetryRoute(route: string | null | undefined): string | undefined {
  if (!route || route.trim().length === 0) {
    return undefined;
  }

  const path = route.trim().split(/[?#]/, 1)[0];
  if (!path) {
    return undefined;
  }

  const normalizedPath = path.startsWith("/") ? path : `/${path}`;
  return normalizedPath
    .split("/")
    .map((segment) =>
      uuidRouteSegment.test(segment) || numericRouteSegment.test(segment) ? ":id" : segment,
    )
    .join("/");
}

export function setTelemetryRoute(route: string | null | undefined): void {
  currentTelemetryRoute = normalizeTelemetryRoute(route);
}

function parseHeaders(raw: string): Record<string, string> {
  const headers: Record<string, string> = {};
  for (const pair of raw.split(",")) {
    const index = pair.indexOf("=");
    if (index > 0) {
      headers[pair.slice(0, index).trim()] = pair.slice(index + 1).trim();
    }
  }
  return headers;
}

function sanitizeLogAttributes(
  data?: Record<string, unknown>,
): Record<string, string | number | boolean> | undefined {
  if (!data) {
    return undefined;
  }

  const attributes: Record<string, string | number | boolean> = {};
  for (const [key, value] of Object.entries(data)) {
    if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") {
      attributes[key] = value;
    }
  }
  return Object.keys(attributes).length > 0 ? attributes : undefined;
}

function sentryBreadcrumbLevel(severityText: string): "info" | "warning" | "error" {
  switch (severityText) {
    case "ERROR":
      return "error";
    case "WARN":
      return "warning";
    default:
      return "info";
  }
}

function createLogProcessors(): BatchLogRecordProcessor[] {
  const processors: BatchLogRecordProcessor[] = [];

  if (OTEL_ENDPOINT) {
    processors.push(
      new BatchLogRecordProcessor({
        exporter: new AxiomLogExporter(
          new OTLPLogExporter({
            url: OTEL_ENDPOINT,
            headers: OTEL_HEADERS ? parseHeaders(OTEL_HEADERS) : undefined,
          }),
        ),
      }),
    );
  }

  if (!__DEV__) {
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

type TelemetryUser = {
  id: string;
  email: string | null;
  name: string;
};

export function identifyUser(user: TelemetryUser): void {
  telemetrySessionGeneration += 1;
  currentTelemetryUserId = user.id;
  Sentry.setUser({ id: user.id });
  posthogClient?.identify(user.id, {
    email: user.email,
    name: user.name,
  });
}

export function resetUser(): void {
  telemetrySessionGeneration += 1;
  currentTelemetryUserId = undefined;
  Sentry.setUser(null);
  posthogClient?.reset();
  posthogClient?.register({ service: "dofek-mobile", ...getRuntimeContext() });
}

/** Capture a check that retires async telemetry when the authenticated session changes. */
export function captureTelemetrySessionGuard(): () => boolean {
  const generation = telemetrySessionGeneration;
  return () => generation === telemetrySessionGeneration;
}

export function initTelemetry() {
  if (initialized) {
    return;
  }
  initialized = true;

  if (!SENTRY_DSN) {
    throw new Error("EXPO_PUBLIC_SENTRY_DSN is not set — Sentry cannot initialize");
  }

  // Limit the opt-out to iOS Simulators: expo-device reports isDevice=false there,
  // but true on web, so other platforms keep their existing Sentry behavior.
  if (Platform.OS !== "ios" || Device.isDevice) {
    Sentry.init({
      autoInitializeNativeSdk: false,
      dsn: SENTRY_DSN,
      ...(SENTRY_RELEASE ? { release: SENTRY_RELEASE } : {}),
      ...(SENTRY_DIST ? { dist: SENTRY_DIST } : {}),
      debug: __DEV__,
      enableJsHangTracking: true,
      // The V2 tracker covers watchdog terminations during foreground hangs that
      // the legacy tracker can report only as an app hang.
      _experiments: { enableWatchdogTerminationsV2: true },
      tracesSampler: ({ name, inheritOrSampleWith }) =>
        name === "App Start" || name === "Mobile Startup" ? 1 : inheritOrSampleWith(0),
    });
  }

  if (!__DEV__) {
    posthogClient = new PostHog(POSTHOG_API_KEY, {
      host: POSTHOG_HOST,
      // Installing expo-device resolves PostHog's optional peer, so the SDK
      // starts emitting device/OS app properties that were previously absent.
      // Drop only those newly populated fields to keep the existing telemetry
      // payload; every other app property (app version, locale, device type,
      // ...) is preserved.
      customAppProperties: (properties) => {
        const withoutExpoDeviceProperties = { ...properties };
        delete withoutExpoDeviceProperties.$device_manufacturer;
        delete withoutExpoDeviceProperties.$device_name;
        delete withoutExpoDeviceProperties.$os_name;
        delete withoutExpoDeviceProperties.$os_version;
        delete withoutExpoDeviceProperties.$is_emulator;
        return withoutExpoDeviceProperties;
      },
      errorTracking: {
        // Autocapture only genuine crashes. Console autocapture is
        // intentionally omitted: React logs recoverable, handled warnings
        // (e.g. "Element type is invalid") via console.error, and our own
        // logger.error writes to console.error too, so capturing the console
        // would mint inbox issues for handled dev-grade warnings and
        // duplicate every error we already report via captureException.
        autocapture: {
          uncaughtExceptions: true,
          unhandledRejections: true,
        },
      },
    });
    posthogClient.register({ service: "dofek-mobile", ...getRuntimeContext() });
  }

  const logProcessors = createLogProcessors();
  if (logProcessors.length > 0) {
    const resource = resourceFromAttributes({
      [ATTR_SERVICE_NAME]: "dofek-mobile",
    });

    loggerProvider = new LoggerProvider({
      resource,
      processors: logProcessors,
    });
  }
}

function sanitizePostHogProperties(
  data: Record<string, unknown>,
): Record<string, string | number | boolean | null> {
  const properties: Record<string, string | number | boolean | null> = {};
  for (const [key, value] of Object.entries(data)) {
    if (
      typeof value === "string" ||
      typeof value === "number" ||
      typeof value === "boolean" ||
      value === null
    ) {
      properties[key] = value;
    }
  }
  return properties;
}

export type CaptureExceptionOptions = {
  reportToErrorTracking?: boolean;
  sentryAlreadyReported?: boolean;
  tags?: Record<string, string>;
};

export function captureException(
  error: unknown,
  context: Record<string, unknown> = {},
  options: CaptureExceptionOptions = {},
) {
  const retiredLifetime = context.retiredLifetime === true;
  const hasExplicitRoute = typeof context.route === "string";
  const explicitRoute =
    typeof context.route === "string" ? normalizeTelemetryRoute(context.route) : undefined;
  const telemetryContext = correlateContext(
    hasExplicitRoute || (!retiredLifetime && currentTelemetryRoute)
      ? { ...context, route: hasExplicitRoute ? explicitRoute : currentTelemetryRoute }
      : context,
  );
  const source = typeof context.source === "string" ? context.source : undefined;
  const handledFailure =
    classifyHandledFailure(error, source) ??
    (shouldSuppressBackgroundTransientNetworkError(error, source) ? "background_transport" : null);
  if (handledFailure) {
    if (!retiredLifetime) posthogClient?.capture("handled_failure", { kind: handledFailure });
    emitLog(SeverityNumber.INFO, "INFO", "handled-failure", "Handled operational failure", {
      ...telemetryContext,
      kind: handledFailure,
    });
    return;
  }

  if (source === "apple-health-sync-log") {
    const diagnostic = syncLogDiagnostics(error, context.syncLogOutcome);
    error = diagnostic.error;
    Object.assign(telemetryContext, diagnostic.tags);
    options = { ...options, tags: { ...options.tags, ...diagnostic.tags } };
  }

  const captureToErrorTracking = options.reportToErrorTracking !== false;
  if (captureToErrorTracking && !options.sentryAlreadyReported) {
    if (retiredLifetime) {
      Sentry.captureException(error, (scope) => {
        scope.setUser(null);
        for (const [key, value] of Object.entries(options.tags ?? {})) {
          scope.setTag(key, value);
        }
        if (source) scope.setTag("source", source);
        scope.setExtras(telemetryContext);
        return scope;
      });
    } else {
      Sentry.captureException(error, {
        ...(source || options.tags
          ? { tags: { ...options.tags, ...(source ? { source } : {}) } }
          : {}),
        extra: telemetryContext,
      });
    }
  }
  if (captureToErrorTracking && !retiredLifetime) {
    // PostHog's mobile captureException binds to its current distinct ID;
    // retired failures stay in Sentry and OTel without borrowing that identity.
    posthogClient?.captureException(error, sanitizePostHogProperties(telemetryContext));
  }
  const errorMessage =
    error instanceof Error ? error.message : typeof error === "string" ? error : "Unknown error";
  const attributes =
    error instanceof Error
      ? { ...telemetryContext, errorName: error.name }
      : { ...telemetryContext };
  emitLog(SeverityNumber.ERROR, "ERROR", "exception", errorMessage, attributes);
}

function emitLog(
  severityNumber: SeverityNumber,
  severityText: string,
  category: string,
  message: string,
  data?: Record<string, unknown>,
) {
  const logData =
    typeof data?.route === "string"
      ? { ...data, route: normalizeTelemetryRoute(data.route) }
      : data?.anonymous !== true &&
          data?.retiredLifetime !== true &&
          currentTelemetryRoute &&
          (data === undefined || !("route" in data))
        ? { ...data, route: currentTelemetryRoute }
        : data;
  const sanitizedData = sanitizeLogAttributes(correlateContext(logData));
  if (data?.anonymous !== true) {
    const breadcrumbData = sanitizedData ? { ...sanitizedData } : undefined;
    if (breadcrumbData) delete breadcrumbData.userId;
    Sentry.addBreadcrumb({
      category,
      message,
      level: sentryBreadcrumbLevel(severityText),
      ...(breadcrumbData ? { data: breadcrumbData } : {}),
    });
  }

  if (loggerProvider) {
    const otelLogger = loggerProvider.getLogger(category);
    otelLogger.emit({
      severityNumber,
      severityText,
      body: `[${category}] ${message}`,
      attributes: sanitizedData,
    });
  }
}

/**
 * Structured logger backed by OpenTelemetry.
 *
 * When EXPO_PUBLIC_OTEL_ENDPOINT is set, log records are exported via
 * OTLP/HTTP to the configured collector (e.g. Axiom). In production, logs
 * are also exported to PostHog. Always also writes to console for local
 * development visibility.
 */
export function captureDisplayWait(
  event: DisplayWaitEvent,
  timing?: OverviewDisplayTimingFields,
  billingBatch?: BillingBatchLabel,
): void {
  if (!loggerProvider) {
    return;
  }
  loggerProvider.getLogger("client_display_wait").emit({
    severityNumber: SeverityNumber.INFO,
    severityText: "INFO",
    body: "client_display_wait",
    attributes: {
      surface: event.surface,
      state: event.state,
      outcome: event.outcome,
      duration: event.duration,
      ...(timing
        ? { fetch_duration: timing.fetchDuration, post_fetch_duration: timing.postFetchDuration }
        : {}),
      ...(event.surface === "settings-billing" &&
      event.state === "waiting" &&
      event.outcome === "ready" &&
      billingBatch
        ? { billing_batch: billingBatch }
        : {}),
    },
  });
}

export const logger = {
  info(category: string, message: string, data?: Record<string, unknown>) {
    emitLog(SeverityNumber.INFO, "INFO", category, message, data);
    console.log(`[${category}] ${message}`);
  },
  warn(category: string, message: string, data?: Record<string, unknown>) {
    emitLog(SeverityNumber.WARN, "WARN", category, message, data);
    console.warn(`[${category}] ${message}`);
  },
  error(category: string, message: string, data?: Record<string, unknown>) {
    emitLog(SeverityNumber.ERROR, "ERROR", category, message, data);
    console.error(`[${category}] ${message}`);
  },
};
