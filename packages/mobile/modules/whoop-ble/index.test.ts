import { beforeEach, describe, expect, it, vi } from "vitest";

const nativeModule = vi.hoisted(() => ({
  configureUpload: vi.fn(),
  flushUploads: vi.fn(),
  disableUploads: vi.fn(),
  setFullHistoryRecordingEnabled: vi.fn(),
  purgeAccountState: vi.fn(),
  addListener: vi.fn(),
  getDataPathStats: vi.fn(),
  getDeviceSummary: vi.fn(),
}));
vi.unmock("../whoop-ble");
vi.mock("./src/WhoopBleModule", () => ({ default: nativeModule }));

import {
  addDeviceStateListener,
  getDataPathStats,
  getDeviceSummary,
  setFullHistoryRecordingEnabled,
} from "./index";

beforeEach(() => {
  nativeModule.configureUpload.mockReset().mockResolvedValue(undefined);
  nativeModule.flushUploads.mockReset().mockResolvedValue(undefined);
  nativeModule.disableUploads.mockReset().mockResolvedValue(undefined);
  nativeModule.purgeAccountState.mockReset().mockResolvedValue(true);
  nativeModule.setFullHistoryRecordingEnabled.mockReset().mockResolvedValue(undefined);
  nativeModule.addListener.mockReset();
  nativeModule.getDataPathStats.mockReset();
  nativeModule.getDeviceSummary.mockReset();
});

function makeBufferStreamDiagnostics() {
  return {
    count: 0,
    oldestTimestamp: null,
    newestTimestamp: null,
    receivedCount: 4,
    confirmedCount: 3,
    overflowDiscardedCount: 0,
    erasureDiscardedCount: 0,
    clearedCount: 1,
    legacyDrainedCount: 0,
    lastConfirmedAt: "2026-10-23T03:00:00.000Z",
  };
}

function makeBufferCheckpoint() {
  return {
    bufferInstanceId: "9a5b18b9-6037-47b7-ac55-fc2484191178",
    bufferCreatedAt: "2026-10-23T02:00:00.000Z",
    checkpointAt: "2026-10-23T03:00:00.000Z",
    imu: makeBufferStreamDiagnostics(),
    sensorRecords: makeBufferStreamDiagnostics(),
    realtime: {
      ...makeBufferStreamDiagnostics(),
      count: 1,
      oldestTimestamp: "2026-10-23T02:59:00.000Z",
      newestTimestamp: "2026-10-23T02:59:00.000Z",
      clearedCount: 0,
      lastConfirmedAt: null,
    },
  };
}

function makeDataPathStats() {
  return {
    dataNotificationCount: 100,
    cmdNotificationCount: 2,
    totalFramesParsed: 100,
    totalSamplesExtracted: 40,
    emptyExtractions: 0,
    bufferOverflows: 0,
    packetTypes: "0x28:100",
    lastCommandResponse: "",
    connectionState: "ready",
    lastKnownDeviceId: "WHOOP Strap",
    hasDataCharacteristic: true,
    isNotifying: true,
    hasCmdCharacteristic: true,
    hasCmdResponseCharacteristic: true,
    lastWriteError: "none",
    watchdogRetryCount: 0,
    malformedFrames: 0,
    malformedCmdFrames: 0,
    coalescedFrames: 0,
    coalescedCmdFrames: 0,
    realtimeBufferCount: 1,
    lastDataNotificationAt: "2026-10-23T03:00:00.000Z",
    lastParsedImuAt: null,
    lastParsedRealtimeAt: "2026-10-23T03:00:00.000Z",
    lastValidHeartRateAt: "2026-10-23T02:59:00.000Z",
    connectionDiagnostics: {
      overflowCount: 2,
      events: [
        {
          eventId: "11111111-1111-4111-8111-111111111111",
          occurredAt: "2026-10-23T02:59:00.000Z",
          nativeSessionId: "22222222-2222-4222-8222-222222222222",
          processId: 123,
          event: "disconnected",
          connectionState: "streaming",
          centralState: "poweredOn",
          reconnectIntent: true,
          peripheralId: "strap",
          errorDomain: "CBErrorDomain",
          errorCode: -7,
          errorDescription: "Connection lost",
        },
      ],
    },
    buffers: {
      activeUploadCount: 0,
      blockedUploadStreams: [],
      lastUploadError: null,
      http5xxResponseCount: 0,
      http408ResponseCount: 4,
      http408RecoveredBatchCount: 2,
      ...makeBufferCheckpoint(),
    },
  };
}

describe("WhoopBle native bridge", () => {
  it("reports a blocked sensor-record upload without losing capture diagnostics", async () => {
    const stats = makeDataPathStats();
    nativeModule.getDataPathStats.mockResolvedValue({
      ...stats,
      buffers: { ...stats.buffers, blockedUploadStreams: ["sensorRecords"] },
    });
    expect((await getDataPathStats()).buffers.blockedUploadStreams).toEqual(["sensorRecords"]);
  });
  it("preserves validated capture diagnostics and durable queue metadata", async () => {
    const stats = makeDataPathStats();
    nativeModule.getDataPathStats.mockResolvedValue(stats);

    await expect(getDataPathStats()).resolves.toEqual(stats);
  });

  it("preserves native upload timing and its batch identity", async () => {
    const stats = makeDataPathStats();
    const longestImuUploadTiming = {
      batchIdentity: `${stats.buffers.bufferInstanceId}.batch`,
      stream: "imu",
      route: "inertialMeasurementUnitSync.pushSamples",
      stage: "outbox_retired",
      acknowledgmentValidated: true,
      outboxState: "retired",
      occurredAt: "2026-10-23T02:59:00.000Z",
      taskIdentifier: 42,
      taskCreatedAtMs: Date.parse("2026-10-23T02:34:00.000Z"),
      fetchStartedAtMs: Date.parse("2026-10-23T02:58:58.000Z"),
      requestStartedAtMs: Date.parse("2026-10-23T02:58:59.000Z"),
    };
    const lastUploadOutcome = {
      ...longestImuUploadTiming,
      batchIdentity: `${stats.buffers.bufferInstanceId}.latest`,
      stage: "http_status_rejected",
      statusCode: 409,
      conflictEvidence: "unknown",
      responseOriginValidated: true,
      acknowledgmentValidated: false,
      outboxState: "pending",
      occurredAt: "2026-10-23T03:00:00.000Z",
      taskIdentifier: 43,
      taskCreatedAtMs: Date.parse("2026-10-23T02:59:30.000Z"),
      fetchStartedAtMs: Date.parse("2026-10-23T02:59:49.000Z"),
      requestStartedAtMs: Date.parse("2026-10-23T02:59:50.000Z"),
    };
    const buffers = {
      ...stats.buffers,
      lastUploadOutcome,
      longestImuUploadTiming,
    };
    nativeModule.getDataPathStats.mockResolvedValue({ ...stats, buffers });

    const parsed = await getDataPathStats();
    expect(parsed.buffers.lastUploadOutcome?.conflictEvidence).toBe("unknown");
    expect(parsed).toEqual({ ...stats, buffers });
  });

  it("preserves the optional reservation write summary", async () => {
    const stats = makeDataPathStats();
    const summary = {
      measuredReservationCount: 12,
      walPagesWritten: 96,
      walPagesSpilled: 3,
      maxWalPagesWritten: 16,
      measurementFailureCount: 0,
    };
    nativeModule.getDataPathStats.mockResolvedValue({
      ...stats,
      buffers: { ...stats.buffers, reservationWriteSummary: summary },
    });

    await expect(getDataPathStats()).resolves.toMatchObject({
      buffers: { reservationWriteSummary: summary },
    });
  });

  it("preserves the optional queue write summary with or without a native build", async () => {
    const stats = makeDataPathStats();
    const legacySummary = {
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
    const withoutBuild = {
      ...legacySummary,
      appendTransactionCount: 52,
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
    };
    nativeModule.getDataPathStats.mockResolvedValue({
      ...stats,
      buffers: { ...stats.buffers, queueWriteSummary: { ...withoutBuild, nativeBuild: "42" } },
    });
    await expect(getDataPathStats()).resolves.toMatchObject({
      buffers: { queueWriteSummary: { ...withoutBuild, nativeBuild: "42" } },
    });

    nativeModule.getDataPathStats.mockResolvedValue({
      ...stats,
      buffers: { ...stats.buffers, queueWriteSummary: withoutBuild },
    });
    await expect(getDataPathStats()).resolves.toMatchObject({
      buffers: { queueWriteSummary: withoutBuild },
    });

    nativeModule.getDataPathStats.mockResolvedValue({
      ...stats,
      buffers: { ...stats.buffers, queueWriteSummary: legacySummary },
    });
    const parsed = await getDataPathStats();
    expect(parsed.buffers.queueWriteSummary).toMatchObject(legacySummary);
    expect(parsed.buffers.queueWriteSummary?.appendCheckpointEmptyReads).toBeUndefined();
    expect(parsed.buffers.queueWriteSummary?.reservationCheckpointInvalidReads).toBeUndefined();
    expect(parsed.buffers.queueWriteSummary?.appendCompressedInboxBytes).toBeUndefined();
    expect(parsed.buffers.queueWriteSummary?.appendSingleSmallChunkCount).toBeUndefined();

    const bodySummary = {
      ...legacySummary,
      appendCompressedInboxBytes: 54321,
      appendSingleSmallChunkCount: 2,
      appendSingleSmallChunkWalPagesWritten: 14,
      appendSingleSmallChunkCompressedBytes: 800,
      appendSingleLargeChunkCount: 1,
      appendSingleLargeChunkWalPagesWritten: 9,
      appendSingleLargeChunkCompressedBytes: 700,
      appendMultipleChunksCount: 3,
      appendMultipleChunksWalPagesWritten: 31,
      appendMultipleChunksCompressedBytes: 2400,
      newReservationBodyWriteCount: 2,
      newReservationBodyBytes: 900,
      existingReservationBodyWriteCount: 1,
      existingReservationBodyBytes: 400,
    };
    nativeModule.getDataPathStats.mockResolvedValue({
      ...stats,
      buffers: { ...stats.buffers, queueWriteSummary: bodySummary },
    });
    await expect(getDataPathStats()).resolves.toMatchObject({
      buffers: { queueWriteSummary: bodySummary },
    });
    const zeroBytesSummary = { ...bodySummary, appendCompressedInboxBytes: 0 };
    nativeModule.getDataPathStats.mockResolvedValue({
      ...stats,
      buffers: { ...stats.buffers, queueWriteSummary: zeroBytesSummary },
    });
    await expect(getDataPathStats()).resolves.toMatchObject({
      buffers: { queueWriteSummary: zeroBytesSummary },
    });
    nativeModule.getDataPathStats.mockResolvedValue({
      ...stats,
      buffers: {
        ...stats.buffers,
        queueWriteSummary: { ...bodySummary, appendCompressedInboxBytes: -1 },
      },
    });
    await expect(getDataPathStats()).rejects.toThrow();

    for (const invalidCount of [-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      nativeModule.getDataPathStats.mockResolvedValue({
        ...stats,
        buffers: {
          ...stats.buffers,
          queueWriteSummary: { ...bodySummary, appendMultipleChunksCount: invalidCount },
        },
      });
      await expect(getDataPathStats()).rejects.toThrow();
    }
  });

  it("accepts a native history reconnect summary with bounded metadata", async () => {
    const stats = makeDataPathStats();
    const reportInvalidHistorySummary = vi.fn();
    const historySummary = {
      windowStartedAt: "2026-12-01T00:00:00.000Z",
      windowEndedAt: "2026-12-01T00:02:00.000Z",
      durationMs: 120000,
      managedHistorySupported: true,
      managedHistoryEnabled: false,
      historyRequestAttempted: false,
      replayTerminalStatus: "unresolved",
      observationEndReason: "deadline",
      biometricReplayFrameCount: 0,
      historicalImuPacketCount: 0,
      historicalImuDecodedSampleCount: 0,
      historicalImuQueuedSampleCount: 0,
      historicalImuQueuedOldestTimestamp: null,
      historicalImuQueuedNewestTimestamp: null,
    };
    nativeModule.getDataPathStats.mockResolvedValue({
      ...stats,
      connectionDiagnostics: {
        ...stats.connectionDiagnostics,
        events: [{ ...stats.connectionDiagnostics.events[0], historySummary }],
      },
    });

    await expect(getDataPathStats(reportInvalidHistorySummary)).resolves.toMatchObject({
      connectionDiagnostics: { events: [{ historySummary }] },
    });
    expect(reportInvalidHistorySummary).not.toHaveBeenCalled();
  });

  it("accepts an observed-transfer summary closed by wire completion", async () => {
    const stats = makeDataPathStats();
    const historySummary = {
      windowStartedAt: "2026-12-01T00:00:00.000Z",
      windowEndedAt: "2026-12-01T00:00:05.000Z",
      durationMs: 5000,
      managedHistorySupported: true,
      managedHistoryEnabled: false,
      historyRequestAttempted: false,
      replayTerminalStatus: "completed",
      observationEndReason: "wireCompletion",
      biometricReplayFrameCount: 1,
      historicalImuPacketCount: 1,
      historicalImuDecodedSampleCount: 1,
      historicalImuQueuedSampleCount: 1,
      historicalImuQueuedOldestTimestamp: "2026-12-01T00:00:06.000Z",
      historicalImuQueuedNewestTimestamp: "2026-12-01T00:00:06.000Z",
      observationSource: "observedTransfer",
      historyStartMarkerCount: 1,
      historyEndMarkerCount: 0,
      historyCompleteMarkerCount: 1,
      biometricRecordedOldestTimestamp: "2026-12-01T00:00:05.000Z",
      biometricRecordedNewestTimestamp: "2026-12-01T00:00:05.000Z",
      historicalImuRecordedOldestTimestamp: "2026-12-01T00:00:06.000Z",
      historicalImuRecordedNewestTimestamp: "2026-12-01T00:00:06.000Z",
    };
    nativeModule.getDataPathStats.mockResolvedValue({
      ...stats,
      connectionDiagnostics: {
        ...stats.connectionDiagnostics,
        events: [{ ...stats.connectionDiagnostics.events[0], historySummary }],
      },
    });

    await expect(getDataPathStats()).resolves.toMatchObject({
      connectionDiagnostics: { events: [{ historySummary }] },
    });
  });

  it("accepts older native events without a history summary", async () => {
    const stats = makeDataPathStats();
    nativeModule.getDataPathStats.mockResolvedValue(stats);
    const parsed = await getDataPathStats();
    expect(parsed.connectionDiagnostics.events[0]?.historySummary).toBeUndefined();
  });

  it("rejects a malformed native history reconnect summary", async () => {
    const stats = makeDataPathStats();
    nativeModule.getDataPathStats.mockResolvedValue({
      ...stats,
      connectionDiagnostics: {
        ...stats.connectionDiagnostics,
        events: [
          {
            ...stats.connectionDiagnostics.events[0],
            historySummary: {
              windowStartedAt: "2026-12-01T00:00:00.000Z",
              windowEndedAt: "2026-12-01T00:02:00.000Z",
              durationMs: -1,
              managedHistorySupported: true,
              managedHistoryEnabled: false,
              historyRequestAttempted: false,
              replayTerminalStatus: "unresolved",
              observationEndReason: "deadline",
              biometricReplayFrameCount: 0,
              historicalImuPacketCount: 0,
              historicalImuDecodedSampleCount: 0,
              historicalImuQueuedSampleCount: 0,
              historicalImuQueuedOldestTimestamp: null,
              historicalImuQueuedNewestTimestamp: null,
            },
          },
        ],
      },
    });
    await expect(getDataPathStats()).rejects.toThrow(/historySummary/);
  });

  it("preserves diagnostics when reporting a malformed native history summary", async () => {
    const stats = makeDataPathStats();
    const reportInvalidHistorySummary = vi.fn();
    nativeModule.getDataPathStats.mockResolvedValue({
      ...stats,
      connectionDiagnostics: {
        ...stats.connectionDiagnostics,
        events: [{ ...stats.connectionDiagnostics.events[0], historySummary: { durationMs: -1 } }],
      },
    });

    await expect(getDataPathStats(reportInvalidHistorySummary)).resolves.toEqual(stats);
    expect(reportInvalidHistorySummary).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ message: expect.stringContaining("durationMs") }),
    );
  });

  it("accepts queue diagnostics from native builds without the optional HTTP counters", async () => {
    const stats = makeDataPathStats();
    const {
      http5xxResponseCount: _http5xxResponseCount,
      http408ResponseCount: _http408ResponseCount,
      http408RecoveredBatchCount: _http408RecoveredBatchCount,
      ...legacyBuffers
    } = stats.buffers;
    nativeModule.getDataPathStats.mockResolvedValue({ ...stats, buffers: legacyBuffers });

    await expect(getDataPathStats()).resolves.toEqual({ ...stats, buffers: legacyBuffers });
  });

  it.each([{ http408ResponseCount: -1 }, { http408RecoveredBatchCount: 0.5 }])(
    "rejects invalid HTTP 408 counters %j",
    async (invalidCounts) => {
      const stats = makeDataPathStats();
      nativeModule.getDataPathStats.mockResolvedValue({
        ...stats,
        buffers: { ...stats.buffers, ...invalidCounts },
      });

      await expect(getDataPathStats()).rejects.toThrow();
    },
  );

  it("accepts unavailable device and capture dates as null", async () => {
    const stats = {
      ...makeDataPathStats(),
      lastKnownDeviceId: null,
      lastDataNotificationAt: null,
      lastParsedRealtimeAt: null,
      lastValidHeartRateAt: null,
      buffers: {
        activeUploadCount: 0,
        blockedUploadStreams: [],
        lastUploadError: null,
        ...makeBufferCheckpoint(),
      },
    };
    nativeModule.getDataPathStats.mockResolvedValue(stats);

    await expect(getDataPathStats()).resolves.toEqual(stats);
  });

  it("preserves discovery metadata on a native NO_SERVICE event", async () => {
    const stats = makeDataPathStats();
    const event = {
      ...stats.connectionDiagnostics.events[0],
      event: "handshake_aborted",
      reason: "NO_SERVICE",
      serviceDiscoveryResult: "returned",
      discoveredServiceCount: 2,
      discoveredRequestedServiceUUIDs: ["180A"],
      lastFindSource: "scan",
    };
    nativeModule.getDataPathStats.mockResolvedValue({
      ...stats,
      connectionDiagnostics: { events: [event], overflowCount: 0 },
    });
    const diagnostics = (await getDataPathStats()).connectionDiagnostics;
    expect(diagnostics.events[0]).toMatchObject(event);
  });

  it("preserves optional scan metadata from the native journal", async () => {
    const stats = makeDataPathStats();
    const service = "61080001-8D6D-82B8-614A-1C8CB0F8DCC6";
    const event = {
      ...stats.connectionDiagnostics.events[0],
      event: "find_finished",
      reason: "scan",
      scanServiceUUIDs: [service],
      advertisedWhoopServiceUUIDs: [],
    };
    nativeModule.getDataPathStats.mockResolvedValue({
      ...stats,
      connectionDiagnostics: { events: [event], overflowCount: 0 },
    });
    const diagnostics = (await getDataPathStats()).connectionDiagnostics;
    expect(diagnostics.events[0]).toMatchObject(event);
  });

  it("preserves receiver identity and a metadata-only capture-kind summary", async () => {
    const stats = makeDataPathStats();
    const captureSummary = {
      liveImuPacketCount: 3,
      liveImuSampleCount: 30,
      liveImuSourceOldestAt: "2026-12-23T15:00:00.000Z",
      liveImuSourceNewestAt: "2026-12-23T15:01:00.000Z",
      liveImuReceiptOldestAt: "2026-12-23T15:00:01.000Z",
      liveImuReceiptNewestAt: "2026-12-23T15:01:01.000Z",
      historicalImuPacketCount: 1,
      historicalImuSampleCount: 10,
      historicalImuSourceOldestAt: "2026-12-23T14:00:00.000Z",
      historicalImuSourceNewestAt: "2026-12-23T14:01:00.000Z",
      historicalImuReceiptOldestAt: "2026-12-23T15:01:02.000Z",
      historicalImuReceiptNewestAt: "2026-12-23T15:01:03.000Z",
    };
    const event = {
      ...stats.connectionDiagnostics.events[0],
      event: "capture_kind_summary",
      receiver: "iphone",
      captureSummary,
    };
    nativeModule.getDataPathStats.mockResolvedValue({
      ...stats,
      liveImuPacketCount: 3,
      liveImuSampleCount: 30,
      historicalImuPacketCount: 1,
      historicalImuSampleCount: 10,
      connectionDiagnostics: { events: [event], overflowCount: 0 },
    });
    const parsed = await getDataPathStats();
    expect(parsed.connectionDiagnostics.events[0]).toMatchObject(event);
    expect(parsed.liveImuPacketCount).toBe(3);
    expect(parsed.historicalImuSampleCount).toBe(10);
  });

  it("preserves receiver identity and omits missing capture-kind bounds", async () => {
    const stats = makeDataPathStats();
    const event = {
      ...stats.connectionDiagnostics.events[0],
      event: "capture_kind_summary",
      receiver: "iphone",
      captureSummary: {
        liveImuPacketCount: 2,
        liveImuSampleCount: 20,
        historicalImuPacketCount: 0,
        historicalImuSampleCount: 0,
        liveImuReceiptNewestAt: "2026-12-23T15:01:01.000Z",
      },
    };
    nativeModule.getDataPathStats.mockResolvedValue({
      ...stats,
      receiver: "iphone",
      liveImuPacketCount: 2,
      liveImuSampleCount: 20,
      historicalImuPacketCount: 0,
      historicalImuSampleCount: 0,
      liveImuReceiptNewestAt: "2026-12-23T15:01:01.000Z",
      connectionDiagnostics: { events: [event], overflowCount: 0 },
    });
    const parsed = await getDataPathStats();
    expect(parsed.receiver).toBe("iphone");
    expect(parsed.liveImuPacketCount).toBe(2);
    expect(parsed.liveImuReceiptNewestAt).toBe("2026-12-23T15:01:01.000Z");
    expect(parsed.historicalImuSourceOldestAt).toBeUndefined();
    expect(parsed.connectionDiagnostics.events[0]?.captureSummary).toEqual(event.captureSummary);
    expect(parsed.connectionDiagnostics.events[0]?.captureSummary).not.toHaveProperty(
      "historicalImuReceiptNewestAt",
    );
  });

  it.each([
    { field: "connectionDiagnostics", value: undefined },
    { field: "overflowCount", value: { events: [], overflowCount: -1 } },
    {
      field: "events",
      value: {
        events: Array(65).fill(makeDataPathStats().connectionDiagnostics.events[0]),
        overflowCount: 0,
      },
    },
    ...[
      ["eventId", "bad-id"],
      ["occurredAt", "yesterday"],
      ["nativeSessionId", "bad-id"],
      ["processId", 0.5],
      ["reconnectIntent", "true"],
      ["errorCode", "7"],
    ].map(([field, invalid]) => ({
      field,
      value: {
        overflowCount: 0,
        events: [
          {
            ...makeDataPathStats().connectionDiagnostics.events[0],
            [field]: invalid,
          },
        ],
      },
    })),
  ])("rejects malformed native connection journal $field", async ({ field, value }) => {
    nativeModule.getDataPathStats.mockResolvedValue({
      ...makeDataPathStats(),
      connectionDiagnostics: value,
    });
    await expect(getDataPathStats()).rejects.toThrow(String(field));
  });

  it.each([
    { field: "dataNotificationCount", invalid: { dataNotificationCount: "100" } },
    { field: "isNotifying", invalid: { isNotifying: "true" } },
    { field: "lastDataNotificationAt", invalid: { lastDataNotificationAt: "yesterday" } },
    { field: "totalSamplesExtracted", invalid: { totalSamplesExtracted: -1 } },
  ])("rejects malformed native capture field $field", async ({ field, invalid }) => {
    nativeModule.getDataPathStats.mockResolvedValue({ ...makeDataPathStats(), ...invalid });

    await expect(getDataPathStats()).rejects.toThrow(field);
  });

  it.each([
    { field: "bufferInstanceId", invalid: { bufferInstanceId: "not-a-uuid" } },
    { field: "checkpointAt", invalid: { checkpointAt: "yesterday" } },
    {
      field: "count",
      invalid: { imu: { ...makeBufferStreamDiagnostics(), count: -1 } },
    },
    {
      field: "confirmedCount",
      invalid: { realtime: { ...makeBufferStreamDiagnostics(), confirmedCount: 0.5 } },
    },
  ])("rejects malformed current buffer checkpoint field $field", async ({ field, invalid }) => {
    const stats = makeDataPathStats();
    nativeModule.getDataPathStats.mockResolvedValue({
      ...stats,
      buffers: {
        activeUploadCount: 0,
        blockedUploadStreams: [],
        lastUploadError: null,
        ...stats.buffers,
        ...invalid,
      },
    });

    await expect(getDataPathStats()).rejects.toThrow(field);
  });

  it("rejects malformed native summaries", async () => {
    nativeModule.getDeviceSummary.mockResolvedValue({ connectionState: "ready" });

    await expect(getDeviceSummary()).rejects.toThrow(/id/);
  });

  it("rejects malformed native device-state events", () => {
    const listener = vi.fn();
    nativeModule.addListener.mockReturnValue({ remove: vi.fn() });

    addDeviceStateListener(listener);
    const onDeviceState = nativeModule.addListener.mock.calls[0][1];
    if (typeof onDeviceState !== "function") {
      throw new Error("Expected native device-state listener");
    }

    expect(() => onDeviceState({ connectionState: "ready" })).toThrow(/id/);
  });
});

const legacyDeviceSummary = {
  id: "whoop-native",
  name: "WHOOP MG",
  connectionState: "ready",
  imuBufferedSamples: 12,
  realtimeBufferedSamples: 4,
};

function subscribeToDeviceStateEvents() {
  const listener = vi.fn();
  nativeModule.addListener.mockReturnValue({ remove: vi.fn() });
  addDeviceStateListener(listener);
  const emit = nativeModule.addListener.mock.calls[0]?.[1];
  if (typeof emit !== "function") {
    throw new Error("Expected native device-state listener");
  }
  expect(nativeModule.addListener).toHaveBeenCalledWith("onDeviceStateChanged", emit);
  return { listener, emit };
}

describe("native unsupported-device summary", () => {
  it("omits unsupportedDevice on older native payloads so fixtures stay unchanged", async () => {
    nativeModule.getDeviceSummary.mockResolvedValue(legacyDeviceSummary);
    await expect(getDeviceSummary()).resolves.toEqual({
      ...legacyDeviceSummary,
      battery: { percentage: null, isCharging: null },
    });
  });

  it("preserves an explicit unsupportedDevice flag from native", async () => {
    const raw = { ...legacyDeviceSummary, unsupportedDevice: true };
    nativeModule.getDeviceSummary.mockResolvedValue(raw);
    await expect(getDeviceSummary()).resolves.toEqual({
      ...legacyDeviceSummary,
      battery: { percentage: null, isCharging: null },
      unsupportedDevice: true,
    });
  });
});

describe("native full-resolution motion history recording", () => {
  const fullSummary = {
    ...legacyDeviceSummary,
    fullHistoryRecordingEnabled: true,
    fullHistoryRecordingStatus: "failed" as const,
    fullHistoryRecordingError: "Strap did not confirm motion history recording",
  };

  it("preserves preference, confirmation status, and error in the snapshot and state event", async () => {
    nativeModule.getDeviceSummary.mockResolvedValue(fullSummary);
    const { listener, emit } = subscribeToDeviceStateEvents();
    const expected = {
      ...fullSummary,
      battery: { percentage: null, isCharging: null },
    };

    await expect(getDeviceSummary()).resolves.toEqual(expected);
    emit(fullSummary);
    expect(listener).toHaveBeenCalledWith(expected);
  });

  it("preserves a queued confirmation status", async () => {
    const queued = { ...fullSummary, fullHistoryRecordingStatus: "queued" as const };
    nativeModule.getDeviceSummary.mockResolvedValue(queued);

    await expect(getDeviceSummary()).resolves.toEqual({
      ...queued,
      battery: { percentage: null, isCharging: null },
    });
  });

  it("omits the fields on older native payloads", async () => {
    nativeModule.getDeviceSummary.mockResolvedValue(legacyDeviceSummary);

    const summary = await getDeviceSummary();
    expect(summary.fullHistoryRecordingEnabled).toBeUndefined();
    expect(summary.fullHistoryRecordingStatus).toBeUndefined();
    expect(summary.fullHistoryRecordingError).toBeUndefined();
  });

  it("rejects an unknown native confirmation status", async () => {
    nativeModule.getDeviceSummary.mockResolvedValue({
      ...legacyDeviceSummary,
      fullHistoryRecordingStatus: "pending",
    });

    await expect(getDeviceSummary()).rejects.toThrow(/fullHistoryRecordingStatus/);
  });

  it("saves the preference through the native setter", async () => {
    await setFullHistoryRecordingEnabled("whoop-native", true);

    expect(nativeModule.setFullHistoryRecordingEnabled).toHaveBeenCalledWith("whoop-native", true);
  });
});

describe("native battery readings", () => {
  it.each([
    {
      label: "an older native summary",
      nativeBattery: undefined,
      percentage: null,
      isCharging: null,
    },
    {
      label: "a fractional reading",
      nativeBattery: { percentage: 49.9, isCharging: false },
      percentage: 49.9,
      isCharging: false,
    },
    {
      label: "a measured zero",
      nativeBattery: { percentage: 0, isCharging: false },
      percentage: 0,
      isCharging: false,
    },
    {
      label: "explicit unknown readings",
      nativeBattery: { percentage: null, isCharging: null },
      percentage: null,
      isCharging: null,
    },
  ])(
    "decodes $label in the snapshot and state event",
    async ({ nativeBattery, percentage, isCharging }) => {
      const raw = nativeBattery
        ? { ...legacyDeviceSummary, battery: nativeBattery }
        : legacyDeviceSummary;
      const expected = { ...legacyDeviceSummary, battery: { percentage, isCharging } };
      nativeModule.getDeviceSummary.mockResolvedValue(raw);
      const { listener, emit } = subscribeToDeviceStateEvents();

      await expect(getDeviceSummary()).resolves.toEqual(expected);
      emit(raw);
      expect(listener).toHaveBeenCalledWith(expected);
    },
  );

  it.each([
    { label: "negative percentage", percentage: -0.1, isCharging: false },
    { label: "percentage above 100", percentage: 100.1, isCharging: true },
    { label: "text percentage", percentage: "57", isCharging: true },
    { label: "numeric charging state", percentage: 57, isCharging: 0 },
  ])("rejects $label in the snapshot and state event", async ({ percentage, isCharging }) => {
    const raw = { ...legacyDeviceSummary, battery: { percentage, isCharging } };
    nativeModule.getDeviceSummary.mockResolvedValue(raw);
    const { listener, emit } = subscribeToDeviceStateEvents();

    await expect(getDeviceSummary()).rejects.toThrow(/battery/);
    expect(() => emit(raw)).toThrow(/battery/);
    expect(listener).not.toHaveBeenCalled();
  });
});

describe("native upload ownership", () => {
  it("awaits configuring, flushing, and disabling native uploads", async () => {
    const bridge = await import("./index");
    const context = {
      userId: "user",
      token: "secret",
      serverURL: "https://example.com",
      headers: { "x-app-version": "1" },
    };
    await bridge.configureUpload(context);
    await bridge.flushUploads();
    await bridge.disableUploads();
    expect(nativeModule.configureUpload).toHaveBeenCalledWith(context);
    expect(nativeModule.flushUploads).toHaveBeenCalledOnce();
    expect(nativeModule.disableUploads).toHaveBeenCalledOnce();
  });
  it("rejects with the native disable failure", async () => {
    const bridge = await import("./index");
    nativeModule.disableUploads.mockImplementationOnce(() => {
      throw new Error("queue unavailable");
    });
    await expect(bridge.disableUploads()).rejects.toThrow("queue unavailable");
  });
});
