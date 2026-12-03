import type { DeviceDiagnosticsCoverage, DeviceDiagnosticsInterval } from "./device-diagnostics.ts";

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

export function buildDeviceDiagnosticsTimeline(data: DeviceDiagnosticsCoverage) {
  const start = Date.parse(data.dayStart);
  const dayEnd = Date.parse(data.dayEnd);
  const position = (time: number) => ((time - start) / (dayEnd - start)) * 100;
  const clock = new Intl.DateTimeFormat("en-GB", {
    timeZone: data.timeZone,
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  });
  const ticks = [{ label: clock.format(start), position: 0 }];
  for (let time = start + 30 * 60_000; time < dayEnd; time += 30 * 60_000) {
    const label = clock.format(time);
    if (label === "06:00" || label === "12:00" || label === "18:00") {
      ticks.push({ label, position: position(time) });
    }
  }
  ticks.push({ label: "24:00", position: 100 });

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

  return { groups: groupTracks(data.tracks), ticks, position, intervalTime, processedTime };
}
