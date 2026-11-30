import { describe, expect, it, vi } from "vitest";
import {
  type AnalyticsMicrobatchQueryClient,
  resolveAnalyticsMicrobatchBounds,
} from "./analytics-microbatch-bounds.ts";

function clickHouseWithRows(
  rows: readonly { scalar_begin: string | null }[],
  activityBegin: string | null = null,
): AnalyticsMicrobatchQueryClient {
  return {
    query: vi.fn(async ({ query }: { query: string }) => ({
      json: async () =>
        query.includes("ingest.metric_stream")
          ? structuredClone(rows)
          : [{ activity_begin: activityBegin }],
    })),
  };
}

describe("resolveAnalyticsMicrobatchBounds", () => {
  it("uses the earliest relevant scalar source date", async () => {
    const clickHouse = clickHouseWithRows([
      {
        scalar_begin: "2025-02-03",
      },
    ]);

    await expect(
      resolveAnalyticsMicrobatchBounds(clickHouse, new Date("2026-07-24T12:34:56.000Z")),
    ).resolves.toEqual({
      sensor_scalar_sample_begin: "2025-02-03",
      deduped_sensor_begin: "2025-02-03",
      activity_sensor_sample_begin: "2025-02-03",
    });

    expect(clickHouse.query).toHaveBeenCalledTimes(2);
    expect(clickHouse.query).toHaveBeenCalledWith({
      query: expect.stringContaining("FROM ingest.metric_stream"),
      format: "JSONEachRow",
    });
    expect(clickHouse.query).toHaveBeenCalledWith({
      query: expect.stringContaining("analytics.activity_summary_rows"),
      format: "JSONEachRow",
    });
  });

  it("uses the current UTC day for empty source groups", async () => {
    const clickHouse = clickHouseWithRows([
      {
        scalar_begin: null,
      },
    ]);

    await expect(
      resolveAnalyticsMicrobatchBounds(clickHouse, new Date("2026-07-24T23:59:59.000Z")),
    ).resolves.toEqual({
      sensor_scalar_sample_begin: "2026-07-24",
      deduped_sensor_begin: "2026-07-24",
      activity_sensor_sample_begin: "2026-07-24",
    });
  });

  it("uses a scalar source date when available", async () => {
    const clickHouse = clickHouseWithRows([
      {
        scalar_begin: "2025-06-07",
      },
    ]);

    await expect(
      resolveAnalyticsMicrobatchBounds(clickHouse, new Date("2026-07-24T00:00:00.000Z")),
    ).resolves.toEqual({
      sensor_scalar_sample_begin: "2025-06-07",
      deduped_sensor_begin: "2025-06-07",
      activity_sensor_sample_begin: "2025-06-07",
    });
  });

  it("replays from the earliest activity whose canonical version is not published", async () => {
    const clickHouse = clickHouseWithRows([{ scalar_begin: "2025-06-07" }], "2024-03-01");

    await expect(
      resolveAnalyticsMicrobatchBounds(clickHouse, new Date("2026-07-24T00:00:00.000Z")),
    ).resolves.toEqual({
      sensor_scalar_sample_begin: "2025-06-07",
      deduped_sensor_begin: "2025-06-07",
      activity_sensor_sample_begin: "2024-03-01",
    });
  });
});
