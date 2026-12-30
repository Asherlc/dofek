import { focusManager } from "@tanstack/react-query";
import { httpBatchLink, httpLink, loggerLink, splitLink, type TRPCLink } from "@trpc/client";
import type { AppRouter } from "dofek-server/router";
import { OverviewDisplayTiming } from "./overview-display-timing";
import { SettingsBillingDisplayTiming } from "./settings-billing-display-timing";

export function createMobileTrpcLinks(
  options: Parameters<typeof httpLink<AppRouter>>[0] &
    Parameters<typeof httpBatchLink<AppRouter>>[0],
): TRPCLink<AppRouter>[] {
  const batchLink = httpBatchLink<AppRouter>(options);
  const individualOptions: Parameters<typeof httpLink<AppRouter>>[0] = {
    ...options,
    headers: async (operationOptions) => {
      const headers =
        typeof options.headers === "function"
          ? await options.headers({ ...operationOptions, opList: [operationOptions.op] })
          : options.headers;
      const { op } = operationOptions;
      if (
        op.type === "mutation" &&
        (op.path === "inertialMeasurementUnitSync.pushSamples" ||
          op.path === "whoopBleSync.pushRealtimeData") &&
        typeof op.input === "object" &&
        op.input !== null
      ) {
        const telemetry = Reflect.get(op.input, "telemetry");
        if (typeof telemetry === "object" && telemetry !== null) {
          const batchId = Reflect.get(telemetry, "batchId");
          if (typeof batchId === "string") {
            return { ...headers, "x-dofek-upload-id": batchId };
          }
        }
      }
      return headers ?? {};
    },
  };
  const individualLink = httpLink<AppRouter>(individualOptions);

  const timedIndividualLink: TRPCLink<AppRouter> = (runtime) => (operationOptions) => {
    const { op } = operationOptions;
    const timing = op.context.overviewDisplayWait;
    if (
      op.type !== "query" ||
      (op.path !== "mobileDashboard.dashboardV2" && op.path !== "insights.findings") ||
      !(timing instanceof OverviewDisplayTiming)
    ) {
      return individualLink(runtime)(operationOptions);
    }

    const timedFetch: NonNullable<typeof individualOptions.fetch> = async (input, init) => {
      const startedAt = performance.now();
      timing.onFetchStart(startedAt);
      const response = await (individualOptions.fetch ?? fetch)(input, init);
      timing.onFetchFinished(startedAt, performance.now());
      return response;
    };
    return httpLink<AppRouter>({ ...individualOptions, fetch: timedFetch })(runtime)(
      operationOptions,
    );
  };

  const innerSplitLink = splitLink({
    condition: (operation) =>
      (operation.type === "mutation" &&
        (operation.path === "inertialMeasurementUnitSync.pushSamples" ||
          operation.path === "whoopBleSync.pushRealtimeData")) ||
      (operation.type === "query" &&
        (operation.path === "mobileDashboard.dashboard" ||
          operation.path === "mobileDashboard.dashboardV2" ||
          operation.path === "mobileDashboard.recovery" ||
          operation.path === "mobileDashboard.trainingV2" ||
          operation.path === "recovery.sleepAnalytics" ||
          operation.path === "recovery.workloadRatio" ||
          operation.path === "insights.findings" ||
          operation.path === "insights.compute" ||
          operation.path === "dailyMetrics.hrvBaseline" ||
          operation.path === "activity.byId" ||
          operation.path === "climbing.volumeOverTime" ||
          operation.path === "activitySensorRotation.timelinePage" ||
          operation.path === "calendar.weekListV2")),
    true: timedIndividualLink,
    false: batchLink,
  });

  return [
    loggerLink<AppRouter>({
      logger: (op) => {
        if (op.type !== "query" || op.path !== "billing.status") return;
        const timing = op.context.settingsBillingTiming;
        if (!(timing instanceof SettingsBillingDisplayTiming)) return;
        const { direction } = op;
        if (direction === "up") {
          timing.operationStarted(
            op.id,
            op.context.settingsBillingSelected === false,
            focusManager.isFocused(),
          );
          return;
        }
        const { result } = op;
        if (result instanceof Error) {
          timing.receiveBatchLabel(op.id, undefined);
          return;
        }
        const response = result.context?.response;
        const value =
          response instanceof Response ? response.headers.get("x-dofek-billing-batch") : null;
        timing.receiveBatchLabel(
          op.id,
          value === "solo" || value === "no-significant-lag" || value === "other-procedure-lag"
            ? value
            : undefined,
        );
      },
    }),
    // A one-item batch sends valid JSON when a query omits input
    // and keeps each request independent.
    splitLink({
      condition: (operation) =>
        operation.type === "query" &&
        (operation.path === "sync.providerStats" ||
          operation.path === "sleep.stagesByDate" ||
          operation.path === "recovery.sleepConsistency" ||
          operation.path === "sleep.lateWorkouts"),
      true: httpBatchLink<AppRouter>({ ...options, maxItems: 1 }),
      false: innerSplitLink,
    }),
  ];
}
