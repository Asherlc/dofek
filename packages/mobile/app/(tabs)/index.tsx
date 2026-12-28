import { formatDurationMinutes } from "@dofek/format/format";
import { nextFindingsRefreshMs } from "@dofek/format/insights-findings";
import { formatSummaryDateContext } from "@dofek/format/summary-date-context";
import { isConnectionFailure, userFacingErrorMessage } from "@dofek/format/user-facing-error";
import { shouldShowBlockingLoading } from "@dofek/scoring/loading-policy";
import { useQueryClient } from "@tanstack/react-query";
import { getQueryKey } from "@trpc/react-query";
import { useFocusEffect, useIsFocused, useRouter } from "expo-router";
import { useCallback, useEffect, useMemo } from "react";
import {
  AppState,
  RefreshControl,
  ScrollView,
  StyleSheet,
  Text,
  TouchableOpacity,
} from "react-native";
import Animated, { Easing, FadeInUp } from "react-native-reanimated";
import { Card } from "../../components/Card";
import { SleepBar } from "../../components/charts/SleepBar";
import { InsightsFindingsFeed } from "../../components/InsightsFindingsFeed";
import { OverviewEvidence, overviewDays } from "../../components/OverviewEvidence";
import { ProcessingStatusWidget } from "../../components/ProcessingStatusWidget";
import { ProviderGuide } from "../../components/ProviderGuide";
import { getQueryErrorMessage, QueryStatePanel } from "../../components/QueryStatePanel";
import { OverviewDisplayTiming } from "../../lib/overview-display-timing";
import { refetchStaleDashboardV2 } from "../../lib/sleep-widget";
import { captureDisplayWait } from "../../lib/telemetry";
import { trpc } from "../../lib/trpc";
import { useUnitConverter } from "../../lib/units";
import { useDisplayWait } from "../../lib/useDisplayWait";
import { useProcessingStatus } from "../../lib/useProcessingStatus";
import { useProviderGuide } from "../../lib/useProviderGuide";
import { useRefresh } from "../../lib/useRefresh";
import { useTodayQueryDate } from "../../lib/useTodayQueryDate";
import { colors, duration } from "../../theme";

export default function OverviewScreen() {
  const isFocused = useIsFocused();
  const router = useRouter();
  const units = useUnitConverter();
  const providerGuide = useProviderGuide();
  const endDate = useTodayQueryDate();
  const overviewInput = { days: overviewDays, endDate };
  const dashboardTiming = useMemo(() => new OverviewDisplayTiming(captureDisplayWait), []);
  const findingsTiming = useMemo(() => new OverviewDisplayTiming(captureDisplayWait), []);
  const overviewOptions = { placeholderData: <Data,>(previous: Data | undefined) => previous };
  const insightsQuery = trpc.insights.compute.useQuery(overviewInput, {
    ...overviewOptions,
    refetchOnWindowFocus: "always",
    refetchOnMount: true,
  });
  const trendsQuery = trpc.dailyMetrics.trends.useQuery(
    { ...overviewInput, includeSleepDuration: true },
    {
      ...overviewOptions,
      // The sleep tile only reflects a fresh, entitlement-bounded fetch. The
      // opted-in snapshot stays out of persistence; a successful fetch copies
      // only ordinary trends into the date-keyed cache.
      meta: { persist: false },
      refetchOnMount: "always",
    },
  );
  const utils = trpc.useUtils();
  const cachedTrends = utils.dailyMetrics.trends.getData(overviewInput);
  const trends =
    trendsQuery.data === undefined && cachedTrends !== undefined
      ? { ...trendsQuery, data: cachedTrends, isPlaceholderData: true }
      : trendsQuery;
  const trendsData = trendsQuery.data;
  useEffect(() => {
    if (
      trendsQuery.isFetchedAfterMount !== true ||
      trendsQuery.error != null ||
      trendsQuery.isPlaceholderData === true ||
      trendsData === undefined
    ) {
      return;
    }
    utils.dailyMetrics.trends.setData(
      { days: overviewDays, endDate },
      trendsData === null
        ? null
        : {
            ...trendsData,
            healthStatus: trendsData.healthStatus.filter(
              (metric) => metric.metric !== "sleep_duration",
            ),
          },
      { updatedAt: trendsQuery.dataUpdatedAt },
    );
  }, [
    endDate,
    trendsData,
    trendsQuery.isFetchedAfterMount,
    trendsQuery.error,
    trendsQuery.isPlaceholderData,
    trendsQuery.dataUpdatedAt,
    utils,
  ]);
  const heartRateQuery = trpc.dailyMetrics.hrvBaseline.useQuery(overviewInput, {
    ...overviewOptions,
    enabled: isFocused,
  });

  // Consolidated dashboard data fetch
  const dashboardQuery = trpc.mobileDashboard.dashboardV2.useQuery(
    { endDate },
    {
      placeholderData: (previousData) => previousData,
      trpc: { context: { overviewDisplayWait: dashboardTiming } },
    },
  );
  const processingStatusQuery = useProcessingStatus({
    datasets: ["activity", "sleep", "recovery", "training", "body"],
  });
  const dashboardData = dashboardQuery.data;
  const findingsQuery = trpc.insights.findings.useQuery(
    {},
    {
      meta: { persist: false },
      staleTime: 0,
      refetchOnMount: "always",
      refetchOnWindowFocus: "always",
      enabled: isFocused,
      trpc: { context: { overviewDisplayWait: findingsTiming } },
      refetchInterval: (query) => nextFindingsRefreshMs(query.state.data?.timezone),
    },
  );
  useDisplayWait("overview", dashboardQuery, dashboardData != null, undefined, dashboardTiming);
  useDisplayWait("overview-trends", trends, trends.data != null || !trends.isLoading);
  useDisplayWait("overview-insights", insightsQuery, insightsQuery.data != null);
  useDisplayWait("overview-baseline", heartRateQuery, heartRateQuery.data != null);
  useDisplayWait(
    "overview-findings",
    findingsQuery,
    findingsQuery.data != null,
    undefined,
    findingsTiming,
  );

  const queryClient = useQueryClient();
  useFocusEffect(
    useCallback(() => {
      const insightsKey = getQueryKey(
        trpc.insights.compute,
        { days: overviewDays, endDate },
        "query",
      );
      void queryClient.refetchQueries(
        { queryKey: insightsKey, exact: true, type: "active", stale: true },
        { cancelRefetch: false },
      );
      void refetchStaleDashboardV2(queryClient, endDate);

      // Foreground refetch only while Overview is focused; insights already uses refetchOnWindowFocus.
      const subscription = AppState.addEventListener("change", (nextState) => {
        if (nextState === "active") {
          void refetchStaleDashboardV2(queryClient, endDate);
        }
      });
      return () => subscription.remove();
    }, [queryClient, endDate]),
  );

  const lastNight = dashboardData?.sleep?.lastNight;
  const findings = findingsQuery.data?.findings;

  const isLoading = shouldShowBlockingLoading({
    data: dashboardData,
    isFetching: dashboardQuery.isFetching,
    isLoading: dashboardQuery.isLoading,
  });
  const isError = dashboardQuery.isError && dashboardData == null;
  const hasBackgroundError = dashboardQuery.isError && dashboardData != null;
  const connectionFailures = [
    providerGuide.error,
    dashboardQuery.error,
    insightsQuery.error,
    trendsQuery.error,
    heartRateQuery.error,
    processingStatusQuery.error,
    findingsQuery.error,
  ].filter((error) => error != null && isConnectionFailure(error));
  const sharedConnectionFailure = connectionFailures.length > 1;

  const { refreshing, onRefresh } = useRefresh({
    refresh: async () => {
      await Promise.all([
        dashboardQuery.refetch(),
        insightsQuery.refetch(),
        trendsQuery.refetch(),
        heartRateQuery.refetch(),
        findingsQuery.refetch(),
        processingStatusQuery.refetch(),
      ]);
    },
    invalidate: null,
  });

  return (
    <ScrollView
      style={styles.container}
      contentContainerStyle={styles.content}
      refreshControl={
        <RefreshControl
          refreshing={refreshing}
          onRefresh={onRefresh}
          tintColor={colors.textSecondary}
        />
      }
    >
      <Text accessibilityRole="header" style={styles.heading}>
        Overview
      </Text>
      {/* Provider guide — shown to new users with no connected providers */}
      {providerGuide.showProviderGuide && (
        <ProviderGuide onDismiss={providerGuide.dismiss} providers={providerGuide.providers} />
      )}

      {sharedConnectionFailure ? (
        <QueryStatePanel
          variant="error"
          message={userFacingErrorMessage(connectionFailures[0])}
          minHeight={72}
        />
      ) : null}

      {providerGuide.error &&
      !(sharedConnectionFailure && isConnectionFailure(providerGuide.error)) ? (
        <QueryStatePanel
          variant="error"
          title="Could not refresh provider setup"
          message={getQueryErrorMessage(providerGuide.error)}
          minHeight={72}
        />
      ) : null}

      <ProcessingStatusWidget
        data={processingStatusQuery.data}
        error={
          sharedConnectionFailure && isConnectionFailure(processingStatusQuery.error)
            ? undefined
            : processingStatusQuery.error
        }
        loading={processingStatusQuery.isLoading}
      />

      {findingsQuery.error &&
      !(sharedConnectionFailure && isConnectionFailure(findingsQuery.error)) ? (
        <QueryStatePanel
          variant="error"
          message={getQueryErrorMessage(findingsQuery.error)}
          minHeight={72}
        />
      ) : null}
      {findings != null ? (
        <InsightsFindingsFeed
          findings={findings}
          evaluation={findingsQuery.data}
          units={units}
          showEmpty={false}
          onOpenStrength={() =>
            router.push({ pathname: "/training/[section]", params: { section: "strength" } })
          }
        />
      ) : null}

      <OverviewEvidence
        endDate={endDate}
        insights={insightsQuery}
        trends={trends}
        heartRate={heartRateQuery}
        units={units}
        hideConnectionErrors={sharedConnectionFailure}
        openBody={() => router.push("/body")}
        openHeartRate={() => router.push({ pathname: "/body", params: { section: "heart-rate" } })}
        openCorrelation={() => router.push("/correlation")}
      />

      {isError && !(sharedConnectionFailure && isConnectionFailure(dashboardQuery.error)) ? (
        <QueryStatePanel
          variant="error"
          message={getQueryErrorMessage(dashboardQuery.error, "Failed to load dashboard.")}
        />
      ) : null}

      {hasBackgroundError &&
      !(sharedConnectionFailure && isConnectionFailure(dashboardQuery.error)) ? (
        <QueryStatePanel
          variant="error"
          message={getQueryErrorMessage(dashboardQuery.error, "Failed to refresh dashboard.")}
          minHeight={72}
        />
      ) : null}

      {dashboardData?.summaryDateContext ? (
        <Text style={styles.date}>
          {formatSummaryDateContext(dashboardData.summaryDateContext)}
        </Text>
      ) : null}

      <Animated.View
        entering={FadeInUp.delay(160)
          .duration(duration.slow)
          .easing(Easing.bezier(0.16, 1, 0.3, 1))}
      >
        {isError ? null : isLoading ? (
          <Card title="Last Night">
            <QueryStatePanel variant="loading" minHeight={120} />
          </Card>
        ) : lastNight ? (
          <TouchableOpacity
            activeOpacity={0.7}
            onPress={() => router.push("/sleep")}
            accessibilityRole="button"
            accessibilityLabel="Open last night sleep details"
          >
            <Card title="Last Night">
              {dashboardData?.summaryDateContext ? (
                <Text style={styles.sleepDate}>
                  Night of{" "}
                  {formatSummaryDateContext({
                    ...dashboardData.summaryDateContext,
                    effectiveDate: lastNight.date,
                  })}
                </Text>
              ) : null}
              {lastNight.stagingAvailable ? (
                <SleepBar
                  durationMinutes={lastNight.durationMinutes}
                  deepPercentage={lastNight.deepPct ?? 0}
                  remPercentage={lastNight.remPct ?? 0}
                  lightPercentage={lastNight.lightPct ?? 0}
                  awakePercentage={lastNight.awakePct ?? 0}
                />
              ) : (
                <Text style={styles.noDataText}>
                  {formatDurationMinutes(lastNight.durationMinutes)} recorded. Sleep stages were not
                  reported.
                </Text>
              )}
            </Card>
          </TouchableOpacity>
        ) : (
          <Card title="Last Night">
            <Text style={styles.noDataText}>
              {dashboardQuery.isPaused && dashboardData == null
                ? "Waiting for a connection"
                : "No sleep data"}
            </Text>
          </Card>
        )}
      </Animated.View>
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  heading: { color: colors.text, fontSize: 30, fontWeight: "700", letterSpacing: -0.8 },
  container: {
    flex: 1,
    backgroundColor: colors.background,
  },
  content: {
    padding: 16,
    paddingBottom: 100,
    gap: 16,
  },
  date: {
    fontSize: 15,
    color: colors.textSecondary,
    fontWeight: "500",
  },
  sleepDate: {
    color: colors.textSecondary,
    fontSize: 12,
  },
  noDataText: {
    fontSize: 15,
    color: colors.textTertiary,
  },
});
