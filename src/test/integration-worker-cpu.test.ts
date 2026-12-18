import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  execFileSync: vi.fn(),
  readFileSync: vi.fn(),
  writeSync: vi.fn(),
  now: vi.fn(),
}));

vi.mock("node:child_process", () => ({ execFileSync: mocks.execFileSync }));
vi.mock("node:fs", () => ({
  default: { readFileSync: mocks.readFileSync, writeSync: mocks.writeSync },
}));
vi.mock("node:perf_hooks", () => ({ performance: { now: mocks.now } }));

function statSample(name: string, [user, system, childUser, childSystem]: number[]) {
  const fields = Array.from({ length: 15 }, () => "0");
  fields[0] = "S";
  fields[11] = String(user);
  fields[12] = String(system);
  fields[13] = String(childUser);
  fields[14] = String(childSystem);
  return `123 (${name}) ${fields.join(" ")}`;
}

async function loadMeasurement() {
  vi.resetModules();
  return import("./integration-worker-cpu.ts");
}

describe("integration worker CPU measurement", () => {
  beforeEach(() => {
    mocks.execFileSync.mockReset().mockReturnValue("100\n");
    mocks.readFileSync.mockReset();
    mocks.writeSync.mockReset();
    mocks.now.mockReset().mockReturnValueOnce(100).mockReturnValueOnce(125);
  });

  it("reports only numeric deltas and caches the tick rate across measurements", async () => {
    mocks.readFileSync
      .mockReturnValueOnce(statSample("private sentinel ) with spaces", [10, 20, 3, 4]))
      .mockReturnValueOnce(statSample("private sentinel ) with spaces", [17, 28, 5, 8]))
      .mockReturnValueOnce(statSample("second command", [1, 2, 0, 0]))
      .mockReturnValueOnce(statSample("second command", [4, 6, 0, 0]));
    mocks.now
      .mockReset()
      .mockReturnValueOnce(100)
      .mockReturnValueOnce(125)
      .mockReturnValueOnce(200)
      .mockReturnValueOnce(225);

    const { startWorkerCpuMeasurement } = await loadMeasurement();
    startWorkerCpuMeasurement()();
    startWorkerCpuMeasurement()();

    expect(mocks.execFileSync).toHaveBeenCalledTimes(1);
    expect(mocks.execFileSync).toHaveBeenCalledWith("getconf", ["CLK_TCK"], { encoding: "utf8" });
    const lines = mocks.writeSync.mock.calls.map(([, line]) => JSON.parse(line));
    expect(lines).toEqual([
      { event: "worker.cpu", workerTicks: 15, childTicks: 6, ticksPerSecond: 100, elapsedMs: 25 },
      { event: "worker.cpu", workerTicks: 7, childTicks: 0, ticksPerSecond: 100, elapsedMs: 25 },
    ]);
    expect(Object.keys(lines[0]).sort()).toEqual(
      ["event", "workerTicks", "childTicks", "ticksPerSecond", "elapsedMs"].sort(),
    );
    expect(JSON.stringify(lines)).not.toContain("private sentinel");
  });

  it.each(["private malformed rate", "0"])(
    "rejects invalid tick rate %s without exposing it",
    async (rate) => {
      mocks.execFileSync.mockReturnValue(rate);
      const { startWorkerCpuMeasurement } = await loadMeasurement();
      expect(() => startWorkerCpuMeasurement()).toThrow(
        "getconf CLK_TCK returned an invalid value",
      );
      expect(mocks.readFileSync).not.toHaveBeenCalled();
      expect(mocks.writeSync).not.toHaveBeenCalled();
    },
  );

  it("rejects a stat sample without a closing name delimiter", async () => {
    mocks.readFileSync.mockReturnValue("123 private sentinel without delimiter");
    const { startWorkerCpuMeasurement } = await loadMeasurement();
    expect(() => startWorkerCpuMeasurement()).toThrow(
      "Could not parse /proc/self/stat process name",
    );
    expect(mocks.writeSync).not.toHaveBeenCalled();
  });

  it("rejects decreasing CPU counters without writing the sample", async () => {
    mocks.readFileSync
      .mockReturnValueOnce(statSample("private sentinel", [20, 20, 8, 8]))
      .mockReturnValueOnce(statSample("private sentinel", [10, 10, 4, 4]));
    const { startWorkerCpuMeasurement } = await loadMeasurement();
    const finish = startWorkerCpuMeasurement();
    expect(finish).toThrow("Worker CPU measurement produced invalid tick deltas");
    expect(mocks.writeSync).not.toHaveBeenCalled();
  });
});
