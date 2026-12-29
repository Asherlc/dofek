import { readFileSync } from "node:fs";
import { crc32 } from "node:zlib";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { makeTransactionalTestDatabase } from "./test-helpers.ts";

vi.mock("../../../../src/db/provider-data-deletion.ts", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("../../../../src/db/provider-data-deletion.ts")>();
  const { resolveProviderDataGenerationsForTest } = await import("./test-helpers.ts");
  return { ...actual, getProviderDataGenerations: resolveProviderDataGenerationsForTest };
});

// Mock logger
vi.mock("../logger.ts", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));
vi.mock("dofek/lib/error-reporting", () => ({ captureException: vi.fn() }));

// Mock trpc with a real tRPC setup
vi.mock("../trpc.ts", async () => {
  const { initTRPC } = await import("@trpc/server");
  const trpc = initTRPC
    .context<{ db: unknown; metricStreamPublisher?: unknown; userId: string; timezone: string }>()
    .create();
  return {
    router: trpc.router,
    protectedProcedure: trpc.procedure,
    adminProcedure: trpc.procedure,
    cachedProtectedQuery: () => trpc.procedure,
    CacheTTL: { SHORT: 120_000, MEDIUM: 600_000, LONG: 3_600_000 },
  };
});

import { captureException } from "dofek/lib/error-reporting";
import { logger } from "../logger.ts";
import { whoopBleSyncRouter } from "./whoop-ble-sync.ts";

function makeMockDb() {
  return makeTransactionalTestDatabase({
    execute: vi.fn(async () => []),
  });
}

function makeMetricStreamPublisher() {
  return {
    publishRows: vi.fn(async (rows: readonly unknown[]) =>
      rows.map((_, index) => ({ id: `event-${index}` })),
    ),
  };
}

function getPublishedRows(publisher: ReturnType<typeof makeMetricStreamPublisher>): unknown[] {
  return publisher.publishRows.mock.calls.flatMap((call) => [...call[0]]);
}

function makeCtx(database = makeMockDb(), metricStreamPublisher = makeMetricStreamPublisher()) {
  return {
    db: database,
    metricStreamPublisher,
    userId: "test-user-id",
    timezone: "America/New_York",
  };
}

describe("whoopBleSyncRouter", () => {
  let mockDb: ReturnType<typeof makeMockDb>;
  let metricStreamPublisher: ReturnType<typeof makeMetricStreamPublisher>;
  let ctx: ReturnType<typeof makeCtx>;

  beforeEach(() => {
    mockDb = makeMockDb();
    metricStreamPublisher = makeMetricStreamPublisher();
    ctx = makeCtx(mockDb, metricStreamPublisher);
  });

  describe("pushSensorRecords", () => {
    const capturedFrames = readFileSync(
      new URL(
        "../../../mobile/modules/whoop-ble/Tests/fixtures/imu-activation-capture.tsv",
        import.meta.url,
      ),
      "utf8",
    )
      .split("\n")
      .map((line) => line.split("\t").at(-1) ?? "");
    const frameHex =
      capturedFrames.find((hex) => hex.length === 248 && hex.slice(16, 20) === "2f12") ?? "";
    const sample = {
      captureId: "1087b7ac-fc32-4c29-8b31-72e366dc974d",
      timestamp: "2026-10-30T12:00:00.000Z",
      frameHex,
      deviceInfo: { firmware: "50.42.1.0", model: "WHOOP MG" },
    };

    it("retains original frame bytes and receipt time with stable retry identity", async () => {
      const trpcCaller = whoopBleSyncRouter.createCaller(ctx);
      expect(
        await trpcCaller.pushSensorRecords({ deviceId: "strap-a", samples: [sample] }),
      ).toEqual({ inserted: 1 });
      await trpcCaller.pushSensorRecords({ deviceId: "strap-a", samples: [sample] });
      const rows = getPublishedRows(metricStreamPublisher);
      expect(rows).toEqual([
        expect.objectContaining({
          channel: "sensor_record",
          recordedAt: sample.timestamp,
          externalId: `whoop_ble:strap-a:sensor_record:${sample.captureId}`,
          metadata: sample,
        }),
        expect.objectContaining({
          channel: "sensor_record",
          recordedAt: sample.timestamp,
          externalId: `whoop_ble:strap-a:sensor_record:${sample.captureId}`,
          metadata: sample,
        }),
      ]);
    });

    it("publishes captured R21 and stream IMU bytes with receipt time on the archive channel", async () => {
      const start = capturedFrames.findIndex(
        (hex) => hex.startsWith("aa01d404") && hex.slice(16, 20) === "2b15",
      );
      expect(start).toBeGreaterThanOrEqual(0);
      const r21 = capturedFrames.slice(start, start + 6).join("");
      expect(r21).toHaveLength(1_244 * 2);
      const historicalR21 = Buffer.from(r21, "hex");
      historicalR21[8] = 0x2f;
      historicalR21.writeUInt32LE(crc32(historicalR21.subarray(8, -4)), historicalR21.length - 4);
      // Complete CRC-valid type-only envelopes exercise retention when no samples can be decoded.
      const streamImu = [0x33, 0x34].map((packetType) => {
        const bytes = Buffer.from("aa0105000001e4dd0000000000", "hex");
        bytes[8] = packetType;
        bytes.writeUInt32LE(crc32(bytes.subarray(8, -4)), 9);
        return bytes.toString("hex");
      });
      const imuRecords = [r21, historicalR21.toString("hex"), ...streamImu].map(
        (frameHex, index) => ({
          ...sample,
          captureId: `1087b7ac-fc32-4c29-8b31-72e366dc974${index}`,
          frameHex,
        }),
      );
      const caller = whoopBleSyncRouter.createCaller(ctx);
      const input = { deviceId: "strap-a", samples: [...imuRecords, sample] };
      await expect(caller.pushSensorRecords(input)).resolves.toEqual({ inserted: 5 });
      await expect(caller.pushSensorRecords(input)).resolves.toEqual({ inserted: 5 });
      const expectedRows = [
        ...imuRecords.map((metadata) =>
          expect.objectContaining({
            userId: ctx.userId,
            providerId: "whoop_ble",
            channel: "imu_packet",
            recordedAt: metadata.timestamp,
            externalId: `whoop_ble:strap-a:imu_packet:${metadata.captureId}`,
            metadata,
          }),
        ),
        expect.objectContaining({ channel: "sensor_record", metadata: sample }),
      ];
      expect(getPublishedRows(metricStreamPublisher)).toEqual([...expectedRows, ...expectedRows]);

      const damaged = Buffer.from(streamImu[1], "hex");
      damaged[9] ^= 1;
      metricStreamPublisher.publishRows.mockClear();
      await expect(
        caller.pushSensorRecords({
          deviceId: "strap-a",
          samples: [sample, { ...imuRecords[2], frameHex: damaged.toString("hex") }],
        }),
      ).rejects.toThrow(/CRC/);
      expect(getPublishedRows(metricStreamPublisher)).toEqual([]);
    });

    it("correlates uploads by durable batch and buffer identities", async () => {
      const telemetry = {
        batchId: "2f68d814-1f9a-4d98-83a0-1a22aef2a166",
        bufferInstanceId: "c30c3b57-3f52-4e2a-9a9e-c2f4b2a3d0e5",
      };

      await whoopBleSyncRouter.createCaller(ctx).pushSensorRecords({
        deviceId: "strap-a",
        samples: [sample],
        telemetry,
      });

      expect(logger.info).toHaveBeenCalledWith(
        "[sensor-upload] upload_received",
        expect.objectContaining({
          stream: "sensorRecords",
          ...telemetry,
          inputSampleCount: 1,
          acceptedSampleCount: 1,
        }),
      );
    });

    it.each([0, 299_999, 300_000])(
      "accepts receipt clocks within the tolerance: %i ms",
      async (offset) => {
        const now = Date.parse(sample.timestamp);
        const clock = vi.spyOn(Date, "now").mockReturnValue(now);
        try {
          const result = await whoopBleSyncRouter.createCaller(ctx).pushSensorRecords({
            deviceId: "strap-a",
            samples: [{ ...sample, timestamp: new Date(now + offset).toISOString() }],
          });
          expect(result).toEqual({ inserted: 1 });
          expect(logger.info).toHaveBeenCalledWith(
            "[sensor-upload] upload_published",
            expect.objectContaining({
              stream: "sensorRecords",
              publishedRowCount: 1,
              boundary: "redpanda",
            }),
          );
        } finally {
          clock.mockRestore();
        }
      },
    );

    it("rejects the entire batch when one receipt clock exceeds five minutes by one millisecond", async () => {
      const now = Date.parse(sample.timestamp);
      const clock = vi.spyOn(Date, "now").mockReturnValue(now);
      try {
        await expect(
          whoopBleSyncRouter.createCaller(ctx).pushSensorRecords({
            deviceId: "strap-a",
            samples: [sample, { ...sample, timestamp: new Date(now + 300_001).toISOString() }],
          }),
        ).rejects.toMatchObject({
          code: "BAD_REQUEST",
          message: "WHOOP packet reception time is in the future; check your phone's clock",
        });
        expect(getPublishedRows(metricStreamPublisher)).toEqual([]);
      } finally {
        clock.mockRestore();
      }
    });

    it("accepts a batch at the exact byte limit and rejects one extra byte", async () => {
      // Constructed envelopes test transport bounds, not sensor interpretation.
      function opaqueFrame(length: number) {
        const frame = Buffer.alloc(length);
        frame[0] = 0xaa;
        frame[1] = 1;
        frame.writeUInt16LE(length - 8, 2);
        frame[5] = 1;
        let checksum = 0xffff;
        for (const byte of frame.subarray(0, 6)) {
          checksum ^= byte;
          for (let bit = 0; bit < 8; bit++)
            checksum = (checksum & 1) !== 0 ? (checksum >>> 1) ^ 0xa001 : checksum >>> 1;
        }
        frame.writeUInt16LE(checksum, 6);
        frame[8] = 43;
        frame[9] = 22;
        frame.writeUInt32LE(crc32(frame.subarray(8, -4)), length - 4);
        return frame.toString("hex");
      }
      const input = {
        deviceId: "strap-a",
        samples: [
          { ...sample, frameHex: "" },
          { ...sample, frameHex: "" },
        ],
      };
      if ((262_144 - Buffer.byteLength(JSON.stringify(input))) % 2 !== 0) input.deviceId += "a";
      const totalFrameBytes = (262_144 - Buffer.byteLength(JSON.stringify(input))) / 2;
      input.samples[0].frameHex = opaqueFrame(65_543);
      input.samples[1].frameHex = opaqueFrame(totalFrameBytes - 65_543);
      expect(Buffer.byteLength(JSON.stringify(input))).toBe(262_144);
      const caller = whoopBleSyncRouter.createCaller(ctx);
      await expect(caller.pushSensorRecords(input)).resolves.toEqual({ inserted: 2 });
      await expect(
        caller.pushSensorRecords({ ...input, deviceId: `${input.deviceId}a` }),
      ).rejects.toThrow(/262144 bytes/);
      expect(metricStreamPublisher.publishRows).toHaveBeenCalledOnce();
    });

    it("rejects damaged frames before acknowledging them", async () => {
      const bytes = Buffer.from(frameHex, "hex");
      bytes[73] ^= 1;
      await expect(
        whoopBleSyncRouter.createCaller(ctx).pushSensorRecords({
          deviceId: "strap-a",
          samples: [{ ...sample, frameHex: bytes.toString("hex") }],
        }),
      ).rejects.toThrow(/CRC/);
      expect(getPublishedRows(metricStreamPublisher)).toEqual([]);
    });

    it("returns a receipt echoing complete telemetry only after broker publication", async () => {
      let acknowledge!: () => void;
      const acknowledgment = new Promise<void>((resolve) => {
        acknowledge = resolve;
      });
      metricStreamPublisher.publishRows.mockImplementation(async (rows) => {
        await acknowledgment;
        return rows.map((_, index) => ({ id: `event-${index}` }));
      });
      const telemetry = {
        batchId: "2f68d814-1f9a-4d98-83a0-1a22aef2a166",
        bufferInstanceId: "c30c3b57-3f52-4e2a-9a9e-c2f4b2a3d0e5",
      };
      let settled = false;
      const upload = whoopBleSyncRouter
        .createCaller(ctx)
        .pushSensorRecords({ deviceId: "strap-a", samples: [sample], telemetry })
        .then((result) => {
          settled = true;
          return result;
        });
      await vi.waitFor(() => expect(metricStreamPublisher.publishRows).toHaveBeenCalled());
      expect(settled).toBe(false);
      acknowledge();
      await expect(upload).resolves.toEqual({ inserted: 1, receipt: telemetry });
    });

    it("omits the receipt for an empty sensorRecords request", async () => {
      const result = await whoopBleSyncRouter.createCaller(ctx).pushSensorRecords({
        deviceId: "strap-a",
        samples: [],
        telemetry: {
          batchId: "2f68d814-1f9a-4d98-83a0-1a22aef2a166",
          bufferInstanceId: "c30c3b57-3f52-4e2a-9a9e-c2f4b2a3d0e5",
        },
      });
      expect(result).toEqual({ inserted: 0 });
      expect(result).not.toHaveProperty("receipt");
    });

    it("omits the receipt when publication reports fewer events than submitted samples", async () => {
      metricStreamPublisher.publishRows.mockImplementation(async () => [{ id: "event-0" }]);
      const result = await whoopBleSyncRouter.createCaller(ctx).pushSensorRecords({
        deviceId: "strap-a",
        samples: [sample, { ...sample, captureId: "1087b7ac-fc32-4c29-8b31-72e366dc974e" }],
        telemetry: {
          batchId: "2f68d814-1f9a-4d98-83a0-1a22aef2a166",
          bufferInstanceId: "c30c3b57-3f52-4e2a-9a9e-c2f4b2a3d0e5",
        },
      });
      expect(result).toEqual({ inserted: 1 });
      expect(result).not.toHaveProperty("receipt");
    });

    it("preserves the legacy response shape without complete telemetry", async () => {
      const caller = whoopBleSyncRouter.createCaller(ctx);
      const batchOnly = await caller.pushSensorRecords({
        deviceId: "strap-a",
        samples: [sample],
        telemetry: { batchId: "2f68d814-1f9a-4d98-83a0-1a22aef2a166" },
      });
      expect(batchOnly).toEqual({ inserted: 1 });
      expect(batchOnly).not.toHaveProperty("receipt");

      const noTelemetry = await caller.pushSensorRecords({
        deviceId: "strap-a",
        samples: [sample],
      });
      expect(noTelemetry).toEqual({ inserted: 1 });
      expect(noTelemetry).not.toHaveProperty("receipt");
    });

    it("propagates publication failure so the native queue retains its reservation", async () => {
      metricStreamPublisher.publishRows.mockRejectedValue(new Error("Broker unavailable"));
      await expect(
        whoopBleSyncRouter.createCaller(ctx).pushSensorRecords({
          deviceId: "strap-a",
          samples: [sample],
          telemetry: {
            batchId: "2f68d814-1f9a-4d98-83a0-1a22aef2a166",
            bufferInstanceId: "c30c3b57-3f52-4e2a-9a9e-c2f4b2a3d0e5",
          },
        }),
      ).rejects.toThrow("Broker unavailable");
      expect(captureException).toHaveBeenCalled();
    });

    it("rejects batches over the record count bound", async () => {
      await expect(
        whoopBleSyncRouter.createCaller(ctx).pushSensorRecords({
          deviceId: "strap-a",
          samples: Array.from({ length: 17 }, () => sample),
        }),
      ).rejects.toThrow();
    });

    it("rejects a byte-oversized batch of otherwise valid opaque frames", async () => {
      // Constructed maximum-size envelope; no sensor meanings are assigned.
      const frame = Buffer.alloc(65_543);
      Buffer.from("aa01ffff0001e435", "hex").copy(frame);
      frame[8] = 43;
      frame[9] = 22;
      frame.writeUInt32LE(crc32(frame.subarray(8, -4)), frame.length - 4);
      await expect(
        whoopBleSyncRouter.createCaller(ctx).pushSensorRecords({
          deviceId: "strap-a",
          samples: Array.from({ length: 3 }, () => ({
            ...sample,
            frameHex: frame.toString("hex"),
          })),
        }),
      ).rejects.toThrow(/262144 bytes/);
      expect(getPublishedRows(metricStreamPublisher)).toEqual([]);
    });
  });

  describe("pushRealtimeData", () => {
    const caller = whoopBleSyncRouter.createCaller;

    it("correlates receipt and publication after broker acknowledgment without logging sensor values", async () => {
      let acknowledge!: () => void;
      const acknowledgment = new Promise<void>((resolve) => {
        acknowledge = resolve;
      });
      metricStreamPublisher.publishRows.mockImplementation(async (rows) => {
        await acknowledgment;
        return rows.map((_, index) => ({ id: `event-${index}` }));
      });
      const telemetry = {
        batchId: "268dc563-bc67-4d37-8ff1-0067a7f7ce85",
        bufferInstanceId: "9a5b18b9-6037-47b7-ac55-fc2484191178",
      };
      const upload = caller({
        ...ctx,
        appVersion: "1.12.0",
        assetsVersion: "ota-1",
      }).pushRealtimeData({
        deviceId: "WHOOP Strap",
        telemetry,
        samples: [
          {
            timestamp: "2026-03-30T12:00:00.000Z",
            heartRateBpm: 72,
            rrIntervalMs: 812,
            quaternionW: 0,
            quaternionX: 0,
            quaternionY: 0,
            quaternionZ: 0,
          },
        ],
      });
      await vi.waitFor(() => expect(metricStreamPublisher.publishRows).toHaveBeenCalledOnce());
      const attributes = {
        ...telemetry,
        userId: "test-user-id",
        deviceId: "WHOOP Strap",
        appVersion: "1.12.0",
        assetsVersion: "ota-1",
        inputSampleCount: 1,
        acceptedSampleCount: 1,
        filteredSampleCount: 0,
      };
      expect(logger.info).toHaveBeenCalledWith(
        "[sensor-upload] upload_received",
        expect.objectContaining(attributes),
      );
      expect(logger.info).not.toHaveBeenCalledWith(
        "[sensor-upload] upload_published",
        expect.objectContaining(telemetry),
      );
      acknowledge();
      await expect(upload).resolves.toEqual({ inserted: 2 });
      expect(logger.info).toHaveBeenCalledWith(
        "[sensor-upload] upload_published",
        expect.objectContaining({
          ...attributes,
          publishedRowCount: 2,
          boundary: "redpanda",
        }),
      );
    });

    it("correlates a rejected publish and reports the original exception", async () => {
      const publishError = new Error("broker unavailable");
      metricStreamPublisher.publishRows.mockRejectedValueOnce(publishError);
      const telemetry = { batchId: "7f25e8cf-c346-42b1-9c2a-9c37af2f45e6" };
      await expect(
        caller(ctx).pushRealtimeData({
          deviceId: "WHOOP Strap",
          telemetry,
          samples: [
            {
              timestamp: "2026-03-30T12:00:00Z",
              heartRateBpm: 72,
              quaternionW: 0,
              quaternionX: 0,
              quaternionY: 0,
              quaternionZ: 0,
            },
          ],
        }),
      ).rejects.toMatchObject({ cause: publishError });
      expect(logger.error).toHaveBeenCalledWith(
        "[sensor-upload] upload_failed",
        expect.objectContaining(telemetry),
      );
      expect(captureException).toHaveBeenCalledWith(
        publishError,
        expect.objectContaining({ extra: expect.objectContaining(telemetry) }),
      );
    });

    it("returns zero inserted for empty samples array", async () => {
      const trpcCaller = caller(ctx);
      const telemetry = { batchId: "336eb233-4bca-4b70-bb91-22a55f131917" };
      const result = await trpcCaller.pushRealtimeData({
        deviceId: "WHOOP Strap",
        samples: [],
        telemetry,
      });

      expect(result).toEqual({ inserted: 0 });
      expect(logger.info).toHaveBeenCalledWith(
        "[sensor-upload] upload_published",
        expect.objectContaining({
          ...telemetry,
          boundary: "no_metric_rows",
          inputSampleCount: 0,
          acceptedSampleCount: 0,
          filteredSampleCount: 0,
          publishedRowCount: 0,
        }),
      );
    });

    it("ensures the whoop_ble provider exists before inserting", async () => {
      const trpcCaller = caller(ctx);
      await trpcCaller.pushRealtimeData({
        deviceId: "WHOOP Strap",
        samples: [
          {
            timestamp: "2026-03-30T12:00:00.000Z",
            rrIntervalMs: 812,
            quaternionW: 0.02,
            quaternionX: 0.68,
            quaternionY: -0.71,
            quaternionZ: 0.2,
          },
        ],
      });

      expect(mockDb.execute).toHaveBeenCalledTimes(3);
      expect(metricStreamPublisher.publishRows).toHaveBeenCalledTimes(1);
      expect(mockDb.execute.mock.invocationCallOrder[0]).toBeLessThan(
        metricStreamPublisher.publishRows.mock.invocationCallOrder[0] ?? 0,
      );
    });

    it("publishes realtime data through Redpanda without inserting metric stream rows into Postgres", async () => {
      const trpcCaller = caller(ctx);

      const result = await trpcCaller.pushRealtimeData({
        deviceId: "WHOOP Strap",
        samples: [
          {
            timestamp: "2026-03-30T12:00:00.000Z",
            rrIntervalMs: 812,
            quaternionW: 0.02,
            quaternionX: 0.68,
            quaternionY: -0.71,
            quaternionZ: 0.2,
          },
        ],
      });

      expect(result).toEqual({ inserted: 2 });
      expect(mockDb.execute).toHaveBeenCalledTimes(3);
      expect(JSON.stringify(mockDb.execute.mock.calls)).not.toContain("fitness.metric_stream");
      expect(metricStreamPublisher.publishRows).toHaveBeenCalledWith(
        [
          expect.objectContaining({
            providerId: "whoop_ble",
            channel: "rr_interval_ms",
            scalar: 812,
          }),
          expect.objectContaining({
            providerId: "whoop_ble",
            channel: "orientation",
            vector: [0.02, 0.68, -0.71, 0.2],
          }),
        ],
        { operationRevision: "1000000000000000" },
      );
    });

    it("stores intervals when reported heart rate is not supplied", async () => {
      const trpcCaller = caller(ctx);
      await trpcCaller.pushRealtimeData({
        deviceId: "WHOOP Strap",
        samples: [
          {
            timestamp: "2026-03-30T12:00:00Z",
            rrIntervalMs: 812,
            quaternionW: 0,
            quaternionX: 0,
            quaternionY: 0,
            quaternionZ: 0,
          },
        ],
      });

      expect(mockDb.execute).toHaveBeenCalledTimes(3);
      expect(getPublishedRows(metricStreamPublisher)).toEqual([
        expect.objectContaining({
          channel: "rr_interval_ms",
          scalar: 812,
        }),
      ]);
      expect(JSON.stringify(getPublishedRows(metricStreamPublisher))).not.toContain("heart_rate");
    });

    it("writes deterministic external IDs and treats duplicate realtime samples as no-ops", async () => {
      const trpcCaller = caller(ctx);
      await trpcCaller.pushRealtimeData({
        deviceId: "WHOOP Strap",
        samples: [
          {
            timestamp: "2026-03-30T12:00:00.000Z",
            heartRateBpm: 72,
            rrIntervalMs: 812,
            quaternionW: 0,
            quaternionX: 0.5,
            quaternionY: 0,
            quaternionZ: 0,
          },
        ],
      });

      const publishedRows = getPublishedRows(metricStreamPublisher);

      expect(publishedRows).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            externalId: "whoop_ble:WHOOP Strap:heart_rate:2026-03-30T12:00:00.000Z",
          }),
          expect.objectContaining({
            externalId: "whoop_ble:WHOOP Strap:rr_interval_ms:2026-03-30T12:00:00.000Z",
          }),
          expect.objectContaining({
            externalId: "whoop_ble:WHOOP Strap:orientation:2026-03-30T12:00:00.000Z",
          }),
        ]),
      );
    });

    it("retains reported heart rate alongside raw beat intervals", async () => {
      const trpcCaller = caller(ctx);
      const sample = {
        timestamp: "2026-03-30T12:00:00.000Z",
        heartRateBpm: 72,
        rrIntervalMs: 812,
        quaternionW: 0,
        quaternionX: 0,
        quaternionY: 0,
        quaternionZ: 0,
      };

      await trpcCaller.pushRealtimeData({
        deviceId: "WHOOP Strap",
        samples: [sample],
      });

      const publishedRows = getPublishedRows(metricStreamPublisher);
      expect(publishedRows).toEqual([
        expect.objectContaining({
          channel: "heart_rate",
          scalar: 72,
          sourceType: "ble",
          deviceId: "WHOOP Strap",
          providerId: "whoop_ble",
          externalId: "whoop_ble:WHOOP Strap:heart_rate:2026-03-30T12:00:00.000Z",
        }),
        expect.objectContaining({
          channel: "rr_interval_ms",
          scalar: 812,
        }),
      ]);
    });

    it("retains reported heart rate when the strap has no beat intervals", async () => {
      const sample = {
        timestamp: "2026-03-30T12:00:00.000Z",
        heartRateBpm: 128,
        rrIntervalMs: 0,
        quaternionW: 0,
        quaternionX: 0,
        quaternionY: 0,
        quaternionZ: 0,
      };

      const result = await caller(ctx).pushRealtimeData({
        deviceId: "WHOOP Strap",
        samples: [sample],
      });

      expect(result).toEqual({ inserted: 1 });
      expect(getPublishedRows(metricStreamPublisher)).toEqual([
        expect.objectContaining({ channel: "heart_rate", scalar: 128 }),
      ]);
    });

    it("retains intervals when the reported heart rate is unavailable", async () => {
      const sample = {
        timestamp: "2026-03-30T12:00:00.000Z",
        heartRateBpm: 0,
        rrIntervalMs: 812,
        quaternionW: 0,
        quaternionX: 0,
        quaternionY: 0,
        quaternionZ: 0,
      };

      await caller(ctx).pushRealtimeData({ deviceId: "WHOOP Strap", samples: [sample] });

      expect(getPublishedRows(metricStreamPublisher)).toEqual([
        expect.objectContaining({ channel: "rr_interval_ms", scalar: 812 }),
      ]);
    });

    it.each([-1, 72.5, 256])("rejects invalid reported heart rate %s", async (heartRateBpm) => {
      await expect(
        caller(ctx).pushRealtimeData({
          deviceId: "WHOOP Strap",
          samples: [
            {
              timestamp: "2026-03-30T12:00:00.000Z",
              heartRateBpm,
              quaternionW: 0,
              quaternionX: 0,
              quaternionY: 0,
              quaternionZ: 0,
            },
          ],
        }),
      ).rejects.toThrow();
    });

    it("inserts orientation data into metric stream", async () => {
      const trpcCaller = caller(ctx);
      const result = await trpcCaller.pushRealtimeData({
        deviceId: "WHOOP Strap",
        samples: [
          {
            timestamp: "2026-03-30T12:00:00.000Z",
            quaternionW: 0.5,
            quaternionX: 0.5,
            quaternionY: 0.5,
            quaternionZ: 0.5,
          },
          {
            timestamp: "2026-03-30T12:00:01.000Z",
            quaternionW: 0.5,
            quaternionX: 0.5,
            quaternionY: -0.5,
            quaternionZ: 0.5,
          },
        ],
      });

      expect(result).toEqual({ inserted: 2 });

      expect(getPublishedRows(metricStreamPublisher)).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            channel: "orientation",
            recordedAt: "2026-03-30T12:00:00.000Z",
            vector: [0.5, 0.5, 0.5, 0.5],
          }),
          expect.objectContaining({
            channel: "orientation",
            recordedAt: "2026-03-30T12:00:01.000Z",
            vector: [0.5, 0.5, -0.5, 0.5],
          }),
        ]),
      );
    });

    it("skips orientation insert when quaternion is all zeros (compact 0x28)", async () => {
      const trpcCaller = caller(ctx);
      await trpcCaller.pushRealtimeData({
        deviceId: "WHOOP Strap",
        samples: [
          {
            timestamp: "2026-03-30T12:00:00.000Z",
            rrIntervalMs: 812,
            quaternionW: 0.0,
            quaternionX: 0.0,
            quaternionY: 0.0,
            quaternionZ: 0.0,
          },
        ],
      });

      expect(mockDb.execute).toHaveBeenCalledTimes(3);
      expect(getPublishedRows(metricStreamPublisher)).toEqual([
        expect.objectContaining({ channel: "rr_interval_ms" }),
      ]);
    });

    it("inserts R-R interval samples when samples include rrIntervalMs", async () => {
      const trpcCaller = caller(ctx);
      await trpcCaller.pushRealtimeData({
        deviceId: "WHOOP Strap",
        samples: [
          {
            timestamp: "2026-03-30T12:00:00.000Z",
            rrIntervalMs: 812,
            quaternionW: 0.2,
            quaternionX: 0.3,
            quaternionY: 0.4,
            quaternionZ: 0.5,
          },
        ],
      });

      expect(mockDb.execute).toHaveBeenCalledTimes(3);

      expect(getPublishedRows(metricStreamPublisher)).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            channel: "rr_interval_ms",
            recordedAt: "2026-03-30T12:00:00.000Z",
            deviceId: "WHOOP Strap",
            scalar: 812,
          }),
        ]),
      );
    });

    it("inserts orientation when only quaternionX is non-zero", async () => {
      const trpcCaller = caller(ctx);
      await trpcCaller.pushRealtimeData({
        deviceId: "WHOOP Strap",
        samples: [
          {
            timestamp: "2026-03-30T12:00:00.000Z",
            quaternionW: 0,
            quaternionX: 0.5,
            quaternionY: 0,
            quaternionZ: 0,
          },
        ],
      });

      expect(mockDb.execute).toHaveBeenCalledTimes(3);
      expect(getPublishedRows(metricStreamPublisher)).toEqual([
        expect.objectContaining({ channel: "orientation", vector: [0, 0.5, 0, 0] }),
      ]);
    });

    it("inserts orientation when only quaternionY is non-zero", async () => {
      const trpcCaller = caller(ctx);
      await trpcCaller.pushRealtimeData({
        deviceId: "WHOOP Strap",
        samples: [
          {
            timestamp: "2026-03-30T12:00:00.000Z",
            quaternionW: 0,
            quaternionX: 0,
            quaternionY: 0.5,
            quaternionZ: 0,
          },
        ],
      });

      expect(mockDb.execute).toHaveBeenCalledTimes(3);
      expect(getPublishedRows(metricStreamPublisher)).toEqual([
        expect.objectContaining({ channel: "orientation", vector: [0, 0, 0.5, 0] }),
      ]);
    });

    it("inserts orientation when only quaternionZ is non-zero", async () => {
      const trpcCaller = caller(ctx);
      await trpcCaller.pushRealtimeData({
        deviceId: "WHOOP Strap",
        samples: [
          {
            timestamp: "2026-03-30T12:00:00.000Z",
            quaternionW: 0,
            quaternionX: 0,
            quaternionY: 0,
            quaternionZ: 0.5,
          },
        ],
      });

      expect(mockDb.execute).toHaveBeenCalledTimes(3);
      expect(getPublishedRows(metricStreamPublisher)).toEqual([
        expect.objectContaining({ channel: "orientation", vector: [0, 0, 0, 0.5] }),
      ]);
    });

    it("logs chronological timestamp bounds and sample count for an unordered push", async () => {
      const { logger } = await import("../logger.ts");
      const trpcCaller = caller(ctx);
      await trpcCaller.pushRealtimeData({
        deviceId: "WHOOP Strap",
        samples: [
          {
            timestamp: "2026-03-30T12:00:01.000Z",
            rrIntervalMs: 812,
            quaternionW: 0,
            quaternionX: 0,
            quaternionY: 0,
            quaternionZ: 0,
          },
          {
            timestamp: "2026-03-30T12:00:00.000Z",
            rrIntervalMs: 810,
            quaternionW: 0,
            quaternionX: 0,
            quaternionY: 0,
            quaternionZ: 0,
          },
        ],
      });

      expect(logger.info).toHaveBeenCalledWith(
        "WHOOP BLE realtime data pushed",
        expect.objectContaining({
          userId: "test-user-id",
          deviceId: "WHOOP Strap",
          sampleCount: 2,
          firstTimestamp: "2026-03-30T12:00:00.000Z",
          lastTimestamp: "2026-03-30T12:00:01.000Z",
        }),
      );
    });

    it("logs with correct message for empty samples", async () => {
      const { logger } = await import("../logger.ts");
      const trpcCaller = caller(ctx);
      await trpcCaller.pushRealtimeData({
        deviceId: "WHOOP Strap",
        samples: [],
      });

      expect(logger.info).toHaveBeenCalledWith(
        "WHOOP BLE realtime push with 0 samples",
        expect.objectContaining({ userId: "test-user-id" }),
      );
    });

    it("includes correct inserted count in return value", async () => {
      const trpcCaller = caller(ctx);
      const result = await trpcCaller.pushRealtimeData({
        deviceId: "WHOOP Strap",
        samples: [
          {
            timestamp: "2026-03-30T12:00:00.000Z",
            rrIntervalMs: 812,
            quaternionW: 0,
            quaternionX: 0,
            quaternionY: 0,
            quaternionZ: 0,
          },
        ],
      });

      expect(result).toEqual({ inserted: 1 });
    });

    it("returns zero inserted when duplicate realtime rows no-op", async () => {
      metricStreamPublisher.publishRows.mockResolvedValue([]);
      const trpcCaller = caller(ctx);

      const result = await trpcCaller.pushRealtimeData({
        deviceId: "WHOOP Strap",
        samples: [
          {
            timestamp: "2026-03-30T12:00:00.000Z",
            rrIntervalMs: 812,
            quaternionW: 0,
            quaternionX: 0,
            quaternionY: 0,
            quaternionZ: 0,
          },
        ],
      });

      expect(result).toEqual({ inserted: 0 });
      expect(mockDb.execute).toHaveBeenCalledTimes(3);
    });

    it("rejects invalid R-R interval values", async () => {
      const trpcCaller = caller(ctx);

      await expect(
        trpcCaller.pushRealtimeData({
          deviceId: "WHOOP Strap",
          samples: [
            {
              timestamp: "2026-03-30T12:00:00.000Z",
              rrIntervalMs: 32768,
              quaternionW: 1.0,
              quaternionX: 0.0,
              quaternionY: 0.0,
              quaternionZ: 0.0,
            },
          ],
        }),
      ).rejects.toThrow();
    });

    it("rejects missing deviceId", async () => {
      const trpcCaller = caller(ctx);

      await expect(
        trpcCaller.pushRealtimeData({
          deviceId: "",
          samples: [],
        }),
      ).rejects.toThrow();
    });

    it("filters out samples more than five minutes in the future", async () => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date("2026-03-30T12:00:00.000Z"));

      const trpcCaller = caller(ctx);
      const telemetry = { batchId: "41176483-7baa-42fe-8003-353c43ed5a26" };

      try {
        const result = await trpcCaller.pushRealtimeData({
          deviceId: "WHOOP Strap",
          telemetry,
          samples: [
            {
              timestamp: "2026-03-30T12:06:00.001Z",
              rrIntervalMs: 812,
              quaternionW: 1.0,
              quaternionX: 0.0,
              quaternionY: 0.0,
              quaternionZ: 0.0,
            },
          ],
        });

        expect(result.inserted).toBe(0);
        expect(metricStreamPublisher.publishRows).not.toHaveBeenCalled();
        expect(logger.info).toHaveBeenCalledWith(
          "[sensor-upload] upload_published",
          expect.objectContaining({
            ...telemetry,
            boundary: "no_metric_rows",
            inputSampleCount: 1,
            acceptedSampleCount: 0,
            filteredSampleCount: 1,
            publishedRowCount: 0,
          }),
        );
      } finally {
        vi.useRealTimers();
      }
    });

    it("publishes valid readings while filtering raw future-clock samples in the same batch", async () => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date("2026-03-30T12:00:00.000Z"));
      try {
        const sample = {
          timestamp: "2026-03-30T12:00:00.000Z",
          heartRateBpm: 72,
          rrIntervalMs: 0,
          quaternionW: 0,
          quaternionX: 0,
          quaternionY: 0,
          quaternionZ: 0,
        };
        const result = await caller(ctx).pushRealtimeData({
          deviceId: "WHOOP Strap",
          samples: [sample, { ...sample, timestamp: "2106-02-07T06:28:15.000Z", heartRateBpm: 99 }],
        });
        expect(result).toEqual({ inserted: 1 });
        expect(getPublishedRows(metricStreamPublisher)).toEqual([
          expect.objectContaining({
            recordedAt: sample.timestamp,
            channel: "heart_rate",
            scalar: 72,
          }),
        ]);
        expect(logger.info).toHaveBeenCalledWith(
          "[sensor-upload] upload_published",
          expect.objectContaining({
            inputSampleCount: 2,
            acceptedSampleCount: 1,
            filteredSampleCount: 1,
          }),
        );
      } finally {
        vi.useRealTimers();
      }
    });

    it("filters out malformed sample timestamps", async () => {
      const trpcCaller = caller(ctx);

      const result = await trpcCaller.pushRealtimeData({
        deviceId: "WHOOP Strap",
        samples: [
          {
            timestamp: "not-a-timestamp",
            rrIntervalMs: 812,
            quaternionW: 1.0,
            quaternionX: 0.0,
            quaternionY: 0.0,
            quaternionZ: 0.0,
          },
        ],
      });

      expect(result.inserted).toBe(0);
      expect(metricStreamPublisher.publishRows).not.toHaveBeenCalled();
    });

    it("handles batch splitting for large sample arrays", async () => {
      const trpcCaller = caller(ctx);
      // Create 2500 samples (exceeds INSERT_BATCH_SIZE of 2000)
      const samples = Array.from({ length: 2500 }, (_, index) => ({
        timestamp: new Date(1711800000000 + index * 1000).toISOString(),
        rrIntervalMs: 812,
        quaternionW: 1.0,
        quaternionX: 0.0,
        quaternionY: 0.0,
        quaternionZ: 0.0,
      }));

      const result = await trpcCaller.pushRealtimeData({
        deviceId: "WHOOP Strap",
        samples,
      });

      expect(result).toEqual({ inserted: 5000 });
      expect(mockDb.execute).toHaveBeenCalledTimes(5);
      expect(metricStreamPublisher.publishRows).toHaveBeenCalledTimes(2);
      expect(metricStreamPublisher.publishRows.mock.calls[0]?.[0]).toHaveLength(4000);
      expect(metricStreamPublisher.publishRows.mock.calls[1]?.[0]).toHaveLength(1000);
    });
  });
});
