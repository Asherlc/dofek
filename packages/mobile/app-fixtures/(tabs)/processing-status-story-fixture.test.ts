import { QueryClient } from "@tanstack/react-query";
import { createTRPCClient } from "@trpc/client";
import type { AppRouter } from "dofek-server/router";
import { describe, expect, it } from "vitest";
import { runningData } from "../../components/running-training-test-helpers";
import {
  createProcessingStatusStoryLink,
  seedReadyProcessingStatus,
} from "./processing-status-story-fixture";

describe("seedReadyProcessingStatus", () => {
  it("seeds the exact processing status query used by screenshot stories", () => {
    const queryClient = new QueryClient();
    const datasets = ["activity", "sleep", "recovery", "training", "body"] as const;

    seedReadyProcessingStatus(queryClient, datasets);

    expect(
      queryClient.getQueryData([["processing", "status"], { input: { datasets }, type: "query" }]),
    ).toEqual({
      generatedAt: expect.any(String),
      scope: { providerId: null, datasets },
      overallStatus: "ready",
      datasets: [
        expect.objectContaining({ key: "activity", label: "Activities", status: "ready" }),
        expect.objectContaining({ key: "sleep", label: "Sleep", status: "ready" }),
        expect.objectContaining({ key: "recovery", label: "Recovery", status: "ready" }),
        expect.objectContaining({ key: "training", label: "Training", status: "ready" }),
        expect.objectContaining({ key: "body", label: "Body", status: "ready" }),
      ],
      operations: [],
    });
  });

  it("serves every processing status poll without reaching the network", async () => {
    const queryClient = new QueryClient();
    const datasets = ["activity", "sleep", "recovery"] as const;
    const snapshot = seedReadyProcessingStatus(queryClient, datasets);
    const client = createTRPCClient<AppRouter>({
      links: [createProcessingStatusStoryLink(snapshot)],
    });

    await expect(client.processing.status.query({ datasets: [...datasets] })).resolves.toEqual(
      snapshot,
    );
    await expect(client.processing.status.query({ datasets: [...datasets] })).resolves.toEqual(
      snapshot,
    );
    await expect(
      client.mobileDashboard.recovery.query({ days: 30, endDate: "2026-07-28" }),
    ).rejects.toThrow("Unhandled processing-status story tRPC operation: mobileDashboard.recovery");
  });

  it("serves declared companion queries and still rejects unknown operations", async () => {
    const queryClient = new QueryClient();
    const datasets = ["activity", "recovery", "training"] as const;
    const snapshot = seedReadyProcessingStatus(queryClient, datasets);
    const hrZones = {
      maxHr: 190,
      weeks: [],
      intensityDistribution: {
        model: "karvonen-five-zone" as const,
        activityScope: "endurance" as const,
        totalSeconds: 0,
        zones: [],
        explanation: "No intensity samples in this fixture.",
      },
    };
    const polarizationTrend = {
      model: "treff-three-zone" as const,
      activityScope: "cycling" as const,
      threshold: 2,
      maxHr: 190,
      weeks: [],
      explanation: "No cycling polarization samples in this fixture.",
      method: {
        formula: "Fixture formula.",
        zoneBasis: "Fixture zones.",
        calculationChoice: "Fixture calculation.",
        interpretation: "Fixture interpretation.",
        source: {
          title: "Treff source",
          url: "https://doi.org/10.3389/fphys.2019.00707",
        },
      },
    };
    const client = createTRPCClient<AppRouter>({
      links: [
        createProcessingStatusStoryLink(snapshot, {
          "running.dynamicsV2": runningData,
          "training.hrZones": hrZones,
          "efficiency.polarizationTrend": polarizationTrend,
        }),
      ],
    });

    await expect(client.running.dynamicsV2.query({ days: 30 })).resolves.toEqual(runningData);
    await expect(client.training.hrZones.query({ days: 30 })).resolves.toEqual(hrZones);
    await expect(client.efficiency.polarizationTrend.query({ days: 30 })).resolves.toEqual(
      polarizationTrend,
    );
    await expect(
      client.mobileDashboard.recovery.query({ days: 30, endDate: "2026-07-28" }),
    ).rejects.toThrow("Unhandled processing-status story tRPC operation: mobileDashboard.recovery");
  });

  it("serves cycling and strength queries for the training screenshot", async () => {
    const snapshot = seedReadyProcessingStatus(new QueryClient(), ["training"]);
    const decoupling = { workoutName: null, rides: [] };
    const comparison = {
      exercises: [],
      research: { summary: "", url: "https://pmc.ncbi.nlm.nih.gov/articles/pmid/30153194/" },
    };
    const client = createTRPCClient<AppRouter>({
      links: [
        createProcessingStatusStoryLink(snapshot, {
          "cycling.decoupling": decoupling,
          "strength.loggedSetComparison": comparison,
          "strength.exerciseHistory": [],
          "trainingProgression.strength": [],
        }),
      ],
    });

    await expect(client.cycling.decoupling.query({ days: 90 })).resolves.toEqual(decoupling);
    await expect(client.strength.loggedSetComparison.query({ days: 90 })).resolves.toEqual(
      comparison,
    );
    await expect(client.strength.exerciseHistory.query({ days: 90 })).resolves.toEqual([]);
    await expect(client.trainingProgression.strength.query()).resolves.toEqual([]);
  });

  it("serves sleep companion queries using the requested date and range", async () => {
    const queryClient = new QueryClient();
    const snapshot = seedReadyProcessingStatus(queryClient, ["sleep"]);
    const client = createTRPCClient<AppRouter>({
      links: [
        createProcessingStatusStoryLink(snapshot, {
          "sleep.stagesByDate": (input) => ({
            date: typeof input?.date === "string" ? input.date : "2026-07-28",
            stages: [],
          }),
          "recovery.sleepAnalytics": (input) => ({
            nightly: [],
            averageSleepMinutes: 400 + (typeof input?.days === "number" ? input.days : 0),
            averageEfficiencyPercent: 92,
          }),
          "recovery.sleepConsistency": (input) =>
            typeof input?.days === "number" ? [{ date: `day-${input.days}` }] : [],
        }),
      ],
    });

    await expect(client.sleep.stagesByDate.query({ date: "2026-07-27" })).resolves.toEqual({
      date: "2026-07-27",
      stages: [],
    });
    await expect(client.sleep.stagesByDate.query()).resolves.toEqual({
      date: "2026-07-28",
      stages: [],
    });
    await expect(client.recovery.sleepAnalytics.query({ days: 90 })).resolves.toMatchObject({
      averageSleepMinutes: 490,
    });
    await expect(client.recovery.sleepConsistency.query({ days: 7 })).resolves.toEqual([
      { date: "day-7" },
    ]);
  });
});
