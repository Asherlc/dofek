import { guardTrpcHttpResponse } from "@dofek/telemetry/handled-failure";
import { httpBatchLink, httpBatchStreamLink, httpLink, splitLink } from "@trpc/client";
import type { CreateTRPCReact } from "@trpc/react-query";
import { createTRPCReact } from "@trpc/react-query";
import type { AppRouter } from "dofek-server/router";
import posthog from "posthog-js";

export const trpc: CreateTRPCReact<AppRouter, unknown> = createTRPCReact<AppRouter>();

const unbatchedQueryPaths = new Set([
  "recovery.workloadRatio",
  "activitySensorRotation.timelinePage",
]);

async function fetchWithCredentials(
  url: RequestInfo | URL,
  options?: RequestInit,
): Promise<Response> {
  const response = await fetch(url, { ...options, credentials: "include" });
  if (response.status === 401) {
    window.location.href = "/login";
  }
  return guardTrpcHttpResponse(response);
}

export function createTRPCClient() {
  const timezoneHeaders = () => ({
    "x-timezone": Intl.DateTimeFormat().resolvedOptions().timeZone,
  });
  const buildCommonOptions = () => ({
    url: "/api/trpc",
    methodOverride: "POST" as const,
    headers: timezoneHeaders,
    fetch: fetchWithCredentials,
  });

  const streamHeaders = ({
    opList,
  }: {
    opList: ReadonlyArray<{ path: string; context?: Record<string, unknown> }>;
  }) => {
    const headers: Record<string, string> = timezoneHeaders();
    const hasActivity = opList.some(({ path }) => path === "activity.byId");
    const hasTrainingChart = opList.some(
      ({ path }) => path === "pmc.chart" || path === "training.weeklyVolume",
    );
    if (hasActivity && hasTrainingChart) {
      const pathname = window.location.pathname;
      const screen = document.hidden
        ? "hidden"
        : pathname === "/training" || pathname === "/training/"
          ? "training"
          : /^\/activity\/[^/]+\/?$/.test(pathname)
            ? "activity-detail"
            : "other";
      headers["x-training-screen"] = screen;
    }
    const hasOverviewBatch = [
      "dailyMetrics.trends",
      "dailyMetrics.hrvBaseline",
      "insights.compute",
    ].every((path) => opList.some((operation) => operation.path === path));
    if (hasOverviewBatch && posthog.has_opted_out_capturing() === false) {
      const visibilityState =
        typeof document === "undefined" ? undefined : document.visibilityState;
      if (visibilityState === "hidden") {
        headers["x-overview-screen"] = "hidden";
      } else if (visibilityState === "visible") {
        const pathname = typeof window === "undefined" ? undefined : window.location.pathname;
        if (pathname === "/dashboard" || pathname === "/dashboard/") {
          headers["x-overview-screen"] = "overview";
        } else if (pathname) {
          headers["x-overview-screen"] = "other";
        }
      }
    }
    if (
      opList.length === 1 &&
      opList[0]?.path === "processing.status" &&
      typeof document !== "undefined" &&
      document.visibilityState === "visible" &&
      posthog.has_opted_out_capturing() === false
    ) {
      const getProcessingDemand = opList[0].context?.getProcessingDemand;
      if (typeof getProcessingDemand === "function") {
        const demand: unknown = getProcessingDemand();
        if (demand === "waiting" || demand === "refresh") {
          headers["x-processing-demand"] = demand;
        }
      }
    }
    return headers;
  };

  return trpc.createClient({
    links: [
      splitLink({
        condition: (operation) => operation.type === "mutation",
        true: httpBatchLink({
          ...buildCommonOptions(),
        }),
        false: splitLink({
          condition: (operation) =>
            operation.type === "query" && unbatchedQueryPaths.has(operation.path),
          true: httpLink({
            ...buildCommonOptions(),
          }),
          false: httpBatchStreamLink({
            ...buildCommonOptions(),
            headers: streamHeaders,
          }),
        }),
      }),
    ],
  });
}
