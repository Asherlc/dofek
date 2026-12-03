import { useState } from "react";
import type {
  DeviceDiagnosticsCoverage,
  DeviceDiagnosticsInterval,
} from "../../../server/src/contracts/device-diagnostics.ts";
import { buildDeviceDiagnosticsTimeline } from "../../../server/src/contracts/device-diagnostics-presentation.ts";
import { QueryStatePanel } from "./QueryStatePanel.tsx";

const statuses = {
  recorded: { label: "Samples recorded", fill: "bg-accent" },
  noSamples: { label: "No samples in Dofek", fill: "bg-surface-secondary" },
  unavailable: { label: "Coverage unavailable", fill: "bg-amber-500/40" },
  future: { label: "Future time", fill: "border border-dashed border-border-strong bg-surface" },
} satisfies Record<DeviceDiagnosticsInterval["status"], { label: string; fill: string }>;

function CoverageTracks({ data }: { data: DeviceDiagnosticsCoverage }) {
  const [selection, setSelection] = useState<{ track: string; start: string }>();
  const { groups, ticks, position, intervalTime, processedTime } =
    buildDeviceDiagnosticsTimeline(data);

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
        {groups.map(([key, group]) => (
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
  data: coverage,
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
  const data = error && coverage?.date !== date ? undefined : coverage;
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
      {!error && data?.historyPending && (
        <p role="status" className="text-sm text-muted">
          Earlier source history is still updating.
        </p>
      )}
      {error ? (
        <QueryStatePanel
          variant="error"
          error={error}
          title={`Could not load ${date}`}
          height={96}
          onRetry={onRetry}
          retrying={refreshing}
        />
      ) : null}
      {data && data.tracks.length > 0 && <CoverageTracks key={data.date} data={data} />}
      {!error && data && data.tracks.length === 0 && !data.historyPending && (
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
