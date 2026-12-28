import { afterEach, describe, expect, it, vi } from "vitest";
import { logger } from "./telemetry";
import { WhoopBleDiagnostics } from "./whoop-ble-diagnostics";
import { makeWhoopCaptureStats } from "./whoop-ble-test-helpers";

vi.mock("expo-crypto", () => ({
  randomUUID: () => "22222222-2222-4222-8222-222222222222",
}));
vi.mock("./telemetry", () => ({ logger: { info: vi.fn(), warn: vi.fn() } }));

afterEach(() => {
  vi.useRealTimers();
  vi.clearAllMocks();
});

const legacyQueueWriteSummary = {
  appendTransactionCount: 3,
  appendSampleCount: 900,
  appendWalPagesWritten: 40,
  appendWalPagesSpilled: 2,
  appendMeasurementFailureCount: 0,
  appendCheckpointFullObservations: 1,
  appendCheckpointNotFullObservations: 1,
  appendCheckpointUnavailableReads: 1,
  acknowledgeTransactionCount: 2,
  acknowledgeSampleCount: 800,
  acknowledgeWalPagesWritten: 20,
  acknowledgeWalPagesSpilled: 0,
  acknowledgeMeasurementFailureCount: 1,
  acknowledgeCheckpointFullObservations: 0,
  acknowledgeCheckpointNotFullObservations: 1,
  acknowledgeCheckpointUnavailableReads: 1,
  reservationTransactionCount: 2,
  reservationWalPagesWritten: 18,
  reservationWalPagesSpilled: 1,
  reservationMeasurementFailureCount: 0,
  reservationCheckpointFullObservations: 0,
  reservationCheckpointNotFullObservations: 1,
  reservationCheckpointUnavailableReads: 1,
};

describe("WhoopBleDiagnostics", () => {
  it("reports durable native uploader progress in capture snapshots", () => {
    const stats = makeWhoopCaptureStats();
    Object.assign(stats.buffers, {
      activeUploadCount: 2,
      blockedUploadStreams: ["imu"],
      lastUploadError: "HTTP 401",
      reservationWriteSummary: {
        measuredReservationCount: 12,
        walPagesWritten: 96,
        walPagesSpilled: 3,
        maxWalPagesWritten: 16,
        measurementFailureCount: 0,
      },
      http5xxResponseCount: 4,
      http408ResponseCount: 3,
      http408RecoveredBatchCount: 1,
    });
    new WhoopBleDiagnostics().snapshot(stats, "foreground", "active");
    expect(logger.info).toHaveBeenCalledWith(
      "whoop-ble",
      "capture_snapshot",
      expect.objectContaining({
        activeUploadCount: 2,
        blockedUploadStreams: "imu",
        lastUploadError: "HTTP 401",
        reservationWriteMeasurementCount: 12,
        reservationWalPagesWritten: 96,
        reservationWalPagesSpilled: 3,
        maxReservationWalPagesWritten: 16,
        reservationWriteMeasurementFailureCount: 0,
        http5xxResponseCount: 4,
        http408ResponseCount: 3,
        http408RecoveredBatchCount: 1,
      }),
    );
  });
  it("reports the anonymous queue write window only with a native build and work", () => {
    const legacySummary = legacyQueueWriteSummary;
    const queueWriteSummary = {
      ...legacySummary,
      appendTransactionCount: 52,
      appendCompressedInboxBytes: 19001,
      appendSingleSmallChunkCount: 10,
      appendSingleSmallChunkWalPagesWritten: 70,
      appendSingleSmallChunkCompressedBytes: 1800,
      appendSingleLargeChunkCount: 3,
      appendSingleLargeChunkWalPagesWritten: 25,
      appendSingleLargeChunkCompressedBytes: 2200,
      appendMultipleChunksCount: 2,
      appendMultipleChunksWalPagesWritten: 21,
      appendMultipleChunksCompressedBytes: 3000,
      appendCheckpointUnavailableReads: 50,
      appendCheckpointUnsupportedReads: 11,
      appendCheckpointEmptyReads: 12,
      appendCheckpointErrorReads: 13,
      appendCheckpointInvalidReads: 14,
      acknowledgeTransactionCount: 91,
      acknowledgeCheckpointUnavailableReads: 90,
      acknowledgeCheckpointUnsupportedReads: 21,
      acknowledgeCheckpointEmptyReads: 22,
      acknowledgeCheckpointErrorReads: 23,
      acknowledgeCheckpointInvalidReads: 24,
      reservationTransactionCount: 131,
      reservationCheckpointUnavailableReads: 130,
      reservationCheckpointUnsupportedReads: 31,
      reservationCheckpointEmptyReads: 32,
      reservationCheckpointErrorReads: 33,
      reservationCheckpointInvalidReads: 34,
      nativeBuild: "123",
    };
    const calls = () =>
      vi
        .mocked(logger.info)
        .mock.calls.filter(([, message]) => message === "whoop_queue_write_window");

    const stats = makeWhoopCaptureStats();
    Object.assign(stats.buffers, {
      queueWriteSummary: {
        ...queueWriteSummary,
        syntheticUnrecognizedAttribute: "synthetic-private-value",
        samplePayload: "must-not-be-logged",
      },
    });
    new WhoopBleDiagnostics().snapshot(stats, "foreground", "active");
    expect(calls()).toHaveLength(1);
    expect(calls()[0]?.[2]).toEqual({
      ...queueWriteSummary,
      event: "whoop_queue_write_window",
      anonymous: true,
      windowDurationMs: 3_600_000,
    });
    expect(calls()[0]?.[2]).not.toHaveProperty("samplePayload");
    expect(calls()[0]?.[2]).not.toHaveProperty("syntheticUnrecognizedAttribute");

    vi.mocked(logger.info).mockClear();
    const { nativeBuild: _nativeBuild, ...withoutBuild } = queueWriteSummary;
    Object.assign(stats.buffers, { queueWriteSummary: withoutBuild });
    new WhoopBleDiagnostics().snapshot(stats, "foreground", "active");
    expect(calls()).toHaveLength(0);

    Object.assign(stats.buffers, {
      queueWriteSummary: {
        ...queueWriteSummary,
        appendTransactionCount: 0,
        acknowledgeTransactionCount: 0,
        reservationTransactionCount: 0,
        acknowledgeMeasurementFailureCount: 0,
      },
    });
    new WhoopBleDiagnostics().snapshot(stats, "foreground", "active");
    expect(calls()).toHaveLength(0);

    Object.assign(stats.buffers, {
      queueWriteSummary,
      checkpointAt: "2026-10-22T23:00:00.000Z",
    });
    new WhoopBleDiagnostics().snapshot(stats, "foreground", "active");
    expect(calls()).toHaveLength(0);

    vi.mocked(logger.info).mockClear();
    const legacyWithBuild = { ...legacySummary, nativeBuild: "123" };
    Object.assign(stats.buffers, {
      queueWriteSummary: legacyWithBuild,
      checkpointAt: "2026-10-23T01:00:00.000Z",
    });
    new WhoopBleDiagnostics().snapshot(stats, "foreground", "active");
    expect(calls()).toHaveLength(1);
    expect(calls()[0]?.[2]).toEqual({
      ...legacyWithBuild,
      appendSingleSmallChunkCount: undefined,
      appendSingleSmallChunkWalPagesWritten: undefined,
      appendSingleSmallChunkCompressedBytes: undefined,
      appendSingleLargeChunkCount: undefined,
      appendSingleLargeChunkWalPagesWritten: undefined,
      appendSingleLargeChunkCompressedBytes: undefined,
      appendMultipleChunksCount: undefined,
      appendMultipleChunksWalPagesWritten: undefined,
      appendMultipleChunksCompressedBytes: undefined,
      event: "whoop_queue_write_window",
      anonymous: true,
      windowDurationMs: 3_600_000,
    });
    const attributes = calls()[0]?.[2];
    for (const stage of ["append", "acknowledge", "reservation"]) {
      for (const reason of ["Unsupported", "Empty", "Error", "Invalid"]) {
        expect(attributes[`${stage}Checkpoint${reason}Reads`]).toBeUndefined();
      }
    }
  });
  it("reports body-only write windows with only the four approved numeric fields", () => {
    const stats = makeWhoopCaptureStats();
    const zeroTransactions = Object.fromEntries(
      Object.keys(legacyQueueWriteSummary).map((key) => [key, 0]),
    );
    const bodyCounts = {
      newReservationBodyWriteCount: 2,
      newReservationBodyBytes: 900,
      existingReservationBodyWriteCount: 1,
      existingReservationBodyBytes: 400,
    };
    Object.assign(stats.buffers, {
      queueWriteSummary: {
        ...zeroTransactions,
        nativeBuild: "123",
        ...bodyCounts,
        syntheticUnrecognizedAttribute: "private-value",
      },
    });
    new WhoopBleDiagnostics().snapshot(stats, "foreground", "active");
    expect(logger.info).toHaveBeenCalledWith(
      "whoop-ble",
      "whoop_queue_write_window",
      expect.objectContaining({
        event: "whoop_queue_write_window",
        anonymous: true,
        nativeBuild: "123",
        ...bodyCounts,
      }),
    );
    const emitted = vi
      .mocked(logger.info)
      .mock.calls.find(([, message]) => message === "whoop_queue_write_window")?.[2];
    expect(emitted).not.toHaveProperty("syntheticUnrecognizedAttribute");

    for (const bodyOnly of [
      { ...zeroTransactions, newReservationBodyWriteCount: 1, newReservationBodyBytes: 450 },
      {
        ...zeroTransactions,
        existingReservationBodyWriteCount: 1,
        existingReservationBodyBytes: 250,
      },
    ]) {
      vi.mocked(logger.info).mockClear();
      Object.assign(stats.buffers, { queueWriteSummary: { ...bodyOnly, nativeBuild: "123" } });
      new WhoopBleDiagnostics().snapshot(stats, "foreground", "active");
      expect(
        vi
          .mocked(logger.info)
          .mock.calls.some(([, message]) => message === "whoop_queue_write_window"),
      ).toBe(true);
    }
  });
  it("correlates the latest outcome and longest IMU timing with their own batches", () => {
    const stats = makeWhoopCaptureStats();
    const latest = {
      batchIdentity: "generation.batch",
      stream: "imu",
      route: "inertialMeasurementUnitSync.pushSamples",
      stage: "outbox_retired",
      statusCode: 200,
      responseOriginValidated: true,
      acknowledgmentValidated: true,
      outboxState: "retired",
      batchSampleCount: 500,
      attempt: 4,
      taskIdentifier: 2806,
      transportPath: "background",
      occurredAt: "2026-11-16T05:13:54.269Z",
      taskCreatedAtMs: Date.parse("2026-11-16T05:13:53Z"),
      fetchStartedAtMs: Date.parse("2026-11-16T05:13:53.500Z"),
      requestStartedAtMs: Date.parse("2026-11-16T05:13:54Z"),
    } as const;
    stats.buffers.lastUploadOutcome = latest;
    stats.buffers.longestImuUploadTiming = {
      ...latest,
      batchIdentity: "generation.delayed",
      attempt: 3,
      taskIdentifier: 2805,
      occurredAt: "2026-11-16T05:13:52Z",
      taskCreatedAtMs: Date.parse("2026-11-16T04:50:00Z"),
      fetchStartedAtMs: Date.parse("2026-11-16T05:13:50Z"),
      requestStartedAtMs: Date.parse("2026-11-16T05:13:51Z"),
    };
    new WhoopBleDiagnostics().snapshot(stats, "foreground", "active");
    expect(logger.info).toHaveBeenCalledWith(
      "whoop-ble",
      "capture_snapshot",
      expect.objectContaining({
        uploadOutcomeStage: "outbox_retired",
        uploadBatchIdentity: "generation.batch",
        uploadStream: "imu",
        uploadRoute: "inertialMeasurementUnitSync.pushSamples",
        uploadTaskIdentifier: 2806,
        uploadHttpStatus: 200,
        uploadResponseOriginValidated: true,
        uploadAcknowledgmentValidated: true,
        uploadOutboxState: "retired",
        uploadTaskCreatedAtMs: latest.taskCreatedAtMs,
        uploadFetchStartedAtMs: latest.fetchStartedAtMs,
        uploadRequestStartedAtMs: latest.requestStartedAtMs,
        longestImuUploadBatchIdentity: "generation.delayed",
        longestImuUploadOutcomeAt: "2026-11-16T05:13:52Z",
        longestImuUploadTaskIdentifier: 2805,
        longestImuUploadAttempt: 3,
        longestImuUploadTaskCreatedAtMs: Date.parse("2026-11-16T04:50:00Z"),
        longestImuUploadFetchStartedAtMs: Date.parse("2026-11-16T05:13:50Z"),
        longestImuUploadRequestStartedAtMs: Date.parse("2026-11-16T05:13:51Z"),
      }),
    );
  });
  it("replays unseen native events once with native time, flat metadata and unknown account provenance", () => {
    const diagnostics = new WhoopBleDiagnostics();
    const stats = makeWhoopCaptureStats();
    const event = {
      eventId: "11111111-1111-4111-8111-111111111111",
      occurredAt: "2026-10-23T01:00:00.000Z",
      nativeSessionId: "22222222-2222-4222-8222-222222222222",
      processId: 4321,
      event: "disconnected",
      connectionState: "streaming",
      centralState: "poweredOn",
      reconnectIntent: true,
      errorDomain: "CBErrorDomain",
      errorCode: 6,
      errorDescription: "Connection lost",
    };
    Object.assign(stats, { connectionDiagnostics: { events: [event], overflowCount: 3 } });
    Object.assign(event, { sensorValue: "private-sample", credentials: "private-credential" });
    diagnostics.snapshot(stats, "initial", "background");
    diagnostics.snapshot(stats, "periodic", "active");
    Object.assign(stats, {
      connectionDiagnostics: {
        events: [
          event,
          { ...event, eventId: "33333333-3333-4333-8333-333333333333", event: "central_state" },
        ],
        overflowCount: 3,
      },
    });
    diagnostics.snapshot(stats, "periodic", "active");
    const logs = vi
      .mocked(logger.info)
      .mock.calls.filter(([, message]) => message === "native_connection_event");
    expect(logs).toHaveLength(2);
    expect(logs[0]?.[2]).toMatchObject({
      event: "native_connection_event",
      nativeEvent: "disconnected",
      nativeOccurredAt: event.occurredAt,
      nativeSessionId: event.nativeSessionId,
      processId: 4321,
      eventId: event.eventId,
      connectionAccountProvenance: "unknown",
      connectionHistoryOverflowCount: 3,
      errorDomain: "CBErrorDomain",
      errorCode: 6,
    });
    expect(JSON.stringify(logs)).not.toContain("private-");
    expect(
      Object.values(logs[0]?.[2] ?? {}).every(
        (value) => value == null || ["string", "number", "boolean"].includes(typeof value),
      ),
    ).toBe(true);
    new WhoopBleDiagnostics().snapshot(stats, "initial", "active");
    expect(
      vi
        .mocked(logger.info)
        .mock.calls.filter(([, message]) => message === "native_connection_event"),
    ).toHaveLength(4);
  });

  it("exports the optional NO_SERVICE discovery details in the existing journal event", () => {
    const stats = makeWhoopCaptureStats();
    Object.assign(stats, {
      connectionDiagnostics: {
        overflowCount: 0,
        events: [
          {
            eventId: "11111111-1111-4111-8111-111111111111",
            occurredAt: "2026-10-23T01:00:00.000Z",
            nativeSessionId: "22222222-2222-4222-8222-222222222222",
            processId: 4321,
            event: "handshake_aborted",
            reason: "NO_SERVICE",
            connectionState: "discoveringServices",
            centralState: "poweredOn",
            reconnectIntent: false,
            serviceDiscoveryResult: "returned",
            discoveredServiceCount: 2,
            discoveredRequestedServiceUUIDs: ["180A", "180F"],
            lastFindSource: "scan",
          },
        ],
      },
    });
    new WhoopBleDiagnostics().snapshot(stats, "initial", "active");
    expect(logger.info).toHaveBeenCalledWith(
      "whoop-ble",
      "native_connection_event",
      expect.objectContaining({
        reason: "NO_SERVICE",
        serviceDiscoveryResult: "returned",
        discoveredServiceCount: 2,
        discoveredRequestedServiceUUIDs: "180A,180F",
        lastFindSource: "scan",
      }),
    );
  });

  it("exports scan filters and observed WHOOP service UUIDs as primitive journal fields", () => {
    const stats = makeWhoopCaptureStats();
    const service = "61080001-8D6D-82B8-614A-1C8CB0F8DCC6";
    Object.assign(stats, {
      connectionDiagnostics: {
        overflowCount: 0,
        events: [
          {
            eventId: "11111111-1111-4111-8111-111111111111",
            occurredAt: "2026-10-23T01:00:00.000Z",
            nativeSessionId: "22222222-2222-4222-8222-222222222222",
            processId: 4321,
            event: "find_finished",
            reason: "scan",
            peripheralId: "33333333-3333-4333-8333-333333333333",
            connectionState: "scanning",
            centralState: "poweredOn",
            reconnectIntent: false,
            scanServiceUUIDs: [service],
            advertisedWhoopServiceUUIDs: [service],
          },
        ],
      },
    });
    new WhoopBleDiagnostics().snapshot(stats, "foreground", "active");
    expect(logger.info).toHaveBeenCalledWith(
      "whoop-ble",
      "native_connection_event",
      expect.objectContaining({
        nativeEvent: "find_finished",
        scanServiceUUIDs: service,
        advertisedWhoopServiceUUIDs: service,
      }),
    );
  });

  it("flattens one native history reconnect summary into primitive Axiom metadata", () => {
    const stats = makeWhoopCaptureStats();
    const event = {
      eventId: "44444444-4444-4444-8444-444444444444",
      occurredAt: "2026-12-01T00:02:00.000Z",
      nativeSessionId: "22222222-2222-4222-8222-222222222222",
      processId: 4321,
      event: "history_reconnect_summary",
      connectionState: "streaming",
      centralState: "poweredOn",
      reconnectIntent: true,
      historySummary: {
        windowStartedAt: "2026-12-01T00:00:00.000Z",
        windowEndedAt: "2026-12-01T00:02:00.000Z",
        durationMs: 120000,
        managedHistorySupported: true,
        managedHistoryEnabled: true,
        historyRequestAttempted: true,
        replayTerminalStatus: "unresolved",
        observationEndReason: "deadline",
        biometricReplayFrameCount: 12,
        historicalImuPacketCount: 2,
        historicalImuDecodedSampleCount: 40,
        historicalImuQueuedSampleCount: 30,
        historicalImuQueuedOldestTimestamp: "2026-11-30T23:59:00.000Z",
        historicalImuQueuedNewestTimestamp: "2026-12-01T00:00:00.000Z",
        observationSource: "observedTransfer",
        historyStartMarkerCount: 1,
        historyEndMarkerCount: 1,
        historyCompleteMarkerCount: 1,
        biometricRecordedOldestTimestamp: "2026-12-01T00:00:10.000Z",
        biometricRecordedNewestTimestamp: "2026-12-01T00:00:10.000Z",
        historicalImuRecordedOldestTimestamp: "2026-12-01T00:00:00.500Z",
        historicalImuRecordedNewestTimestamp: "2026-12-01T00:01:40.000Z",
        accelerometerX: "private-sample",
        ackToken: "private-token",
      },
    };
    Object.assign(stats, { connectionDiagnostics: { events: [event], overflowCount: 0 } });
    const diagnostics = new WhoopBleDiagnostics();
    diagnostics.snapshot(stats, "periodic", "active");
    diagnostics.snapshot(stats, "periodic", "active");

    const logs = vi
      .mocked(logger.info)
      .mock.calls.filter(([, message]) => message === "native_connection_event");
    expect(logs).toHaveLength(1);
    expect(logs[0]?.[2]).toMatchObject({
      event: "native_connection_event",
      nativeEvent: "history_reconnect_summary",
      eventId: event.eventId,
      historyReconnectWindowStartedAt: "2026-12-01T00:00:00.000Z",
      historyReconnectWindowEndedAt: "2026-12-01T00:02:00.000Z",
      historyReconnectDurationMs: 120000,
      historyReconnectManagedHistorySupported: true,
      historyReconnectManagedHistoryEnabled: true,
      historyReconnectRequestAttempted: true,
      historyReconnectReplayTerminalStatus: "unresolved",
      historyReconnectEndReason: "deadline",
      historyReconnectBiometricFrameCount: 12,
      historyReconnectHistoricalImuPacketCount: 2,
      historyReconnectDecodedSampleCount: 40,
      historyReconnectQueuedSampleCount: 30,
      historyReconnectQueuedOldestTimestamp: "2026-11-30T23:59:00.000Z",
      historyReconnectQueuedNewestTimestamp: "2026-12-01T00:00:00.000Z",
      historyReconnectObservationSource: "observedTransfer",
      historyReconnectStartMarkerCount: 1,
      historyReconnectEndMarkerCount: 1,
      historyReconnectCompleteMarkerCount: 1,
      historyReconnectBiometricRecordedOldestTimestamp: "2026-12-01T00:00:10.000Z",
      historyReconnectBiometricRecordedNewestTimestamp: "2026-12-01T00:00:10.000Z",
      historyReconnectHistoricalImuRecordedOldestTimestamp: "2026-12-01T00:00:00.500Z",
      historyReconnectHistoricalImuRecordedNewestTimestamp: "2026-12-01T00:01:40.000Z",
    });
    expect(JSON.stringify(logs)).not.toContain("private-");
    expect(
      Object.values(logs[0]?.[2] ?? {}).every(
        (value) => value == null || ["string", "number", "boolean"].includes(typeof value),
      ),
    ).toBe(true);
  });

  it("reports capture, queue ranges and counters", () => {
    const stats = makeWhoopCaptureStats();
    Object.assign(stats, { lastCommandResponse: "private-native-response" });
    Object.assign(stats.buffers.realtime, { opticalRawHex: "private-buffer-response" });
    stats.dataNotificationCount = 400;
    stats.lastValidHeartRateAt = "2026-10-23T00:59:58.000Z";
    stats.buffers.realtime.count = 90;
    stats.buffers.realtime.oldestTimestamp = "2026-10-23T00:58:30.000Z";
    stats.buffers.realtime.newestTimestamp = "2026-10-23T00:59:59.000Z";
    stats.buffers.realtime.overflowDiscardedCount = 12;
    const diagnostics = new WhoopBleDiagnostics();

    diagnostics.snapshot(stats, "initial", "active");
    diagnostics.snapshot(stats, "periodic", "active");

    expect(logger.info).toHaveBeenCalledWith(
      "whoop-ble",
      "capture_snapshot",
      expect.objectContaining({
        event: "capture_snapshot",
        bufferInstanceId: stats.buffers.bufferInstanceId,
        dataNotificationCount: 400,
        lastValidHeartRateAt: "2026-10-23T00:59:58.000Z",
        realtimeCount: 90,
        realtimeOldestTimestamp: "2026-10-23T00:58:30.000Z",
        realtimeNewestTimestamp: "2026-10-23T00:59:59.000Z",
        realtimeOverflowDiscardedCount: 12,
      }),
    );
    expect(JSON.stringify(vi.mocked(logger.info).mock.calls)).not.toContain(
      "private-native-response",
    );
    expect(JSON.stringify(vi.mocked(logger.info).mock.calls)).not.toContain(
      "private-buffer-response",
    );
  });

  it("exports receiver identity and native time on connection outcomes", () => {
    const stats = makeWhoopCaptureStats();
    Object.assign(stats, {
      connectionDiagnostics: {
        overflowCount: 0,
        events: [
          {
            eventId: "11111111-1111-4111-8111-111111111111",
            occurredAt: "2026-12-23T16:00:00.000Z",
            nativeSessionId: "22222222-2222-4222-8222-222222222222",
            processId: 4321,
            event: "connect_requested",
            connectionState: "connecting",
            centralState: "poweredOn",
            reconnectIntent: true,
            receiver: "iphone",
          },
          {
            eventId: "33333333-3333-4333-8333-333333333333",
            occurredAt: "2026-12-23T16:00:04.000Z",
            nativeSessionId: "22222222-2222-4222-8222-222222222222",
            processId: 4321,
            event: "disconnected",
            connectionState: "idle",
            centralState: "poweredOn",
            reconnectIntent: true,
            receiver: "iphone",
          },
        ],
      },
    });
    new WhoopBleDiagnostics().snapshot(stats, "connection", "background");
    const logs = vi
      .mocked(logger.info)
      .mock.calls.filter(([, message]) => message === "native_connection_event");
    expect(logs).toHaveLength(2);
    expect(logs[0]?.[2]).toMatchObject({
      nativeEvent: "connect_requested",
      nativeOccurredAt: "2026-12-23T16:00:00.000Z",
      receiver: "iphone",
    });
    expect(logs[1]?.[2]).toMatchObject({
      nativeEvent: "disconnected",
      nativeOccurredAt: "2026-12-23T16:00:04.000Z",
      receiver: "iphone",
    });
    expect(JSON.stringify(logs)).not.toContain("accelerometer");
    expect(JSON.stringify(logs)).not.toContain("heartRate");
  });

  it("flattens a disconnect capture-kind summary and reports live streaming bounds", () => {
    const stats = makeWhoopCaptureStats();
    Object.assign(stats, {
      receiver: "iphone",
      liveImuPacketCount: 8,
      liveImuSampleCount: 800,
      liveImuSourceOldestAt: "2026-12-23T15:00:00.000Z",
      liveImuSourceNewestAt: "2026-12-23T15:10:00.000Z",
      liveImuReceiptOldestAt: "2026-12-23T15:00:01.000Z",
      liveImuReceiptNewestAt: "2026-12-23T15:10:01.000Z",
      historicalImuPacketCount: 2,
      historicalImuSampleCount: 40,
      historicalImuSourceOldestAt: "2026-12-23T14:00:00.000Z",
      historicalImuSourceNewestAt: "2026-12-23T14:05:00.000Z",
      historicalImuReceiptOldestAt: "2026-12-23T15:10:02.000Z",
      historicalImuReceiptNewestAt: "2026-12-23T15:10:03.000Z",
      connectionDiagnostics: {
        overflowCount: 0,
        events: [
          {
            eventId: "44444444-4444-4444-8444-444444444444",
            occurredAt: "2026-12-23T15:10:04.000Z",
            nativeSessionId: "22222222-2222-4222-8222-222222222222",
            processId: 4321,
            event: "capture_kind_summary",
            connectionState: "idle",
            centralState: "poweredOn",
            reconnectIntent: true,
            receiver: "iphone",
            captureSummary: {
              liveImuPacketCount: 8,
              liveImuSampleCount: 800,
              liveImuSourceOldestAt: "2026-12-23T15:00:00.000Z",
              liveImuSourceNewestAt: "2026-12-23T15:10:00.000Z",
              liveImuReceiptOldestAt: "2026-12-23T15:00:01.000Z",
              liveImuReceiptNewestAt: "2026-12-23T15:10:01.000Z",
              historicalImuPacketCount: 2,
              historicalImuSampleCount: 40,
              historicalImuSourceOldestAt: "2026-12-23T14:00:00.000Z",
              historicalImuSourceNewestAt: "2026-12-23T14:05:00.000Z",
              historicalImuReceiptOldestAt: "2026-12-23T15:10:02.000Z",
              historicalImuReceiptNewestAt: "2026-12-23T15:10:03.000Z",
              accelerometerX: "private-sample",
            },
          },
        ],
      },
    });
    new WhoopBleDiagnostics().snapshot(stats, "periodic", "active");
    expect(logger.info).toHaveBeenCalledWith(
      "whoop-ble",
      "native_connection_event",
      expect.objectContaining({
        nativeEvent: "capture_kind_summary",
        receiver: "iphone",
        liveImuPacketCount: 8,
        historicalImuPacketCount: 2,
        liveImuReceiptNewestAt: "2026-12-23T15:10:01.000Z",
        historicalImuSourceOldestAt: "2026-12-23T14:00:00.000Z",
      }),
    );
    expect(logger.info).toHaveBeenCalledWith(
      "whoop-ble",
      "capture_snapshot",
      expect.objectContaining({
        receiver: "iphone",
        liveImuPacketCount: 8,
        liveImuSampleCount: 800,
        historicalImuPacketCount: 2,
        historicalImuReceiptNewestAt: "2026-12-23T15:10:03.000Z",
      }),
    );
    expect(JSON.stringify(vi.mocked(logger.info).mock.calls)).not.toContain("private-sample");
  });

  it("keeps omitted capture-kind bounds off the snapshot and journal export", () => {
    const stats = makeWhoopCaptureStats();
    Object.assign(stats, {
      receiver: "iphone",
      liveImuPacketCount: 2,
      liveImuSampleCount: 20,
      liveImuReceiptNewestAt: "2026-12-23T15:10:01.000Z",
      historicalImuPacketCount: 0,
      historicalImuSampleCount: 0,
      connectionDiagnostics: {
        overflowCount: 0,
        events: [
          {
            eventId: "44444444-4444-4444-8444-444444444444",
            occurredAt: "2026-12-23T15:10:04.000Z",
            nativeSessionId: "22222222-2222-4222-8222-222222222222",
            processId: 4321,
            event: "capture_kind_summary",
            connectionState: "idle",
            centralState: "poweredOn",
            reconnectIntent: true,
            receiver: "iphone",
            captureSummary: {
              liveImuPacketCount: 2,
              liveImuSampleCount: 20,
              historicalImuPacketCount: 0,
              historicalImuSampleCount: 0,
              liveImuReceiptNewestAt: "2026-12-23T15:10:01.000Z",
            },
          },
        ],
      },
    });
    new WhoopBleDiagnostics().snapshot(stats, "periodic", "active");
    const snapshot = vi
      .mocked(logger.info)
      .mock.calls.find(([, message]) => message === "capture_snapshot")?.[2];
    const journal = vi
      .mocked(logger.info)
      .mock.calls.find(([, message]) => message === "native_connection_event")?.[2];
    expect(snapshot).toMatchObject({
      receiver: "iphone",
      liveImuPacketCount: 2,
      liveImuReceiptNewestAt: "2026-12-23T15:10:01.000Z",
    });
    expect(snapshot).not.toHaveProperty("historicalImuSourceOldestAt");
    expect(journal).toMatchObject({
      nativeEvent: "capture_kind_summary",
      liveImuPacketCount: 2,
      liveImuReceiptNewestAt: "2026-12-23T15:10:01.000Z",
    });
    expect(journal).not.toHaveProperty("historicalImuReceiptNewestAt");
  });
});
