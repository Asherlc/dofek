import { describe, expect, it, vi } from "vitest";
import {
  advanceReplayPosition,
  initialReplayPosition,
  loadRotationFrames,
  loadRotationTimeline,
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

  it("loads the complete timeline in bounded batches and preserves boundary poses and gaps", async () => {
    const requested: number[] = [];
    const frames = await loadRotationFrames(
      120.25,
      async (offsetSeconds) => {
        requested.push(offsetSeconds);
        await Promise.resolve();
        if (offsetSeconds === 0) {
          expect(requested).toEqual([0, 30, 60, 90]);
          return { frames: [{ offsetSeconds: 30, pose: "end of first segment" }] };
        }
        if (offsetSeconds === 30) {
          return {
            frames: [
              { offsetSeconds: 30, pose: null },
              { offsetSeconds: 31, pose: null },
              { offsetSeconds: 60, pose: "end of second segment" },
            ],
          };
        }
        if (offsetSeconds === 120) {
          return { frames: [{ offsetSeconds: 120.25, pose: "last pose" }] };
        }
        return { frames: [{ offsetSeconds, pose: "next pose" }] };
      },
      new AbortController().signal,
    );

    expect(requested).toEqual([0, 30, 60, 90, 120]);
    expect(replayFrameAt(frames, 30)?.pose).toBe("end of first segment");
    expect(replayFrameAt(frames, 31)?.pose).toBeNull();
    expect(frames.filter((frame) => frame.offsetSeconds === 60).map((frame) => frame.pose)).toEqual(
      ["next pose"],
    );
    expect(replayFrameAt(frames, 120.25)?.pose).toBe("last pose");
  });

  it("rejects the load with the original error and cancels the other requests in the batch", async () => {
    const requestSignals: AbortSignal[] = [];
    await expect(
      loadRotationFrames(
        31,
        async (offsetSeconds, requestSignal) => {
          if (offsetSeconds === 30) throw new Error("Replay unavailable");
          requestSignals.push(requestSignal);
          return new Promise<{ frames: { offsetSeconds: number; pose: string }[] }>(() => {});
        },
        new AbortController().signal,
      ),
    ).rejects.toThrow("Replay unavailable");
    expect(requestSignals).toMatchObject([{ aborted: true }]);
  });

  it("stops after an in-flight batch even when its transport resolves after cancellation", async () => {
    const controller = new AbortController();
    const requested: number[] = [];
    const loading = loadRotationFrames(
      150,
      async (offsetSeconds, requestSignal) => {
        requested.push(offsetSeconds);
        await Promise.resolve();
        if (offsetSeconds === 0) {
          controller.abort();
          expect(requestSignal.aborted).toBe(true);
        }
        return { frames: [{ offsetSeconds, pose: null }] };
      },
      controller.signal,
    );

    await expect(loading).rejects.toMatchObject({ name: "AbortError" });
    expect(requested).toEqual([0, 30, 60, 90]);
  });

  it("loads the next timeline page only after the previous page provides its cursor", async () => {
    const requested: (number | undefined)[] = [];
    const frames = await loadRotationTimeline(
      async (cursor: number | undefined) => {
        requested.push(cursor);
        return {
          frames: [{ offsetSeconds: cursor ?? 0, pose: "pose" }],
          nextCursor: cursor === undefined ? 120 : null,
        };
      },
      new AbortController().signal,
      vi.fn(),
    );
    expect(requested).toEqual([undefined, 120]);
    expect(frames.map((frame) => frame.offsetSeconds)).toEqual([0, 120]);
  });

  it("times out a stalled request and aborts its transport", async () => {
    vi.useFakeTimers();
    try {
      const requestSignals: AbortSignal[] = [];
      const loading = loadRotationTimeline(
        (_cursor, signal) => {
          requestSignals.push(signal);
          return new Promise<never>(() => {});
        },
        new AbortController().signal,
        vi.fn(),
      );
      const rejection = expect(loading).rejects.toThrow("Rotation replay took too long to load.");
      await vi.advanceTimersByTimeAsync(120_000);
      await rejection;
      expect(requestSignals).toMatchObject([{ aborted: true }]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not dispatch a page cancelled before its request starts", async () => {
    const controller = new AbortController();
    const loadPage = vi.fn().mockResolvedValue({ frames: [], nextCursor: null });
    const loading = loadRotationTimeline(loadPage, controller.signal, vi.fn());
    controller.abort();
    await expect(loading).rejects.toMatchObject({ name: "AbortError" });
    expect(loadPage).not.toHaveBeenCalled();
  });

  it("restarts with the legacy endpoint if an older replica cannot serve a later page", async () => {
    const loadLegacy = vi.fn().mockResolvedValue([{ offsetSeconds: 0, pose: "legacy" }]);
    const frames = await loadRotationTimeline(
      async (cursor: number | undefined) => {
        if (cursor !== undefined) {
          throw Object.assign(
            new Error('No procedure found on path "activitySensorRotation.timelinePage"'),
            {
              data: { code: "NOT_FOUND" },
            },
          );
        }
        return { frames: [{ offsetSeconds: 0, pose: "continuous" }], nextCursor: 120 };
      },
      new AbortController().signal,
      loadLegacy,
    );
    expect(loadLegacy).toHaveBeenCalledOnce();
    expect(frames).toEqual([{ offsetSeconds: 0, pose: "legacy" }]);
  });

  it("keeps an activity ownership error visible instead of falling back", async () => {
    const loadLegacy = vi.fn();
    await expect(
      loadRotationTimeline(
        async () => {
          throw Object.assign(new Error("Activity not found."), { data: { code: "NOT_FOUND" } });
        },
        new AbortController().signal,
        loadLegacy,
      ),
    ).rejects.toThrow("Activity not found.");
    expect(loadLegacy).not.toHaveBeenCalled();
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

/** The pod's faces are neutral and dark; fabric and clasp are lit or warm. */
function isNeutralPodFill(fill: string): boolean {
  return (
    fill.slice(1, 3) === fill.slice(3, 5) &&
    fill.slice(3, 5) === fill.slice(5, 7) &&
    Number.parseInt(fill.slice(1, 3), 16) < 0x40
  );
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

  it("projects the identity pose to a fixed set of visible faces with known corner positions", () => {
    const polygons = rotationBandPolygons([1, 0, 0, 0]);
    expect(polygons).toHaveLength(27);
    expect(polygons.find(({ points }) => points.startsWith("31.1,37.2"))?.fill).toBe("#7e848c");
    expect(polygons.find(({ points }) => points.startsWith("57.7,29.4"))?.fill).toBe("#f0e7d6");
  });

  it("draws the pod after the fabric when its up axis faces the viewer", () => {
    const polygons = rotationBandPolygons([1, 0, 0, 0]);
    // The top and the two visible side faces are the pod's last three polygons.
    expect(polygons.slice(-3).every(({ fill }) => isNeutralPodFill(fill))).toBe(true);
    expect(isNeutralPodFill(polygons[0]?.fill ?? "")).toBe(false);
  });

  it("shows a pod bevel face that points toward a diagonal camera", () => {
    // Rotates the local diagonal (0, 1, -1) onto the camera direction (1, 1, 11/12).
    const halfSqrt = Math.SQRT1_2;
    const diagonalCamera: [number, number, number, number] = [
      Math.hypot(1, 1, 11 / 12) + halfSqrt * (1 - 11 / 12),
      halfSqrt * (1 + 11 / 12),
      -halfSqrt,
      -halfSqrt,
    ];
    const pod = rotationBandPolygons(diagonalCamera).filter(({ fill }) => isNeutralPodFill(fill));
    expect(pod.length).toBeGreaterThan(0);
  });

  it("draws the pod first when its up axis faces away from the viewer", () => {
    // A half turn about y points the pod's up axis away from the viewer.
    const polygons = rotationBandPolygons([0, 0, 1, 0]);
    expect(polygons[0]?.fill).toBe("#212121");
    expect(polygons).toHaveLength(27);
  });

  it("keeps the visible pod side faces low on screen under a half turn about y", () => {
    // The pod top, now at -z, is culled; the pod's side faces remain and sit low on screen.
    const pod = rotationBandPolygons([0, 0, 1, 0]).filter(({ fill }) => isNeutralPodFill(fill));
    const lowest = Math.max(
      ...pod.flatMap(({ points }) => parsePoints(points).map((point) => point.y)),
    );
    expect(lowest).toBeGreaterThan(76);
  });

  it("keeps the pod top centered under a quarter turn about z, since the z axis stays fixed", () => {
    const polygons = rotationBandPolygons([Math.SQRT1_2, 0, 0, Math.SQRT1_2]);
    const pod = polygons.find(({ points }) => {
      const center = centroid(points);
      return Math.abs(center.x - 50) < 0.2 && Math.abs(center.y - 29.36) < 0.2;
    });
    expect(pod).toBeDefined();
  });

  it("treats a scaled quaternion the same as its unit form", () => {
    expect(rotationBandPolygons([2, 0, 0, 0])).toEqual(rotationBandPolygons([1, 0, 0, 0]));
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
