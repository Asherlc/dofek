import { describe, expect, it, vi } from "vitest";
import { ZodError } from "zod";
import {
  type AnalyticsMicrobatchQueryClient,
  resolveAnalyticsMicrobatchBounds,
} from "./analytics-microbatch-bounds.ts";

function clickHouseWithRows(
  rows: readonly { scalar_begin: string | null }[],
  sampleBegin: string | null = null,
  sampleTableExists = true,
): AnalyticsMicrobatchQueryClient {
  return {
    query: vi
      .fn()
      .mockResolvedValueOnce({ json: async () => structuredClone(rows) })
      .mockResolvedValueOnce({ json: async () => [{ result: sampleTableExists ? 1 : 0 }] })
      .mockResolvedValueOnce({ json: async () => [{ sample_begin: sampleBegin }] }),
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

    expect(clickHouse.query).toHaveBeenCalledTimes(3);
    expect(clickHouse.query).toHaveBeenCalledWith({
      query: expect.stringContaining("FROM ingest.metric_stream"),
      format: "JSONEachRow",
    });
    expect(clickHouse.query).toHaveBeenCalledWith({
      query: expect.stringContaining("FROM analytics.activity_sensor_sample"),
      format: "JSONEachRow",
    });
    expect(clickHouse.query).toHaveBeenCalledWith({
      query: "EXISTS TABLE analytics.activity_sensor_sample",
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

  it("replays from the earliest published sample key that is out of contract", async () => {
    const clickHouse = clickHouseWithRows([{ scalar_begin: "2025-06-07" }], "2024-03-01");

    await expect(
      resolveAnalyticsMicrobatchBounds(clickHouse, new Date("2026-07-24T00:00:00.000Z")),
    ).resolves.toEqual({
      sensor_scalar_sample_begin: "2025-06-07",
      deduped_sensor_begin: "2025-06-07",
      activity_sensor_sample_begin: "2024-03-01",
    });
  });

  it("uses the scalar source date when the sample table does not exist yet", async () => {
    const clickHouse = clickHouseWithRows([{ scalar_begin: "2025-06-07" }], "2024-03-01", false);

    await expect(
      resolveAnalyticsMicrobatchBounds(clickHouse, new Date("2026-07-24T00:00:00.000Z")),
    ).resolves.toEqual({
      sensor_scalar_sample_begin: "2025-06-07",
      deduped_sensor_begin: "2025-06-07",
      activity_sensor_sample_begin: "2025-06-07",
    });
    expect(clickHouse.query).toHaveBeenCalledTimes(2);
  });

  it("keeps the scalar source date when published sample keys are newer", async () => {
    const clickHouse = clickHouseWithRows([{ scalar_begin: "2025-06-07" }], "2026-01-01");

    await expect(
      resolveAnalyticsMicrobatchBounds(clickHouse, new Date("2026-07-24T00:00:00.000Z")),
    ).resolves.toEqual({
      sensor_scalar_sample_begin: "2025-06-07",
      deduped_sensor_begin: "2025-06-07",
      activity_sensor_sample_begin: "2025-06-07",
    });
  });

  it.each([
    {
      name: "missing existence row",
      existenceRows: [],
      replayRows: [{ sample_begin: null }],
      issuePath: [],
    },
    {
      name: "invalid existence result",
      existenceRows: [{ result: 2 }],
      replayRows: [{ sample_begin: null }],
      issuePath: [0, "result"],
    },
    { name: "missing replay row", existenceRows: [{ result: 1 }], replayRows: [], issuePath: [] },
    {
      name: "invalid replay date",
      existenceRows: [{ result: 1 }],
      replayRows: [{ sample_begin: "not-a-date" }],
      issuePath: [0, "sample_begin"],
    },
  ])(
    "rejects an unexpected ClickHouse response with $name",
    async ({ existenceRows, replayRows, issuePath }) => {
      // Load the module within the test so mutation coverage exercises its schema definitions.
      vi.resetModules();
      const { resolveAnalyticsMicrobatchBounds: resolveBounds } = await import(
        "./analytics-microbatch-bounds.ts"
      );
      const clickHouse: AnalyticsMicrobatchQueryClient = {
        query: vi
          .fn()
          .mockResolvedValueOnce({ json: async () => [{ scalar_begin: null }] })
          .mockResolvedValueOnce({ json: async () => existenceRows })
          .mockResolvedValueOnce({ json: async () => replayRows }),
      };

      await expect(resolveBounds(clickHouse)).rejects.toMatchObject({
        name: ZodError.name,
        issues: [{ path: issuePath }],
      });
    },
  );
});
