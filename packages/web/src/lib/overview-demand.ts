import { useLayoutEffect } from "react";

const demandPaths = [
  "dailyMetrics.trends",
  "dailyMetrics.hrvBaseline",
  "insights.compute",
  "insights.findings",
];

export function useOverviewDemandContext(context: Record<string, unknown>, hasData: boolean): void {
  useLayoutEffect(() => {
    context.overviewDemand = hasData ? "refresh" : "waiting";
    return () => {
      delete context.overviewDemand;
    };
  }, [context, hasData]);
}

export function overviewDemandHeader(
  operations: readonly { path: string; context?: Record<string, unknown> }[],
): string | undefined {
  const counts = new Map<string, number>();
  for (const { path } of operations) counts.set(path, (counts.get(path) ?? 0) + 1);
  const header = demandPaths
    .map((path) => {
      if (counts.get(path) !== 1) return "-";
      const operation = operations.find((candidate) => candidate.path === path);
      const demand = operation?.context?.overviewDemand;
      return demand === "waiting" ? "w" : demand === "refresh" ? "r" : "-";
    })
    .join("");
  return header.includes("w") || header.includes("r") ? header : undefined;
}
