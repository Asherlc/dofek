import { Readable } from "node:stream";
import { gzipSync } from "node:zlib";
import { expect, it, vi } from "vitest";
import {
  planArchivedImuBatch,
  readActivityImuArchive,
  requireArchivedImuDeletesApplied,
} from "./activity-imu-archive.ts";
import { createMetricStreamDeletedEvent, createMetricStreamEvent } from "./events.ts";

const userId = "00000000-0000-4000-8000-000000000001";
const otherUserId = "00000000-0000-4000-8000-000000000002";
const revision = "1000000000000000";
const recordedAt = "2026-09-10T12:00:00Z";
const sample = {
  userId,
  recordedAt,
  channel: "imu",
  providerId: "whoop",
  sourceType: "api",
  externalId: "sample",
  vector: [0, 0, 1, 0, 0, 1],
};

function archive(...records: unknown[]): Readable {
  return Readable.from(gzipSync(records.map((event) => JSON.stringify(event)).join("\n")));
}

it("reads versioned IMU for one account and preserves the original revision and timestamp", async () => {
  const event = createMetricStreamEvent(sample, revision);
  const newer = { ...event, operationRevision: "1000000000000001" };
  const last = { ...newer, vector: [1, 0, 0, 0, 0, 1] };
  const deletion = createMetricStreamDeletedEvent({ userId, providerId: "whoop" }, revision);
  const body = archive(
    createMetricStreamEvent({ ...sample, userId: otherUserId }, revision),
    createMetricStreamEvent({ ...sample, channel: "accel" }, revision),
    deletion,
    createMetricStreamDeletedEvent({ userId: otherUserId, providerId: "whoop" }, revision),
    createMetricStreamDeletedEvent({ userId, channel: "accel", providerId: "whoop" }, revision),
    {
      version: 1,
      eventType: "metric_stream_batch_completed",
      operationId: userId,
      batchId: "archived-batch",
      datasetKeys: ["motion"],
      expectedEventCount: 1,
      partitionKey: userId,
    },
    newer,
    event,
    last,
  );

  await expect(readActivityImuArchive(body, userId)).resolves.toEqual({
    samples: [last],
    deleteIds: [deletion.eventId],
  });
});

it("rejects selected legacy IMU whose revision cannot be compared against archived deletes", async () => {
  const { operationRevision: _operationRevision, ...row } = createMetricStreamEvent(
    sample,
    revision,
  );
  await expect(readActivityImuArchive(archive({ ...row, version: 1 }), userId)).rejects.toThrow(
    "Archived IMU without a write revision requires legacy deletion reconciliation",
  );
});

it("requires reconciliation if a legacy delete may match the selected owner's IMU", async () => {
  const { operationRevision: _operationRevision, ...deletion } = createMetricStreamDeletedEvent(
    { providerId: "whoop", channel: "imu" },
    revision,
  );
  await expect(
    readActivityImuArchive(archive({ ...deletion, version: 2 }), userId),
  ).rejects.toThrow("Archived IMU deletes without write revisions require legacy reconciliation");
});

it("stops when an archive object exceeds the expanded byte limit", async () => {
  const event = createMetricStreamEvent(
    { ...sample, userId: otherUserId, metadata: { padding: "x".repeat(512 * 1024) } },
    revision,
  );
  const records = Array.from({ length: 66 }, () => event);
  await expect(readActivityImuArchive(archive(...records), userId)).rejects.toThrow(
    "The expanded IMU archive object exceeds the 32 MiB limit",
  );
});

it("rejects invalid UTF-8 inside an archive event", async () => {
  const event = createMetricStreamEvent({ ...sample, externalId: "broken-character" }, revision);
  const payload = Buffer.from(`${JSON.stringify(event)}\n`);
  payload[payload.indexOf("broken-character")] = 0xff;
  await expect(readActivityImuArchive(Readable.from(gzipSync(payload)), userId)).rejects.toThrow(
    /not valid for encoding utf-8/i,
  );
});

it("aborts a blocked archive read when the signal fires after reading begins", async () => {
  const controller = new AbortController();
  const event = createMetricStreamEvent(sample, revision);
  const compressed = gzipSync(Buffer.from(`${JSON.stringify(event)}\n`));
  let started = false;
  let markStarted: () => void = () => {};
  const readingStarted = new Promise<void>((resolve) => {
    markStarted = resolve;
  });
  const body = new Readable({
    read() {
      if (started) return;
      started = true;
      this.push(compressed);
      markStarted();
    },
  });

  const reading = readActivityImuArchive(body, userId, controller.signal);
  await readingStarted;
  controller.abort();

  await expect(reading).rejects.toMatchObject({ name: "AbortError" });
});

it("reconciles a previously inserted row without replacing it, and inserts missing revisions", async () => {
  const alreadyStored = createMetricStreamEvent(sample, revision);
  const withNewerStored = createMetricStreamEvent({ ...sample, externalId: "older" }, revision);
  const missing = createMetricStreamEvent({ ...sample, externalId: "missing" }, revision);
  const moving = createMetricStreamEvent({ ...sample, externalId: "moved" }, revision);
  const newer = createMetricStreamEvent({ ...sample, externalId: "newer" }, "1000000000000001");
  const query = vi.fn(async () => ({
    json: async () => [
      { id: alreadyStored.id, version: "2000000000000001", activity_id: null },
      { id: withNewerStored.id, version: "2000000000000002", activity_id: null },
      { id: newer.id, version: "2000000000000001", activity_id: null },
      { id: moving.id, version: "2000000000000001", activity_id: userId },
    ],
  }));

  await expect(
    planArchivedImuBatch(
      query,
      userId,
      new Set([alreadyStored, withNewerStored, missing, moving, newer]),
    ),
  ).resolves.toEqual({
    reconcile: [alreadyStored, missing, newer],
    inserts: new Set([missing, newer]),
  });
  expect(query).toHaveBeenCalledWith(
    expect.objectContaining({
      query_params: expect.objectContaining({
        userId,
        ids: [alreadyStored.id, withNewerStored.id, missing.id, moving.id, newer.id],
      }),
    }),
  );
});

it("skips the version query when an archive has no readings for the activity", async () => {
  const query = vi.fn();
  await expect(planArchivedImuBatch(query, userId, new Set())).resolves.toEqual({
    reconcile: [],
    inserts: new Set(),
  });
  expect(query).not.toHaveBeenCalled();
});

it("waits for live deletion acknowledgement before permitting archive writes", async () => {
  const query = vi
    .fn()
    .mockResolvedValueOnce({ json: async () => [] })
    .mockResolvedValueOnce({ json: async () => [{ event_id: userId }] });
  const controller = new AbortController();
  await expect(requireArchivedImuDeletesApplied({ query }, [userId])).rejects.toThrow(
    "Wait for the metric stream sink to apply archived IMU deletes before replay",
  );
  await expect(
    requireArchivedImuDeletesApplied({ query }, [userId], controller.signal),
  ).resolves.toBeUndefined();
  expect(query).toHaveBeenLastCalledWith(
    expect.objectContaining({ abort_signal: controller.signal }),
  );
});

it("does not query deletion acknowledgements when the signal is already aborted", async () => {
  const query = vi.fn(async () => ({ json: async () => [{ event_id: userId }] }));
  const controller = new AbortController();
  const reason = new Error("signal already aborted");
  controller.abort(reason);

  await expect(
    requireArchivedImuDeletesApplied({ query }, [userId], controller.signal),
  ).rejects.toBe(reason);
  expect(query).not.toHaveBeenCalled();
});

it("skips the next acknowledgement chunk when the signal aborts between chunks", async () => {
  const controller = new AbortController();
  const reason = new Error("signal aborted between chunks");
  const query = vi.fn(async () => {
    controller.abort(reason);
    return { json: async () => [] };
  });
  const deleteIds = Array.from(
    { length: 101 },
    (_, index) => `00000000-0000-4000-8000-${String(index).padStart(12, "0")}`,
  );

  await expect(
    requireArchivedImuDeletesApplied({ query }, deleteIds, controller.signal),
  ).rejects.toBe(reason);
  expect(query).toHaveBeenCalledTimes(1);
  expect(query).toHaveBeenCalledWith(expect.objectContaining({ abort_signal: controller.signal }));
});
