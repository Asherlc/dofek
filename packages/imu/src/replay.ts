export const rotationWindowSeconds = 30;
export const rotationReplayTickMilliseconds = 100;

export function initialReplayPosition(firstOffsetSeconds: number, durationSeconds: number): number {
  return Math.min(durationSeconds, Math.ceil(firstOffsetSeconds * 10) / 10);
}

export function replayWindowOffset(
  positionSeconds: number,
  firstOffsetSeconds: number,
  durationSeconds: number,
): number {
  // A first sample immediately before a boundary can round into the next window.
  const windowPosition =
    positionSeconds === initialReplayPosition(firstOffsetSeconds, durationSeconds)
      ? firstOffsetSeconds
      : positionSeconds;
  return (
    rotationWindowSeconds *
    Math.min(
      Math.floor(windowPosition / rotationWindowSeconds),
      Math.ceil(durationSeconds / rotationWindowSeconds) - 1,
    )
  );
}

export function advanceReplayPosition(positionSeconds: number, durationSeconds: number): number {
  const nextMilliseconds = Math.round(
    (positionSeconds + rotationReplayTickMilliseconds / 1000) * 1000,
  );
  return Math.min(durationSeconds, nextMilliseconds / 1000);
}

export function replayFrameAt<Frame extends { offsetSeconds: number }>(
  frames: readonly Frame[],
  positionSeconds: number,
): Frame | undefined {
  return frames.filter((frame) => frame.offsetSeconds <= positionSeconds + 1e-9).at(-1);
}
