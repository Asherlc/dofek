import { describe, expect, it } from "vitest";
import {
  mixedOverviewProviderTransportMode,
  projectOverviewProviderTransportMode,
  projectSyncProvidersCacheTiming,
  snapshotSyncProvidersTiming,
} from "./overview-provider-timing.ts";

describe("Overview provider timing", () => {
  it.each([
    [null, "dailyMetrics.trends", "buffered"],
    [null, "dailyMetrics.hrvBaseline", "buffered"],
    ["application/jsonl", "dailyMetrics.trends", "streamed"],
    ["application/jsonl", "dailyMetrics.hrvBaseline", "streamed"],
  ] as const)("classifies mixed batch %s with %s", (accept, overview, expected) => {
    const mode = projectOverviewProviderTransportMode({ isBatchCall: true, accept });
    expect(mixedOverviewProviderTransportMode(mode, ["sync.providers", overview])).toBe(expected);
  });

  it("does not project transport for a single request", () => {
    expect(
      projectOverviewProviderTransportMode({ isBatchCall: false, accept: "application/jsonl" }),
    ).toBeUndefined();
  });

  it.each([
    [undefined, ["sync.providers", "dailyMetrics.trends"]],
    ["streamed", ["dailyMetrics.trends"]],
    ["buffered", ["sync.providers", "sync.syncStatus"]],
    ["streamed", ["unrelated.procedure"]],
  ] as const)("omits transport mode for %s and paths %j", (mode, paths) => {
    expect(mixedOverviewProviderTransportMode(mode, paths)).toBeUndefined();
  });

  it("projects fixed provider fields and snapshots sub-500 resolver timing", () => {
    const cacheTiming = {
      hit: false,
      lookupMs: 7,
      cacheKey: "synthetic-private-cache-key",
    };
    const resolverTiming = {
      readsMs: 400,
      lastCompletedRead: "lastSyncTimesMs" as const,
      privateValue: "synthetic-private-provider-value",
    };
    const snapshot = snapshotSyncProvidersTiming(resolverTiming);
    resolverTiming.readsMs = 900;

    expect(
      JSON.parse(
        JSON.stringify({
          cache: projectSyncProvidersCacheTiming(cacheTiming),
          resolver: snapshot,
        }),
      ),
    ).toEqual({
      cache: { hit: false, lookupMs: 7 },
      resolver: { readsMs: 400, lastCompletedRead: "lastSyncTimesMs" },
    });
  });
});
