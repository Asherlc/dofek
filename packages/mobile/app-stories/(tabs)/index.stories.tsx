import { formatDateYmd } from "@dofek/format/format";
import { PROVIDER_GUIDE_SETTINGS_KEY } from "@dofek/onboarding/provider-guide";
import type { Meta, StoryObj } from "@storybook/react-native";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { HealthStatusMetric } from "dofek-server/mobile-dashboard-contracts";
import { type ReactNode, useMemo } from "react";
import { View } from "react-native";
import OverviewScreen from "../../app/(tabs)/index";
import { overviewEvidenceFixture } from "../../app-fixtures/(tabs)/overview-evidence";
import {
  createProcessingStatusStoryLink,
  seedReadyProcessingStatus,
} from "../../app-fixtures/(tabs)/processing-status-story-fixture";
import {
  readyStrengthFinding,
  sleepDurationFinding,
} from "../../components/insights-findings-fixture";
import { overviewDays } from "../../components/OverviewEvidence";
import { trpc } from "../../lib/trpc";
import { colors } from "../../theme";

function localDateString(dayOffset = 0): string {
  const date = new Date();
  date.setDate(date.getDate() + dayOffset);
  return formatDateYmd(date);
}

const missingSleepDurationMetric: HealthStatusMetric = {
  metric: "sleep_duration",
  label: "Sleep Duration",
  value: null,
  valueText: null,
  baseline: null,
  baselineText: null,
  sampleDeviation: null,
  deviation: null,
  direction: "unknown",
  intent: "neutral",
  statusToken: "insufficient_data",
  statusColor: "muted",
  statusLabel: "No sleep recorded for last night",
  evaluationRule: "Needs a current night plus at least 3 prior nights with measurable variation",
  explanation: "No sleep was recorded for last night.",
  provenance: null,
  comparison: null,
  baselineProgress: {
    requiredObservationDays: 3,
    observedObservationDays: 0,
    hasMeasurableVariation: false,
    blocker: "missing_source_data",
    requirement: "A current night plus at least 3 prior nights with measurable variation.",
    summary: "No Sleep Duration data is available in this baseline window.",
    action: "Connect or sync a source that records sleep duration.",
  },
};

function createSeededProviders(sleepDataUnavailable: boolean) {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Number.POSITIVE_INFINITY } },
  });
  const trendsResponse = {
    ...overviewEvidenceFixture.trends.data,
    healthStatus: overviewEvidenceFixture.trends.data.healthStatus.map((metric) =>
      sleepDataUnavailable && metric.metric === "sleep_duration"
        ? missingSleepDurationMetric
        : metric,
    ),
  };
  const findingsResponse = {
    evaluatedAt: new Date().toISOString(),
    timezone: "UTC",
    findings: sleepDataUnavailable
      ? [readyStrengthFinding]
      : [sleepDurationFinding, readyStrengthFinding],
  };

  const todayDate = localDateString();

  const processingStatus = seedReadyProcessingStatus(queryClient, [
    "activity",
    "sleep",
    "recovery",
    "training",
    "body",
  ]);

  queryClient.setQueryData(
    [["mobileDashboard", "dashboardV2"], { input: { endDate: todayDate }, type: "query" }],
    {
      sleep: {
        lastNight: sleepDataUnavailable
          ? null
          : {
              date: localDateString(-1),
              durationMinutes: 465,
              deepPct: 21,
              remPct: 24,
              lightPct: 47,
              awakePct: 8,
              stagingAvailable: true,
            },
      },
      anomalies: { anomalies: [], checkedMetrics: [] },
      latestDate: todayDate,
      summaryDateContext: { effectiveDate: todayDate, timezone: "UTC" },
    },
  );

  queryClient.setQueryData([["providerGuide", "status"], { type: "query" }], {
    dismissed: true,
  });

  queryClient.setQueryData(
    [["anomalyDetection", "check"], { input: { endDate: todayDate }, type: "query" }],
    { anomalies: [], checkedMetrics: [] },
  );

  queryClient.setQueryData(
    [["recovery", "sleepAnalytics"], { input: { days: 30 }, type: "query" }],
    {
      nightly: [],
    },
  );

  queryClient.setQueryData(
    [["recovery", "workloadRatio"], { input: { days: 30, endDate: todayDate }, type: "query" }],
    {
      context: {
        label: "Recent-to-baseline workload ratio",
        description:
          "Compares load from the latest 7 days with an equivalent 7-day baseline from the latest 28 days.",
        recentDays: 7,
        baselineDays: 28,
      },
      displayedDate: todayDate,
      timeSeries: [
        {
          date: todayDate,
          dailyLoad: 410,
          acuteLoad: 360,
          chronicLoad: 395,
          workloadRatio: 0.91,
        },
      ],
    },
  );

  const overviewInput = { days: overviewDays, endDate: todayDate };
  queryClient.setQueryData(
    [
      ["dailyMetrics", "trends"],
      { input: { ...overviewInput, includeSleepDuration: true }, type: "query" },
    ],
    trendsResponse,
  );
  queryClient.setQueryData(
    [["dailyMetrics", "hrvBaseline"], { input: overviewInput, type: "query" }],
    overviewEvidenceFixture.heartRate.data,
  );
  queryClient.setQueryData(
    [["insights", "compute"], { input: overviewInput, type: "query" }],
    overviewEvidenceFixture.insights.data,
  );
  queryClient.setQueryData([["insights", "findings"], { type: "query" }], findingsResponse);

  queryClient.setQueryData(
    [["anomalyDetection", "check"], { input: { endDate: todayDate }, type: "query" }],
    { anomalies: [] },
  );

  queryClient.setQueryData(
    [["sync", "providers"], { type: "query" }],
    [
      {
        id: "apple_health",
        name: "Apple Health",
        authType: "none",
        authorized: true,
        lastSyncedAt: new Date().toISOString(),
        importOnly: false,
        needsReauth: false,
      },
      {
        id: "whoop",
        name: "WHOOP",
        authType: "custom:whoop",
        authorized: true,
        lastSyncedAt: new Date(Date.now() - 45 * 60_000).toISOString(),
        importOnly: false,
        needsReauth: false,
      },
    ],
  );

  queryClient.setQueryData(
    [["settings", "get"], { input: { key: PROVIDER_GUIDE_SETTINGS_KEY }, type: "query" }],
    { key: PROVIDER_GUIDE_SETTINGS_KEY, value: true },
  );

  return { processingStatus, queryClient, trendsResponse, findingsResponse };
}

function MockProviders({
  children,
  sleepDataUnavailable,
}: {
  children: ReactNode;
  sleepDataUnavailable: boolean;
}) {
  const { queryClient, trpcClient } = useMemo(() => {
    const seededProviders = createSeededProviders(sleepDataUnavailable);
    return {
      ...seededProviders,
      trpcClient: trpc.createClient({
        links: [
          createProcessingStatusStoryLink(seededProviders.processingStatus, {
            "dailyMetrics.trends": seededProviders.trendsResponse,
            "insights.findings": seededProviders.findingsResponse,
          }),
        ],
      }),
    };
  }, [sleepDataUnavailable]);

  return (
    <trpc.Provider client={trpcClient} queryClient={queryClient}>
      <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
    </trpc.Provider>
  );
}

const meta = {
  title: "Pages/Overview",
  component: OverviewScreen,
  parameters: {
    layout: "fullscreen",
  },
  decorators: [
    (Story, context) => (
      <MockProviders sleepDataUnavailable={context.parameters.sleepDataUnavailable === true}>
        <View style={{ minHeight: 1200, backgroundColor: colors.background }}>
          <Story />
        </View>
      </MockProviders>
    ),
  ],
} satisfies Meta<typeof OverviewScreen>;

export default meta;

type Story = StoryObj<typeof meta>;

export const Default: Story = {};

export const SleepDataNeeded: Story = {
  parameters: {
    sleepDataUnavailable: true,
  },
};
