import * as Sentry from "@sentry/react-native";
import { Alert, AppState } from "react-native";
import { captureException, logger } from "./telemetry";
import { WhoopBleDiagnostics, type WhoopSyncTrigger } from "./whoop-ble-diagnostics";
import { isExpectedWhoopConnectError } from "./whoop-ble-errors";
import type { WhoopBleSyncDeps, WhoopUploadContext } from "./whoop-ble-sync-types";

const LOG_CATEGORY = "whoop-ble";
interface WhoopBleSyncSession {
  deps: WhoopBleSyncDeps;
  diagnostics: WhoopBleDiagnostics;
  active: boolean;
  uploadsConfigured: boolean;
  connected: boolean;
  connectionIntent: boolean;
  syncing: boolean;
  captureErrorSubscription?: { remove(): void };
  appStateSubscription?: { remove(): void };
  connectionStateSubscription?: { remove(): void };
}
let currentSession: WhoopBleSyncSession | null = null;

async function captureSnapshot(
  session: WhoopBleSyncSession,
  trigger: WhoopSyncTrigger,
  appState = AppState.currentState ?? "unknown",
): Promise<void> {
  if (!session.active) return;
  try {
    const stats = await session.deps.getDataPathStats();
    if (!session.active) return;
    session.diagnostics.snapshot(stats, trigger, appState);
  } catch (error: unknown) {
    captureException(error, {
      source: "whoop-ble-capture-diagnostics",
      trigger,
      ...(session.active ? {} : { retiredLifetime: true }),
    });
  }
}
/** Configure native account ownership before any BLE capture can begin. */
export async function initBackgroundWhoopBleSync(
  context: WhoopUploadContext,
  deps: WhoopBleSyncDeps,
): Promise<void> {
  teardownBackgroundWhoopBleSync();
  const session: WhoopBleSyncSession = {
    deps,
    diagnostics: new WhoopBleDiagnostics(),
    active: true,
    uploadsConfigured: false,
    connected: false,
    connectionIntent: false,
    syncing: false,
  };
  currentSession = session;
  try {
    const result = await deps.configureUpload(context);
    if (!session.active) return;
    if (result === "superseded") {
      teardownBackgroundWhoopBleSync();
      return;
    }
    session.uploadsConfigured = true;
    session.captureErrorSubscription = deps.addCaptureErrorListener(({ message }) => {
      if (!session.active) return;
      captureException(new Error(message), { source: "whoop-ble-native-capture" });
      Alert.alert("WHOOP capture stopped", message);
    });
    void captureSnapshot(session, "initial");
    session.connectionStateSubscription = deps.addConnectionStateListener((event) => {
      if (!session.active) return;
      if (event.state === "connected") session.connected = true;
      else if (event.state === "disconnected") session.connected = false;
      void captureSnapshot(session, "connection");
    });
    session.appStateSubscription = AppState.addEventListener("change", async (state) => {
      if (!session.active) return;
      void captureSnapshot(session, "app_state", state);
      if (state !== "active") return;
      try {
        await deps.flushUploads();
      } catch (error: unknown) {
        captureException(error, {
          source: "whoop-ble-foreground-flush",
          ...(session.active ? {} : { retiredLifetime: true }),
        });
      }
      if (!session.active || session.syncing) return;
      session.syncing = true;
      await connectWhoop(session, "foreground_settled")
        .catch((error: unknown) => {
          const retiredLifetime = !session.active;
          if (!isExpectedWhoopConnectError(error, retiredLifetime)) {
            captureException(error, { source: "whoop-ble-foreground-sync", retiredLifetime });
          }
        })
        .finally(() => {
          session.syncing = false;
        });
    });
    session.syncing = true;
    await deps.flushUploads();
    if (!session.active) return;
    try {
      await connectWhoop(session, "initial_settled");
    } catch (error: unknown) {
      const retiredLifetime = !session.active;
      if (!isExpectedWhoopConnectError(error, retiredLifetime)) {
        captureException(error, { source: "whoop-ble-init-sync", retiredLifetime });
      }
    } finally {
      session.syncing = false;
    }
  } catch (error: unknown) {
    if (currentSession === session) teardownBackgroundWhoopBleSync();
    throw error;
  }
}

/** Ask iOS to deliver the current account's durable queue, independently of BLE connection. */
export async function syncWhoopBle(): Promise<void> {
  const session = currentSession;
  if (!session?.active || !session.uploadsConfigured) return;
  void captureSnapshot(session, "background");
  await session.deps.flushUploads();
}

/** Native capture stays suspended until uploads are configured, so only retry after that. */
export async function retryWhoopBleConnection(): Promise<void> {
  const session = currentSession;
  if (!session?.active || !session.uploadsConfigured || session.syncing) return;
  session.connectionIntent = true;
  await session.deps.retryConnection();
}

/** Authenticated collection continues across app-state changes; retirement stops it. */
async function connectWhoop(
  session: WhoopBleSyncSession,
  trigger: "initial_settled" | "foreground_settled",
): Promise<void> {
  const { deps: whoopDeps } = session;
  // Connect if not already connected.
  //
  // Note: we skip the isBluetoothAvailable() pre-check because it suffers
  // from a race condition on the very first call. The CBCentralManager is
  // created lazily by ensureCentralManager(), but state starts as .unknown
  // and transitions to .poweredOn asynchronously via a delegate callback.
  // So the first isBluetoothAvailable() call always returns false, aborting
  // the sync before findWhoop() can even run. Instead, we let findWhoop()
  // handle unavailable Bluetooth by returning null (it checks state internally
  // after the manager has had time to initialize).
  if (!session.active) return;

  if (!session.connected) {
    try {
      logger.info(LOG_CATEGORY, "not connected, searching for WHOOP strap");
      const device = await whoopDeps.findWhoop();
      if (!session.active) return;
      if (!device) {
        logger.warn(LOG_CATEGORY, "no WHOOP strap found");
        Sentry.addBreadcrumb({
          category: "whoop-ble",
          message: "No WHOOP strap found",
          level: "warning",
        });
        return;
      }

      const deviceLabel = device.name ?? device.id;
      logger.info(LOG_CATEGORY, `connecting to ${deviceLabel}`);
      Sentry.addBreadcrumb({
        category: "whoop-ble",
        message: `Connecting to ${deviceLabel}`,
        level: "info",
      });
      session.connectionIntent = true;
      await whoopDeps.connect(device.id);
    } finally {
      void captureSnapshot(session, trigger);
    }
    if (!session.active) return;
    logger.info(LOG_CATEGORY, "connected, sending TOGGLE_IMU_MODE");
    // Send TOGGLE_IMU_MODE to keep IMU data flowing even when the WHOOP
    // app isn't actively syncing. R21 data also flows passively during
    // WHOOP app sync, but this ensures continuous capture regardless.
    try {
      await whoopDeps.startImuStreaming();
      if (session.active) logger.info(LOG_CATEGORY, "TOGGLE_IMU_MODE sent");
    } catch (error: unknown) {
      captureException(error, {
        source: "whoop-ble-start-streaming",
        ...(session.active ? {} : { retiredLifetime: true }),
      });
      if (!session.active) return;
      // Best-effort — passive data may still flow without the command
      logger.warn(LOG_CATEGORY, `startImuStreaming failed (passive data may still work): ${error}`);
    }
    if (!session.active) return;
    session.connected = true;
    logger.info(LOG_CATEGORY, "listening for IMU data");
    Sentry.addBreadcrumb({
      category: "whoop-ble",
      message: "Connected and streaming",
      level: "info",
    });
  } else {
    logger.info(LOG_CATEGORY, "already connected");
  }
}

/** Retire JavaScript connection work while preserving native account ownership and queued uploads. */
export function teardownBackgroundWhoopBleSync(): void {
  const session = currentSession;
  if (!session) return;
  currentSession = null;
  session.active = false;
  session.captureErrorSubscription?.remove();
  session.appStateSubscription?.remove();
  session.connectionStateSubscription?.remove();
  if (session.connected) {
    try {
      session.deps.stopImuStreaming().catch((error: unknown) => {
        captureException(error, { source: "whoop-ble-teardown", retiredLifetime: true });
      });
    } catch (error: unknown) {
      captureException(error, { source: "whoop-ble-teardown-sync", retiredLifetime: true });
    }
  }
  if (session.connected || session.connectionIntent) session.deps.disconnect();
}
