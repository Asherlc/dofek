import * as Sentry from "@sentry/react-native";
import { QueryClientProvider, useQuery } from "@tanstack/react-query";
import * as Device from "expo-device";
import { Stack, usePathname, useRouter, useSegments } from "expo-router";
import * as SplashScreen from "expo-splash-screen";
import { useEffect, useMemo, useRef, useState } from "react";
import {
  ActivityIndicator,
  AppState,
  Platform,
  Pressable,
  StyleSheet,
  Text,
  View,
} from "react-native";
import { SafeAreaProvider } from "react-native-safe-area-context";
import { AccountDeletionStatusScreen } from "../components/AccountDeletionStatusScreen";
import {
  loadAnyMobileAccountErasurePreparation,
  loadMobileAccountErasureStatusCapability,
} from "../lib/account-erasure-storage";
import {
  AppStoreBillingService,
  useAppStoreBillingTransactionUpdates,
} from "../lib/app-store-billing";
import { AuthProvider, useAuth } from "../lib/auth-context";
import {
  initBackgroundAccelerometerSync,
  teardownBackgroundAccelerometerSync,
} from "../lib/background-accelerometer-sync";
import { syncBleHeartRate } from "../lib/background-ble-heart-rate-sync";
import {
  initBackgroundHealthKitSync,
  teardownBackgroundHealthKitSync,
} from "../lib/background-health-kit-sync";
import { createBackgroundRefreshDiagnostics } from "../lib/background-refresh-diagnostics";
import { runRequiredBackgroundRefreshWork } from "../lib/background-refresh-work";
import {
  createWatchSyncClient,
  initBackgroundWatchInertialMeasurementUnitSync,
  teardownBackgroundWatchInertialMeasurementUnitSync,
} from "../lib/background-watch-inertial-measurement-unit-sync";
import { retryWhoopBleConnection, syncWhoopBle } from "../lib/background-whoop-ble-sync";
import type { HealthKitSyncOperation } from "../lib/health-kit-auth-rejection";
import { HealthKitManualSyncController } from "../lib/health-kit-manual-sync";
import { HealthKitManualSyncProvider } from "../lib/health-kit-manual-sync-context";
import type { SyncTrpcClient } from "../lib/health-kit-sync-types";
import { invalidateSyncedHealthData } from "../lib/invalidate-synced-health-data";
import { registerMobileQueryLifecycle } from "../lib/mobile-query-lifecycle";
import { MobileQueryPersistenceProvider } from "../lib/mobile-query-persistence";
import { createAppQueryClient } from "../lib/query-client";
import { rootStackScreenOptions } from "../lib/root-stack-screen-options";
import { runAfterUiIdle } from "../lib/runAfterUiIdle";
import { getTrpcUrl } from "../lib/server";
import { registerSleepWidgetPublisher } from "../lib/sleep-widget";
import {
  finishStartupPhase,
  markAppInteractive,
  startStartupPhase,
  startStartupTelemetry,
} from "../lib/startup-telemetry";
import { captureException, initTelemetry, logger, setTelemetryRoute } from "../lib/telemetry";
import { trpc } from "../lib/trpc";
import { createTrpcFetch } from "../lib/trpc-fetch";
import { createMobileTrpcLinks } from "../lib/trpc-links";
import { useBleHeartRateSync } from "../lib/useBleHeartRateSync";
import { useCollectionNotifications } from "../lib/useCollectionNotifications";
import { useWhoopBleSync } from "../lib/useWhoopBleSync";
import { getVersionHeaders } from "../lib/version-headers";
import { configureWhoopUploads } from "../lib/whoop-upload-session";
import { recordHangTelemetryPhase, recordHangTelemetryRoute } from "../modules/app-hang-telemetry";
import { addBackgroundRefreshListener } from "../modules/background-refresh";
import {
  confirmSamplesDrain as confirmHeartRateSamplesDrain,
  disconnectAndClearBufferedSamples as disconnectAndClearHeartRateBufferedSamples,
  peekBufferedSamples as peekHeartRateSamples,
} from "../modules/ble-heart-rate";
import {
  addCaptureErrorListener,
  addConnectionStateListener as addWhoopConnectionStateListener,
  addDeviceStateListener as addWhoopDeviceStateListener,
  findWhoop,
  flushUploads,
  getDataPathStats as getWhoopDataPathStats,
  getDeviceSummary as getWhoopDeviceSummary,
  retryConnection as retryWhoopConnection,
  startImuStreaming,
  stopImuStreaming,
  connect as whoopConnect,
  disconnect as whoopDisconnect,
} from "../modules/whoop-ble";
import { colors } from "../theme";
import LoginScreen from "./login";

try {
  initTelemetry();
} catch (error: unknown) {
  captureException(error, { source: "bootstrap-telemetry-init", route: "/bootstrap" });
}

try {
  startStartupTelemetry();
} catch (error: unknown) {
  captureException(error, { source: "startup-telemetry-init", route: "/bootstrap" });
}

SplashScreen.preventAutoHideAsync().catch((error: unknown) => {
  captureException(error, { source: "splash-screen-prevent-auto-hide", route: "/splash" });
});

/**
 * Headless component that manages WHOOP BLE accelerometer sync.
 * Must be rendered inside the tRPC provider tree so it can use tRPC query hooks.
 */
const whoopDeps = {
  configureUpload: configureWhoopUploads,
  flushUploads,
  addCaptureErrorListener,
  getDataPathStats: () =>
    getWhoopDataPathStats((error) =>
      captureException(error, { source: "whoop-ble-history-summary" }),
    ),
  findWhoop,
  connect: whoopConnect,
  startImuStreaming,
  stopImuStreaming,
  addConnectionStateListener: addWhoopConnectionStateListener,
  disconnect: whoopDisconnect,
  retryConnection: retryWhoopConnection,
  getDeviceSummary: getWhoopDeviceSummary,
  addDeviceStateListener: addWhoopDeviceStateListener,
};

function WhoopBleSyncManager({
  userId,
  token,
  serverURL,
  diagnosticId,
}: {
  userId: string;
  token: string;
  serverURL: string;
  diagnosticId: string | null;
}) {
  const context = useMemo(
    () => ({
      userId,
      token,
      serverURL,
      ...(diagnosticId ? { diagnosticId } : {}),
      headers: {
        ...getVersionHeaders(),
        "x-timezone": Intl.DateTimeFormat().resolvedOptions().timeZone,
      },
    }),
    [userId, token, serverURL, diagnosticId],
  );
  useWhoopBleSync(context, whoopDeps);
  return null;
}

const bleHeartRateDeps = {
  peekBufferedSamples: peekHeartRateSamples,
  confirmSamplesDrain: confirmHeartRateSamplesDrain,
  disconnectAndClearBufferedSamples: disconnectAndClearHeartRateBufferedSamples,
};

function createBleHeartRateUploadClient(trpcClient: ReturnType<typeof trpc.createClient>) {
  return {
    bleHeartRateSync: {
      pushSamples: {
        mutate: (input: Parameters<typeof trpcClient.bleHeartRateSync.pushSamples.mutate>[0]) =>
          trpcClient.bleHeartRateSync.pushSamples.mutate(input),
      },
    },
  };
}

function BleHeartRateSyncManager({
  trpcClient,
}: {
  trpcClient: ReturnType<typeof trpc.createClient>;
}) {
  const uploadClient = useMemo(() => createBleHeartRateUploadClient(trpcClient), [trpcClient]);
  useBleHeartRateSync(uploadClient, bleHeartRateDeps);
  return null;
}

function TelemetryRouteSync({
  screenOverride,
}: {
  screenOverride?: "/login" | "/account-deletion" | "/bootstrap";
}) {
  const pathname = usePathname();
  const segments = useSegments();
  const telemetryRoute = screenOverride ?? pathname;
  // File-template segments only (never a concrete pathname); overrides
  // record the effective screen, matching telemetryRoute.
  const routeTemplate = screenOverride ? screenOverride.slice(1) : segments.join("/") || "/";

  useEffect(() => {
    setTelemetryRoute(telemetryRoute);
  }, [telemetryRoute]);

  useEffect(() => {
    recordHangTelemetryRoute(routeTemplate);
  }, [routeTemplate]);

  return null;
}

function AuthGate() {
  const {
    accountErasureCleanupInProgress,
    accountSessionOwnerNonce,
    isCurrentSessionOwner,
    user,
    serverUrl,
    isLoading,
    sessionToken,
    whoopUploadDiagnosticId,
    bootstrapError,
    healthKitAuthRejectionTracker,
    logout,
    retryBootstrap,
  } = useAuth();
  const userId = user?.id;
  const pathname = usePathname();
  const router = useRouter();
  const [backgroundSyncReady, setBackgroundSyncReady] = useState(false);
  const [deletionRecoveryReady, setDeletionRecoveryReady] = useState(false);
  const [hasSavedDeletionRecovery, setHasSavedDeletionRecovery] = useState(false);
  const [localCleanupPending, setLocalCleanupPending] = useState(false);
  const [localCleanupOwnerNonce, setLocalCleanupOwnerNonce] = useState<string | null>(null);
  const [manualSyncController, setManualSyncController] =
    useState<HealthKitManualSyncController | null>(null);
  const manualSyncOwner = useRef<{
    userId: string;
    controller: HealthKitManualSyncController;
  } | null>(null);
  const startupInteractiveMarkedRef = useRef(false);
  const localCleanupBlocksSession =
    localCleanupPending && (!user || localCleanupOwnerNonce === accountSessionOwnerNonce);
  // Global erasure can stay true under a stale lease while a replacement user is present.
  // Only retire alerts when that gate means this device has no current user.
  const collectionSessionEnded =
    (accountErasureCleanupInProgress && !user) ||
    localCleanupBlocksSession ||
    (!isLoading && !bootstrapError && !user);
  const collectionReady =
    !accountErasureCleanupInProgress &&
    !isLoading &&
    !bootstrapError &&
    deletionRecoveryReady &&
    backgroundSyncReady;
  useCollectionNotifications(collectionSessionEnded ? false : collectionReady ? true : undefined, {
    sessionOwnerNonce: accountSessionOwnerNonce,
    isCurrentSessionOwner,
  });

  useEffect(() => {
    finishStartupPhase("javascript", "ready");
  }, []);

  const trpcClient = useMemo(() => {
    const url = getTrpcUrl(serverUrl);
    const versionHeaders = getVersionHeaders();
    const commonOptions = {
      url,
      fetch: createTrpcFetch(),
      methodOverride: "POST" as const,
      headers: () => {
        const timezone = Intl.DateTimeFormat().resolvedOptions().timeZone;
        const defaultHeaders = { ...versionHeaders, "x-timezone": timezone };
        return sessionToken
          ? { Authorization: `Bearer ${sessionToken}`, ...defaultHeaders }
          : defaultHeaders;
      },
    };

    return trpc.createClient({
      links: createMobileTrpcLinks(commonOptions),
    });
  }, [serverUrl, sessionToken]);

  const [billingQueryClient] = useState(createAppQueryClient);
  useEffect(() => {
    billingQueryClient.mount();
    return () => billingQueryClient.unmount();
  }, [billingQueryClient]);
  const timezone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  const billingStatus = useQuery(
    {
      queryKey: ["history-access", userId, accountSessionOwnerNonce, timezone],
      queryFn: () => trpcClient.billing.status.query(),
      enabled: Boolean(userId && sessionToken && !localCleanupBlocksSession),
      refetchOnWindowFocus: "always",
      refetchOnReconnect: "always",
      refetchInterval: 60_000,
      meta: { persist: false },
    },
    billingQueryClient,
  );
  const access = billingStatus.isError ? undefined : billingStatus.data?.access;
  const historyScope =
    access?.kind === "limited"
      ? `${timezone}:${access.startDate}:${access.endDateExclusive}`
      : access?.kind;
  const historyCacheOwner = `${userId ?? "signed-out"}:${historyScope ?? "unverified"}`;
  const scopedCache = useMemo(
    () => ({ owner: historyCacheOwner, queryClient: createAppQueryClient() }),
    [historyCacheOwner],
  );
  const { queryClient } = scopedCache;

  useEffect(() => {
    return registerSleepWidgetPublisher({ queryClient }).dispose;
  }, [queryClient]);

  const healthKitSyncClient: SyncTrpcClient = useMemo(() => {
    // Bound to the render values at client creation: the tracker compares
    // this identity against the live refs at dispatch, so a call through a
    // client captured for a previous session is superseded and can neither
    // record nor recover another session's rejection.
    const track = <T,>(operation: HealthKitSyncOperation, run: () => Promise<T>): Promise<T> =>
      healthKitAuthRejectionTracker.wrap(operation, run, {
        userId: userId ?? null,
        sessionToken,
        sessionOwnerNonce: accountSessionOwnerNonce,
      });
    return {
      healthKitSync: {
        recordSync: {
          mutate: (input) =>
            track("recordSync", () => trpcClient.healthKitSync.recordSync.mutate(input)),
        },
        deleteQuantitySamples: {
          mutate: (input) =>
            track("deleteQuantitySamples", () =>
              trpcClient.healthKitSync.deleteQuantitySamples.mutate(input),
            ),
        },
        pushQuantitySamples: {
          mutate: (input) =>
            track("pushQuantitySamples", () =>
              trpcClient.healthKitSync.pushQuantitySamples.mutate(input),
            ),
        },
        pushRunningStepSamples: {
          mutate: (input) =>
            track("pushRunningStepSamples", () =>
              trpcClient.healthKitSync.pushRunningStepSamples.mutate(input),
            ),
        },
        pushWorkouts: {
          mutate: (input) =>
            track("pushWorkouts", () => trpcClient.healthKitSync.pushWorkouts.mutate(input)),
        },
        pushWorkoutRoutes: {
          mutate: (input) =>
            track("pushWorkoutRoutes", () =>
              trpcClient.healthKitSync.pushWorkoutRoutes.mutate(input),
            ),
        },
        pushSleepSamples: {
          mutate: (input) =>
            track("pushSleepSamples", () =>
              trpcClient.healthKitSync.pushSleepSamples.mutate(input),
            ),
        },
      },
    };
  }, [trpcClient, healthKitAuthRejectionTracker, sessionToken, userId, accountSessionOwnerNonce]);

  const appStoreBillingService = useMemo(
    () => new AppStoreBillingService({ queryClient, trpcClient }),
    [queryClient, trpcClient],
  );
  const appStoreBillingCanObserve =
    Boolean(user) &&
    deletionRecoveryReady &&
    !accountErasureCleanupInProgress &&
    !(localCleanupPending && localCleanupOwnerNonce === accountSessionOwnerNonce);
  useAppStoreBillingTransactionUpdates(appStoreBillingService, appStoreBillingCanObserve);

  useEffect(() => {
    let active = true;
    let restored = false;
    const restoreDeletionState = async (): Promise<void> => {
      try {
        const [statusCapability, preparation] = await Promise.all([
          loadMobileAccountErasureStatusCapability(),
          loadAnyMobileAccountErasurePreparation(),
        ]);
        if (!active) return;
        restored = true;
        setHasSavedDeletionRecovery(
          statusCapability !== null ||
            (preparation !== null && "confirmationAttemptedAt" in preparation),
        );
        setLocalCleanupPending(statusCapability?.localCleanupPending === true);
        setLocalCleanupOwnerNonce(statusCapability?.cleanupOwnerNonce ?? null);
        setDeletionRecoveryReady(true);
      } catch (error: unknown) {
        captureException(error, { source: "account-erasure-mobile-root-restore" });
        if (active) {
          setDeletionRecoveryReady(true);
        }
      }
    };
    void restoreDeletionState();
    const appStateSubscription = AppState.addEventListener("change", (nextState) => {
      if (nextState === "active" && !restored) {
        void restoreDeletionState();
      }
    });

    return () => {
      active = false;
      appStateSubscription.remove();
    };
  }, []);

  useEffect(() => {
    if (!user?.id) return;
    return () => {
      queryClient.clear();
    };
  }, [queryClient, user?.id]);

  useEffect(() => {
    if (user) return;
    queryClient.clear();
  }, [queryClient, user]);

  useEffect(() => {
    if (isLoading || startupInteractiveMarkedRef.current) return;

    startupInteractiveMarkedRef.current = true;
    startStartupPhase("splash-hide");
    SplashScreen.hideAsync()
      .then(() => {
        markAppInteractive({ serviceBootstrapExpected: Boolean(user) });
      })
      .catch((error: unknown) => {
        captureException(error, { source: "splash-screen-hide" });
        markAppInteractive({
          serviceBootstrapExpected: Boolean(user),
          outcome: "error",
        });
      });
  }, [isLoading, user]);

  useEffect(() => {
    if (
      !userId ||
      !deletionRecoveryReady ||
      accountErasureCleanupInProgress ||
      localCleanupBlocksSession
    ) {
      setBackgroundSyncReady(false);
      return;
    }

    setBackgroundSyncReady(false);
    const idleHandle = runAfterUiIdle(() => {
      setBackgroundSyncReady(true);
    });

    return () => {
      idleHandle.cancel();
      setBackgroundSyncReady(false);
    };
  }, [accountErasureCleanupInProgress, deletionRecoveryReady, localCleanupBlocksSession, userId]);

  useEffect(() => {
    const previous = manualSyncOwner.current;
    if (previous && previous.userId !== userId) void previous.controller.retire();
  }, [userId]);

  // Set up background HealthKit sync when authenticated
  useEffect(() => {
    if (
      !userId ||
      !trpcClient ||
      !backgroundSyncReady ||
      !deletionRecoveryReady ||
      accountErasureCleanupInProgress ||
      (localCleanupPending && localCleanupOwnerNonce === accountSessionOwnerNonce)
    )
      return;
    startStartupPhase("service-bootstrap");
    recordHangTelemetryPhase("service-bootstrap", "start");
    let serviceBootstrapFailed = false;
    let serviceMarkerFinished = false;
    const finishServiceMarker = () => {
      if (serviceMarkerFinished) {
        return;
      }
      serviceMarkerFinished = true;
      recordHangTelemetryPhase("service-bootstrap", "end");
    };
    const controller = new HealthKitManualSyncController({
      userId,
      trpcClient: healthKitSyncClient,
    });
    const healthKitObserverLifetime = new AbortController();
    manualSyncOwner.current = { userId, controller };
    setManualSyncController(controller);
    const healthKitBootstrap = initBackgroundHealthKitSync(
      healthKitSyncClient,
      () => {
        return invalidateSyncedHealthData(queryClient);
      },
      controller,
      healthKitObserverLifetime.signal,
    ).catch((error: unknown) => {
      serviceBootstrapFailed = true;
      logger.warn(
        "bg-healthkit-sync",
        `Init failed: ${error instanceof Error ? error.message : String(error)}`,
      );
      captureException(error, { source: "bg-healthkit-sync" });
    });

    // Start continuous accelerometer recording and background sync
    const imuSyncClient = createWatchSyncClient(trpcClient);
    const accelerometerBootstrap = initBackgroundAccelerometerSync(imuSyncClient).catch(
      (error: unknown) => {
        serviceBootstrapFailed = true;
        // Best-effort — accelerometer sync is non-critical
        captureException(error, { source: "bg-accelerometer-sync" });
      },
    );

    // Start Apple Watch IMU sync (if Watch is paired)
    const watchBootstrap = initBackgroundWatchInertialMeasurementUnitSync(imuSyncClient).catch(
      (error: unknown) => {
        serviceBootstrapFailed = true;
        // Best-effort — Watch sync is non-critical
        captureException(error, { source: "bg-watch-sync" });
      },
    );

    void Promise.all([healthKitBootstrap, accelerometerBootstrap, watchBootstrap])
      .then(() => {
        finishServiceMarker();
        finishStartupPhase("service-bootstrap", serviceBootstrapFailed ? "error" : "ready");
      })
      .catch((error: unknown) => {
        captureException(error, { source: "startup-service-bootstrap-telemetry" });
        finishServiceMarker();
        finishStartupPhase("service-bootstrap", "error");
      });

    // WHOOP BLE sync is now managed reactively via useWhoopBleSync hook
    // inside the tRPC provider tree (see WhoopBleSyncManager below).

    // Listen for background refresh wakeups (~every 15-30 min, system-decided).
    // On each wake, restart Watch recording, sync IMU data, and
    // retry WHOOP BLE connection so coverage continues even if the user
    // never opens the app.
    const refreshDiagnostics = createBackgroundRefreshDiagnostics();
    const refreshSubscription = addBackgroundRefreshListener(() => {
      return runRequiredBackgroundRefreshWork([
        {
          source: "bg-refresh-watch-sync",
          run: () => initBackgroundWatchInertialMeasurementUnitSync(imuSyncClient),
        },
        {
          source: "bg-refresh-accel-sync",
          run: () => initBackgroundAccelerometerSync(imuSyncClient),
        },
        {
          source: "bg-refresh-whoop-retry",
          run: () => retryWhoopBleConnection(),
        },
        {
          source: "bg-refresh-whoop-flush",
          run: () => syncWhoopBle(),
        },
        {
          source: "bg-refresh-ble-heart-rate-flush",
          run: () => syncBleHeartRate(),
        },
      ]);
    }, refreshDiagnostics.report);

    return () => {
      finishServiceMarker();
      refreshDiagnostics.remove();
      healthKitObserverLifetime.abort();
      teardownBackgroundHealthKitSync(controller);
      controller.dispose();
      setManualSyncController((current) => (current === controller ? null : current));
      teardownBackgroundAccelerometerSync();
      teardownBackgroundWatchInertialMeasurementUnitSync();
      refreshSubscription.remove();
    };
  }, [
    userId,
    trpcClient,
    healthKitSyncClient,
    queryClient,
    backgroundSyncReady,
    accountErasureCleanupInProgress,
    accountSessionOwnerNonce,
    deletionRecoveryReady,
    localCleanupOwnerNonce,
    localCleanupPending,
  ]);

  if (isLoading) {
    return (
      <>
        <TelemetryRouteSync />
        <View style={styles.loading}>
          <ActivityIndicator color={colors.accent} size="large" />
        </View>
      </>
    );
  }

  if (accountErasureCleanupInProgress) {
    return (
      <>
        <TelemetryRouteSync screenOverride="/account-deletion" />
        <View style={styles.loading}>
          <ActivityIndicator color={colors.accent} size="large" />
          <Text style={styles.authErrorMessage}>Finishing account deletion cleanup…</Text>
        </View>
      </>
    );
  }

  if (bootstrapError) {
    return (
      <>
        <TelemetryRouteSync screenOverride={user ? undefined : "/login"} />
        <View style={styles.authError}>
          <Text style={styles.authErrorTitle}>Could not verify your session</Text>
          <Text style={styles.authErrorMessage}>{bootstrapError}</Text>
          <View style={styles.authErrorActions}>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="Try again"
              style={styles.authErrorButton}
              onPress={retryBootstrap}
            >
              <Text style={styles.authErrorButtonText}>Try again</Text>
            </Pressable>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="Sign out"
              style={[styles.authErrorButton, styles.authErrorSecondaryButton]}
              onPress={logout}
            >
              <Text style={[styles.authErrorButtonText, styles.authErrorSecondaryButtonText]}>
                Sign out
              </Text>
            </Pressable>
          </View>
        </View>
      </>
    );
  }

  if (!deletionRecoveryReady) {
    return (
      <>
        <TelemetryRouteSync screenOverride="/bootstrap" />
        <View style={styles.loading}>
          <ActivityIndicator color={colors.accent} size="large" />
        </View>
      </>
    );
  }

  const showPublicDeletionStatus =
    localCleanupBlocksSession ||
    (!user && (pathname === "/account-deletion" || hasSavedDeletionRecovery));

  if (showPublicDeletionStatus) {
    const showLogin = () => {
      setHasSavedDeletionRecovery(false);
      router.replace("/login");
    };
    return (
      <trpc.Provider client={trpcClient} queryClient={queryClient}>
        <QueryClientProvider client={queryClient}>
          <TelemetryRouteSync screenOverride="/account-deletion" />
          <AccountDeletionStatusScreen
            onForget={showLogin}
            onLocalCleanupComplete={() => {
              setLocalCleanupPending(false);
              setLocalCleanupOwnerNonce(null);
            }}
            onSignIn={showLogin}
          />
        </QueryClientProvider>
      </trpc.Provider>
    );
  }

  // No user or recoverable deletion request — show login
  if (!user) {
    return (
      <>
        <TelemetryRouteSync screenOverride="/login" />
        <LoginScreen />
      </>
    );
  }

  // Step 3: Authenticated — show the app
  return (
    <trpc.Provider client={trpcClient} queryClient={queryClient}>
      <TelemetryRouteSync />
      <HealthKitManualSyncProvider controller={manualSyncController}>
        <MobileQueryPersistenceProvider
          key={scopedCache.owner}
          historyScope={historyScope}
          queryClient={queryClient}
          userId={user.id}
        >
          {(Platform.OS !== "ios" || Device.isDevice) &&
            backgroundSyncReady &&
            userId &&
            sessionToken && (
              <WhoopBleSyncManager
                userId={userId}
                token={sessionToken}
                serverURL={serverUrl}
                diagnosticId={whoopUploadDiagnosticId}
              />
            )}
          {backgroundSyncReady && <BleHeartRateSyncManager trpcClient={trpcClient} />}
          <Stack screenOptions={rootStackScreenOptions}>
            <Stack.Screen name="(tabs)" options={{ headerShown: false }} />
            <Stack.Screen name="providers/index" options={{ title: "Data Sources" }} />
            <Stack.Screen name="providers/[id]" options={{ title: "Provider Detail" }} />
            <Stack.Screen
              name="settings"
              options={{
                title: "Settings",
              }}
            />
            <Stack.Screen
              name="zepp-pairing"
              options={{
                title: "Pair your Zepp app",
              }}
            />
            <Stack.Screen
              name="bluetooth-devices/index"
              options={{
                title: "Bluetooth Devices",
              }}
            />
            <Stack.Screen
              name="bluetooth-devices/[id]"
              options={{
                title: "Bluetooth Device",
              }}
            />
            <Stack.Screen
              name="account-deletion"
              options={{
                title: "Account Deletion Status",
              }}
            />
            <Stack.Screen
              name="alerts"
              options={{
                title: "Alerts",
              }}
            />
            <Stack.Screen
              name="support"
              options={{
                title: "Contact support",
              }}
            />
            <Stack.Screen
              name="nutrition-analytics"
              options={{
                title: "Nutrition Analytics",
              }}
            />
            <Stack.Screen name="food" options={{ title: "Nutrition" }} />
            <Stack.Screen name="recovery" options={{ title: "Recovery" }} />
            <Stack.Screen name="strain" options={{ title: "Training" }} />
            <Stack.Screen
              name="sleep"
              options={{
                title: "Sleep",
              }}
            />
            <Stack.Screen
              name="activity/[id]"
              options={{
                title: "Activity",
              }}
            />
            <Stack.Screen
              name="activities"
              options={{
                title: "Activities",
                headerStyle: { backgroundColor: colors.background },
                headerTintColor: colors.text,
              }}
            />
            <Stack.Screen
              name="correlation"
              options={{
                title: "Correlation Explorer",
              }}
            />
            <Stack.Screen
              name="preview"
              options={{
                title: "Preview Update",
              }}
            />
          </Stack>
        </MobileQueryPersistenceProvider>
      </HealthKitManualSyncProvider>
    </trpc.Provider>
  );
}

function RootLayout() {
  useEffect(registerMobileQueryLifecycle, []);

  return (
    <SafeAreaProvider>
      <AuthProvider>
        <AuthGate />
      </AuthProvider>
    </SafeAreaProvider>
  );
}

export default Sentry.wrap(RootLayout);

const styles = StyleSheet.create({
  loading: {
    flex: 1,
    backgroundColor: colors.background,
    justifyContent: "center",
    alignItems: "center",
  },
  authError: {
    flex: 1,
    backgroundColor: colors.background,
    justifyContent: "center",
    padding: 24,
  },
  authErrorTitle: {
    color: colors.text,
    fontSize: 20,
    fontWeight: "700",
    marginBottom: 8,
  },
  authErrorMessage: {
    color: colors.danger,
    fontSize: 15,
    lineHeight: 22,
  },
  authErrorActions: {
    flexDirection: "row",
    flexWrap: "wrap",
    gap: 12,
    marginTop: 20,
  },
  authErrorButton: {
    alignItems: "center",
    backgroundColor: colors.accent,
    borderRadius: 8,
    paddingHorizontal: 16,
    paddingVertical: 12,
  },
  authErrorSecondaryButton: {
    backgroundColor: "transparent",
    borderColor: colors.danger,
    borderWidth: 1,
  },
  authErrorButtonText: {
    color: colors.textInverse,
    fontSize: 16,
    fontWeight: "700",
  },
  authErrorSecondaryButtonText: {
    color: colors.danger,
  },
});
