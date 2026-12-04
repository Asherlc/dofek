import { describe, expect, it, vi } from "vitest";
import { activitySensorRotationRouter } from "./activity-sensor-rotation.ts";
import { createTestCallerFactory, makeMockSensorStore } from "./test-helpers.ts";

const createCaller = createTestCallerFactory(activitySensorRotationRouter);
const id = "00000000-0000-4000-8000-000000000009";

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
      userId: "00000000-0000-4000-8000-000000000010",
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
      userId: "00000000-0000-4000-8000-000000000010",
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
