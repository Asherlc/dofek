import { describe, expect, it } from "vitest";
import {
  buildRotationFrames,
  createRotationFrameBuilder,
  type MotionReading,
} from "./sensor-rotation.ts";

function reading(
  offsetSeconds: number,
  channel: MotionReading["channel"],
  vector: number[],
  units = "",
): MotionReading {
  return { offsetSeconds, channel, vector, units };
}

describe("buildRotationFrames", () => {
  it("uses a recorded orientation over a simultaneous gyro reading", () => {
    const frames = buildRotationFrames(
      [reading(0, "imu", [0, 0, 1, 0, 0, 0]), reading(0, "orientation", [2, 0, 0, 2])],
      0,
      0,
    );
    expect(frames[0]?.pose).toMatchObject({ method: "recorded", headingDegrees: 90 });
    expect(frames[0]?.pose?.faces).toHaveLength(6);
  });

  it("exposes the normalized [w, x, y, z] orientation of each generated pose", () => {
    const frames = buildRotationFrames(
      [reading(0, "orientation", [2, 0, 0, 2]), reading(1, "orientation", [0, 0, 0, 3])],
      0,
      1,
    );
    const half = Math.SQRT1_2;
    expect(frames[0]?.pose?.orientation?.[0]).toBeCloseTo(half);
    expect(frames[0]?.pose?.orientation?.[1]).toBe(0);
    expect(frames[0]?.pose?.orientation?.[2]).toBe(0);
    expect(frames[0]?.pose?.orientation?.[3]).toBeCloseTo(half);
    expect(frames[10]?.pose).toMatchObject({ method: "recorded", rollDegrees: 0, pitchDegrees: 0 });
    expect(frames[10]?.pose?.orientation).toEqual([0, 0, 0, 1]);
  });

  it("projects all six device faces from a recorded orientation across three axes", () => {
    // A 35° roll, −28° pitch and 70° heading, encoded in a quaternion scaled by three.
    const [frame] = buildRotationFrames(
      [
        reading(
          0,
          "orientation",
          [2.148920700840024, 1.11403599657516, -0.06493329444772317, 1.7711147018497067],
        ),
      ],
      0,
      0,
    );

    expect(frame?.pose).toEqual({
      method: "recorded",
      rollDegrees: 35,
      pitchDegrees: -28,
      headingDegrees: 70,
      faces: [
        { face: "left", points: "69,67 44,40 54,30 80,58" },
        { face: "back", points: "20,42 44,40 54,30 31,33" },
        { face: "bottom", points: "69,67 46,70 20,42 44,40" },
        { face: "top", points: "80,58 56,60 31,33 54,30" },
        { face: "front", points: "69,67 46,70 56,60 80,58" },
        { face: "right", points: "46,70 20,42 31,33 56,60" },
      ],
      orientation: expect.any(Array),
    });
    // The scale-3 input normalizes to a unit [w, x, y, z] quaternion.
    const [real, first, second, third] = [
      2.148920700840024, 1.11403599657516, -0.06493329444772317, 1.7711147018497067,
    ];
    const expected = [real, first, second, third].map((value) => value / 3);
    const orientation = frame?.pose?.orientation;
    expect(orientation).toHaveLength(4);
    expected.forEach((value, index) => {
      expect(orientation?.[index]).toBeCloseTo(value, 10);
    });
  });

  it("ignores a gyro reading that repeats the seed timestamp rather than integrating zero elapsed time", () => {
    // Each axis is finite, but the magnitude overflows; integrating zero elapsed time would give NaN.
    const frames = buildRotationFrames(
      [
        reading(0, "imu", [0, 0, 1, 0, 0, 0]),
        reading(0, "imu", [1, 0, 0, Number.MAX_VALUE, Number.MAX_VALUE, Number.MAX_VALUE]),
      ],
      0,
      0,
    );
    expect(frames[0]?.pose).toMatchObject({ method: "estimated", headingDegrees: 0 });
  });

  it("keeps every estimated pose at unit norm across a long gyro integration", () => {
    const readings = Array.from({ length: 3001 }, (_, index) =>
      reading(index / 100, "imu", [3, -4, 10, 61, -47, 22]),
    );
    const frames = buildRotationFrames(readings, 0, 30);
    expect(frames).toHaveLength(301);
    for (const frame of frames) {
      expect(frame.pose?.method).toBe("estimated");
      const orientation = frame.pose?.orientation;
      if (!orientation) throw new Error("Expected an estimated pose");
      expect(Math.abs(Math.hypot(...orientation) - 1)).toBeLessThanOrEqual(4 * Number.EPSILON);
    }
  });

  it("integrates rotation at native timestamps and leaves gaps empty", () => {
    const samples = Array.from({ length: 21 }, (_, index) =>
      reading(index / 20, "imu", [0, 0, 1, 0, 0, Math.PI / 2]),
    );
    const frames = buildRotationFrames([...samples, reading(2, "imu", [0, 0, 1, 0, 0, 0])], 0, 2);

    expect(frames[10]?.pose).toMatchObject({ method: "estimated", headingDegrees: 90 });
    expect(frames[15]?.pose).toBeNull();
    expect(frames[20]?.pose).toMatchObject({ method: "estimated", headingDegrees: 0 });
  });

  it("initializes split gyroscope readings with recent acceleration and converts degrees", () => {
    const gyro = Array.from({ length: 11 }, (_, index) =>
      reading(index / 10, "gyroscope", [0, 0, 90], "deg/s"),
    );
    const frames = buildRotationFrames(
      [reading(0, "accelerometer", [0, 0, 980.665], "cm/s²"), ...gyro],
      0,
      1,
    );

    expect(frames[10]?.pose).toMatchObject({ method: "estimated", headingDegrees: 90 });
  });

  it("integrates local angular rates about all axes from an inclined starting pose", () => {
    const gravity = [0.4694715627858908, 0.5064379337967576, 0.7232683256904344];
    const gyro = Array.from({ length: 5 }, (_, index) =>
      reading(
        index / 4,
        "gyroscope",
        [0.6, -0.8, 1.2].map((rate) => (rate * 180) / Math.PI),
        "deg/s",
      ),
    );
    const frames = buildRotationFrames([reading(0, "accel", gravity), ...gyro], 0, 1.3);

    expect(frames[0]?.pose).toMatchObject({
      method: "estimated",
      rollDegrees: 35,
      pitchDegrees: -28,
      headingDegrees: 0,
    });
    expect(frames[10]?.pose).toMatchObject({
      method: "estimated",
      rollDegrees: -102,
      pitchDegrees: -71,
      headingDegrees: 179,
    });
    expect(frames[13]?.pose).toBeNull();
  });

  it("shows tilt with no heading and rejects unknown units and invalid vectors", () => {
    const frames = buildRotationFrames(
      [
        reading(0, "accel", [0, 1, 0]),
        reading(0, "orientation", [0, 0, 0, 0]),
        reading(1, "accelerometer", [0, 1, 0], "unknown"),
        reading(1, "imu", [0, 0, Number.NaN, Number.NaN, 0, 0]),
      ],
      0,
      1,
    );

    expect(frames[0]?.pose).toMatchObject({
      method: "tilt",
      rollDegrees: 90,
      headingDegrees: null,
    });
    expect(frames[10]?.pose).toBeNull();
  });

  it.each([
    reading(0, "orientation", [1, 0, 0]),
    reading(0, "orientation", [1, 0, 0, 0, 0]),
    reading(0, "orientation", [1, 0, 0, Number.POSITIVE_INFINITY]),
    reading(0, "accel", [0, 0, 0]),
    reading(0, "accel", [0, 0, 1, 0]),
    reading(0, "imu", [0, 0, 1, 0, 0]),
    reading(0, "imu", [0, 0, 1, 0, 0, 0, 0]),
    reading(0, "accel", [Number.NaN, 0, 1]),
    reading(0, "accel", [0, Number.NaN, 1]),
  ])("leaves the pose empty for an invalid $channel reading ($vector)", (sample) => {
    expect(buildRotationFrames([sample], 0, 0)).toEqual([{ offsetSeconds: 0, pose: null }]);
  });

  it.each([
    reading(0.3, "gyroscope", [0, 0, 90], "deg/s"),
    reading(0.2, "gyroscope", [0, 0, 90], "rad/s"),
    reading(0.2, "gyroscope", [0, 0, 90, 0], "deg/s"),
    reading(0.2, "gyroscope", [0, 0, Number.NaN], "deg/s"),
  ])(
    "keeps tilt when $channel cannot initialize an estimate ($offsetSeconds s, $units, $vector)",
    (gyro) => {
      const frames = buildRotationFrames([reading(0, "accel", [0, 0, 1]), gyro], 0, 0.3);

      expect(frames[2]?.pose).toMatchObject({ method: "tilt", headingDegrees: null });
      expect(frames[3]?.pose).toBeNull();
    },
  );

  it("prefers fresh recorded orientation and falls back to tilt through the gap cutoff", () => {
    const frames = buildRotationFrames(
      [reading(0, "orientation", [1, 0, 0, 0]), reading(0.1, "accel", [1, 0, 0])],
      0.25,
      0.4,
    );

    expect(frames[0]?.pose?.method).toBe("recorded");
    expect(frames[1]?.pose).toMatchObject({ method: "tilt", pitchDegrees: -90 });
    expect(frames[2]?.pose).toBeNull();
  });

  it("uses preceding tilt while resetting the heading estimate at the replay window start", () => {
    const rate = Math.PI / 2;
    const frames = buildRotationFrames(
      [
        reading(29.8, "imu", [0, 0, 1, 0, 0, rate]),
        reading(29.95, "imu", [0, 0, 1, 0, 0, rate]),
        reading(30, "imu", [0, 0, 0, 0, 0, rate]),
        reading(30.1, "imu", [0, 0, 0, 0, 0, rate]),
      ],
      30,
      30.1,
    );

    expect(frames[0]?.pose).toMatchObject({ method: "estimated", headingDegrees: 0 });
    expect(frames[1]?.pose).toMatchObject({ method: "estimated", headingDegrees: 9 });
  });

  it("keeps frames within the requested range including a short final interval", () => {
    const frames = buildRotationFrames([reading(30.02, "orientation", [1, 0, 0, 0])], 30, 30.02);
    expect(frames.map((frame) => frame.offsetSeconds)).toEqual([30, 30.02]);
    expect(frames[0]?.pose).toBeNull();
    expect(frames[1]?.pose?.method).toBe("recorded");
    expect(buildRotationFrames([], 0, 30)).toHaveLength(301);
  });

  it("continues an estimated pose across consecutive pages and resets after a recording gap", () => {
    const rate = Math.PI / 180;
    const first = createRotationFrameBuilder(0, 30);
    for (let index = 0; index <= 300; index++) {
      first.add(reading(index / 10, "imu", [0, 0, 1, 0, 0, rate]));
    }
    const initial = first.finish();
    const second = createRotationFrameBuilder(30, 31, initial.state);
    second.add(reading(30.1, "imu", [0, 0, 1, 0, 0, rate]));
    second.add(reading(30.9, "imu", [0, 0, 1, 0, 0, rate]));
    const next = second.finish().frames;

    expect(initial.frames.at(-1)?.pose).toMatchObject({ headingDegrees: 30 });
    expect(next[0]).toMatchObject({
      offsetSeconds: 30.1,
      pose: { method: "estimated", headingDegrees: 30 },
    });
    expect(next[4]?.pose).toBeNull();
    expect(next[8]?.pose).toMatchObject({ method: "estimated", headingDegrees: 0 });
  });
});
