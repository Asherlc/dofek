import { execFileSync } from "node:child_process";
import fs from "node:fs";
import { performance } from "node:perf_hooks";

let ticksPerSecond: number | undefined;

function clockTicksPerSecond() {
  if (ticksPerSecond === undefined) {
    const value = Number(execFileSync("getconf", ["CLK_TCK"], { encoding: "utf8" }).trim());
    if (!Number.isSafeInteger(value) || value <= 0) {
      throw new Error("getconf CLK_TCK returned an invalid value");
    }
    ticksPerSecond = value;
  }
  return ticksPerSecond;
}

function cpuTicks() {
  const stat = fs.readFileSync("/proc/self/stat", "utf8");
  const close = stat.lastIndexOf(")");
  if (close < 0) throw new Error("Could not parse /proc/self/stat process name");
  // With state at index 0, indexes 11–14 are Linux fields 14–17.
  const fields = stat
    .slice(close + 1)
    .trim()
    .split(/\s+/);
  return {
    worker: Number(fields[11]) + Number(fields[12]),
    child: Number(fields[13]) + Number(fields[14]),
  };
}

export function startWorkerCpuMeasurement() {
  const rate = clockTicksPerSecond();
  const initial = cpuTicks();
  const started = performance.now();
  return () => {
    const final = cpuTicks();
    const workerTicks = final.worker - initial.worker;
    const childTicks = final.child - initial.child;
    const elapsedMs = performance.now() - started;
    if (![workerTicks, childTicks].every((ticks) => Number.isSafeInteger(ticks) && ticks >= 0)) {
      throw new Error("Worker CPU measurement produced invalid tick deltas");
    }
    fs.writeSync(
      1,
      `${JSON.stringify({ event: "worker.cpu", workerTicks, childTicks, ticksPerSecond: rate, elapsedMs })}\n`,
    );
  };
}
