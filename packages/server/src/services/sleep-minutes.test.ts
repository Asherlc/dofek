import { describe, expect, it } from "vitest";
import { asleepMinutes, type SleepMinutesEvidence } from "./sleep-minutes.ts";

const fitbitElapsed: SleepMinutesEvidence = {
  providerId: "fitbit",
  durationMinutes: 480,
  stagingAvailable: true,
  stagesMinutes: { deep: 90, rem: 120, light: 240, awake: 30 },
};

describe("asleepMinutes", () => {
  it("keeps Fitbit's recorded duration for the Sleep page by default", () => {
    expect(asleepMinutes(fitbitElapsed)).toBe(480);
  });

  it("uses Fitbit's staged asleep total when the dashboard opts in", () => {
    expect(asleepMinutes(fitbitElapsed, { useStagesForElapsedProviders: true })).toBe(450);
  });

  it("keeps Apple Health staged-only behavior with the dashboard option", () => {
    const appleHealth: SleepMinutesEvidence = {
      ...fitbitElapsed,
      providerId: "apple_health",
      durationMinutes: 600,
      stagesMinutes: { deep: 60, rem: 90, light: 250, awake: 200 },
    };

    expect(asleepMinutes(appleHealth, { useStagesForElapsedProviders: true })).toBe(400);
  });

  it("stays missing for Fitbit without duration or staged evidence", () => {
    const unknown: SleepMinutesEvidence = {
      providerId: "fitbit",
      durationMinutes: null,
      stagingAvailable: false,
      stagesMinutes: { deep: null, rem: null, light: null, awake: null },
    };

    expect(asleepMinutes(unknown, { useStagesForElapsedProviders: true })).toBeNull();
  });
});
