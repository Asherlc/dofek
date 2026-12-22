import { groupCatalogueAreas, type LocatedArea } from "@dofek/climbing-catalogue/matching";
import { climbingLogEntryAreaPath } from "@dofek/training/climbing-log";
import { z } from "zod";
import type { ClimbingLogEntryDetail } from "../contracts/climbing-log-contracts.ts";

const sourceSessionSchema = z.object({
  sessionId: z.string().trim().min(1).nullish(),
  session_id: z.string().trim().min(1).nullish(),
});

/** Only an exact upstream session identity supplies location context. */
export function climbingSourceSession(log: Pick<ClimbingLogEntryDetail, "raw">): string | null {
  const parsed = sourceSessionSchema.safeParse(log.raw);
  if (!parsed.success) return null;
  const { sessionId, session_id: snakeSessionId } = parsed.data;
  if (sessionId && snakeSessionId && sessionId !== snakeSessionId) return null;
  return sessionId ?? snakeSessionId ?? null;
}

function areaGroups(logs: readonly ClimbingLogEntryDetail[]): Map<string, string> {
  const areas = new Map<string, LocatedArea>();
  for (const log of logs) {
    if (log.providerAbsentAt !== null) continue;
    const path = climbingLogEntryAreaPath(log);
    const area = path.at(-1);
    if (!area) continue;
    const key = `${log.userId}:${area.id}`;
    const setting = log.climb?.setting ?? null;
    const previous = areas.get(key);
    if (previous) {
      previous.conflictingSettings ||=
        previous.setting !== null && setting !== null && previous.setting !== setting;
      previous.setting ??= setting;
      continue;
    }
    areas.set(key, {
      area,
      parents: path.slice(0, -1),
      owner: log.userId,
      setting,
      conflictingSettings: false,
    });
  }
  return groupCatalogueAreas(areas);
}

/** Resolve display locations without writing provider facts or merging log occurrences. */
export function resolveClimbingLocations<T extends ClimbingLogEntryDetail>(
  logs: readonly T[],
): T[] {
  const groups = areaGroups(logs);
  const located = logs.map((log) => {
    const area = climbingLogEntryAreaPath(log).at(-1);
    const group =
      area && log.providerAbsentAt === null ? groups.get(`${log.userId}:${area.id}`) : undefined;
    return { ...log, areaGroupId: group ?? null };
  });
  const sessions = new Map<string, T[]>();
  const nativeLocationSessions = new Set<string>();
  const sessionKey = (log: T) => {
    const session = climbingSourceSession(log);
    return session ? JSON.stringify([log.userId, log.providerId, session]) : null;
  };
  for (const log of located) {
    const key = sessionKey(log);
    if (!key || log.providerAbsentAt !== null || log.climb?.setting !== "indoor") continue;
    if (!climbingLogEntryAreaPath(log).length) {
      if (log.mapLocation) nativeLocationSessions.add(key);
      continue;
    }
    const peers = sessions.get(key) ?? [];
    peers.push(log);
    sessions.set(key, peers);
  }
  return located.map((log) => {
    if (
      log.providerAbsentAt !== null ||
      log.climb?.setting !== "indoor" ||
      log.mapLocation !== null ||
      climbingLogEntryAreaPath(log).length
    )
      return log;
    const key = sessionKey(log);
    if (key && nativeLocationSessions.has(key)) return log;
    const peers = key ? (sessions.get(key) ?? []) : [];
    if (new Set(peers.map((peer) => peer.areaGroupId)).size !== 1) return log;
    const origin = peers.slice().sort((left, right) => left.id.localeCompare(right.id))[0];
    if (!origin) return log;
    const areaPath = [...climbingLogEntryAreaPath(origin)];
    const area = areaPath
      .slice()
      .reverse()
      .find((area) => area.coordinates);
    return {
      ...log,
      areaPath,
      areaGroupId: origin.areaGroupId,
      mapLocation: area?.coordinates
        ? {
            coordinates: area.coordinates,
            scope: "area",
            objectId: area.id,
            providerId: area.providerId,
            name: area.name,
          }
        : null,
    };
  });
}
