import { describe, expect, it } from "vitest";
import {
  advanceReplayPosition,
  initialReplayPosition,
  replayFrameAt,
  replayWindowOffset,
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
