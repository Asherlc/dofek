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
  return {
    sourceId,
    startOffsetSeconds,
    endOffsetSeconds: startOffsetSeconds + 30,
    frames: [
      {
        offsetSeconds: startOffsetSeconds + (sourceId === "ankle" ? 1 : 0),
        pose: {
          method: sourceId === "ankle" ? "tilt" : "recorded",
          rollDegrees: sourceId === "ankle" ? 45 : 0,
          pitchDegrees: 5,
          headingDegrees: sourceId === "ankle" ? null : 30,
          faces: [
            { face: "front", points: "16,46 58,59 58,75 16,62" },
            { face: "right", points: "58,59 87,40 87,56 58,75" },
            { face: "top", points: "16,46 45,27 87,40 58,59" },
          ],
        },
      },
      { offsetSeconds: startOffsetSeconds + 2, pose: null },
    ],
  };
}
