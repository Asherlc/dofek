import { z } from "zod";

const screenSchema = z.enum(["overview", "hidden", "other", "sleep"]);
const demandPaths = [
  "dailyMetrics.trends",
  "dailyMetrics.hrvBaseline",
  "insights.compute",
  "insights.findings",
] as const;
type Demand = "waiting" | "refresh";

interface OverviewRequest {
  screen?: z.infer<typeof screenSchema>;
  demands?: Map<string, Demand>;
}

export function parseOverviewRequest(
  rawScreen: unknown,
  rawDemands: unknown,
  streamed: boolean,
  calls: readonly string[],
): OverviewRequest {
  if (!streamed) return {};
  const screen = screenSchema.safeParse(rawScreen).data;
  if (!screen) return {};

  const counts = new Map<string, number>();
  for (const path of calls) counts.set(path, (counts.get(path) ?? 0) + 1);
  const has = (path: string) => counts.has(path);
  const overviewBatch = [demandPaths[0], demandPaths[1], demandPaths[2]].every(has);
  const insightsPair = has(demandPaths[2]) && has(demandPaths[3]);
  if (screen === "sleep" ? !insightsPair : !overviewBatch && !insightsPair) return {};

  const result: OverviewRequest = { screen };
  if (screen !== "overview" && screen !== "sleep") return result;
  const raw = z.string().safeParse(rawDemands);
  if (!raw.success || !/^[wr-]{4}$/u.test(raw.data)) return result;

  const demands = new Map<string, Demand>();
  for (const [index, path] of demandPaths.entries()) {
    const value = raw.data[index];
    if (counts.get(path) !== 1 || value === "-") continue;
    if (screen === "sleep" && path !== demandPaths[2] && path !== demandPaths[3]) continue;
    demands.set(path, value === "w" ? "waiting" : "refresh");
  }
  if (demands.size > 0) result.demands = demands;
  return result;
}
