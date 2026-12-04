import type {
  RotationEstimatorState,
  RotationFrame,
  RotationPose,
} from "../contracts/activity-sensor-rotation.ts";

export interface MotionReading {
  offsetSeconds: number;
  channel: "accel" | "imu" | "accelerometer" | "gyroscope" | "orientation";
  vector: number[];
  units: string;
}

type Vector = readonly [number, number, number];
type Quaternion = [number, number, number, number];
type TimedPose = { offset: number; orientation: Quaternion };

const radiansToDegrees = 180 / Math.PI;
export const maximumRotationGapSeconds = 0.25;

function normalizeQuaternion(values: readonly number[]): Quaternion | null {
  const [real, first, second, third] = values;
  if (
    values.length !== 4 ||
    real === undefined ||
    first === undefined ||
    second === undefined ||
    third === undefined
  )
    return null;
  const magnitude = Math.hypot(real, first, second, third);
  if (magnitude === 0 || !Number.isFinite(magnitude)) return null;
  return [real / magnitude, first / magnitude, second / magnitude, third / magnitude];
}

function vectorAt(values: number[], index: number): Vector | null {
  const [first, second, third] = values.slice(index, index + 3);
  if (
    first === undefined ||
    second === undefined ||
    third === undefined ||
    !Number.isFinite(first) ||
    !Number.isFinite(second) ||
    !Number.isFinite(third)
  )
    return null;
  return [first, second, third];
}

function tiltOrientation(acceleration: Vector): Quaternion | null {
  const [forward, sideways, vertical] = acceleration;
  if (forward === 0 && sideways === 0 && vertical === 0) return null;
  const halfRoll = Math.atan2(sideways, vertical) / 2;
  const halfPitch = Math.atan2(-forward, Math.hypot(sideways, vertical)) / 2;
  const rollCosine = Math.cos(halfRoll);
  const rollSine = Math.sin(halfRoll);
  const pitchCosine = Math.cos(halfPitch);
  const pitchSine = Math.sin(halfPitch);
  return [
    rollCosine * pitchCosine,
    rollSine * pitchCosine,
    rollCosine * pitchSine,
    -rollSine * pitchSine,
  ];
}

function multiply(left: Quaternion, right: Quaternion): Quaternion {
  const [leftReal, leftFirst, leftSecond, leftThird] = left;
  const [rightReal, rightFirst, rightSecond, rightThird] = right;
  return [
    leftReal * rightReal -
      leftFirst * rightFirst -
      leftSecond * rightSecond -
      leftThird * rightThird,
    leftReal * rightFirst +
      leftFirst * rightReal +
      leftSecond * rightThird -
      leftThird * rightSecond,
    leftReal * rightSecond -
      leftFirst * rightThird +
      leftSecond * rightReal +
      leftThird * rightFirst,
    leftReal * rightThird +
      leftFirst * rightSecond -
      leftSecond * rightFirst +
      leftThird * rightReal,
  ];
}

function integrate(orientation: Quaternion, rate: Vector, elapsed: number): Quaternion {
  const [first, second, third] = rate;
  const magnitude = Math.hypot(first, second, third);
  if (magnitude === 0) return orientation;
  const halfAngle = (magnitude * elapsed) / 2;
  const scale = Math.sin(halfAngle) / magnitude;
  return multiply(orientation, [Math.cos(halfAngle), first * scale, second * scale, third * scale]);
}

const vertices: readonly Vector[] = [
  [-1, -0.65, -0.25],
  [1, -0.65, -0.25],
  [1, 0.65, -0.25],
  [-1, 0.65, -0.25],
  [-1, -0.65, 0.25],
  [1, -0.65, 0.25],
  [1, 0.65, 0.25],
  [-1, 0.65, 0.25],
];
const cuboidFaces = [
  { face: "bottom", vertices: [0, 1, 2, 3] },
  { face: "top", vertices: [4, 5, 6, 7] },
  { face: "front", vertices: [0, 1, 5, 4] },
  { face: "back", vertices: [2, 3, 7, 6] },
  { face: "left", vertices: [0, 3, 7, 4] },
  { face: "right", vertices: [1, 2, 6, 5] },
] as const;

function cuboid(orientation: Quaternion): RotationPose["faces"] {
  const [real, first, second, third] = orientation;
  const conjugate: Quaternion = [real, -first, -second, -third];
  const points = vertices.map(([forward, sideways, vertical]) => {
    const [, worldX, worldY, worldZ] = multiply(
      multiply(orientation, [0, forward, sideways, vertical]),
      conjugate,
    );
    return {
      screen: `${Math.round(50 + 22 * (worldX - worldY))},${Math.round(50 + 11 * (worldX + worldY) - 24 * worldZ)}`,
      depth: worldX + worldY + (11 / 12) * worldZ,
    };
  });
  return cuboidFaces
    .map(({ face, vertices: corners }) => {
      const selected = corners.map((index) => points[index]);
      return {
        face,
        points: selected.map((point) => point?.screen).join(" "),
        depth: selected.reduce((total, point) => total + (point?.depth ?? 0), 0),
      };
    })
    .sort((left, right) => left.depth - right.depth)
    .map(({ face, points: polygon }) => ({ face, points: polygon }));
}

function displayPose(orientation: Quaternion, method: RotationPose["method"]): RotationPose {
  const [real, first, second, third] = orientation;
  const roll = Math.atan2(2 * (real * first + second * third), 1 - 2 * (first ** 2 + second ** 2));
  const pitch = Math.asin(Math.max(-1, Math.min(1, 2 * (real * second - third * first))));
  const heading = Math.atan2(
    2 * (real * third + first * second),
    1 - 2 * (second ** 2 + third ** 2),
  );
  return {
    method,
    rollDegrees: Math.round(roll * radiansToDegrees),
    pitchDegrees: Math.round(pitch * radiansToDegrees),
    headingDegrees: method === "tilt" ? null : Math.round(heading * radiansToDegrees),
    faces: cuboid(orientation),
    orientation: [real, first, second, third],
  };
}

function accelerationReading({ channel, vector, units }: MotionReading): Vector | null {
  if (channel === "imu" && vector.length === 6) return vectorAt(vector, 0);
  if (
    vector.length === 3 &&
    (channel === "accel" || (channel === "accelerometer" && units === "cm/s²"))
  ) {
    // Tilt depends on direction, which is unchanged by scaling to standard gravity.
    return vectorAt(vector, 0);
  }
  return null;
}

function angularRate({ channel, vector, units }: MotionReading): Vector | null {
  if (channel === "imu" && vector.length === 6) return vectorAt(vector, 3);
  if (channel !== "gyroscope" || units !== "deg/s" || vector.length !== 3) return null;
  const rate = vectorAt(vector, 0);
  if (!rate) return null;
  return [rate[0] / radiansToDegrees, rate[1] / radiansToDegrees, rate[2] / radiansToDegrees];
}

function recent(pose: TimedPose | undefined, offsetSeconds: number): pose is TimedPose {
  return pose !== undefined && offsetSeconds - pose.offset <= maximumRotationGapSeconds;
}

function applyReading(
  state: RotationEstimatorState,
  reading: MotionReading,
  startOffsetSeconds: number,
) {
  const offset = reading.offsetSeconds;
  const vector = accelerationReading(reading);
  const inclination = vector ? tiltOrientation(vector) : null;
  if (inclination) state.tilt = { offset, orientation: inclination };

  const measured = reading.channel === "orientation" ? normalizeQuaternion(reading.vector) : null;
  if (measured) state.recorded = { offset, orientation: measured };

  // A standalone window can include preceding readings to seed tilt or recorded orientation.
  if (offset < startOffsetSeconds) return;
  const rate = angularRate(reading);
  if (!rate) return;
  if (recent(state.estimated, offset)) {
    const elapsed = offset - state.estimated.offset;
    if (elapsed > 0) {
      const next = normalizeQuaternion(integrate(state.estimated.orientation, rate, elapsed));
      state.estimated = next ? { offset, orientation: next } : undefined;
    }
  } else {
    state.estimated = recent(state.tilt, offset)
      ? { offset, orientation: state.tilt.orientation }
      : undefined;
  }
}

function poseAt(state: RotationEstimatorState, offsetSeconds: number): RotationPose | null {
  if (recent(state.recorded, offsetSeconds))
    return displayPose(state.recorded.orientation, "recorded");
  if (recent(state.estimated, offsetSeconds))
    return displayPose(state.estimated.orientation, "estimated");
  if (recent(state.tilt, offsetSeconds)) return displayPose(state.tilt.orientation, "tilt");
  return null;
}

/** Consumes ordered readings for one device. The previous page already rendered its endpoint. */
export function createRotationFrameBuilder(
  startOffsetSeconds: number,
  endOffsetSeconds: number,
  previousState?: RotationEstimatorState,
) {
  const state: RotationEstimatorState = { ...previousState };
  const frames: RotationFrame[] = [];
  const frameIntervals = Math.ceil((endOffsetSeconds - startOffsetSeconds) * 10);
  let frameIndex = previousState ? 1 : 0;

  function renderFrames(until: number, inclusive: boolean) {
    while (frameIndex <= frameIntervals) {
      const offsetSeconds = Math.min(endOffsetSeconds, startOffsetSeconds + frameIndex / 10);
      if (offsetSeconds > until || (!inclusive && offsetSeconds === until)) break;
      frames.push({ offsetSeconds, pose: poseAt(state, offsetSeconds) });
      frameIndex++;
    }
  }

  return {
    add(reading: MotionReading) {
      renderFrames(reading.offsetSeconds, false);
      applyReading(state, reading, startOffsetSeconds);
    },
    finish() {
      renderFrames(endOffsetSeconds, true);
      return { frames, state };
    },
  };
}

/** Readings are ordered by timestamp and belong to one device and replay window. */
export function buildRotationFrames(
  readings: readonly MotionReading[],
  startOffsetSeconds: number,
  endOffsetSeconds: number,
): RotationFrame[] {
  const builder = createRotationFrameBuilder(startOffsetSeconds, endOffsetSeconds);
  for (const reading of readings) {
    if (reading.offsetSeconds > endOffsetSeconds) break;
    builder.add(reading);
  }
  return builder.finish().frames;
}
