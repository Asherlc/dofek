import { useState } from "react";
import type {
  DeviceDiagnosticsCoverage,
  DeviceDiagnosticsInterval,
} from "../../../server/src/contracts/device-diagnostics.ts";
import { QueryStatePanel } from "./QueryStatePanel.tsx";

const statuses = {
  recorded: { label: "Samples recorded", fill: "bg-accent" },
  noSamples: { label: "No samples in Dofek", fill: "bg-surface-secondary" },
  unavailable: { label: "Coverage unavailable", fill: "bg-amber-500/40" },
  future: { label: "Future time", fill: "border border-dashed border-border-strong bg-surface" },
} satisfies Record<DeviceDiagnosticsInterval["status"], { label: string; fill: string }>;

type CoverageTrack = DeviceDiagnosticsCoverage["tracks"][number];

function groupTracks(tracks: CoverageTrack[]) {
  const labels = new Map(
    tracks
      .map((track) => [track.deviceKey, track.deviceLabel] as const)
      .filter(([, label]) => label !== null),
  );
  const groups = new Map<string, { label: string; tracks: CoverageTrack[] }>();
  for (const track of tracks) {
    const deviceLabel = labels.get(track.deviceKey);
    const key = deviceLabel ? `device:${track.deviceKey}` : `provider:${track.providerId}`;
    const group = groups.get(key) ?? { label: deviceLabel ?? track.providerLabel, tracks: [] };
    group.tracks.push(track);
    groups.set(key, group);
  }
  return [...groups.entries()];
}

function getAxis(data: DeviceDiagnosticsCoverage) {
  const start = Date.parse(data.dayStart);
  const end = Date.parse(data.dayEnd);
  const position = (time: number) => ((time - start) / (end - start)) * 100;
  const clock = new Intl.DateTimeFormat("en-GB", {
    timeZone: data.timeZone,
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  });
  const ticks = [{ label: clock.format(start), position: 0 }];
  for (let time = start + 30 * 60_000; time < end; time += 30 * 60_000) {
    const label = clock.format(time);
    if (label === "06:00" || label === "12:00" || label === "18:00") {
      ticks.push({ label, position: position(time) });
    }
  }
  ticks.push({ label: "24:00", position: 100 });
  return { ticks, position, dayEnd: end };
}

function CoverageTracks({ data }: { data: DeviceDiagnosticsCoverage }) {
  const [selection, setSelection] = useState<{ track: string; start: string }>();
  const { ticks, position, dayEnd } = getAxis(data);
  const time = new Intl.DateTimeFormat("en-GB", {
    timeZone: data.timeZone,
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
    timeZoneName: "short",
  });
  const processedTime = new Intl.DateTimeFormat("en-US", {
    timeZone: data.timeZone,
    year: "numeric",
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hourCycle: "h23",
    timeZoneName: "short",
  });
  const intervalTime = (interval: DeviceDiagnosticsInterval) => {
    const end = Date.parse(interval.end);
    const endTime = time.format(end);
    const endLabel = end === dayEnd ? endTime.replace(/^00:00/, "24:00") : endTime;
    return `${time.format(new Date(interval.start))} to ${endLabel}`;
  };

  return (
    <>
      <ul
        aria-label="Coverage status legend"
        className="flex flex-wrap gap-x-5 gap-y-2 text-xs text-muted"
      >
        {Object.values(statuses).map(({ label, fill }) => (
          <li key={label} className="flex items-center gap-2">
            <span aria-hidden="true" className={`size-3 rounded-sm ${fill}`} />
            {label}
          </li>
        ))}
      </ul>
      <ol
        aria-label="Local time axis"
        className="relative h-5 border-b border-border text-xs tabular-nums text-muted"
      >
        {ticks.map((tick) => (
          <li
            key={tick.label}
            className="absolute"
            style={{
              left: `${tick.position}%`,
              transform:
                tick.position === 0
                  ? undefined
                  : `translateX(${tick.position === 100 ? -100 : -50}%)`,
            }}
          >
            {tick.label}
          </li>
        ))}
      </ol>
      <div className="divide-y divide-border">
        {groupTracks(data.tracks).map(([key, group]) => (
          <section key={key} className="space-y-3 py-3 first:pt-0 last:pb-0">
            <h3 className="text-sm font-semibold">{group.label}</h3>
            {group.tracks.map((track) => {
              const signal = track.signal === "heartRate" ? "Heart rate" : "Motion";
              const name = `${signal} · ${track.providerLabel}`;
              const selected =
                selection?.track === track.key
                  ? track.intervals.find((interval) => interval.start === selection.start)
                  : undefined;
              const choose = (start: string) => setSelection({ track: track.key, start });
              const processed = [selected?.processedFrom, selected?.processedThrough].flatMap(
                (value) => (value ? [value] : []),
              );
              return (
                <div key={track.key} className="space-y-1.5">
                  <div className="flex flex-wrap items-center justify-between gap-1">
                    <h4 className="text-sm text-foreground">{name}</h4>
                    <select
                      aria-label={`Inspect ${name} intervals`}
                      value={selected?.start ?? ""}
                      onChange={(event) => choose(event.currentTarget.value)}
                      className="min-h-9 max-w-full rounded-md border border-border bg-surface px-2 text-xs text-foreground"
                    >
                      <option value="">Inspect intervals</option>
                      {track.intervals.map((interval) => (
                        <option key={interval.start} value={interval.start}>
                          {intervalTime(interval)} · {statuses[interval.status].label}
                        </option>
                      ))}
                    </select>
                  </div>
                  <div className="relative h-10 rounded-md border border-border bg-surface-secondary">
                    {track.intervals.map((interval) => {
                      const left = position(Date.parse(interval.start));
                      const width = position(Date.parse(interval.end)) - left;
                      return (
                        <button
                          key={interval.start}
                          type="button"
                          tabIndex={-1}
                          aria-label={`${name}, ${statuses[interval.status].label}, ${intervalTime(interval)}`}
                          aria-pressed={selected === interval}
                          onClick={() => choose(interval.start)}
                          className={`absolute inset-y-0 hover:z-10 hover:brightness-90 focus-visible:z-10 focus-visible:outline-2 ${statuses[interval.status].fill} ${selected === interval ? "z-10 outline-2 outline-foreground -outline-offset-2" : ""}`}
                          style={{ left: `${left}%`, width: `${width}%` }}
                        />
                      );
                    })}
                  </div>
                  {selected && (
                    <div
                      aria-live="polite"
                      className="space-y-1 rounded-md bg-surface-secondary p-3 text-sm"
                    >
                      <p className="font-medium">{statuses[selected.status].label}</p>
                      <p>
                        {name} · {intervalTime(selected)}
                      </p>
                      {processed.length > 0 && (
                        <p>
                          <span className="font-medium">Processed by Dofek</span>{" "}
                          {[...new Set(processed)]
                            .map((value) => processedTime.format(new Date(value)))
                            .join(" to ")}
                        </p>
                      )}
                    </div>
                  )}
                </div>
              );
            })}
          </section>
        ))}
      </div>
    </>
  );
}

export function DeviceDiagnosticsTimeline({
  date,
  data,
  error,
  loading,
  refreshing,
  onRetry,
}: {
  date: string;
  data?: DeviceDiagnosticsCoverage;
  error?: unknown;
  loading?: boolean;
  refreshing?: boolean;
  onRetry?: () => void;
}) {
  return (
    <section aria-label="Daily device coverage" className="card space-y-4 p-4 sm:p-5">
      {data && (
        <div className="flex flex-wrap items-baseline justify-between gap-2">
          <h2 className="text-base font-semibold">
            {data.date} · {data.timeZone}
          </h2>
          {refreshing && (
            <p role="status" className="text-sm text-muted">
              {data.date === date ? "Refreshing coverage…" : `Loading ${date}…`}
            </p>
          )}
        </div>
      )}
      {data?.historyPending && (
        <p role="status" className="text-sm text-muted">
          Earlier source history is still updating.
        </p>
      )}
      {error ? (
        <QueryStatePanel
          variant="error"
          error={error}
          title={
            data && data.date !== date ? `Could not load ${date}` : "Could not load device coverage"
          }
          height={96}
          onRetry={onRetry}
          retrying={refreshing}
        />
      ) : null}
      {data && data.tracks.length > 0 && <CoverageTracks key={data.date} data={data} />}
      {data && data.tracks.length === 0 && !data.historyPending && (
        <QueryStatePanel
          variant="empty"
          message="No sources have recorded heart rate or motion for this date or earlier."
          height={96}
        />
      )}
      {!data && loading && !error && (
        <QueryStatePanel variant="loading" contextLabel="device coverage" />
      )}
    </section>
  );
}
