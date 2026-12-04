import { z } from "zod";

export interface MotionDeviceIdentitySource {
  providerId: string;
  deviceId: string | null;
  motionDeviceType: string | null;
}

/**
 * WHOOP BLE feeds and motion uploads tagged `whoop` describe one strap when they report the
 * same peripheral UUID, so the BLE UUID (case-insensitive) is the device identity for them.
 */
export function motionDeviceKey(source: MotionDeviceIdentitySource): string {
  const isWhoopBluetooth = source.providerId === "whoop_ble" || source.motionDeviceType === "whoop";
  const whoopPeripheralId =
    isWhoopBluetooth && source.deviceId !== null && z.guid().safeParse(source.deviceId).success
      ? source.deviceId.toLowerCase()
      : undefined;
  return JSON.stringify([
    whoopPeripheralId ? "whoop_ble" : source.providerId,
    whoopPeripheralId ?? source.deviceId,
  ]);
}

/** Identifiers that describe a radio or account handle rather than a name a person can read. */
export function isOpaqueDeviceIdentifier(source: MotionDeviceIdentitySource): boolean {
  const deviceId = source.deviceId;
  return (
    deviceId !== null &&
    (z.guid().safeParse(deviceId).success ||
      /^(?:[\da-f]{2}:){5}[\da-f]{2}$/i.test(deviceId) ||
      /^[a-z_-]+:[\da-f:-]+$/i.test(deviceId) ||
      (source.providerId === "amazfit-zepp" && /^[a-z_-]+:\d+-[a-z\d]+$/i.test(deviceId)))
  );
}
