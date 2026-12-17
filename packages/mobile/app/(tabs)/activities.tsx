import {
  type ActivityAgendaPreset,
  activityAgendaRange,
  DEFAULT_COMPLETED_ACTIVITY_PRESET,
  filterUpcomingActivityAgenda,
  formatActivityAgendaCaption,
  upcomingActivityAgendaRange,
} from "@dofek/format/activity-agenda";
import {
  formatDateForDisplay,
  formatDurationMinutes,
  isToday,
  isYesterday,
  parseValidDate,
} from "@dofek/format/format";
import { isConnectionFailure, userFacingErrorMessage } from "@dofek/format/user-facing-error";
import { processingPollInterval } from "@dofek/providers/processing-status";
import { formatActivityTypeLabel } from "@dofek/training/training";
import type { AppRouterOutputs } from "dofek-server/router";
import { Link, useRouter } from "expo-router";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  Alert,
  FlatList,
  RefreshControl,
  Text,
  TextInput,
  TouchableOpacity,
  View,
} from "react-native";
import { ActivityControls } from "../../components/ActivityControls";
import { ActivityHeatmap } from "../../components/ActivityHeatmap";
import { ActivityOverview } from "../../components/ActivityOverview";
import { styles } from "../../components/activities.styles";
import { CompletedActivityCard } from "../../components/CompletedActivityCard";
import { PaginationControls } from "../../components/PaginationControls";
import { PlannedWorkoutCard } from "../../components/PlannedWorkoutCard";
import { ProcessingStatusWidget } from "../../components/ProcessingStatusWidget";
import { QueryStatePanel } from "../../components/QueryStatePanel";
import { ScreenSections } from "../../components/ScreenSections";
import { trpc } from "../../lib/trpc";
import { useUnitConverter } from "../../lib/units";
import { useDisplayWait } from "../../lib/useDisplayWait";
import { useProcessingStatus } from "../../lib/useProcessingStatus";
import { useRefresh } from "../../lib/useRefresh";
import { useTodayQueryDate } from "../../lib/useTodayQueryDate";
import { colors, spacing } from "../../theme";

const ACTIVITY_PAGE_SIZE = 20;
const ALL_ACTIVITY_TYPES = "all";
const ACTIVITY_VIEWS = [
  { id: "completed", title: "Completed" },
  { id: "upcoming", title: "Upcoming" },
] as const;
type ActivityView = (typeof ACTIVITY_VIEWS)[number]["id"];

type PlannedWorkout = AppRouterOutputs["calendar"]["upcomingWorkouts"][number]["workouts"][number];
type CompletedActivity =
  AppRouterOutputs["calendar"]["weekListV2"]["days"][number]["activities"][number];

type ActivityListRow =
  | { kind: "day-header"; key: string; date: string }
  | { kind: "planned"; key: string; workout: PlannedWorkout }
  | { kind: "activity"; key: string; activity: CompletedActivity };

// Any positive intersection counts as viewable: RN's ViewabilityHelper
// prefilters to rows intersecting the viewport before applying the percent.
const ACTIVITY_VIEWABILITY_CONFIG = { itemVisiblePercentThreshold: 0 };

// RN's ViewToken shape for ActivityListRow (not exported by RN 0.88 types).
type ActivityRowViewToken = {
  item: ActivityListRow;
  key: string;
  index?: number;
  isViewable: boolean;
};

type ActivitySearchSelection =
  | { kind: "title" | "name"; name: string }
  | { kind: "nearby"; latitude: number; longitude: number; label: string };

export default function ActivitiesScreen() {
  const router = useRouter();
  const units = useUnitConverter();
  const today = useTodayQueryDate();
  const [view, setView] = useState<ActivityView>("completed");
  const [upcomingSport, setUpcomingSport] = useState<string>();
  const [preset, setPreset] = useState<ActivityAgendaPreset>(DEFAULT_COMPLETED_ACTIVITY_PRESET);
  const [activityType, setActivityType] = useState(ALL_ACTIVITY_TYPES);
  const [trainingTimeExpanded, setTrainingTimeExpanded] = useState(false);
  const [searchMode, setSearchMode] = useState<"title" | "location">("title");
  const [searchDraft, setSearchDraft] = useState("");
  const [searchSelection, setSearchSelection] = useState<ActivitySearchSelection>();
  const [placeLookup, setPlaceLookup] = useState<string>();
  const searchTitle = searchSelection?.kind === "title" ? searchSelection.name : undefined;
  const searchLocation =
    searchSelection?.kind === "nearby"
      ? {
          kind: "nearby" as const,
          latitude: searchSelection.latitude,
          longitude: searchSelection.longitude,
        }
      : searchSelection?.kind === "name"
        ? { kind: "name" as const, name: searchSelection.name }
        : undefined;
  const searching = view === "completed" && searchSelection !== undefined;
  const searchName = searchDraft.trim();
  const searchLabel =
    searchMode === "location" ? "Search activity locations" : "Search activity titles";
  const [selectMode, setSelectMode] = useState(false);
  const [selectedActivities, setSelectedActivities] = useState<Map<string, string>>(new Map());
  const selectedActivityIds = new Set(selectedActivities.keys());
  const [activityPage, setActivityPage] = useState(0);
  const selectedActivityType = activityType === ALL_ACTIVITY_TYPES ? undefined : activityType;
  const agendaRange = useMemo(() => activityAgendaRange(preset, today), [preset, today]);
  const dateOrder = "newest" as const;
  const futureOnly = view === "upcoming";
  const showOverview = !futureOnly && !searching;
  const upcomingRange = useMemo(() => upcomingActivityAgendaRange(today), [today]);
  const agendaSpanKey = `${agendaRange.startDate}:${agendaRange.endDate}`;
  const [observedAgendaSpanKey, setObservedAgendaSpanKey] = useState(agendaSpanKey);
  const cancelSelection = () => {
    setSelectedActivities(new Map());
    setSelectMode(false);
  };
  // When start/end change (day rollover or preset), query page 0 and clear selection before paint.
  const agendaSpanChanged = observedAgendaSpanKey !== agendaSpanKey;
  if (agendaSpanChanged) {
    setObservedAgendaSpanKey(agendaSpanKey);
    setActivityPage(0);
    cancelSelection();
  }
  const resolvedActivityPage = agendaSpanChanged ? 0 : activityPage;
  const lastSportTypes = useRef<string[]>([]);
  const queryInput = useMemo(
    () => ({
      weeks: agendaRange.weeks,
      startDate: agendaRange.startDate,
      endDate: agendaRange.endDate,
      dateOrder,
      ...(selectedActivityType ? { activityType: selectedActivityType } : {}),
    }),
    [agendaRange, dateOrder, selectedActivityType],
  );
  const trpcUtils = trpc.useUtils();
  const titleSearchQuery = trpc.calendar.searchActivities.useInfiniteQuery(
    { title: searchTitle ?? "", activityType: selectedActivityType, pageSize: ACTIVITY_PAGE_SIZE },
    {
      enabled: !futureOnly && searchTitle !== undefined,
      getNextPageParam: (page) => page.next ?? undefined,
      gcTime: 0,
      meta: { persist: false },
    },
  );
  const locationSearchQuery = trpc.activityLocation.search.useInfiniteQuery(
    {
      location: searchLocation ?? { kind: "name", name: "" },
      activityType: selectedActivityType,
      pageSize: ACTIVITY_PAGE_SIZE,
    },
    {
      enabled: !futureOnly && searchLocation !== undefined,
      getNextPageParam: (page) => page.next ?? undefined,
      refetchInterval: (query) =>
        query.state.data?.pages.some((page) =>
          page.activities.some((activity) => activity.location?.kind === "processing"),
        )
          ? processingPollInterval("active")
          : false,
      gcTime: 0,
      meta: { persist: false },
    },
  );
  const searchQuery = searchLocation ? locationSearchQuery : titleSearchQuery;
  const places = trpc.activityLocation.places.useQuery(
    { query: placeLookup ?? "" },
    {
      enabled: !futureOnly && placeLookup !== undefined,
      staleTime: Number.POSITIVE_INFINITY,
      retry: false,
      gcTime: 0,
      meta: { persist: false },
    },
  );
  const pageInput = useMemo(
    () => ({ ...queryInput, page: resolvedActivityPage, pageSize: ACTIVITY_PAGE_SIZE }),
    [queryInput, resolvedActivityPage],
  );
  const rangeKey = JSON.stringify(queryInput);
  const lastSuccessfulInput = useRef<{ rangeKey: string; input: typeof pageInput } | undefined>(
    undefined,
  );
  const query = trpc.calendar.weekListV2.useQuery(pageInput, {
    enabled: !searching && !futureOnly,
    placeholderData: (previousData) => previousData,
    refetchInterval: (query) =>
      query.state.data?.days.some((day) =>
        day.activities.some((activity) => activity.location?.kind === "processing"),
      )
        ? processingPollInterval("active")
        : false,
  });
  const overviewQuery = trpc.calendar.activityOverview.useQuery(
    {
      weeks: agendaRange.weeks,
      endDate: agendaRange.endDate,
      ...(selectedActivityType ? { activityType: selectedActivityType } : {}),
    },
    {
      enabled: showOverview,
      placeholderData: (previousData) => previousData,
    },
  );
  const trainingTotals = overviewQuery.isPlaceholderData ? undefined : overviewQuery.data;
  useEffect(() => {
    if (overviewQuery.data?.activityTypes) {
      lastSportTypes.current = overviewQuery.data.activityTypes;
    }
  }, [overviewQuery.data?.activityTypes]);
  useEffect(() => {
    if (query.data && !query.isPlaceholderData && !query.isError) {
      lastSuccessfulInput.current = { rangeKey, input: pageInput };
    }
  }, [query.data, query.isPlaceholderData, query.isError, rangeKey, pageInput]);
  const previousInput = lastSuccessfulInput.current;
  const pageData =
    query.data && (!query.isPlaceholderData || previousInput?.rangeKey === rangeKey)
      ? query.data
      : previousInput?.rangeKey === rangeKey
        ? trpcUtils.calendar.weekListV2.getData(previousInput.input)
        : undefined;
  const upcomingQuery = trpc.calendar.upcomingWorkouts.useQuery(
    { dateRange: upcomingRange },
    { enabled: futureOnly },
  );
  const showCalendar = showOverview && trainingTimeExpanded;
  const calendarQuery = trpc.calendar.calendarData.useQuery(
    { days: agendaRange.weeks * 7 },
    {
      enabled: showCalendar,
      placeholderData: (previousData) => (previousData?.length ? previousData : undefined),
    },
  );
  const processingStatus = useProcessingStatus({ datasets: ["activity"] });
  const previousProcessingStatus = useRef(processingStatus.data?.overallStatus);
  useEffect(() => {
    const status = processingStatus.data?.overallStatus;
    const previous = previousProcessingStatus.current;
    previousProcessingStatus.current = status;
    if (previous !== undefined && previous !== "ready" && status === "ready") {
      void trpcUtils.calendar.upcomingWorkouts.invalidate();
    }
  }, [processingStatus.data?.overallStatus, trpcUtils]);
  const bulkDelete = trpc.activity.bulkDelete.useMutation({
    onSuccess: async () => {
      await trpcUtils.calendar.weekListV2.invalidate();
      await trpcUtils.calendar.searchActivities.invalidate();
      await trpcUtils.activityLocation.search.invalidate();
      await trpcUtils.calendar.activityOverview.invalidate();
      await trpcUtils.calendar.calendarData.invalidate();
      await trpcUtils.activity.list.invalidate();
      await trpcUtils.calendar.upcomingWorkouts.invalidate();
      await trpcUtils.trainingProgression.strength.reset();
      await trpcUtils.trainingProgression.cycling.reset();
      await trpcUtils.insights.findings.invalidate();
      setSelectedActivities(new Map());
      setSelectMode(false);
    },
  });
  const mergeActivities = trpc.activity.merge.useMutation({
    onSuccess: async (data) => {
      await trpcUtils.calendar.weekListV2.invalidate();
      await trpcUtils.calendar.searchActivities.invalidate();
      await trpcUtils.activityLocation.search.invalidate();
      await trpcUtils.calendar.activityOverview.invalidate();
      await trpcUtils.calendar.calendarData.invalidate();
      await trpcUtils.activity.list.invalidate();
      await trpcUtils.calendar.upcomingWorkouts.invalidate();
      await trpcUtils.trainingProgression.strength.reset();
      await trpcUtils.trainingProgression.cycling.reset();
      await trpcUtils.insights.findings.invalidate();
      setSelectedActivities(new Map());
      setSelectMode(false);
      if (data?.analyticsJobId === null) {
        const groupId = data.groupId;
        Alert.alert(
          "Activities merged",
          "Activities merged. We couldn’t confirm the analytics refresh. Open the merged activity and choose Recompute to rebuild its analytics.",
          [
            { text: "Cancel", style: "cancel" },
            {
              text: "Recompute",
              onPress: () => router.push(`/activity/${groupId}`),
            },
          ],
        );
      }
    },
    onError: (error) => Alert.alert("Unable to merge activities", error.message),
  });
  // Memoized on the stable query payloads so viewability state updates do
  // not recreate agendaDays (and therefore listRows) on every render.
  const completedDays = useMemo(
    () =>
      searching
        ? searchQuery.data?.pages.flatMap(({ activities }) =>
            activities.map(({ date, ...activity }) => ({ date, activities: [activity] })),
          )
        : pageData?.days,
    [searching, searchQuery.data, pageData?.days],
  );
  const listQuery = searching ? searchQuery : query;
  const hasListData = searching ? !!searchQuery.data : !!pageData;
  const upcomingAgenda = useMemo(
    () => filterUpcomingActivityAgenda(upcomingQuery.data, upcomingSport),
    [upcomingQuery.data, upcomingSport],
  );
  const agendaDays = useMemo(
    () =>
      futureOnly
        ? upcomingAgenda.days.map((day) => ({ ...day, activities: [] }))
        : (completedDays ?? [])
            .filter((day) => day.activities.length > 0)
            .map((day) => ({ ...day, workouts: [] })),
    [futureOnly, upcomingAgenda, completedDays],
  );
  const hasActivities = agendaDays.some((day) => day.activities.length > 0);
  // Flattened FlatList rows: day headers, planned workouts, and completed
  // activities keep stable discriminated identity across modes and pages.
  // Activity keys are position-qualified (id + row index) so a row that moves
  // off-screen keeps no stale visibility until the next native event.
  const listRows = useMemo<ActivityListRow[]>(() => {
    const rows = agendaDays.flatMap((day, dayIndex): ActivityListRow[] => [
      {
        kind: "day-header",
        key: `day:${day.date}:${dayIndex}`,
        date: day.date,
      },
      ...day.workouts.map(
        (workout): ActivityListRow => ({
          kind: "planned",
          key: `planned:${workout.providerId}:${workout.id}`,
          workout,
        }),
      ),
      ...day.activities.map(
        (activity): ActivityListRow => ({
          kind: "activity",
          key: activity.id,
          activity,
        }),
      ),
    ]);
    return rows.map((row, index) =>
      row.kind === "activity" ? { ...row, key: `activity:${row.activity.id}:${index}` } : row,
    );
  }, [agendaDays]);
  const [viewableActivityKeys, setViewableActivityKeys] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const onViewableItemsChanged = useCallback(
    ({ viewableItems }: { viewableItems: ReadonlyArray<ActivityRowViewToken> }) => {
      const next = new Set<string>();
      for (const token of viewableItems) {
        if (token.item.kind === "activity") next.add(token.item.key);
      }
      setViewableActivityKeys((previous) =>
        previous.size === next.size && [...next].every((key) => previous.has(key))
          ? previous
          : next,
      );
    },
    [],
  );
  const sportTypes = overviewQuery.data?.activityTypes ?? lastSportTypes.current;
  const { startDate, endDate } = futureOnly ? upcomingRange : agendaRange;
  const rangeCaption = formatActivityAgendaCaption(startDate, endDate);
  const activeQuery = futureOnly ? upcomingQuery : listQuery;
  useDisplayWait(
    "activities",
    activeQuery,
    futureOnly ? !!upcomingQuery.data : hasListData,
    futureOnly ? "upcoming" : searching ? searchSelection?.kind : "completed",
  );
  const visibleOverview = showOverview ? overviewQuery : undefined;
  useDisplayWait("activities-overview", visibleOverview, trainingTotals != null);
  const visibleCalendar = showCalendar ? calendarQuery : undefined;
  useDisplayWait("training-calendar", visibleCalendar, visibleCalendar?.data != null);
  const showAgendaLoading = agendaDays.length === 0 && activeQuery.isLoading;
  const showRangeEmpty =
    agendaDays.length === 0 &&
    activeQuery.isSuccess &&
    !activeQuery.isFetching &&
    (futureOnly || pageData?.totalCount === 0);
  const visibleQueries = [
    ...(showOverview ? [overviewQuery] : []),
    ...(visibleCalendar ? [visibleCalendar] : []),
    activeQuery,
    processingStatus,
    ...(!futureOnly && placeLookup ? [places] : []),
  ];
  const connectionFailures = visibleQueries.filter(
    (query) => query.error != null && isConnectionFailure(query.error),
  );
  const sharedConnectionFailure = connectionFailures.length > 1;
  const isSharedConnectionFailure = (error: unknown) =>
    sharedConnectionFailure && isConnectionFailure(error);
  const retryConnectionFailures = () => {
    for (const query of connectionFailures) void query.refetch?.();
  };
  const retryingConnectionFailures = connectionFailures.some((query) => query.isFetching === true);
  const activityCount = pageData?.totalCount ?? 0;
  const currentActivityPage = pageData?.page ?? resolvedActivityPage;
  useEffect(() => {
    if (query.data && !query.isPlaceholderData) setActivityPage(query.data.page);
  }, [query.data, query.isPlaceholderData]);
  const selectedCount = selectedActivityIds.size;
  const selectedTypes = new Set(selectedActivities.values());
  const isYogaStretchingPair =
    selectedCount === 2 &&
    selectedTypes.size === 2 &&
    selectedTypes.has("yoga") &&
    selectedTypes.has("stretching");
  const mergePreviewQuery = trpc.activity.mergePreview.useQuery(
    { ids: [...selectedActivityIds] },
    { enabled: isYogaStretchingPair },
  );
  const mergePreview = mergePreviewQuery.data;
  const isSameTypeMerge = selectedCount >= 2 && selectedTypes.size === 1;
  const isMixedPreviewMerge =
    isYogaStretchingPair &&
    mergePreview != null &&
    !mergePreviewQuery.isLoading &&
    !mergePreviewQuery.isError &&
    !mergePreviewQuery.isFetching &&
    !mergePreviewQuery.isPlaceholderData &&
    selectedActivityIds.has(mergePreview.originalGroupId);
  const mergeEligible = isSameTypeMerge || isMixedPreviewMerge;
  const mergePreviewForControls = isMixedPreviewMerge
    ? mergePreview
    : isYogaStretchingPair &&
        mergePreview === null &&
        !mergePreviewQuery.isError &&
        !mergePreviewQuery.isPlaceholderData
      ? null
      : undefined;
  const mergePreviewChecking =
    isYogaStretchingPair &&
    (mergePreviewQuery.isLoading ||
      (mergePreviewQuery.isFetching && !mergePreviewQuery.isError) ||
      (mergePreviewQuery.isPlaceholderData && !mergePreviewQuery.isError) ||
      (mergePreview === undefined && !mergePreviewQuery.isError));
  const latestMergePreview = useRef<{
    ids: string[];
    preview: typeof mergePreview;
    isMixedPreviewMerge: boolean;
  }>({ ids: [], preview: undefined, isMixedPreviewMerge: false });
  useEffect(() => {
    latestMergePreview.current = {
      ids: [...selectedActivityIds],
      preview: mergePreview,
      isMixedPreviewMerge,
    };
  }, [isMixedPreviewMerge, mergePreview, selectedActivityIds]);
  const { refreshing, onRefresh } = useRefresh({
    invalidate: () =>
      Promise.all([
        trpcUtils.calendar.weekListV2.invalidate(),
        trpcUtils.calendar.searchActivities.invalidate(),
        trpcUtils.activityLocation.search.invalidate(),
        trpcUtils.calendar.activityOverview.invalidate(),
        trpcUtils.calendar.calendarData.invalidate(),
        trpcUtils.calendar.upcomingWorkouts.invalidate(),
        trpcUtils.activity.list.invalidate(),
        trpcUtils.processing.status.invalidate(),
        ...(isYogaStretchingPair ? [trpcUtils.activity.mergePreview.invalidate()] : []),
      ]).then(() => undefined),
  });
  const toggleSelectedActivity = (activityId: string, activityType: string) => {
    setSelectedActivities((current) => {
      const next = new Map(current);
      if (next.has(activityId)) {
        next.delete(activityId);
      } else {
        next.set(activityId, activityType);
      }
      return next;
    });
  };
  const submitSearch = () => {
    setPlaceLookup(undefined);
    setSearchSelection(
      searchName
        ? { kind: searchMode === "location" ? "name" : "title", name: searchName }
        : undefined,
    );
    cancelSelection();
  };

  const clearSearch = () => {
    setSearchDraft("");
    setSearchSelection(undefined);
    setPlaceLookup(undefined);
    cancelSelection();
  };
  const updateActivityType = (nextActivityType: string) => {
    setActivityType(nextActivityType);
    setActivityPage(0);
    cancelSelection();
  };
  const updatePreset = (nextPreset: ActivityAgendaPreset) => {
    setPreset(nextPreset);
    setActivityPage(0);
    cancelSelection();
  };
  const confirmBulkDelete = () => {
    if (selectedCount === 0) return;
    Alert.alert(
      "Delete Activities",
      `Delete ${selectedCount} selected ${selectedCount === 1 ? "activity" : "activities"}? This cannot be undone.`,
      [
        { text: "Cancel", style: "cancel" },
        {
          text: "Delete",
          style: "destructive",
          onPress: () => {
            bulkDelete.mutate({ ids: [...selectedActivityIds] });
          },
        },
      ],
    );
  };
  const confirmMerge = () => {
    if (!mergeEligible) return;
    const ids = [...selectedActivityIds];
    const preview =
      !isSameTypeMerge &&
      isMixedPreviewMerge &&
      mergePreview &&
      selectedActivityIds.has(mergePreview.originalGroupId)
        ? mergePreview
        : null;
    if (!isSameTypeMerge && !preview) return;
    const confirmLabel = preview
      ? `Keep ${preview.sourceName} · ${formatActivityTypeLabel(preview.activityType)}`
      : "Merge";
    const message = preview
      ? `Keep ${preview.sourceName} · ${formatActivityTypeLabel(preview.activityType)} and its recorded time. Both source records will remain.`
      : "Combine the selected activities into one activity spanning their times? Original provider records remain.";
    Alert.alert("Merge Activities", message, [
      { text: "Cancel", style: "cancel" },
      {
        text: confirmLabel,
        onPress: () => {
          if (!preview) {
            mergeActivities.mutate({ ids });
            return;
          }
          const latest = latestMergePreview.current;
          const previewUnchanged =
            latest.isMixedPreviewMerge &&
            latest.preview?.originalActivityId === preview.originalActivityId &&
            latest.preview?.originalGroupId === preview.originalGroupId &&
            latest.ids.length === ids.length &&
            latest.ids.every((id) => ids.includes(id));
          if (!previewUnchanged) {
            Alert.alert(
              "Merge Activities",
              "The merge preview has changed. Reopen Merge to continue.",
            );
            return;
          }
          mergeActivities.mutate({ ids, originalActivityId: preview.originalActivityId });
        },
      },
    ]);
  };

  const searchingLoadingOnly = searching && listQuery.isLoading && !hasListData;
  const searchingErrorOnly =
    searching &&
    listQuery.isError &&
    !isSharedConnectionFailure(listQuery.error) &&
    (!hasListData || !hasActivities);
  const searchingEmpty =
    searching &&
    !hasActivities &&
    !searchQuery.hasNextPage &&
    !isSharedConnectionFailure(listQuery.error);
  const showSearchingRows =
    searching && !searchingLoadingOnly && !searchingErrorOnly && !searchingEmpty;

  const listEmptyContent = searching ? (
    searchingLoadingOnly ? (
      <QueryStatePanel variant="loading" minHeight={200} />
    ) : searchingErrorOnly ? (
      <QueryStatePanel
        variant="error"
        message={userFacingErrorMessage(listQuery.error)}
        onRetry={() => void listQuery.refetch()}
        retrying={listQuery.isFetching}
      />
    ) : searchingEmpty ? (
      <QueryStatePanel variant="empty" message="No matching activities." minHeight={120} />
    ) : null
  ) : showAgendaLoading ? (
    <QueryStatePanel variant="loading" minHeight={200} />
  ) : showRangeEmpty ? (
    <QueryStatePanel variant="empty" message="No workouts in this date range." minHeight={120} />
  ) : null;

  const listHeader = (
    <>
      <ProcessingStatusWidget
        data={processingStatus.data}
        error={
          isSharedConnectionFailure(processingStatus.error) ? undefined : processingStatus.error
        }
        loading={processingStatus.isLoading}
      />

      {sharedConnectionFailure ? (
        <QueryStatePanel
          variant="error"
          message={userFacingErrorMessage(connectionFailures[0]?.error)}
          minHeight={72}
          onRetry={retryConnectionFailures}
          retrying={retryingConnectionFailures}
        />
      ) : null}

      <ScreenSections
        label="Activity views"
        sections={ACTIVITY_VIEWS}
        selected={view}
        onSelect={(next) => {
          if (next === view) return;
          setView(next);
          cancelSelection();
        }}
      />
      {!futureOnly ? (
        <>
          <View style={styles.searchRow}>
            {(["title", "location"] as const).map((mode) => (
              <TouchableOpacity
                key={mode}
                style={styles.filterChip}
                accessibilityRole="button"
                accessibilityState={{ selected: mode === searchMode }}
                onPress={() => {
                  if (mode === searchMode) return;
                  setSearchMode(mode);
                  clearSearch();
                }}
              >
                <Text style={[styles.filterChipText, mode === searchMode && styles.filterCurrent]}>
                  {mode === "title" ? "Title" : "Location"}
                </Text>
              </TouchableOpacity>
            ))}
          </View>
          <View style={styles.searchRow}>
            <TextInput
              accessibilityLabel={searchLabel}
              placeholder={searchLabel}
              placeholderTextColor={colors.textSecondary}
              value={searchDraft}
              maxLength={200}
              onChangeText={(value) => {
                setSearchDraft(value);
                setPlaceLookup(undefined);
              }}
              onSubmitEditing={submitSearch}
              returnKeyType="search"
              style={styles.searchInput}
            />
            <TouchableOpacity
              style={styles.selectButton}
              accessibilityRole="button"
              onPress={submitSearch}
            >
              <Text style={styles.selectButtonText}>Search</Text>
            </TouchableOpacity>
            {searchMode === "location" ? (
              <TouchableOpacity
                style={styles.selectButton}
                accessibilityRole="button"
                accessibilityState={{ disabled: !searchName }}
                disabled={!searchName}
                onPress={() => {
                  setSearchSelection({ kind: "name", name: searchName });
                  setPlaceLookup(searchName);
                  cancelSelection();
                }}
              >
                <Text style={styles.selectButtonText}>Look up a place</Text>
              </TouchableOpacity>
            ) : null}
            {searching ? (
              <TouchableOpacity
                style={styles.selectButton}
                accessibilityRole="button"
                onPress={clearSearch}
              >
                <Text style={styles.selectButtonText}>Clear search</Text>
              </TouchableOpacity>
            ) : null}
          </View>
          {placeLookup && places.isFetching && !places.data ? (
            <QueryStatePanel variant="loading" minHeight={44} />
          ) : placeLookup && places.isError && !isSharedConnectionFailure(places.error) ? (
            <QueryStatePanel
              variant="error"
              message={places.error?.message}
              minHeight={60}
              retryLabel="Retry place lookup"
              onRetry={() => void places.refetch()}
            />
          ) : placeLookup && places.data?.length === 0 ? (
            <Text style={styles.selectionGuidance} accessibilityLiveRegion="polite">
              No places found.
            </Text>
          ) : placeLookup && places.data ? (
            <View style={styles.controlsPanel}>
              <Text style={styles.selectionGuidance}>
                Choose a place to find nearby GPS activities.
              </Text>
              {places.data.map(({ id, label, latitude, longitude }) => (
                <TouchableOpacity
                  key={id}
                  style={styles.selectButton}
                  accessibilityRole="button"
                  onPress={() => {
                    setPlaceLookup(undefined);
                    setSearchSelection({ kind: "nearby", latitude, longitude, label });
                    cancelSelection();
                  }}
                >
                  <Text style={styles.selectButtonText}>{label}</Text>
                </TouchableOpacity>
              ))}
            </View>
          ) : null}
          {searchSelection?.kind === "nearby" ? (
            <Text style={styles.selectionGuidance} accessibilityLiveRegion="polite">
              Near {searchSelection.label}
            </Text>
          ) : null}
          {(placeLookup && !!places.data?.length) || searchSelection?.kind === "nearby" ? (
            <Text style={styles.selectionGuidance}>
              Place lookup by <Link href="https://www.geoapify.com/">Geoapify</Link>
              {" · "}
              <Link href="https://www.openstreetmap.org/copyright">
                © OpenStreetMap contributors
              </Link>
            </Text>
          ) : null}

          <ActivityControls
            activityTypes={sportTypes}
            activityType={activityType}
            preset={preset}
            searching={searching}
            canSelect={hasActivities}
            selectMode={selectMode}
            selectedCount={selectedCount}
            deletePending={bulkDelete.isPending}
            mergePending={mergeActivities.isPending}
            mergeEligible={mergeEligible}
            mergePreview={mergePreviewForControls}
            mergePreviewChecking={mergePreviewChecking}
            mergePreviewError={isYogaStretchingPair ? mergePreviewQuery.error : null}
            mergePreviewRetrying={mergePreviewQuery.isFetching}
            isYogaStretchingPair={isYogaStretchingPair}
            mixedTypes={selectedTypes.size > 1}
            onActivityTypeChange={updateActivityType}
            onPresetChange={updatePreset}
            onSelect={() => setSelectMode(true)}
            onCancelSelection={cancelSelection}
            onDeleteSelected={confirmBulkDelete}
            onMergeSelected={confirmMerge}
            onRetryMergePreview={() => void mergePreviewQuery.refetch()}
          />
        </>
      ) : upcomingAgenda.sports.length > 0 ? (
        <View style={styles.searchRow}>
          {[undefined, ...upcomingAgenda.sports].map((type) => (
            <TouchableOpacity
              key={type === undefined ? "all" : `sport:${type}`}
              accessibilityRole="button"
              accessibilityState={{ selected: upcomingSport === type }}
              onPress={() => setUpcomingSport(type)}
              style={styles.filterChip}
            >
              <Text style={[styles.filterChipText, upcomingSport === type && styles.filterCurrent]}>
                {type === undefined ? "All activities" : formatActivityTypeLabel(type)}
              </Text>
            </TouchableOpacity>
          ))}
        </View>
      ) : null}
      {!futureOnly && bulkDelete.error ? (
        <QueryStatePanel variant="error" message={userFacingErrorMessage(bulkDelete.error)} />
      ) : null}

      {showOverview ? (
        <>
          <View style={styles.trainingSummary}>
            <TouchableOpacity
              accessibilityRole="button"
              aria-expanded={trainingTimeExpanded}
              accessibilityState={{ expanded: trainingTimeExpanded }}
              onPress={() => setTrainingTimeExpanded((expanded) => !expanded)}
              style={styles.summaryButton}
            >
              <Text style={styles.summaryTitle}>Training time</Text>
              {overviewQuery.isPlaceholderData ? (
                <Text style={styles.summaryMeta}>
                  {overviewQuery.isPaused ? "Waiting for a connection" : "Updating…"}
                </Text>
              ) : trainingTotals ? (
                <Text style={styles.summaryMeta}>
                  {trainingTotals.activityCount}{" "}
                  {trainingTotals.activityCount === 1 ? "activity" : "activities"} ·{" "}
                  {formatDurationMinutes(trainingTotals.totalMinutes)}
                </Text>
              ) : null}
              <Text style={styles.summaryMeta} aria-hidden>
                {trainingTimeExpanded ? "⌃" : "⌄"}
              </Text>
            </TouchableOpacity>
          </View>

          {overviewQuery.isLoading && !overviewQuery.data ? (
            <QueryStatePanel variant="loading" minHeight={60} />
          ) : overviewQuery.isError && !isSharedConnectionFailure(overviewQuery.error) ? (
            <QueryStatePanel
              variant="error"
              message={userFacingErrorMessage(overviewQuery.error)}
              minHeight={72}
            />
          ) : null}

          {trainingTimeExpanded ? (
            <>
              {trainingTotals ? <ActivityOverview overview={trainingTotals} units={units} /> : null}
              {calendarQuery.isLoading && !calendarQuery.data ? (
                <QueryStatePanel variant="loading" minHeight={180} />
              ) : null}
              {calendarQuery.isError && !isSharedConnectionFailure(calendarQuery.error) ? (
                <QueryStatePanel
                  variant="error"
                  message={userFacingErrorMessage(calendarQuery.error)}
                  minHeight={72}
                />
              ) : null}
              {calendarQuery.data || (!calendarQuery.isLoading && !calendarQuery.isError) ? (
                <ActivityHeatmap
                  data={(calendarQuery.data ?? []).filter(
                    (day) => day.date >= agendaRange.startDate && day.date <= agendaRange.endDate,
                  )}
                />
              ) : null}
            </>
          ) : null}
        </>
      ) : null}

      {showSearchingRows && listQuery.isError && !isSharedConnectionFailure(listQuery.error) ? (
        <QueryStatePanel
          variant="error"
          message={userFacingErrorMessage(listQuery.error)}
          minHeight={72}
          style={styles.backgroundErrorPanel}
          onRetry={() => void listQuery.refetch()}
          retrying={listQuery.isFetching}
        />
      ) : null}

      {!searching ? (
        <View style={styles.daySection}>
          <Text accessibilityRole="header" style={styles.dayHeader}>
            Workout calendar
          </Text>
          <Text style={styles.activityMeta}>{rangeCaption}</Text>
          {!futureOnly && listQuery.isError && !isSharedConnectionFailure(listQuery.error) ? (
            <QueryStatePanel
              variant="error"
              message={userFacingErrorMessage(listQuery.error)}
              minHeight={72}
              style={styles.backgroundErrorPanel}
              onRetry={() => void listQuery.refetch()}
              retrying={listQuery.isFetching}
            />
          ) : null}
          {futureOnly &&
          upcomingQuery.isError &&
          !isSharedConnectionFailure(upcomingQuery.error) ? (
            <QueryStatePanel
              variant="error"
              title="Planned workouts: Could not load this section"
              message={userFacingErrorMessage(upcomingQuery.error)}
              minHeight={72}
              onRetry={() => void upcomingQuery.refetch()}
              retrying={upcomingQuery.isFetching}
            />
          ) : null}
        </View>
      ) : null}
    </>
  );

  const listFooter = searching ? (
    showSearchingRows && searchQuery.hasNextPage ? (
      <TouchableOpacity
        style={styles.selectButton}
        accessibilityRole="button"
        disabled={searchQuery.isFetching}
        onPress={() => void searchQuery.fetchNextPage()}
      >
        <Text style={styles.selectButtonText}>
          {searchQuery.isFetchingNextPage ? "Loading…" : "Load more"}
        </Text>
      </TouchableOpacity>
    ) : null
  ) : !futureOnly ? (
    <PaginationControls
      page={currentActivityPage}
      pageSize={ACTIVITY_PAGE_SIZE}
      totalItems={activityCount}
      itemLabel="activities"
      onPageChange={setActivityPage}
    />
  ) : null;

  return (
    <FlatList
      testID="activities-list"
      style={styles.container}
      contentContainerStyle={[styles.content, styles.daySection]}
      keyboardShouldPersistTaps="handled"
      refreshControl={
        <RefreshControl
          refreshing={refreshing}
          onRefresh={onRefresh}
          tintColor={colors.textSecondary}
        />
      }
      data={listRows}
      keyExtractor={(row) => row.key}
      renderItem={({ item }) => {
        if (item.kind === "day-header") {
          return (
            <View style={[styles.daySection, searching && styles.searchDayHeader]}>
              <View style={styles.dayHeaderRow}>
                <Text style={styles.dayHeader}>{formatDayHeader(item.date)}</Text>
                <View style={styles.dayHeaderRule} />
              </View>
            </View>
          );
        }
        if (item.kind === "planned") {
          return <PlannedWorkoutCard workout={item.workout} />;
        }
        const activity = item.activity;
        return (
          <CompletedActivityCard
            activity={activity}
            units={units}
            selectMode={selectMode}
            selected={selectedActivityIds.has(activity.id)}
            photoPreviewEnabled={viewableActivityKeys.has(item.key)}
            onPress={() => {
              if (selectMode) {
                toggleSelectedActivity(activity.id, activity.activityType);
                return;
              }
              router.push(`/activity/${activity.id}`);
            }}
          />
        );
      }}
      ListHeaderComponent={listHeader}
      ListHeaderComponentStyle={{ gap: spacing.md }}
      ListEmptyComponent={listEmptyContent ?? undefined}
      ListFooterComponent={listFooter ?? undefined}
      viewabilityConfig={ACTIVITY_VIEWABILITY_CONFIG}
      onViewableItemsChanged={onViewableItemsChanged}
    />
  );
}

function formatDayHeader(dateStr: string): string {
  const date = parseValidDate(`${dateStr}T00:00:00`);
  if (!date) return dateStr;
  if (isToday(date)) return "Today";
  if (isYesterday(date)) return "Yesterday";
  return formatDateForDisplay(date);
}
