import type { AppRouterOutputs } from "dofek-server/router";

type Inventory = AppRouterOutputs["activitySensorRotation"]["devices"];
type Replay = AppRouterOutputs["activitySensorRotation"]["replay"];

export const rotationActivityId = "00000000-0000-4000-8000-000000000001";
export const wristKey = "wrist";
export const ankleKey = "ankle";

const legacyDevices: Inventory["devices"] = [
  { sourceId: "wrist", label: "Wrist sensor", firstOffsetSeconds: 0 },
  { sourceId: "ankle", label: "Ankle sensor", firstOffsetSeconds: 31 },
];

/** Normalized [w, x, y, z] for a yaw (heading) and pitch, in degrees, in server frame order. */
export function poseQuaternion(
  headingDegrees: number,
  pitchDegrees: number,
): [number, number, number, number] {
  const yaw = (headingDegrees * Math.PI) / 360;
  const pitch = (pitchDegrees * Math.PI) / 360;
  return [
    Math.cos(yaw) * Math.cos(pitch),
    -Math.sin(yaw) * Math.sin(pitch),
    Math.cos(yaw) * Math.sin(pitch),
    Math.sin(yaw) * Math.cos(pitch),
  ];
}

export const rotationDevices: Inventory = {
  durationSeconds: 60,
  devices: legacyDevices,
  motionDevices: [
    {
      status: "ready",
      deviceKey: wristKey,
      deviceName: "Left strap",
      deviceType: "whoop",
      sourceId: "wrist",
      firstOffsetSeconds: 0,
    },
    {
      status: "ready",
      deviceKey: ankleKey,
      deviceName: "Ankle sensor",
      deviceType: "unknown",
      sourceId: "ankle",
      firstOffsetSeconds: 31,
    },
  ],
};

export const processingRotationDevices: Inventory = {
  durationSeconds: 60,
  devices: legacyDevices,
  motionDevices: [
    { status: "processing", deviceKey: wristKey, deviceName: "Left strap", deviceType: "whoop" },
    {
      status: "ready",
      deviceKey: ankleKey,
      deviceName: "Ankle sensor",
      deviceType: "unknown",
      sourceId: "ankle",
      firstOffsetSeconds: 31,
    },
  ],
};

/** Older servers send only `devices`; the client supplies the generic type and existing label. */
export const legacyRotationDevices: Inventory = { durationSeconds: 60, devices: legacyDevices };

export function rotationReplay(sourceId: string, startOffsetSeconds: number): Replay {
  const isAnkle = sourceId === "ankle";
  const endOffsetSeconds = startOffsetSeconds + 30;
  const firstOffsetSeconds = isAnkle ? Math.max(31, startOffsetSeconds) : startOffsetSeconds;
  const emptyFrame = { offsetSeconds: startOffsetSeconds, pose: null };
  if (firstOffsetSeconds > endOffsetSeconds) {
    return { sourceId, startOffsetSeconds, endOffsetSeconds, frames: [emptyFrame] };
  }
  return {
    sourceId,
    startOffsetSeconds,
    endOffsetSeconds,
    frames: [
      ...(firstOffsetSeconds > startOffsetSeconds ? [emptyFrame] : []),
      {
        offsetSeconds: firstOffsetSeconds,
        pose: {
          method: isAnkle ? "tilt" : "recorded",
          rollDegrees: isAnkle ? 45 : 0,
          pitchDegrees: 5,
          headingDegrees: isAnkle ? null : 30,
          faces: [
            { face: "front", points: "16,46 58,59 58,75 16,62" },
            { face: "right", points: "58,59 87,40 87,56 58,75" },
            { face: "top", points: "16,46 45,27 87,40 58,59" },
          ],
          ...(isAnkle ? {} : { orientation: poseQuaternion(30, 5) }),
        },
      },
      { offsetSeconds: firstOffsetSeconds + 2, pose: null },
    ],
  };
}
