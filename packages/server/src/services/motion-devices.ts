import { deviceDisplayName } from "@dofek/providers/device-names";
import type { z } from "zod";
import type { motionDeviceSchema } from "../contracts/activity-sensor-rotation.ts";
import {
  isOpaqueDeviceIdentifier,
  type MotionDeviceIdentitySource,
  motionDeviceKey,
} from "./motion-device-identity.ts";

export type MotionDevice = z.infer<typeof motionDeviceSchema>;

export interface MotionDeviceSource extends MotionDeviceIdentitySource {
  sourceId: string;
  motionDeviceName: string | null;
  firstOffsetSeconds: number;
  /**
   * Usable rows that can seed a raw pose (accelerometer or inertial-with-acceleration).
   * Gyroscope-only and orientation rows do not count, so they never promote a source.
   */
  rawRows: number;
}

/**
 * Stored raw-motion delivery evidence. Every valid row supplies the stored name and type to
 * its device. Only a pending row, whose projection has not reached the replay boundary, can
 * create a processing slot or hide a playable source.
 */
export interface MotionDeviceEvidence {
  providerId: string;
  deviceId: string;
  deviceType: string;
  deviceName: string | null;
  pending: boolean;
}

// Uploader-supplied types are arbitrary text, so family lookup must not reach inherited keys.
const familyLabels = new Map([
  ["whoop", "WHOOP"],
  ["apple_watch", "Apple Watch"],
  ["iphone", "iPhone"],
  ["amazfit", "Amazfit"],
]);

const fallbackName = "Motion sensor";
const fallbackType = "unknown";

interface DeviceGroup {
  evidence: MotionDeviceEvidence[];
  sources: MotionDeviceSource[];
}

/** Trims optional text and treats blank values as absent. */
function label(value: string | null | undefined): string | null {
  const trimmed = value?.trim();
  return trimmed ? trimmed : null;
}

function firstName(group: DeviceGroup): string | null {
  for (const item of group.evidence) {
    const name = label(item.deviceName);
    if (name) return name;
  }
  for (const item of group.sources) {
    const name = label(item.motionDeviceName);
    if (name) return name;
  }
  return null;
}

/** Use the newest known type for display. */
function deviceType(group: DeviceGroup): string {
  for (const item of group.evidence) {
    const type = label(item.deviceType);
    if (type && type !== fallbackType) return type;
  }
  for (const item of group.sources) {
    const type = label(item.motionDeviceType);
    if (type && type !== fallbackType) return type;
  }
  return group.sources.some((item) => item.providerId === "whoop_ble") ? "whoop" : fallbackType;
}

function sourceDisplayName(group: DeviceGroup): string | null {
  for (const item of [...group.evidence, ...group.sources]) {
    const deviceId = label(item.deviceId);
    if (deviceId && !isOpaqueDeviceIdentifier({ ...item, motionDeviceType: null })) {
      return deviceDisplayName(deviceId);
    }
  }
  return null;
}

function displayName(group: DeviceGroup, type: string): string {
  return firstName(group) ?? familyLabels.get(type) ?? sourceDisplayName(group) ?? fallbackName;
}

/** Raw-motion sources replay first; the earliest usable start breaks ties deterministically. */
function readySource(sources: readonly MotionDeviceSource[]): MotionDeviceSource {
  const [first] = [...sources].sort(
    (left, right) =>
      Number(right.rawRows > 0) - Number(left.rawRows > 0) ||
      left.firstOffsetSeconds - right.firstOffsetSeconds ||
      left.sourceId.localeCompare(right.sourceId),
  );
  if (!first) throw new Error("A ready motion device requires a source usable for replay");
  return first;
}

/**
 * One slot per physical device. A pending evidence row makes the device processing and hides
 * its replay sources even when orientation or partial raw data is already playable. A device
 * with only settled evidence and no source usable for replay gets no slot at all.
 */
export function buildMotionDevices(
  sources: readonly MotionDeviceSource[],
  evidence: readonly MotionDeviceEvidence[],
): MotionDevice[] {
  const exactKey = (identity: MotionDeviceIdentitySource) =>
    JSON.stringify([identity.providerId, identity.deviceId]);
  const identities: MotionDeviceIdentitySource[] = [
    ...evidence.map((item) => ({
      providerId: item.providerId,
      deviceId: item.deviceId,
      motionDeviceType: item.deviceType,
    })),
    ...sources,
  ];
  // Aliases are discovered before grouping, so receipt order cannot split an identity.
  const aliases = new Map<string, string>();
  for (const identity of identities) {
    const exact = exactKey(identity);
    const canonical = motionDeviceKey(identity);
    if (canonical !== exact) aliases.set(exact, canonical);
  }
  const groups = new Map<string, DeviceGroup>();
  const groupFor = (identity: MotionDeviceIdentitySource): DeviceGroup => {
    const exact = exactKey(identity);
    const key = aliases.get(exact) ?? exact;
    const group = groups.get(key) ?? { evidence: [], sources: [] };
    groups.set(key, group);
    return group;
  };
  // Preserve the newest-first receipt order for display metadata.
  for (const item of evidence) {
    groupFor({
      providerId: item.providerId,
      deviceId: item.deviceId,
      motionDeviceType: item.deviceType,
    }).evidence.push(item);
  }
  for (const item of sources) {
    groupFor(item).sources.push(item);
  }

  return [...groups.entries()]
    .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
    .flatMap(([deviceKey, group]): MotionDevice[] => {
      const type = deviceType(group);
      const name = displayName(group, type);
      if (group.evidence.some((item) => item.pending)) {
        return [{ status: "processing", deviceKey, deviceName: name, deviceType: type }];
      }
      if (group.sources.length === 0) return [];
      const source = readySource(group.sources);
      return [
        {
          status: "ready",
          deviceKey,
          deviceName: name,
          deviceType: type,
          sourceId: source.sourceId,
          firstOffsetSeconds: source.firstOffsetSeconds,
        },
      ];
    });
}
