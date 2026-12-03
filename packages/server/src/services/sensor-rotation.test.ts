import { describe, expect, it } from "vitest";
import { buildRotationFrames, type MotionReading } from "./sensor-rotation.ts";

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

  it("keeps frames within the requested range including a short final interval", () => {
    const frames = buildRotationFrames([reading(30.02, "orientation", [1, 0, 0, 0])], 30, 30.02);
    expect(frames.map((frame) => frame.offsetSeconds)).toEqual([30, 30.02]);
    expect(frames[0]?.pose).toBeNull();
    expect(frames[1]?.pose?.method).toBe("recorded");
    expect(buildRotationFrames([], 0, 30)).toHaveLength(301);
  });
});
