import { describe, expect, it } from "vitest";
import {
  advanceReplayPosition,
  initialReplayPosition,
  motionDeviceTypeLabel,
  replayFrameAt,
  replayWindowOffset,
  rotationBandPolygons,
} from "./replay.ts";

describe("sensor rotation playback", () => {
  it("starts at the first visible sample and keeps its window when rounding crosses a boundary", () => {
    expect(initialReplayPosition(14.01, 60)).toBe(14.1);
    expect(initialReplayPosition(29.99, 60)).toBe(30);
    expect(initialReplayPosition(29.99, 29.99)).toBe(29.99);
    expect(replayWindowOffset(30, 29.99, 60)).toBe(0);
    expect(replayWindowOffset(30.1, 29.99, 60)).toBe(30);
    expect(replayWindowOffset(60, 29.99, 60)).toBe(30);
    expect(replayWindowOffset(60, 29.99, 61)).toBe(60);
  });

  it("advances one tick and clamps the last tick to the exact end", () => {
    expect(advanceReplayPosition(0.2, 1)).toBe(0.3);
    expect(advanceReplayPosition(0.2, 0.25)).toBe(0.25);
    expect(advanceReplayPosition(0.2, 0.3)).toBe(0.3);
  });

  it("selects the newest frame at the position, including frames with no pose", () => {
    const first = { offsetSeconds: 0.1, pose: "first" };
    const missing = { offsetSeconds: 0.2, pose: null };
    const last = { offsetSeconds: 0.3, pose: "last" };
    const frames = [first, missing, last];

    expect(replayFrameAt([], 0.3)).toBeUndefined();
    expect(replayFrameAt(frames, 0)).toBeUndefined();
    expect(replayFrameAt(frames, 0.1)).toBe(first);
    expect(replayFrameAt(frames, 0.25)).toBe(missing);
    expect(replayFrameAt(frames, 0.3 - 1e-9)).toBe(last);
  });
});

function parsePoints(points: string): { x: number; y: number }[] {
  return points.split(" ").map((pair) => {
    const [x = Number.NaN, y = Number.NaN] = pair.split(",").map(Number);
    return { x, y };
  });
}

function centroid(points: string): { x: number; y: number } {
  const parsed = parsePoints(points);
  return {
    x: parsed.reduce((total, point) => total + point.x, 0) / parsed.length,
    y: parsed.reduce((total, point) => total + point.y, 0) / parsed.length,
  };
}

/** Deterministic unit quaternions, so fit checks are repeatable. */
function sampleOrientations(count: number): [number, number, number, number][] {
  let seed = 7;
  const next = () => {
    seed = (seed * 1103515245 + 12345) % 2147483648;
    return (seed / 2147483648) * 2 - 1;
  };
  return Array.from({ length: count }, () => {
    const [w = 0, x = 0, y = 0, z = 0] = [next(), next(), next(), next()];
    const magnitude = Math.hypot(w, x, y, z) || 1;
    return [w / magnitude, x / magnitude, y / magnitude, z / magnitude];
  });
}

describe("WHOOP band projection", () => {
  it("centers the sensor pod on top at +Z in the identity pose with a neutral dark fill", () => {
    const polygons = rotationBandPolygons([1, 0, 0, 0]);
    // The local top at z = 0.86 projects to (50, 50 - 24 × 0.86), with symmetric corners.
    const pod = polygons.find(({ points }) => {
      const center = centroid(points);
      return Math.abs(center.x - 50) < 0.2 && Math.abs(center.y - 29.36) < 0.2;
    });
    expect(pod).toBeDefined();
    const [red = 0, green = 0, blue = 0] = [1, 3, 5].map((index) =>
      Number.parseInt(pod?.fill.slice(index, index + 2) ?? "00", 16),
    );
    expect(red).toBe(green);
    expect(green).toBe(blue);
    expect(red).toBeLessThan(0x40);
  });

  it("keeps the band inside the 100 by 100 viewBox for sampled rotations", () => {
    for (const orientation of sampleOrientations(300)) {
      for (const polygon of rotationBandPolygons(orientation)) {
        for (const point of parsePoints(polygon.points)) {
          expect(point.x).toBeGreaterThanOrEqual(0);
          expect(point.x).toBeLessThanOrEqual(100);
          expect(point.y).toBeGreaterThanOrEqual(0);
          expect(point.y).toBeLessThanOrEqual(100);
        }
      }
    }
  });

  it("draws graphite fabric with warm edge highlights rather than a monochrome solid", () => {
    const fills = rotationBandPolygons([1, 0, 0, 0]).map(({ fill }) => fill);
    const red = (fill: string) => Number.parseInt(fill.slice(1, 3), 16);
    const blue = (fill: string) => Number.parseInt(fill.slice(5, 7), 16);
    expect(fills.some((fill) => red(fill) > blue(fill))).toBe(true);
    expect(fills.some((fill) => red(fill) < 0x60)).toBe(true);
    expect(new Set(fills).size).toBeGreaterThan(4);
  });

  it("is deterministic for the same pose", () => {
    const orientation: [number, number, number, number] = [0.8, 0.1, -0.5, 0.3];
    expect(rotationBandPolygons(orientation)).toEqual(rotationBandPolygons(orientation));
  });
});

describe("motion device type labels", () => {
  it("names known types and humanizes unknown ones without inherited lookups", () => {
    expect(motionDeviceTypeLabel("whoop")).toBe("WHOOP strap");
    expect(motionDeviceTypeLabel("apple_watch")).toBe("Apple Watch");
    expect(motionDeviceTypeLabel("iphone")).toBe("iPhone");
    expect(motionDeviceTypeLabel("unknown")).toBe("Motion sensor");
    expect(motionDeviceTypeLabel("legacy_uploader")).toBe("Legacy uploader");
    expect(motionDeviceTypeLabel("constructor")).toBe("Constructor");
    expect(motionDeviceTypeLabel("")).toBe("Motion sensor");
  });
});
