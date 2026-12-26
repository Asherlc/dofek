import type { QueryClient } from "@tanstack/react-query";
import type { inferRouterClient, OperationResultObservable, TRPCLink } from "@trpc/client";
import type { AppRouter } from "dofek-server/router";

type ScreenshotProcessingDataset = "activity" | "sleep" | "recovery" | "training" | "body";
type AppRouterClient = inferRouterClient<AppRouter>;
type ProcessingStatusStoryCompanionResponses = {
  "cycling.decoupling"?: Awaited<ReturnType<AppRouterClient["cycling"]["decoupling"]["query"]>>;
  "insights.findings"?: Awaited<ReturnType<AppRouterClient["insights"]["findings"]["query"]>>;
  "hiking.activityComparison"?: Awaited<
    ReturnType<AppRouterClient["hiking"]["activityComparison"]["query"]>
  >;
  "climbing.attachmentActivities"?: Awaited<
    ReturnType<AppRouterClient["climbing"]["attachmentActivities"]["query"]>
  >;
  "climbing.attachClimbingLogEntry"?: Awaited<
    ReturnType<AppRouterClient["climbing"]["attachClimbingLogEntry"]["mutate"]>
  >;
  "climbing.locationMap"?: Awaited<ReturnType<AppRouterClient["climbing"]["locationMap"]["query"]>>;
  "climbing.strengths"?: Awaited<ReturnType<AppRouterClient["climbing"]["strengths"]["query"]>>;
  "climbing.bestOnsight"?: Awaited<ReturnType<AppRouterClient["climbing"]["bestOnsight"]["query"]>>;
  "climbing.demonstratedGrade"?: Awaited<
    ReturnType<AppRouterClient["climbing"]["demonstratedGrade"]["query"]>
  >;
  "climbing.volumeIncrease"?: Awaited<
    ReturnType<AppRouterClient["climbing"]["volumeIncrease"]["query"]>
  >;
  "climbing.attemptIncrease"?: Awaited<
    ReturnType<AppRouterClient["climbing"]["attemptIncrease"]["query"]>
  >;
  "climbing.volumeOverTime"?: Awaited<
    ReturnType<AppRouterClient["climbing"]["volumeOverTime"]["query"]>
  >;
  "strength.exerciseHistory"?: Awaited<
    ReturnType<AppRouterClient["strength"]["exerciseHistory"]["query"]>
  >;
  "strength.loggedSetComparison"?: Awaited<
    ReturnType<AppRouterClient["strength"]["loggedSetComparison"]["query"]>
  >;
  "trainingProgression.strength"?: Awaited<
    ReturnType<AppRouterClient["trainingProgression"]["strength"]["query"]>
  >;
  "strength.volumeOverTime"?: Awaited<
    ReturnType<AppRouterClient["strength"]["volumeOverTime"]["query"]>
  >;
  "running.dynamicsV2"?: Awaited<ReturnType<AppRouterClient["running"]["dynamicsV2"]["query"]>>;
  "dailyMetrics.trends"?: Pick<
    NonNullable<Awaited<ReturnType<AppRouterClient["dailyMetrics"]["trends"]["query"]>>>,
    "latest_resting_hr" | "restingHeartRateTrendLabel" | "healthStatus"
  >;

  "training.hrZones"?: Awaited<ReturnType<AppRouterClient["training"]["hrZones"]["query"]>>;
  "efficiency.polarizationTrend"?: Awaited<
    ReturnType<AppRouterClient["efficiency"]["polarizationTrend"]["query"]>
  >;

  "sleep.lateWorkouts"?:
    | Awaited<ReturnType<AppRouterClient["sleep"]["lateWorkouts"]["query"]>>
    | ((
        input: Record<string, unknown> | undefined,
      ) => Awaited<ReturnType<AppRouterClient["sleep"]["lateWorkouts"]["query"]>>);
  "sleep.stagesByDate"?:
    | Awaited<ReturnType<AppRouterClient["sleep"]["stagesByDate"]["query"]>>
    | ((
        input: Record<string, unknown> | undefined,
      ) => Awaited<ReturnType<AppRouterClient["sleep"]["stagesByDate"]["query"]>>);
  "recovery.sleepAnalytics"?:
    | Awaited<ReturnType<AppRouterClient["recovery"]["sleepAnalytics"]["query"]>>
    | ((
        input: Record<string, unknown> | undefined,
      ) => Awaited<ReturnType<AppRouterClient["recovery"]["sleepAnalytics"]["query"]>>);
  "recovery.sleepConsistency"?:
    | Awaited<ReturnType<AppRouterClient["recovery"]["sleepConsistency"]["query"]>>
    | ((
        input: Record<string, unknown> | undefined,
      ) => Awaited<ReturnType<AppRouterClient["recovery"]["sleepConsistency"]["query"]>>);
};
type ProcessingStatusStoryCompanionPath = keyof ProcessingStatusStoryCompanionResponses;

const PROCESSING_STATUS_STORY_COMPANION_PATHS = [
  "cycling.decoupling",
  "insights.findings",
  "hiking.activityComparison",
  "climbing.attachmentActivities",
  "climbing.attachClimbingLogEntry",
  "climbing.locationMap",
  "climbing.strengths",
  "climbing.bestOnsight",
  "climbing.demonstratedGrade",
  "climbing.volumeIncrease",
  "climbing.attemptIncrease",
  "climbing.volumeOverTime",
  "strength.exerciseHistory",
  "strength.loggedSetComparison",
  "trainingProgression.strength",
  "strength.volumeOverTime",
  "running.dynamicsV2",
  "dailyMetrics.trends",

  "training.hrZones",
  "efficiency.polarizationTrend",
  "sleep.lateWorkouts",
  "sleep.stagesByDate",
  "recovery.sleepAnalytics",
  "recovery.sleepConsistency",
] satisfies readonly ProcessingStatusStoryCompanionPath[];

function isProcessingStatusStoryCompanionPath(
  path: string,
): path is ProcessingStatusStoryCompanionPath {
  return PROCESSING_STATUS_STORY_COMPANION_PATHS.some((companionPath) => companionPath === path);
}

const DATASET_LABELS = {
  activity: "Activities",
  sleep: "Sleep",
  recovery: "Recovery",
  training: "Training",
  body: "Body",
} satisfies Record<ScreenshotProcessingDataset, string>;

interface ProcessingStatusStorySnapshot {
  generatedAt: string;
  scope: {
    providerId: null;
    datasets: ScreenshotProcessingDataset[];
  };
  overallStatus: "ready";
  datasets: Array<{
    key: ScreenshotProcessingDataset;
    label: string;
    status: "ready";
    currentStage: null;
    progressPercentage: null;
    lastAdvancedAt: null;
    lastReadyAt: string;
    lastFailedAt: null;
  }>;
  operations: [];
}

export function seedReadyProcessingStatus(
  queryClient: QueryClient,
  datasets: readonly ScreenshotProcessingDataset[],
): ProcessingStatusStorySnapshot {
  const generatedAt = new Date().toISOString();
  const snapshot: ProcessingStatusStorySnapshot = {
    generatedAt,
    scope: { providerId: null, datasets: [...datasets] },
    overallStatus: "ready",
    datasets: datasets.map((key) => ({
      key,
      label: DATASET_LABELS[key],
      status: "ready",
      currentStage: null,
      progressPercentage: null,
      lastAdvancedAt: null,
      lastReadyAt: generatedAt,
      lastFailedAt: null,
    })),
    operations: [],
  };

  queryClient.setQueryData(
    [["processing", "status"], { input: { datasets }, type: "query" }],
    snapshot,
  );
  return snapshot;
}

function isRecordInput(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

export function createProcessingStatusStoryLink(
  snapshot: ProcessingStatusStorySnapshot,
  companionResponses: Readonly<ProcessingStatusStoryCompanionResponses> = {},
): TRPCLink<AppRouter> {
  return () =>
    ({ op }) => {
      const result: OperationResultObservable<AppRouter, unknown> = {
        subscribe(observer) {
          let data: unknown;
          if (op.path === "processing.status") {
            data = snapshot;
          } else if (
            isProcessingStatusStoryCompanionPath(op.path) &&
            Object.hasOwn(companionResponses, op.path)
          ) {
            const response = companionResponses[op.path];
            data =
              typeof response === "function"
                ? response(isRecordInput(op.input) ? op.input : undefined)
                : response;
          } else {
            throw new Error(`Unhandled processing-status story tRPC operation: ${op.path}`);
          }
          observer.next?.({ result: { data } });
          observer.complete?.();
          return { unsubscribe: () => {} };
        },
        pipe() {
          return result;
        },
      };
      return result;
    };
}
