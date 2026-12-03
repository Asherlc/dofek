import { formatDurationSeconds } from "@dofek/format/format";
import { chartColors } from "@dofek/scoring/colors";
import type { AppRouterOutputs } from "dofek-server/router";
import { useEffect, useId, useState } from "react";
import { trpc } from "../lib/trpc.ts";
import { QueryStatePanel } from "./QueryStatePanel.tsx";

type Device = AppRouterOutputs["activitySensorRotation"]["devices"]["devices"][number];
const windowSeconds = 30;
const faceColors = {
  top: chartColors.teal,
  bottom: chartColors.blue,
  front: chartColors.emerald,
  back: chartColors.green,
  left: chartColors.purple,
  right: chartColors.orange,
};
const methodLabels = {
  recorded: "Recorded orientation",
  estimated: "Estimated rotation",
  tilt: "Tilt only",
};

function SensorReplay({
  activityId,
  device,
  duration,
}: {
  activityId: string;
  device: Device;
  duration: number;
}) {
  const initialTime = Math.min(duration, Math.ceil(device.firstOffsetSeconds * 10) / 10);
  const [elapsed, setElapsed] = useState(initialTime);
  const [playing, setPlaying] = useState(false);
  const position = Math.min(elapsed, duration);
  const windowPosition = position === initialTime ? device.firstOffsetSeconds : position;
  const offsetSeconds =
    windowSeconds *
    Math.min(Math.floor(windowPosition / windowSeconds), Math.ceil(duration / windowSeconds) - 1);
  const query = trpc.activitySensorRotation.replay.useQuery({
    id: activityId,
    sourceId: device.sourceId,
    offsetSeconds,
  });
  const replay =
    query.data?.sourceId === device.sourceId && query.data.startOffsetSeconds === offsetSeconds
      ? query.data
      : undefined;
  const running = playing && position < duration;
  const advancing = running && replay !== undefined;

  useEffect(() => {
    if (!advancing) return;
    const timer = setInterval(() => {
      setElapsed((value) => Math.min(duration, Math.round((value + 0.1) * 1000) / 1000));
    }, 100);
    return () => clearInterval(timer);
  }, [advancing, duration]);

  const pose = replay?.frames
    .filter((frame) => frame.offsetSeconds <= position + 1e-9)
    .at(-1)?.pose;
  const elapsedLabel = formatDurationSeconds(position, { precision: "second" });
  return (
    <>
      {query.error ? (
        <QueryStatePanel
          contextLabel="Rotation replay"
          error={query.error}
          height={72}
          onRetry={() => void query.refetch()}
        />
      ) : null}
      {replay ? (
        <div className="flex min-h-52 flex-col items-center justify-center gap-1 rounded-lg border border-border bg-page/50 px-3 pb-3 text-center">
          {pose ? (
            <>
              <svg aria-hidden="true" width="176" height="152" viewBox="0 0 100 100">
                {pose.faces.map(({ face, points }) => (
                  <polygon
                    key={face}
                    points={points}
                    fill={faceColors[face]}
                    stroke="var(--color-page)"
                    strokeWidth="0.7"
                  />
                ))}
              </svg>
              <p className="text-sm font-medium">{methodLabels[pose.method]}</p>
              <p className="flex flex-wrap justify-center gap-x-4 text-xs tabular-nums text-muted">
                <span>Roll {pose.rollDegrees}°</span>
                <span>Pitch {pose.pitchDegrees}°</span>
                <span>
                  {pose.headingDegrees === null
                    ? "Heading unavailable"
                    : `Heading ${pose.headingDegrees}°`}
                </span>
              </p>
              {pose.method === "estimated" ? (
                <p className="text-xs text-muted">
                  Relative to this replay window. Heading may drift.
                </p>
              ) : null}
            </>
          ) : (
            <p className="text-sm text-muted">No orientation at this time</p>
          )}
        </div>
      ) : !query.error ? (
        <QueryStatePanel variant="loading" contextLabel="Rotation replay" height={208} />
      ) : null}
      <input
        aria-label="Rotation timeline"
        aria-valuetext={elapsedLabel}
        className="block w-full accent-accent"
        type="range"
        min={0}
        max={duration}
        step={0.1}
        value={position}
        onChange={(event) => {
          setPlaying(false);
          setElapsed(event.currentTarget.valueAsNumber);
        }}
      />
      <div className="flex items-center justify-between gap-3">
        <button
          type="button"
          className="rounded-lg border border-border px-3 py-2 text-sm font-medium hover:bg-surface-hover"
          onClick={() => {
            if (position >= duration) {
              setElapsed(initialTime >= duration ? offsetSeconds : initialTime);
            }
            setPlaying(!running);
          }}
        >
          {running ? "Pause rotation" : "Play rotation"}
        </button>
        <span className="text-xs tabular-nums text-muted">
          {elapsedLabel} / {formatDurationSeconds(duration, { precision: "second" })}
        </span>
      </div>
    </>
  );
}

export function ActivitySensorRotation({ activityId }: { activityId: string }) {
  const [sourceId, setSourceId] = useState<string>();
  const headingId = useId();
  const deviceId = useId();
  const query = trpc.activitySensorRotation.devices.useQuery({ id: activityId });
  const inventory = query.data;
  const device =
    inventory?.devices.find((item) => item.sourceId === sourceId) ?? inventory?.devices[0];
  if (!device && !query.isLoading && !query.error) return null;

  return (
    <section aria-labelledby={headingId}>
      <h2 id={headingId} className="mb-2 text-sm font-medium uppercase tracking-wider text-muted">
        Sensor rotation
      </h2>
      <div className="card space-y-3 p-4">
        {query.error ? (
          <QueryStatePanel
            contextLabel="Sensor rotation"
            error={query.error}
            height={72}
            onRetry={() => void query.refetch()}
          />
        ) : null}
        {!inventory && query.isLoading ? (
          <QueryStatePanel variant="loading" contextLabel="Sensor rotation" height={72} />
        ) : null}
        {inventory && device ? (
          <>
            <div className="flex flex-wrap items-center gap-2 text-sm text-muted">
              <label htmlFor={deviceId}>Sensor device</label>
              <select
                id={deviceId}
                className="max-w-full rounded-lg border border-border bg-page px-3 py-2 text-foreground"
                value={device.sourceId}
                onChange={(event) => setSourceId(event.currentTarget.value)}
              >
                {inventory.devices.map((item) => (
                  <option key={item.sourceId} value={item.sourceId}>
                    {item.label}
                  </option>
                ))}
              </select>
            </div>
            <SensorReplay
              key={JSON.stringify([activityId, device.sourceId])}
              activityId={activityId}
              device={device}
              duration={inventory.durationSeconds}
            />
          </>
        ) : null}
      </div>
    </section>
  );
}
