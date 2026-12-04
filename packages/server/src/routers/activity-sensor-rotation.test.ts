import { describe, expect, it, vi } from "vitest";
import { activitySensorRotationRouter } from "./activity-sensor-rotation.ts";
import { createTestCallerFactory, makeMockSensorStore } from "./test-helpers.ts";

const createCaller = createTestCallerFactory(activitySensorRotationRouter);
const id = "00000000-0000-4000-8000-000000000009";
const userId = "00000000-0000-4000-8000-000000000010";

function ownedCaller(sensorStore = makeMockSensorStore(), signal?: AbortSignal) {
  const db = {
    execute: vi
      .fn()
      .mockResolvedValueOnce([
        { requested_id: id, resolved_group_id: id, resolution_kind: "group" },
      ])
      .mockResolvedValueOnce([
        {
          id,
          user_id: userId,
          provider_type: null,
          started_at: "2026-12-03T12:00:00Z",
          ended_at: "2026-12-03T12:00:01Z",
          member_activity_ids: [],
        },
      ])
      .mockResolvedValue([]),
  };
  return createCaller({ db, sensorStore, userId, timezone: "UTC" }, { signal });
}

describe("activity sensor rotation access", () => {
  it("rejects anonymous inventory and replay requests before querying storage", async () => {
    const db = { execute: vi.fn() };
    const sensorStore = makeMockSensorStore();
    const caller = createCaller({ db, sensorStore, userId: null, timezone: "UTC" });
    await expect(caller.devices({ id })).rejects.toMatchObject({ code: "UNAUTHORIZED" });
    await expect(caller.replay({ id, sourceId: "wrist", offsetSeconds: 0 })).rejects.toMatchObject({
      code: "UNAUTHORIZED",
    });
    await expect(caller.timelinePage({ id, sourceId: "wrist" })).rejects.toMatchObject({
      code: "UNAUTHORIZED",
    });
    expect(db.execute).not.toHaveBeenCalled();
    expect(sensorStore.query).not.toHaveBeenCalled();
  });

  it("rejects requests for activities the caller cannot resolve before reading motion", async () => {
    const db = { execute: vi.fn().mockResolvedValue([]) };
    const sensorStore = makeMockSensorStore();
    const caller = createCaller({
      db,
      sensorStore,
      userId,
      timezone: "UTC",
    });
    await expect(caller.devices({ id })).rejects.toMatchObject({ code: "NOT_FOUND" });
    await expect(caller.replay({ id, sourceId: "wrist", offsetSeconds: 0 })).rejects.toMatchObject({
      code: "NOT_FOUND",
    });
    await expect(caller.timelinePage({ id, sourceId: "wrist" })).rejects.toMatchObject({
      code: "NOT_FOUND",
    });
    expect(sensorStore.query).not.toHaveBeenCalled();
  });

  it("rejects orientation state dated after the continuation before reading motion", async () => {
    const db = { execute: vi.fn() };
    const sensorStore = makeMockSensorStore();
    const caller = createCaller({
      db,
      sensorStore,
      userId,
      timezone: "UTC",
    });
    await expect(
      caller.timelinePage({
        id,
        sourceId: "wrist",
        cursor: {
          offsetSeconds: 120,
          state: { estimated: { offset: 121, orientation: [1, 0, 0, 0] } },
        },
      }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
    expect(db.execute).not.toHaveBeenCalled();
    expect(sensorStore.query).not.toHaveBeenCalled();
  });
});

describe("activity sensor rotation responses", () => {
  it("advertises continuous replay along with the owned activity's device inventory", async () => {
    await expect(ownedCaller().devices({ id })).resolves.toEqual({
      durationSeconds: 1,
      devices: [],
      motionDevices: [],
      continuousReplay: true,
    });
  });

  it("returns the selected source's timeline and final offset", async () => {
    const sensorStore = makeMockSensorStore([
      {
        offsetSeconds: 0,
        offsetMicroseconds: 0,
        channel: "orientation",
        vector: [1, 0, 0, 0],
        units: "",
      },
    ]);
    const result = await ownedCaller(sensorStore).timelinePage({ id, sourceId: "wrist" });

    expect(result.sourceId).toBe("wrist");
    expect(result.frames[0]).toMatchObject({
      offsetSeconds: 0,
      pose: { method: "recorded", headingDegrees: 0 },
    });
    expect(result.frames.at(-1)?.offsetSeconds).toBe(1);
    expect(result.nextCursor).toBeNull();
  });

  it("reports client cancellation without querying motion storage", async () => {
    const sensorStore = makeMockSensorStore();
    const reason = new DOMException("Replay cancelled", "AbortError");
    const caller = ownedCaller(sensorStore, AbortSignal.abort(reason));

    await expect(caller.timelinePage({ id, sourceId: "wrist" })).rejects.toMatchObject({
      code: "CLIENT_CLOSED_REQUEST",
      cause: reason,
    });
    expect(sensorStore.query).not.toHaveBeenCalled();
  });

  it("preserves a genuine storage failure when the request was not cancelled", async () => {
    const sensorStore = makeMockSensorStore();
    const error = new Error("Motion storage failed");
    vi.mocked(sensorStore.query).mockRejectedValueOnce(error);

    await expect(
      ownedCaller(sensorStore).timelinePage({ id, sourceId: "wrist" }),
    ).rejects.toMatchObject({
      code: "INTERNAL_SERVER_ERROR",
      cause: error,
    });
  });
});
