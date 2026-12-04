import { describe, expect, it } from "vitest";
import {
  buildMotionDevices,
  type MotionDeviceEvidence,
  type MotionDeviceSource,
} from "./motion-devices.ts";

const whoopUuid = "7F7AF418-0A1B-4C4D-8E9F-000000000001";
const whoopUuidLower = whoopUuid.toLowerCase();

function source(overrides: Partial<MotionDeviceSource>): MotionDeviceSource {
  return {
    sourceId: "source-1",
    providerId: "amazfit-zepp",
    deviceId: "ble:install-1",
    motionDeviceType: null,
    motionDeviceName: null,
    firstOffsetSeconds: 0,
    rawRows: 0,
    ...overrides,
  };
}

function evidence(overrides: Partial<MotionDeviceEvidence>): MotionDeviceEvidence {
  return {
    providerId: "apple_motion",
    deviceId: "wrist",
    deviceType: "whoop",
    deviceName: "Left strap",
    pending: true,
    ...overrides,
  };
}

describe("buildMotionDevices", () => {
  it("shows a processing slot without replay fields when a raw upload is pending, even with orientation", () => {
    const devices = buildMotionDevices(
      [
        source({
          sourceId: "orientation",
          providerId: "whoop_ble",
          deviceId: whoopUuid,
          rawRows: 0,
        }),
      ],
      [evidence({ providerId: "apple_motion", deviceId: whoopUuid, deviceType: "whoop" })],
    );
    expect(devices).toEqual([
      {
        status: "processing",
        deviceKey: JSON.stringify(["whoop_ble", whoopUuidLower]),
        deviceName: "Left strap",
        deviceType: "whoop",
      },
    ]);
  });

  it("merges WHOOP BLE orientation and tagged motion feeds with the same UUID case-insensitively", () => {
    const devices = buildMotionDevices(
      [
        source({ sourceId: "orientation", providerId: "whoop_ble", deviceId: whoopUuid }),
        source({
          sourceId: "raw",
          providerId: "apple_motion",
          deviceId: whoopUuidLower,
          motionDeviceType: "whoop",
          rawRows: 4,
          firstOffsetSeconds: 2,
        }),
      ],
      [],
    );
    expect(devices).toHaveLength(1);
    expect(devices[0]).toMatchObject({ status: "ready", sourceId: "raw", firstOffsetSeconds: 2 });
  });

  it("prefers a usable raw source over orientation for the same ready device", () => {
    const devices = buildMotionDevices(
      [
        source({
          sourceId: "orientation",
          providerId: "whoop_ble",
          deviceId: whoopUuid,
          firstOffsetSeconds: 0,
        }),
        source({
          sourceId: "accel",
          providerId: "apple_motion",
          deviceId: whoopUuid,
          motionDeviceType: "whoop",
          rawRows: 9,
          firstOffsetSeconds: 4,
        }),
      ],
      [],
    );
    expect(devices).toMatchObject([{ status: "ready", sourceId: "accel", firstOffsetSeconds: 4 }]);
  });

  it("keeps other providers and unrelated identifiers distinct", () => {
    const devices = buildMotionDevices(
      [
        source({
          sourceId: "a",
          providerId: "apple_motion",
          deviceId: whoopUuid,
          motionDeviceType: "iphone",
          motionDeviceName: "iPhone",
        }),
        source({ sourceId: "b", providerId: "whoop_ble", deviceId: "Wrist" }),
      ],
      [],
    );
    expect(devices.map((device) => device.deviceKey)).toEqual(
      expect.arrayContaining([
        JSON.stringify(["apple_motion", whoopUuid]),
        JSON.stringify(["whoop_ble", "Wrist"]),
      ]),
    );
    expect(devices).toHaveLength(2);
  });

  it("uses a tagged name before the family label and the family label before the source name", () => {
    const devices = buildMotionDevices(
      [
        source({
          sourceId: "tagged",
          providerId: "apple_motion",
          deviceId: "device-a",
          motionDeviceType: "whoop",
          motionDeviceName: "Coach strap",
        }),
        source({
          sourceId: "family",
          providerId: "apple_motion",
          deviceId: "device-b",
          motionDeviceType: "iphone",
        }),
        source({ sourceId: "named", providerId: "apple_motion", deviceId: "Ankle sensor" }),
      ],
      [],
    );
    expect(devices.map((device) => device.deviceName).sort()).toEqual([
      "Ankle sensor",
      "Coach strap",
      "iPhone",
    ]);
  });

  it("falls back to a neutral name and unknown type without exposing an opaque identifier", () => {
    const devices = buildMotionDevices(
      [
        source({
          sourceId: "opaque",
          providerId: "apple_motion",
          deviceId: whoopUuid,
          motionDeviceType: null,
        }),
      ],
      [],
    );
    expect(devices).toEqual([
      {
        status: "ready",
        deviceKey: JSON.stringify(["apple_motion", whoopUuid]),
        deviceName: "Motion sensor",
        deviceType: "unknown",
        sourceId: "opaque",
        firstOffsetSeconds: 0,
      },
    ]);
  });

  it("keeps arbitrary uploader types as text and never resolves inherited family labels", () => {
    const devices = buildMotionDevices(
      [
        source({
          sourceId: "ctor",
          providerId: "apple_motion",
          deviceId: "Wrist",
          motionDeviceType: "constructor",
        }),
        source({
          sourceId: "proto",
          providerId: "apple_motion",
          deviceId: whoopUuid,
          motionDeviceType: "__proto__",
        }),
        source({
          sourceId: "string",
          providerId: "apple_motion",
          deviceId: "device-z",
          motionDeviceType: "toString",
        }),
      ],
      [],
    );
    expect(devices.map((device) => [device.deviceType, device.deviceName]).sort()).toEqual([
      ["__proto__", "Motion sensor"],
      ["constructor", "Wrist"],
      ["toString", "device-z"],
    ]);
  });

  it("trims a tagged name and treats a blank tagged name as absent", () => {
    const devices = buildMotionDevices(
      [
        source({
          sourceId: "padded",
          providerId: "apple_motion",
          deviceId: "device-p",
          motionDeviceType: "whoop",
          motionDeviceName: "  Coach strap  ",
        }),
        source({
          sourceId: "blank",
          providerId: "apple_motion",
          deviceId: "device-q",
          motionDeviceType: "whoop",
          motionDeviceName: "   ",
        }),
      ],
      [],
    );
    expect(devices.map((device) => device.deviceName).sort()).toEqual(["Coach strap", "WHOOP"]);
  });

  it("keeps the stored name on the ready device after its projection settles without a name", () => {
    const devices = buildMotionDevices(
      [
        source({
          sourceId: "raw",
          providerId: "apple_motion",
          deviceId: "wrist",
          motionDeviceType: "whoop",
          motionDeviceName: null,
          rawRows: 3,
        }),
      ],
      [
        evidence({
          providerId: "apple_motion",
          deviceId: "wrist",
          deviceName: "Left strap",
          pending: false,
        }),
      ],
    );
    expect(devices).toMatchObject([
      { status: "ready", sourceId: "raw", deviceName: "Left strap", deviceType: "whoop" },
    ]);
  });

  it("creates no slot from settled evidence alone", () => {
    const devices = buildMotionDevices(
      [],
      [evidence({ providerId: "apple_motion", deviceId: "wrist", pending: false })],
    );
    expect(devices).toEqual([]);
  });

  it("prefers stored evidence name and type over the source's tagged metadata", () => {
    const devices = buildMotionDevices(
      [
        source({
          sourceId: "raw",
          providerId: "apple_motion",
          deviceId: "wrist",
          motionDeviceType: "iphone",
          motionDeviceName: "Source name",
          rawRows: 2,
        }),
      ],
      [
        evidence({
          providerId: "apple_motion",
          deviceId: "wrist",
          deviceType: "whoop",
          deviceName: "Stored name",
          pending: false,
        }),
      ],
    );
    expect(devices).toMatchObject([
      { status: "ready", deviceName: "Stored name", deviceType: "whoop" },
    ]);
  });

  it("falls through a blank stored name to the tagged source name, then to the family label", () => {
    const devices = buildMotionDevices(
      [
        source({
          sourceId: "tagged",
          providerId: "apple_motion",
          deviceId: "wrist",
          motionDeviceType: "apple_watch",
          motionDeviceName: "Tagged watch",
          rawRows: 1,
        }),
      ],
      [
        evidence({
          providerId: "apple_motion",
          deviceId: "wrist",
          deviceType: "apple_watch",
          deviceName: "  ",
          pending: false,
        }),
      ],
    );
    expect(devices).toMatchObject([{ status: "ready", deviceName: "Tagged watch" }]);

    const familyOnly = buildMotionDevices(
      [
        source({
          sourceId: "family",
          providerId: "apple_motion",
          deviceId: "wrist",
          motionDeviceType: "apple_watch",
          rawRows: 1,
        }),
      ],
      [],
    );
    expect(familyOnly).toMatchObject([{ status: "ready", deviceName: "Apple Watch" }]);
  });

  it("names a whoop BLE feed as WHOOP even when no type is tagged", () => {
    const devices = buildMotionDevices(
      [source({ sourceId: "ble", providerId: "whoop_ble", deviceId: "Wrist", rawRows: 0 })],
      [],
    );
    expect(devices).toMatchObject([{ status: "ready", deviceName: "WHOOP", deviceType: "whoop" }]);
  });

  it("holds a device processing while any pending receipt remains, even beside settled ones", () => {
    const devices = buildMotionDevices(
      [
        source({
          sourceId: "raw",
          providerId: "apple_motion",
          deviceId: "wrist",
          motionDeviceType: "whoop",
          rawRows: 3,
        }),
      ],
      [
        evidence({ providerId: "apple_motion", deviceId: "wrist", pending: false }),
        evidence({ providerId: "apple_motion", deviceId: "wrist", pending: true }),
      ],
    );
    expect(devices).toMatchObject([{ status: "processing" }]);
  });

  it("chooses the earliest usable raw source, then the lexically first source id", () => {
    const devices = buildMotionDevices(
      [
        source({
          sourceId: "late",
          providerId: "apple_motion",
          deviceId: "wrist",
          motionDeviceType: "whoop",
          rawRows: 2,
          firstOffsetSeconds: 9,
        }),
        source({
          sourceId: "early",
          providerId: "apple_motion",
          deviceId: "wrist",
          motionDeviceType: "whoop",
          rawRows: 2,
          firstOffsetSeconds: 4,
        }),
      ],
      [],
    );
    expect(devices).toMatchObject([{ status: "ready", sourceId: "early", firstOffsetSeconds: 4 }]);

    const tied = buildMotionDevices(
      [
        source({
          sourceId: "b-source",
          providerId: "apple_motion",
          deviceId: "wrist",
          motionDeviceType: "whoop",
          rawRows: 2,
          firstOffsetSeconds: 4,
        }),
        source({
          sourceId: "a-source",
          providerId: "apple_motion",
          deviceId: "wrist",
          motionDeviceType: "whoop",
          rawRows: 2,
          firstOffsetSeconds: 4,
        }),
      ],
      [],
    );
    expect(tied).toMatchObject([{ status: "ready", sourceId: "a-source" }]);
  });

  it("orders slots by device key", () => {
    const devices = buildMotionDevices(
      [
        source({
          sourceId: "z",
          providerId: "zed_provider",
          deviceId: "z-device",
          motionDeviceType: "iphone",
          rawRows: 1,
        }),
        source({
          sourceId: "a",
          providerId: "alpha_provider",
          deviceId: "a-device",
          motionDeviceType: "iphone",
          rawRows: 1,
        }),
      ],
      [],
    );
    expect(devices.map((device) => device.deviceKey)).toEqual([
      JSON.stringify(["alpha_provider", "a-device"]),
      JSON.stringify(["zed_provider", "z-device"]),
    ]);
  });

  it.each([null, "unknown"])(
    "groups a source tagged %s with same-device tagged evidence into one processing slot",
    (legacyTag) => {
      const devices = buildMotionDevices(
        [
          source({
            sourceId: "legacy",
            providerId: "apple_motion",
            deviceId: whoopUuid,
            motionDeviceType: legacyTag,
            rawRows: 0,
          }),
        ],
        [
          evidence({
            providerId: "apple_motion",
            deviceId: whoopUuid,
            deviceType: "whoop",
            pending: true,
          }),
        ],
      );
      expect(devices).toEqual([
        {
          status: "processing",
          deviceKey: JSON.stringify(["whoop_ble", whoopUuidLower]),
          deviceName: "Left strap",
          deviceType: "whoop",
        },
      ]);
    },
  );

  it("keeps the same device key for the untagged source once its evidence settles", () => {
    const devices = buildMotionDevices(
      [
        source({
          sourceId: "untagged",
          providerId: "apple_motion",
          deviceId: whoopUuid,
          motionDeviceType: null,
          rawRows: 2,
        }),
      ],
      [
        evidence({
          providerId: "apple_motion",
          deviceId: whoopUuid,
          deviceType: "whoop",
          pending: false,
        }),
      ],
    );
    expect(devices).toMatchObject([
      {
        status: "ready",
        deviceKey: JSON.stringify(["whoop_ble", whoopUuidLower]),
        sourceId: "untagged",
      },
    ]);
  });

  it("keeps an unrelated untagged GUID as its own slot", () => {
    const otherGuid = "11111111-2222-4333-8444-555555555555";
    const devices = buildMotionDevices(
      [
        source({
          sourceId: "untagged",
          providerId: "apple_motion",
          deviceId: whoopUuid,
          motionDeviceType: null,
          rawRows: 1,
        }),
        source({
          sourceId: "other",
          providerId: "apple_motion",
          deviceId: otherGuid,
          motionDeviceType: null,
          rawRows: 1,
        }),
      ],
      [
        evidence({
          providerId: "apple_motion",
          deviceId: whoopUuid,
          deviceType: "whoop",
          pending: true,
        }),
      ],
    );
    expect(devices.map((device) => device.deviceKey).sort()).toEqual([
      JSON.stringify(["apple_motion", otherGuid]),
      JSON.stringify(["whoop_ble", whoopUuidLower]),
    ]);
  });

  it("keeps receipts for one exact provider and device in one slot even when their tags disagree", () => {
    // Evidence is newest first: a settled WHOOP-tagged receipt, then an older pending unknown one.
    const devices = buildMotionDevices(
      [
        source({
          sourceId: "raw",
          providerId: "apple_motion",
          deviceId: whoopUuid,
          motionDeviceType: null,
          rawRows: 2,
        }),
      ],
      [
        evidence({
          providerId: "apple_motion",
          deviceId: whoopUuid,
          deviceType: "whoop",
          pending: false,
        }),
        evidence({
          providerId: "apple_motion",
          deviceId: whoopUuid,
          deviceType: "unknown",
          pending: true,
        }),
      ],
    );
    expect(devices).toEqual([
      {
        status: "processing",
        deviceKey: JSON.stringify(["whoop_ble", whoopUuidLower]),
        deviceName: "Left strap",
        deviceType: "whoop",
      },
    ]);
  });

  it("resolves an untagged exact receipt to the WHOOP alias regardless of receipt order", () => {
    // Newest first: an unknown, pending Apple receipt, then an older WHOOP-tagged receipt for the same GUID.
    const devices = buildMotionDevices(
      [
        source({
          sourceId: "ble",
          providerId: "whoop_ble",
          deviceId: whoopUuidLower,
          motionDeviceType: null,
          rawRows: 1,
        }),
      ],
      [
        evidence({
          providerId: "apple_motion",
          deviceId: whoopUuid,
          deviceType: "unknown",
          pending: true,
        }),
        evidence({
          providerId: "apple_motion",
          deviceId: whoopUuid,
          deviceType: "whoop",
          pending: false,
        }),
      ],
    );
    expect(devices).toHaveLength(1);
    expect(devices).toMatchObject([
      {
        status: "processing",
        deviceKey: JSON.stringify(["whoop_ble", whoopUuidLower]),
        deviceName: "Left strap",
        deviceType: "whoop",
      },
    ]);
  });

  it("keeps the WHOOP type on a ready device when the newest untagged receipt has settled", () => {
    // Same receipts as above, but the unknown receipt is settled rather than pending.
    const devices = buildMotionDevices(
      [
        source({
          sourceId: "ble",
          providerId: "whoop_ble",
          deviceId: whoopUuidLower,
          motionDeviceType: null,
          rawRows: 1,
        }),
      ],
      [
        evidence({
          providerId: "apple_motion",
          deviceId: whoopUuid,
          deviceType: "unknown",
          pending: false,
        }),
        evidence({
          providerId: "apple_motion",
          deviceId: whoopUuid,
          deviceType: "whoop",
          pending: false,
        }),
      ],
    );
    expect(devices).toMatchObject([
      {
        status: "ready",
        deviceKey: JSON.stringify(["whoop_ble", whoopUuidLower]),
        deviceType: "whoop",
        sourceId: "ble",
      },
    ]);
  });

  it("keeps devices with equal display names distinct", () => {
    const devices = buildMotionDevices(
      [
        source({
          sourceId: "left",
          providerId: "apple_motion",
          deviceId: "device-left",
          motionDeviceType: "whoop",
          motionDeviceName: "Strap",
        }),
        source({
          sourceId: "right",
          providerId: "apple_motion",
          deviceId: "device-right",
          motionDeviceType: "whoop",
          motionDeviceName: "Strap",
        }),
      ],
      [],
    );
    expect(devices.map((device) => device.deviceName)).toEqual(["Strap", "Strap"]);
    expect(new Set(devices.map((device) => device.deviceKey)).size).toBe(2);
  });
});
