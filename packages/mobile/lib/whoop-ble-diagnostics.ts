import type {
  WhoopBufferStreamDiagnostics,
  WhoopCaptureKindSummary,
  WhoopDataPathStats,
  WhoopDeviceSummary,
} from "../modules/whoop-ble";
import { logger } from "./telemetry";

/** Flattened device status fields logged alongside capture_snapshot and device_status_changed. */
export interface WhoopDeviceStatusValues {
  batteryPercentage?: number;
  isCharging?: boolean;
  fullHistoryRecordingEnabled?: boolean;
  fullHistoryRecordingStatus?: WhoopDeviceSummary["fullHistoryRecordingStatus"];
}

export type WhoopCaptureStats = Pick<
  WhoopDataPathStats,
  | "buffers"
  | "connectionDiagnostics"
  | "dataNotificationCount"
  | "totalFramesParsed"
  | "malformedFrames"
  | "connectionState"
  | "isNotifying"
  | "lastDataNotificationAt"
  | "lastParsedImuAt"
  | "lastParsedRealtimeAt"
  | "lastValidHeartRateAt"
  | "lastKnownDeviceId"
  | "receiver"
  | keyof WhoopCaptureKindSummary
>;

function captureKindLogFields(
  summary: Partial<WhoopCaptureKindSummary> | WhoopCaptureStats | undefined,
) {
  if (!summary) return {};
  const fields: Partial<WhoopCaptureKindSummary> = {};
  const assign = <Key extends keyof WhoopCaptureKindSummary>(key: Key) => {
    const value = summary[key];
    if (value !== undefined && value !== null) fields[key] = value;
  };
  assign("liveImuPacketCount");
  assign("liveImuSampleCount");
  assign("historicalImuPacketCount");
  assign("historicalImuSampleCount");
  assign("liveImuSourceOldestAt");
  assign("liveImuSourceNewestAt");
  assign("liveImuReceiptOldestAt");
  assign("liveImuReceiptNewestAt");
  assign("historicalImuSourceOldestAt");
  assign("historicalImuSourceNewestAt");
  assign("historicalImuReceiptOldestAt");
  assign("historicalImuReceiptNewestAt");
  return fields;
}

export type WhoopSyncTrigger =
  | "initial"
  | "initial_settled"
  | "foreground"
  | "foreground_settled"
  | "periodic"
  | "background"
  | "connection"
  | "app_state"
  | "teardown";

function bufferAttributes(prefix: string, buffer: WhoopBufferStreamDiagnostics) {
  return Object.fromEntries(
    (
      [
        "count",
        "oldestTimestamp",
        "newestTimestamp",
        "receivedCount",
        "confirmedCount",
        "overflowDiscardedCount",
        "erasureDiscardedCount",
        "clearedCount",
        "legacyDrainedCount",
        "lastConfirmedAt",
      ] as const
    ).map((key) => [`${prefix}${key[0]?.toUpperCase()}${key.slice(1)}`, buffer[key]]),
  );
}

/** Metadata-only capture and upload progress; never serializes sample values. */
export class WhoopBleDiagnostics {
  #reportedConnectionEvents = new Set<string>();

  snapshot(
    stats: WhoopCaptureStats,
    trigger: WhoopSyncTrigger,
    appState: string,
    deviceStatus: WhoopDeviceStatusValues = {},
  ): void {
    const { buffers } = stats;
    const { longestImuUploadTiming } = buffers;
    const retainedEventIds = new Set<string>();
    for (const nativeEvent of stats.connectionDiagnostics.events) {
      retainedEventIds.add(nativeEvent.eventId);
      if (this.#reportedConnectionEvents.has(nativeEvent.eventId)) continue;
      logger.info("whoop-ble", "native_connection_event", {
        event: "native_connection_event",
        eventId: nativeEvent.eventId,
        nativeEvent: nativeEvent.event,
        nativeOccurredAt: nativeEvent.occurredAt,
        nativeSessionId: nativeEvent.nativeSessionId,
        processId: nativeEvent.processId,
        connectionState: nativeEvent.connectionState,
        centralState: nativeEvent.centralState,
        reconnectIntent: nativeEvent.reconnectIntent,
        receiver: nativeEvent.receiver,
        peripheralId: nativeEvent.peripheralId,
        errorDomain: nativeEvent.errorDomain,
        errorCode: nativeEvent.errorCode,
        errorDescription: nativeEvent.errorDescription,
        reason: nativeEvent.reason,
        previousConnectionState: nativeEvent.previousConnectionState,
        restoredPeripheralCount: nativeEvent.restoredPeripheralCount,
        ...(nativeEvent.serviceDiscoveryResult
          ? {
              serviceDiscoveryResult: nativeEvent.serviceDiscoveryResult,
              discoveredServiceCount: nativeEvent.discoveredServiceCount,
              discoveredRequestedServiceUUIDs:
                nativeEvent.discoveredRequestedServiceUUIDs?.join(",") || undefined,
              lastFindSource: nativeEvent.lastFindSource,
            }
          : {}),
        ...(nativeEvent.scanServiceUUIDs
          ? {
              scanServiceUUIDs: nativeEvent.scanServiceUUIDs.join(","),
              advertisedWhoopServiceCount: nativeEvent.advertisedWhoopServiceUUIDs?.length,
              advertisedWhoopServiceUUIDs:
                nativeEvent.advertisedWhoopServiceUUIDs?.join(",") || undefined,
            }
          : {}),
        ...(nativeEvent.historySummary
          ? {
              historyReconnectWindowStartedAt: nativeEvent.historySummary.windowStartedAt,
              historyReconnectWindowEndedAt: nativeEvent.historySummary.windowEndedAt,
              historyReconnectDurationMs: nativeEvent.historySummary.durationMs,
              historyReconnectManagedHistorySupported:
                nativeEvent.historySummary.managedHistorySupported,
              historyReconnectManagedHistoryEnabled:
                nativeEvent.historySummary.managedHistoryEnabled,
              historyReconnectRequestAttempted: nativeEvent.historySummary.historyRequestAttempted,
              historyReconnectReplayTerminalStatus: nativeEvent.historySummary.replayTerminalStatus,
              historyReconnectEndReason: nativeEvent.historySummary.observationEndReason,
              historyReconnectBiometricFrameCount:
                nativeEvent.historySummary.biometricReplayFrameCount,
              historyReconnectHistoricalImuPacketCount:
                nativeEvent.historySummary.historicalImuPacketCount,
              historyReconnectDecodedSampleCount:
                nativeEvent.historySummary.historicalImuDecodedSampleCount,
              historyReconnectQueuedSampleCount:
                nativeEvent.historySummary.historicalImuQueuedSampleCount,
              historyReconnectQueuedOldestTimestamp:
                nativeEvent.historySummary.historicalImuQueuedOldestTimestamp,
              historyReconnectQueuedNewestTimestamp:
                nativeEvent.historySummary.historicalImuQueuedNewestTimestamp,
              historyReconnectObservationSource: nativeEvent.historySummary.observationSource,
              historyReconnectStartMarkerCount: nativeEvent.historySummary.historyStartMarkerCount,
              historyReconnectEndMarkerCount: nativeEvent.historySummary.historyEndMarkerCount,
              historyReconnectCompleteMarkerCount:
                nativeEvent.historySummary.historyCompleteMarkerCount,
              historyReconnectBiometricRecordedOldestTimestamp:
                nativeEvent.historySummary.biometricRecordedOldestTimestamp,
              historyReconnectBiometricRecordedNewestTimestamp:
                nativeEvent.historySummary.biometricRecordedNewestTimestamp,
              historyReconnectHistoricalImuRecordedOldestTimestamp:
                nativeEvent.historySummary.historicalImuRecordedOldestTimestamp,
              historyReconnectHistoricalImuRecordedNewestTimestamp:
                nativeEvent.historySummary.historicalImuRecordedNewestTimestamp,
            }
          : {}),
        ...captureKindLogFields(nativeEvent.captureSummary),
        connectionAccountProvenance: "unknown",
        connectionHistoryOverflowCount: stats.connectionDiagnostics.overflowCount,
        trigger,
        appState,
      });
    }
    this.#reportedConnectionEvents = retainedEventIds;
    const capture = {
      dataNotificationCount: stats.dataNotificationCount,
      totalFramesParsed: stats.totalFramesParsed,
      malformedFrames: stats.malformedFrames,
      connectionState: stats.connectionState,
      isNotifying: stats.isNotifying,
      lastDataNotificationAt: stats.lastDataNotificationAt,
      lastParsedImuAt: stats.lastParsedImuAt,
      lastParsedRealtimeAt: stats.lastParsedRealtimeAt,
      lastValidHeartRateAt: stats.lastValidHeartRateAt,
      lastKnownDeviceId: stats.lastKnownDeviceId,
      receiver: stats.receiver,
      ...captureKindLogFields(stats),
      ...deviceStatus,
    };
    logger.info("whoop-ble", "capture_snapshot", {
      event: "capture_snapshot",
      trigger,
      appState,
      ...capture,
      bufferInstanceId: buffers.bufferInstanceId,
      bufferCreatedAt: buffers.bufferCreatedAt,
      checkpointAt: buffers.checkpointAt,
      ...bufferAttributes("imu", buffers.imu),
      ...bufferAttributes("realtime", buffers.realtime),
      ...bufferAttributes("sensorRecords", buffers.sensorRecords),
      activeUploadCount: buffers.activeUploadCount,
      blockedUploadStreams: buffers.blockedUploadStreams.join(","),
      lastUploadError: buffers.lastUploadError,
      ...(buffers.reservationWriteSummary
        ? {
            reservationWriteMeasurementCount:
              buffers.reservationWriteSummary.measuredReservationCount,
            reservationWalPagesWritten: buffers.reservationWriteSummary.walPagesWritten,
            reservationWalPagesSpilled: buffers.reservationWriteSummary.walPagesSpilled,
            maxReservationWalPagesWritten: buffers.reservationWriteSummary.maxWalPagesWritten,
            reservationWriteMeasurementFailureCount:
              buffers.reservationWriteSummary.measurementFailureCount,
          }
        : {}),
      ...(buffers.lastUploadOutcome
        ? {
            uploadOutcomeStage: buffers.lastUploadOutcome.stage,
            uploadOutcomeAt: buffers.lastUploadOutcome.occurredAt,
            uploadBatchIdentity: buffers.lastUploadOutcome.batchIdentity,
            uploadStream: buffers.lastUploadOutcome.stream,
            uploadRoute: buffers.lastUploadOutcome.route,
            uploadBatchSampleCount: buffers.lastUploadOutcome.batchSampleCount,
            uploadAttempt: buffers.lastUploadOutcome.attempt,
            uploadTaskIdentifier: buffers.lastUploadOutcome.taskIdentifier,
            uploadTaskCreatedAtMs: buffers.lastUploadOutcome.taskCreatedAtMs,
            uploadFetchStartedAtMs: buffers.lastUploadOutcome.fetchStartedAtMs,
            uploadRequestStartedAtMs: buffers.lastUploadOutcome.requestStartedAtMs,
            uploadTransportPath: buffers.lastUploadOutcome.transportPath,
            uploadHttpStatus: buffers.lastUploadOutcome.statusCode,
            uploadResponseOriginValidated: buffers.lastUploadOutcome.responseOriginValidated,
            uploadAcknowledgmentValidated: buffers.lastUploadOutcome.acknowledgmentValidated,
            uploadOutboxState: buffers.lastUploadOutcome.outboxState,
            uploadSiblingTaskPending: buffers.lastUploadOutcome.siblingTaskPending,
          }
        : {}),
      ...(longestImuUploadTiming
        ? {
            longestImuUploadBatchIdentity: longestImuUploadTiming.batchIdentity,
            longestImuUploadOutcomeAt: longestImuUploadTiming.occurredAt,
            longestImuUploadTaskIdentifier: longestImuUploadTiming.taskIdentifier,
            longestImuUploadAttempt: longestImuUploadTiming.attempt,
            longestImuUploadTaskCreatedAtMs: longestImuUploadTiming.taskCreatedAtMs,
            longestImuUploadFetchStartedAtMs: longestImuUploadTiming.fetchStartedAtMs,
            longestImuUploadRequestStartedAtMs: longestImuUploadTiming.requestStartedAtMs,
          }
        : {}),
      http5xxResponseCount: buffers.http5xxResponseCount,
      http408ResponseCount: buffers.http408ResponseCount,
      http408RecoveredBatchCount: buffers.http408RecoveredBatchCount,
    });
    const queueWrite = buffers.queueWriteSummary;
    const windowDurationMs = Date.parse(buffers.checkpointAt) - Date.parse(buffers.bufferCreatedAt);
    if (
      queueWrite !== undefined &&
      queueWrite.nativeBuild !== undefined &&
      Number.isFinite(windowDurationMs) &&
      windowDurationMs >= 0 &&
      queueWrite.appendTransactionCount +
        queueWrite.acknowledgeTransactionCount +
        queueWrite.reservationTransactionCount +
        queueWrite.appendMeasurementFailureCount +
        queueWrite.acknowledgeMeasurementFailureCount +
        queueWrite.reservationMeasurementFailureCount +
        (queueWrite.newReservationBodyWriteCount ?? 0) +
        (queueWrite.existingReservationBodyWriteCount ?? 0) >
        0
    ) {
      logger.info("whoop-ble", "whoop_queue_write_window", {
        event: "whoop_queue_write_window",
        anonymous: true,
        nativeBuild: queueWrite.nativeBuild,
        windowDurationMs,
        appendTransactionCount: queueWrite.appendTransactionCount,
        appendSampleCount: queueWrite.appendSampleCount,
        appendCompressedInboxBytes: queueWrite.appendCompressedInboxBytes,
        appendSingleSmallChunkCount: queueWrite.appendSingleSmallChunkCount,
        appendSingleSmallChunkWalPagesWritten: queueWrite.appendSingleSmallChunkWalPagesWritten,
        appendSingleSmallChunkCompressedBytes: queueWrite.appendSingleSmallChunkCompressedBytes,
        appendSingleLargeChunkCount: queueWrite.appendSingleLargeChunkCount,
        appendSingleLargeChunkWalPagesWritten: queueWrite.appendSingleLargeChunkWalPagesWritten,
        appendSingleLargeChunkCompressedBytes: queueWrite.appendSingleLargeChunkCompressedBytes,
        appendMultipleChunksCount: queueWrite.appendMultipleChunksCount,
        appendMultipleChunksWalPagesWritten: queueWrite.appendMultipleChunksWalPagesWritten,
        appendMultipleChunksCompressedBytes: queueWrite.appendMultipleChunksCompressedBytes,
        appendWalPagesWritten: queueWrite.appendWalPagesWritten,
        appendWalPagesSpilled: queueWrite.appendWalPagesSpilled,
        appendMeasurementFailureCount: queueWrite.appendMeasurementFailureCount,
        appendCheckpointFullObservations: queueWrite.appendCheckpointFullObservations,
        appendCheckpointNotFullObservations: queueWrite.appendCheckpointNotFullObservations,
        appendCheckpointUnavailableReads: queueWrite.appendCheckpointUnavailableReads,
        appendCheckpointUnsupportedReads: queueWrite.appendCheckpointUnsupportedReads,
        appendCheckpointEmptyReads: queueWrite.appendCheckpointEmptyReads,
        appendCheckpointErrorReads: queueWrite.appendCheckpointErrorReads,
        appendCheckpointInvalidReads: queueWrite.appendCheckpointInvalidReads,
        acknowledgeTransactionCount: queueWrite.acknowledgeTransactionCount,
        acknowledgeSampleCount: queueWrite.acknowledgeSampleCount,
        acknowledgeWalPagesWritten: queueWrite.acknowledgeWalPagesWritten,
        acknowledgeWalPagesSpilled: queueWrite.acknowledgeWalPagesSpilled,
        acknowledgeMeasurementFailureCount: queueWrite.acknowledgeMeasurementFailureCount,
        acknowledgeCheckpointFullObservations: queueWrite.acknowledgeCheckpointFullObservations,
        acknowledgeCheckpointNotFullObservations:
          queueWrite.acknowledgeCheckpointNotFullObservations,
        acknowledgeCheckpointUnavailableReads: queueWrite.acknowledgeCheckpointUnavailableReads,
        acknowledgeCheckpointUnsupportedReads: queueWrite.acknowledgeCheckpointUnsupportedReads,
        acknowledgeCheckpointEmptyReads: queueWrite.acknowledgeCheckpointEmptyReads,
        acknowledgeCheckpointErrorReads: queueWrite.acknowledgeCheckpointErrorReads,
        acknowledgeCheckpointInvalidReads: queueWrite.acknowledgeCheckpointInvalidReads,
        reservationTransactionCount: queueWrite.reservationTransactionCount,
        reservationWalPagesWritten: queueWrite.reservationWalPagesWritten,
        reservationWalPagesSpilled: queueWrite.reservationWalPagesSpilled,
        reservationMeasurementFailureCount: queueWrite.reservationMeasurementFailureCount,
        reservationCheckpointFullObservations: queueWrite.reservationCheckpointFullObservations,
        reservationCheckpointNotFullObservations:
          queueWrite.reservationCheckpointNotFullObservations,
        reservationCheckpointUnavailableReads: queueWrite.reservationCheckpointUnavailableReads,
        reservationCheckpointUnsupportedReads: queueWrite.reservationCheckpointUnsupportedReads,
        reservationCheckpointEmptyReads: queueWrite.reservationCheckpointEmptyReads,
        reservationCheckpointErrorReads: queueWrite.reservationCheckpointErrorReads,
        reservationCheckpointInvalidReads: queueWrite.reservationCheckpointInvalidReads,
        newReservationBodyWriteCount: queueWrite.newReservationBodyWriteCount,
        newReservationBodyBytes: queueWrite.newReservationBodyBytes,
        existingReservationBodyWriteCount: queueWrite.existingReservationBodyWriteCount,
        existingReservationBodyBytes: queueWrite.existingReservationBodyBytes,
      });
    }
  }
}
