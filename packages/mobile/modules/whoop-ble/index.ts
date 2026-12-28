import type { EventSubscription } from "expo-modules-core";
import { z } from "zod";
import WhoopBleModule from "./src/WhoopBleModule";

/** A discovered WHOOP strap */
export interface WhoopDevice {
  id: string;
  name: string | null;
}

/** A read-only snapshot of the current WHOOP connection, battery, and buffer state. */
export const WhoopDeviceSummarySchema = z.object({
  id: z.string().nullable(),
  name: z.string().nullable(),
  connectionState: z.string().min(1),
  imuBufferedSamples: z.number().int().nonnegative(),
  realtimeBufferedSamples: z.number().int().nonnegative(),
  battery: z
    .object({
      percentage: z.number().min(0).max(100).nullable(),
      isCharging: z.boolean().nullable(),
    })
    .default({ percentage: null, isCharging: null }),
  managedHistoryEnabled: z.boolean().optional(),
  /** Present on current native builds; older payloads omit the fields below. */
  fullHistoryRecordingEnabled: z.boolean().optional(),
  fullHistoryRecordingStatus: z.enum(["off", "queued", "waiting", "accepted", "failed"]).optional(),
  fullHistoryRecordingError: z.string().optional(),
  /** Present on current native builds; older payloads omit the field. */
  unsupportedDevice: z.boolean().optional(),
});

export type WhoopDeviceSummary = z.infer<typeof WhoopDeviceSummarySchema>;

/** Check whether Bluetooth is powered on and available. */
export function isBluetoothAvailable(): boolean {
  return WhoopBleModule.isBluetoothAvailable();
}

/**
 * Find an already-connected WHOOP strap.
 *
 * First checks `retrieveConnectedPeripherals` (instant) for straps already
 * connected by the WHOOP app. Falls back to a 5-second BLE scan.
 *
 * @returns The discovered WHOOP device, or null if not found.
 */
export async function findWhoop(): Promise<WhoopDevice | null> {
  return WhoopBleModule.findWhoop();
}

/**
 * Connect to a WHOOP strap by its peripheral ID.
 *
 * On iOS, multiple apps can connect to the same BLE peripheral.
 * The WHOOP app stays connected — we establish our own logical connection.
 *
 * @param peripheralId — UUID string from `findWhoop()`.
 * @returns true on success.
 */
export async function connect(peripheralId: string): Promise<boolean> {
  return WhoopBleModule.connect(peripheralId);
}

/**
 * Start real-time IMU streaming from the connected WHOOP strap.
 *
 * Sends the TOGGLE_IMU_MODE (0x6A) BLE command to the strap.
 * IMU samples are committed to the native durable upload queue.
 *
 * @returns true on success.
 */
export async function startImuStreaming(): Promise<boolean> {
  return WhoopBleModule.startImuStreaming();
}

/**
 * Stop IMU streaming and return the strap to normal mode.
 *
 * Sends the STOP_RAW_DATA (0x52) BLE command.
 */
export async function stopImuStreaming(): Promise<boolean> {
  return WhoopBleModule.stopImuStreaming();
}

/**
 * Send TOGGLE_REALTIME_HR (0x03) to enable continuous 1 Hz beat-interval streaming.
 *
 * Beat-interval + quaternion data arrives in REALTIME_DATA (0x28) packets at ~1 Hz.
 * This command extends streaming beyond the WHOOP app's sync window.
 * Best-effort — may be rejected by the strap if the bond doesn't support it.
 */
export async function startRealtimeHr(): Promise<boolean> {
  return WhoopBleModule.startRealtimeHr();
}

/**
 * Send TOGGLE_OPTICAL_MODE (0x6C) to enable raw optical/PPG data.
 *
 * Optical data appears in bytes 23-40 of 0x28 packets. The format is
 * partially understood — raw payloads are preserved for future analysis.
 */
export async function startOpticalMode(): Promise<boolean> {
  return WhoopBleModule.startOpticalMode();
}

/** Get the current BLE connection state (idle, scanning, connecting, ready, streaming). */
export function getConnectionState(): string {
  return WhoopBleModule.getConnectionState();
}

/** Get the underlying CBCentralManager Bluetooth state. */
export function getBluetoothState(): string {
  return WhoopBleModule.getBluetoothState();
}

/** Get the number of IMU samples currently buffered. */
export function getBufferedSampleCount(): number {
  return WhoopBleModule.getBufferedSampleCount();
}

/** Get the current WHOOP identity, connection, battery, and buffer state without scanning or connecting. */
export async function getDeviceSummary(): Promise<WhoopDeviceSummary> {
  return WhoopDeviceSummarySchema.parse(await WhoopBleModule.getDeviceSummary());
}

/**
 * Set whether Dofek manages WHOOP strap history for the identified peripheral.
 *
 * Enabling requires the user to confirm that WHOOP no longer has Bluetooth
 * access to the strap; the setting applies on the next connection. Disabling
 * is immediate. Older native builds omit the setting from the summary.
 *
 * @param peripheralId — UUID string from `findWhoop()`.
 * @param enabled — true to opt in to Dofek-managed history.
 */
export async function setManagedHistoryEnabled(
  peripheralId: string,
  enabled: boolean,
): Promise<void> {
  await WhoopBleModule.setManagedHistoryEnabled(peripheralId, enabled);
}

/** Command-confirmation state for full-resolution motion history recording. */
export type FullHistoryRecordingStatus = WhoopDeviceSummary["fullHistoryRecordingStatus"];

/**
 * Save whether full-resolution motion history recording is enabled for the
 * identified WHOOP peripheral.
 *
 * Resolves when the preference is saved. Whether the connected strap confirmed
 * the recording command is reported separately through
 * `fullHistoryRecordingStatus` and `fullHistoryRecordingError` on the device
 * summary. Older native builds omit the setting from the summary.
 *
 * @param peripheralId — UUID string from `findWhoop()`.
 * @param enabled — true to opt in to full-resolution motion history recording.
 */
export async function setFullHistoryRecordingEnabled(
  peripheralId: string,
  enabled: boolean,
): Promise<void> {
  await WhoopBleModule.setFullHistoryRecordingEnabled(peripheralId, enabled);
}

const DiagnosticCountSchema = z.number().int().nonnegative();
const DiagnosticTimestampSchema = z.iso.datetime({ offset: true });

const WhoopBufferStreamDiagnosticsSchema = z.object({
  count: DiagnosticCountSchema,
  oldestTimestamp: DiagnosticTimestampSchema.nullable(),
  newestTimestamp: DiagnosticTimestampSchema.nullable(),
  receivedCount: DiagnosticCountSchema,
  confirmedCount: DiagnosticCountSchema,
  overflowDiscardedCount: DiagnosticCountSchema,
  erasureDiscardedCount: DiagnosticCountSchema,
  clearedCount: DiagnosticCountSchema,
  legacyDrainedCount: DiagnosticCountSchema,
  lastConfirmedAt: DiagnosticTimestampSchema.nullable(),
});

export type WhoopBufferStreamDiagnostics = z.infer<typeof WhoopBufferStreamDiagnosticsSchema>;

const WhoopBufferCheckpointSchema = z.object({
  bufferInstanceId: z.uuid(),
  bufferCreatedAt: DiagnosticTimestampSchema,
  checkpointAt: DiagnosticTimestampSchema,
  imu: WhoopBufferStreamDiagnosticsSchema,
  realtime: WhoopBufferStreamDiagnosticsSchema,
  sensorRecords: WhoopBufferStreamDiagnosticsSchema,
  reservationWriteSummary: z
    .object({
      measuredReservationCount: DiagnosticCountSchema,
      walPagesWritten: DiagnosticCountSchema,
      walPagesSpilled: DiagnosticCountSchema,
      maxWalPagesWritten: DiagnosticCountSchema,
      measurementFailureCount: DiagnosticCountSchema,
    })
    .optional(),
  // Matched append/reserve/acknowledge cache-write totals for one uploader
  // lifetime; absent on older native builds.
  queueWriteSummary: z
    .object({
      appendTransactionCount: DiagnosticCountSchema,
      appendSampleCount: DiagnosticCountSchema,
      appendCompressedInboxBytes: DiagnosticCountSchema.optional(),
      appendSingleSmallChunkCount: DiagnosticCountSchema.optional(),
      appendSingleSmallChunkWalPagesWritten: DiagnosticCountSchema.optional(),
      appendSingleSmallChunkCompressedBytes: DiagnosticCountSchema.optional(),
      appendSingleLargeChunkCount: DiagnosticCountSchema.optional(),
      appendSingleLargeChunkWalPagesWritten: DiagnosticCountSchema.optional(),
      appendSingleLargeChunkCompressedBytes: DiagnosticCountSchema.optional(),
      appendMultipleChunksCount: DiagnosticCountSchema.optional(),
      appendMultipleChunksWalPagesWritten: DiagnosticCountSchema.optional(),
      appendMultipleChunksCompressedBytes: DiagnosticCountSchema.optional(),
      appendWalPagesWritten: DiagnosticCountSchema,
      appendWalPagesSpilled: DiagnosticCountSchema,
      appendMeasurementFailureCount: DiagnosticCountSchema,
      appendCheckpointFullObservations: DiagnosticCountSchema,
      appendCheckpointNotFullObservations: DiagnosticCountSchema,
      appendCheckpointUnavailableReads: DiagnosticCountSchema,
      appendCheckpointUnsupportedReads: DiagnosticCountSchema.optional(),
      appendCheckpointEmptyReads: DiagnosticCountSchema.optional(),
      appendCheckpointErrorReads: DiagnosticCountSchema.optional(),
      appendCheckpointInvalidReads: DiagnosticCountSchema.optional(),
      acknowledgeTransactionCount: DiagnosticCountSchema,
      acknowledgeSampleCount: DiagnosticCountSchema,
      acknowledgeWalPagesWritten: DiagnosticCountSchema,
      acknowledgeWalPagesSpilled: DiagnosticCountSchema,
      acknowledgeMeasurementFailureCount: DiagnosticCountSchema,
      acknowledgeCheckpointFullObservations: DiagnosticCountSchema,
      acknowledgeCheckpointNotFullObservations: DiagnosticCountSchema,
      acknowledgeCheckpointUnavailableReads: DiagnosticCountSchema,
      acknowledgeCheckpointUnsupportedReads: DiagnosticCountSchema.optional(),
      acknowledgeCheckpointEmptyReads: DiagnosticCountSchema.optional(),
      acknowledgeCheckpointErrorReads: DiagnosticCountSchema.optional(),
      acknowledgeCheckpointInvalidReads: DiagnosticCountSchema.optional(),
      reservationTransactionCount: DiagnosticCountSchema,
      reservationWalPagesWritten: DiagnosticCountSchema,
      reservationWalPagesSpilled: DiagnosticCountSchema,
      reservationMeasurementFailureCount: DiagnosticCountSchema,
      reservationCheckpointFullObservations: DiagnosticCountSchema,
      reservationCheckpointNotFullObservations: DiagnosticCountSchema,
      reservationCheckpointUnavailableReads: DiagnosticCountSchema,
      reservationCheckpointUnsupportedReads: DiagnosticCountSchema.optional(),
      reservationCheckpointEmptyReads: DiagnosticCountSchema.optional(),
      reservationCheckpointErrorReads: DiagnosticCountSchema.optional(),
      reservationCheckpointInvalidReads: DiagnosticCountSchema.optional(),
      newReservationBodyWriteCount: DiagnosticCountSchema.optional(),
      newReservationBodyBytes: DiagnosticCountSchema.optional(),
      existingReservationBodyWriteCount: DiagnosticCountSchema.optional(),
      existingReservationBodyBytes: DiagnosticCountSchema.optional(),
      nativeBuild: z.string().min(1).optional(),
    })
    .optional(),
});

const WhoopUploadOutcomeSchema = z.object({
  batchIdentity: z.string().min(1),
  stream: z.enum(["imu", "realtime", "sensorRecords", "unknown"]),
  route: z.string().min(1),
  stage: z.string().min(1),
  statusCode: z.number().int().optional(),
  conflictEvidence: z
    .enum(["unknown", "cloudflare_dns_1001", "cloudflare_error", "trpc_conflict"])
    .optional(),
  responseOriginValidated: z.boolean().nullable().optional(),
  acknowledgmentValidated: z.boolean(),
  outboxState: z.enum(["pending", "retired", "absent", "unknown"]),
  batchSampleCount: DiagnosticCountSchema.nullable().optional(),
  attempt: DiagnosticCountSchema.optional(),
  taskIdentifier: DiagnosticCountSchema.optional(),
  taskCreatedAtMs: DiagnosticCountSchema.optional(),
  fetchStartedAtMs: DiagnosticCountSchema.optional(),
  requestStartedAtMs: DiagnosticCountSchema.optional(),
  transportPath: z.enum(["background", "live"]).optional(),
  siblingTaskPending: z.boolean().optional(),
  occurredAt: DiagnosticTimestampSchema,
});

/** One bounded reconnect summary; present only on current native builds. */
export const WhoopHistoryReconnectSummarySchema = z.object({
  windowStartedAt: DiagnosticTimestampSchema,
  windowEndedAt: DiagnosticTimestampSchema,
  durationMs: DiagnosticCountSchema,
  managedHistorySupported: z.boolean(),
  managedHistoryEnabled: z.boolean(),
  historyRequestAttempted: z.boolean(),
  replayTerminalStatus: z.enum(["completed", "failed", "unresolved"]),
  observationEndReason: z.enum([
    "deadline",
    "disconnect",
    "replacement",
    "captureFailure",
    "wireCompletion",
  ]),
  biometricReplayFrameCount: DiagnosticCountSchema,
  historicalImuPacketCount: DiagnosticCountSchema,
  historicalImuDecodedSampleCount: DiagnosticCountSchema,
  historicalImuQueuedSampleCount: DiagnosticCountSchema,
  historicalImuQueuedOldestTimestamp: DiagnosticTimestampSchema.nullable().optional(),
  historicalImuQueuedNewestTimestamp: DiagnosticTimestampSchema.nullable().optional(),
  // Fields added with observed-transfer telemetry; older retained journals lack them.
  observationSource: z.enum(["reconnectWindow", "observedTransfer"]).optional(),
  historyStartMarkerCount: DiagnosticCountSchema.optional(),
  historyEndMarkerCount: DiagnosticCountSchema.optional(),
  historyCompleteMarkerCount: DiagnosticCountSchema.optional(),
  biometricRecordedOldestTimestamp: DiagnosticTimestampSchema.nullable().optional(),
  biometricRecordedNewestTimestamp: DiagnosticTimestampSchema.nullable().optional(),
  historicalImuRecordedOldestTimestamp: DiagnosticTimestampSchema.nullable().optional(),
  historicalImuRecordedNewestTimestamp: DiagnosticTimestampSchema.nullable().optional(),
});

export type WhoopHistoryReconnectSummary = z.infer<typeof WhoopHistoryReconnectSummarySchema>;

const CaptureKindTimestampSchema = DiagnosticTimestampSchema.nullable().optional();
const WhoopCaptureReceiverSchema = z.enum(["iphone", "apple_watch"]);

/** Metadata-only live versus historical IMU counts. Older native builds omit it. */
export const WhoopCaptureKindSummarySchema = z.object({
  liveImuPacketCount: DiagnosticCountSchema,
  liveImuSampleCount: DiagnosticCountSchema,
  historicalImuPacketCount: DiagnosticCountSchema,
  historicalImuSampleCount: DiagnosticCountSchema,
  liveImuSourceOldestAt: CaptureKindTimestampSchema,
  liveImuSourceNewestAt: CaptureKindTimestampSchema,
  liveImuReceiptOldestAt: CaptureKindTimestampSchema,
  liveImuReceiptNewestAt: CaptureKindTimestampSchema,
  historicalImuSourceOldestAt: CaptureKindTimestampSchema,
  historicalImuSourceNewestAt: CaptureKindTimestampSchema,
  historicalImuReceiptOldestAt: CaptureKindTimestampSchema,
  historicalImuReceiptNewestAt: CaptureKindTimestampSchema,
});

export type WhoopCaptureKindSummary = z.infer<typeof WhoopCaptureKindSummarySchema>;

const WhoopConnectionEventSchema = z.object({
  eventId: z.uuid(),
  occurredAt: DiagnosticTimestampSchema,
  nativeSessionId: z.uuid(),
  processId: z.number().int().positive(),
  event: z.string().min(1),
  connectionState: z.string().min(1),
  centralState: z.string().min(1),
  reconnectIntent: z.boolean(),
  receiver: WhoopCaptureReceiverSchema.optional(),
  peripheralId: z.string().optional(),
  errorDomain: z.string().optional(),
  errorCode: z.number().int().optional(),
  errorDescription: z.string().optional(),
  reason: z.string().optional(),
  previousConnectionState: z.string().optional(),
  restoredPeripheralCount: DiagnosticCountSchema.optional(),
  serviceDiscoveryResult: z.enum(["unavailable", "empty", "returned"]).optional(),
  discoveredServiceCount: DiagnosticCountSchema.optional(),
  discoveredRequestedServiceUUIDs: z.array(z.string().max(36)).max(8).optional(),
  lastFindSource: z
    .enum(["active_connection", "retained_peripheral", "system_connected", "scan"])
    .optional(),
  scanServiceUUIDs: z.array(z.string().max(36)).max(8).optional(),
  advertisedWhoopServiceUUIDs: z.array(z.string().max(36)).max(8).optional(),
});

function connectionDiagnosticsSchema(reportInvalidHistorySummary?: (error: z.ZodError) => void) {
  const summarySchema = reportInvalidHistorySummary
    ? z.unknown().transform((value) => {
        const result = WhoopHistoryReconnectSummarySchema.safeParse(value);
        if (result.success) return result.data;
        reportInvalidHistorySummary(result.error);
        return undefined;
      })
    : WhoopHistoryReconnectSummarySchema;
  const captureSummarySchema = reportInvalidHistorySummary
    ? z.unknown().transform((value) => {
        const result = WhoopCaptureKindSummarySchema.safeParse(value);
        if (result.success) return result.data;
        reportInvalidHistorySummary(result.error);
        return undefined;
      })
    : WhoopCaptureKindSummarySchema;
  const eventSchema = WhoopConnectionEventSchema.extend({
    historySummary: summarySchema.optional(),
    captureSummary: captureSummarySchema.optional(),
  });
  return z.object({
    events: z.array(eventSchema).max(64),
    overflowCount: DiagnosticCountSchema,
  });
}

const WhoopDataPathStatsSchema = z.object({
  connectionDiagnostics: connectionDiagnosticsSchema(),
  dataNotificationCount: DiagnosticCountSchema,
  cmdNotificationCount: DiagnosticCountSchema,
  totalFramesParsed: DiagnosticCountSchema,
  totalSamplesExtracted: DiagnosticCountSchema,

  emptyExtractions: DiagnosticCountSchema,
  bufferOverflows: DiagnosticCountSchema,
  packetTypes: z.string(),
  lastCommandResponse: z.string(),
  connectionState: z.string().min(1),
  lastKnownDeviceId: z.string().nullable(),
  hasDataCharacteristic: z.boolean(),
  isNotifying: z.boolean(),
  hasCmdCharacteristic: z.boolean(),
  hasCmdResponseCharacteristic: z.boolean(),
  lastWriteError: z.string(),
  watchdogRetryCount: DiagnosticCountSchema,
  malformedFrames: DiagnosticCountSchema,
  malformedCmdFrames: DiagnosticCountSchema,
  coalescedFrames: DiagnosticCountSchema,
  coalescedCmdFrames: DiagnosticCountSchema,
  realtimeBufferCount: DiagnosticCountSchema,
  lastDataNotificationAt: DiagnosticTimestampSchema.nullable(),
  lastParsedImuAt: DiagnosticTimestampSchema.nullable(),
  lastParsedRealtimeAt: DiagnosticTimestampSchema.nullable(),
  /** Latest device timestamp with a positive reported heart rate, not receipt time. */
  lastValidHeartRateAt: DiagnosticTimestampSchema.nullable(),
  receiver: WhoopCaptureReceiverSchema.optional(),
  ...WhoopCaptureKindSummarySchema.partial().shape,
  buffers: WhoopBufferCheckpointSchema.extend({
    activeUploadCount: DiagnosticCountSchema,
    blockedUploadStreams: z.array(z.enum(["imu", "realtime", "sensorRecords"])),
    lastUploadError: z.string().nullable(),
    lastUploadOutcome: WhoopUploadOutcomeSchema.nullable().optional(),
    longestImuUploadTiming: WhoopUploadOutcomeSchema.optional(),
    http5xxResponseCount: DiagnosticCountSchema.optional(),
    http408ResponseCount: DiagnosticCountSchema.optional(),
    http408RecoveredBatchCount: DiagnosticCountSchema.optional(),
  }),
});

export type WhoopDataPathStats = z.infer<typeof WhoopDataPathStatsSchema>;

/**
 * Get BLE capture, queue, discard, and prior-checkpoint metadata.
 * Supply an error reporter to omit malformed optional history summaries.
 */
export async function getDataPathStats(
  reportInvalidHistorySummary?: (error: z.ZodError) => void,
): Promise<WhoopDataPathStats> {
  const schema = reportInvalidHistorySummary
    ? WhoopDataPathStatsSchema.extend({
        connectionDiagnostics: connectionDiagnosticsSchema(reportInvalidHistorySummary),
      })
    : WhoopDataPathStatsSchema;
  return schema.parse(await WhoopBleModule.getDataPathStats());
}

/**
 * Try to reconnect to the WHOOP strap in the background.
 *
 * Checks retrieveConnectedPeripherals first (finds straps connected by the
 * WHOOP app), then falls back to a 10-second BLE scan. Call from background
 * refresh handlers to maintain the connection.
 *
 * @returns true if a strap was found and connection initiated.
 */
export async function retryConnection(): Promise<boolean> {
  return WhoopBleModule.retryConnection();
}

/** Disconnect from the WHOOP strap. */
export function disconnect(): void {
  WhoopBleModule.disconnect();
}

/** Disconnect and clear every account-owned IMU/realtime buffer and parser state. */
export async function purgeAccountState(deviceErasureCutoff: string): Promise<boolean> {
  return WhoopBleModule.purgeAccountState(deviceErasureCutoff);
}

/** Connection state change event from the native BLE module. */
export interface ConnectionStateEvent {
  state: string;
  peripheralId?: string;
  error?: string;
}

/**
 * Subscribe to BLE connection state changes (connected/disconnected).
 *
 * Use this to detect when the strap disconnects so the sync layer can
 * re-establish the connection on the next cycle.
 *
 * @returns A subscription that can be removed with `.remove()`.
 */
export function addConnectionStateListener(
  callback: (event: ConnectionStateEvent) => void,
): EventSubscription {
  return WhoopBleModule.addListener("onConnectionStateChanged", callback);
}

/** Subscribe to WHOOP identity, connection, streaming, battery, and buffer snapshot changes. */
export function addDeviceStateListener(
  callback: (summary: WhoopDeviceSummary) => void,
): EventSubscription {
  return WhoopBleModule.addListener("onDeviceStateChanged", (event: unknown) =>
    callback(WhoopDeviceSummarySchema.parse(event)),
  );
}

/** Real-time orientation from the Madgwick AHRS filter (quaternion + Euler angles) */
export interface OrientationEvent {
  /** Quaternion w component */
  w: number;
  /** Quaternion x component */
  x: number;
  /** Quaternion y component */
  y: number;
  /** Quaternion z component */
  z: number;
  /** Roll in degrees (-180..180) */
  roll: number;
  /** Pitch in degrees (-90..90) */
  pitch: number;
  /** Yaw in degrees (-180..180) */
  yaw: number;
}

/**
 * Subscribe to real-time orientation updates (~30 Hz).
 *
 * The Madgwick AHRS filter fuses accelerometer + gyroscope data into a
 * quaternion representing the strap's 3D orientation. Events are throttled
 * to ~30 Hz to avoid flooding the JS bridge.
 *
 * @returns A subscription that can be removed with `.remove()`.
 */
export function addOrientationListener(
  callback: (event: OrientationEvent) => void,
): EventSubscription {
  return WhoopBleModule.addListener("onOrientation", callback);
}

export interface WhoopUploadContext {
  userId: string;
  serverURL: string;
  token: string;
  headers: Record<string, string>;
  /** Random per-credential diagnostic ID for upload-auth telemetry; never sent to the server. */
  diagnosticId?: string;
}

export type WhoopUploadAuthEvent = "restored_cached" | "verified" | "rejected" | "logout";

/** Record privacy-safe upload-auth lifecycle evidence through the native Sentry log channel. */
export function logWhoopUploadAuth(
  event: WhoopUploadAuthEvent,
  diagnosticId?: string | null,
): void {
  WhoopBleModule.logWhoopUploadAuth(event, diagnosticId ?? null);
}

/** Configure account-bound native delivery before starting capture. */
export async function configureUpload(context: WhoopUploadContext): Promise<void> {
  await WhoopBleModule.configureUpload(context);
}

/** Schedule bounded delivery of queued samples through iOS. */
export async function flushUploads(): Promise<void> {
  await WhoopBleModule.flushUploads();
}

/** Revoke delivery and await purging the signed-out account's queue. */
export async function disableUploads(): Promise<void> {
  await WhoopBleModule.disableUploads();
}

/** Observe storage failures that stop native capture. */
export function addCaptureErrorListener(
  callback: (event: { message: string }) => void,
): EventSubscription {
  return WhoopBleModule.addListener("onCaptureError", callback);
}
