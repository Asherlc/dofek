import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { logger } from "../logger.ts";
import { activeProcedure } from "../trpc-timing.ts";
import { measureActivityChartRead } from "./activity-chart-read-timing.ts";
import { getActivityHeartRateContext } from "./activity-heart-rate-context.ts";
import type { ActivitySensorWindow } from "./activity-sensor-types.ts";
import { ClickHouseActivitySensorStore } from "./clickhouse-activity-sensor-store.ts";

const window: ActivitySensorWindow = {
  activityId: "22222222-2222-2222-2222-222222222222",
  userId: "11111111-1111-1111-1111-111111111111",
  startedAt: "2024-01-15T10:00:00.000Z",
  endedAt: "2024-01-15T11:00:00.000Z",
  providerType: null,
  memberActivityIds: ["22222222-2222-2222-2222-222222222222"],
};
const row = {
  recorded_at: "2024-01-15T10:00:00.000Z",
  heart_rate: 140,
  power: null,
  speed: null,
  cadence: null,
  altitude: null,
  lat: null,
  lng: null,
  skin_temperature: null,
  skin_temperature_recorded_at: null,
};

function store(
  summary: string | string[] | undefined,
  rows = [row],
  bodyGate?: Promise<void>,
  bodyStarted?: () => void,
) {
  const json = vi.fn().mockImplementation(async () => {
    bodyStarted?.();
    if (bodyGate) await bodyGate;
    vi.advanceTimersByTime(7);
    return rows;
  });
  const query = vi.fn().mockImplementation(async () => {
    vi.advanceTimersByTime(11);
    return {
      json,
      ...(summary === undefined ? {} : { response_headers: { "x-clickhouse-summary": summary } }),
    };
  });
  return { store: new ClickHouseActivitySensorStore({ command: vi.fn(), query }), query };
}

function run<T>(path: string, operation: () => Promise<T>) {
  return activeProcedure.run({ path, startedAt: Date.now(), isQuery: true }, operation);
}

function info() {
  return vi.spyOn(logger, "info").mockReturnValue(logger);
}

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("activity chart ClickHouse timing", () => {
  it("records safe stream timings without changing rows", async () => {
    const log = info();
    const getRecordedAt = vi.fn(() => {
      vi.advanceTimersByTime(3);
      return "2024-01-15 10:00:00.000";
    });
    const { store: timedStore } = store(JSON.stringify({ elapsed_ns: "5000000" }), [
      {
        ...row,
        get recorded_at() {
          return getRecordedAt();
        },
      },
    ]);
    vi.advanceTimersByTime(13);
    const result = await run("activity.stream", () =>
      measureActivityChartRead(() => timedStore.getStream(window, 500)),
    );
    expect(result).toStrictEqual([{ ...row, recorded_at: "2024-01-15T10:00:00.000Z" }]);
    expect(log.mock.calls).toStrictEqual([
      [
        "activity.chart_read",
        {
          procedure: "activity.stream",
          durationMs: 21,
          queryMs: 11,
          bodyAndJsonMs: 7,
          mapRowsMs: 3,
          clickHouseElapsedMs: 5,
        },
      ],
    ]);
    expect(getRecordedAt).toHaveBeenCalled();
  });

  it("times context through its own chart wrapper", async () => {
    const log = info();
    const { store: sensorStore } = store(JSON.stringify({ elapsed_ns: "5000000" }));
    const result = await run("activity.heartRateContext", () =>
      getActivityHeartRateContext(sensorStore, window, 500, "whoop"),
    );
    expect(result.points).toStrictEqual([{ recordedAt: row.recorded_at, value: 140 }]);
    expect(log.mock.calls).toStrictEqual([
      [
        "activity.chart_read",
        {
          procedure: "activity.heartRateContext",
          durationMs: 18,
          queryMs: 11,
          bodyAndJsonMs: 7,
          mapRowsMs: 0,
          clickHouseElapsedMs: 5,
        },
      ],
    ]);
  });

  it.each([
    undefined,
    "not-json",
    JSON.stringify({ read_rows: "1" }),
    JSON.stringify({ elapsed_ns: "nope" }),
    JSON.stringify({ elapsed_ns: "-1" }),
    JSON.stringify({ elapsed_ns: "9007199254740992" }),
  ])("omits unusable ClickHouse elapsed time for %s", async (summary) => {
    const log = info();
    const { store: sensorStore } = store(summary);
    await run("activity.stream", () =>
      measureActivityChartRead(() => sensorStore.getStream(window, 500)),
    );
    expect(log.mock.calls[0]?.[1]).not.toHaveProperty("clickHouseElapsedMs");
  });

  it("omits ClickHouse elapsed time for duplicate summary headers", async () => {
    const log = info();
    const { store: sensorStore } = store([JSON.stringify({ elapsed_ns: "5000000" })]);
    await run("activity.stream", () =>
      measureActivityChartRead(() => sensorStore.getStream(window, 500)),
    );
    expect(log.mock.calls[0]?.[1]).not.toHaveProperty("clickHouseElapsedMs");
  });

  it("keeps zero elapsed time and preserves a body rejection", async () => {
    const log = info();
    const failure = new Error("synthetic body failure");
    const json = vi.fn().mockRejectedValue(failure);
    const query = vi.fn().mockResolvedValue({
      json,
      response_headers: { "x-clickhouse-summary": JSON.stringify({ elapsed_ns: "0" }) },
    });
    const sensorStore = new ClickHouseActivitySensorStore({ command: vi.fn(), query });
    await expect(
      run("activity.stream", () =>
        measureActivityChartRead(() => sensorStore.getStream(window, 500)),
      ),
    ).rejects.toBe(failure);
    expect(log.mock.calls[0]?.[1]).toMatchObject({
      procedure: "activity.stream",
      clickHouseElapsedMs: 0,
    });
    expect(log.mock.calls[0]?.[1]).not.toHaveProperty("bodyAndJsonMs");
  });

  it("does not record timings for unscoped reads", async () => {
    const log = info();
    const { store: sensorStore } = store(JSON.stringify({ elapsed_ns: "5000000" }));
    await sensorStore.getStream(window, 500);
    expect(log.mock.calls).toStrictEqual([]);
  });

  it("isolates ClickHouse timings across overlapping reads", async () => {
    const log = info();
    const firstGate = Promise.withResolvers<void>();
    const secondGate = Promise.withResolvers<void>();
    const firstStarted = Promise.withResolvers<void>();
    const secondStarted = Promise.withResolvers<void>();
    const first = store(
      JSON.stringify({ elapsed_ns: "3000000" }),
      [row],
      firstGate.promise,
      firstStarted.resolve,
    );
    const second = store(
      JSON.stringify({ elapsed_ns: "9000000" }),
      [row],
      secondGate.promise,
      secondStarted.resolve,
    );
    const firstRead = run("activity.stream", () =>
      measureActivityChartRead(() => first.store.getStream(window, 500)),
    );
    const secondRead = run("activity.stream", () =>
      measureActivityChartRead(() => second.store.getStream(window, 500)),
    );
    await Promise.all([firstStarted.promise, secondStarted.promise]);
    firstGate.resolve();
    secondGate.resolve();
    await Promise.all([firstRead, secondRead]);
    expect(log.mock.calls).toHaveLength(2);
    expect(log.mock.calls[0]?.[1]).toMatchObject({ clickHouseElapsedMs: 3 });
    expect(log.mock.calls[1]?.[1]).toMatchObject({ clickHouseElapsedMs: 9 });
  });
});
