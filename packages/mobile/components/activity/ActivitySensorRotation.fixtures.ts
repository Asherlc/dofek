import type { AppRouterOutputs } from "dofek-server/router";

export const rotationActivityId = "00000000-0000-4000-8000-000000000001";
export const rotationDevices: AppRouterOutputs["activitySensorRotation"]["devices"] = {
  durationSeconds: 60,
  devices: [
    { sourceId: "wrist", label: "Wrist sensor", firstOffsetSeconds: 0 },
    { sourceId: "ankle", label: "Ankle sensor", firstOffsetSeconds: 31 },
  ],
};

export function rotationReplay(
  sourceId: string,
  startOffsetSeconds: number,
): AppRouterOutputs["activitySensorRotation"]["replay"] {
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
        },
      },
      { offsetSeconds: firstOffsetSeconds + 2, pose: null },
    ],
  };
}
