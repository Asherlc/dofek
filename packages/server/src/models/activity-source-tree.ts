import { formatDateTime } from "@dofek/format/format";
import type { ActivityOrigin, ActivityOriginEvidence } from "@dofek/providers/activity-origin";
import { activitySourceDetails } from "@dofek/providers/activity-source-details";
import type {
  ActivitySourceTree,
  ActivitySourceTreeNode,
} from "@dofek/providers/activity-source-tree";
import { deviceDisplayName } from "@dofek/providers/device-names";
import { providerLabel } from "@dofek/providers/providers";
import { formatActivityTypeLabel } from "@dofek/training/training";
import type { ClimbingLogActivitySession } from "../contracts/climbing-log-contracts.ts";
import type { SourceLink } from "./activity-source-attribution.ts";

/** Display projection only; callers retain the original member links as provenance. */
export function projectActivitySourceLinks(
  sourceLinks: readonly SourceLink[],
  sessions: readonly ClimbingLogActivitySession[],
): SourceLink[] {
  const sessionByMember = new Map(
    sessions.flatMap((session) => session.memberActivityIds.map((id) => [id, session] as const)),
  );
  const projected = new Map<string, SourceLink>();
  for (const link of sourceLinks) {
    const session = link.memberActivityId ? sessionByMember.get(link.memberActivityId) : undefined;
    const id =
      session?.id ??
      link.memberActivityId ??
      JSON.stringify([link.providerId, link.externalId, link.subsource]);
    if (!projected.has(id))
      projected.set(id, session ? { ...link, memberActivityId: session.id, url: null } : link);
  }
  return [...projected.values()];
}

export interface ActivityRecordingTypeContext {
  activityType: string;
  primaryActivityType: string | null;
}

/** Held-copy ancestry comes only from explicit member-to-member origin evidence. */
export function buildActivitySourceTree(
  origin: ActivityOrigin,
  sourceLinks: SourceLink[],
  evidence: ActivityOriginEvidence[],
  sessions: readonly ClimbingLogActivitySession[] = [],
  recordingType?: ActivityRecordingTypeContext,
): ActivitySourceTree {
  const sessionByMember = new Map(
    sessions.flatMap((session) => session.memberActivityIds.map((id) => [id, session.id] as const)),
  );
  const displayedId = (id: string) => sessionByMember.get(id) ?? id;
  const links = projectActivitySourceLinks(sourceLinks, sessions).sort(
    (left, right) =>
      left.providerId.localeCompare(right.providerId) ||
      (left.memberActivityId ?? left.externalId).localeCompare(
        right.memberActivityId ?? right.externalId,
      ),
  );
  const sources = new Map(
    links.map((link) => [
      link.memberActivityId ?? `${link.providerId}:${link.externalId}:${link.subsource ?? ""}`,
      link,
    ]),
  );
  const parents = new Map<string, Set<string>>();
  for (const edge of evidence) {
    if (edge.field === "recording_app_match") continue;
    const upstream = displayedId(edge.upstreamMemberActivityId);
    const downstream = displayedId(edge.downstreamMemberActivityId);
    if (upstream === downstream) continue;
    if (!sources.has(upstream) || !sources.has(downstream)) continue;
    const candidates = parents.get(downstream) ?? new Set<string>();
    candidates.add(upstream);
    parents.set(downstream, candidates);
  }
  // Inspect all evidence before pruning ambiguity: removing one inbound edge
  // first can conceal a cycle and leave its remaining edge looking valid.
  const cyclic = new Set<string>();
  for (const id of sources.keys()) {
    const pending = [...(parents.get(id) ?? [])];
    const visited = new Set<string>();
    while (pending.length > 0) {
      const current = pending.pop();
      if (current === undefined || visited.has(current)) continue;
      if (current === id) {
        cyclic.add(id);
        break;
      }
      visited.add(current);
      pending.push(...(parents.get(current) ?? []));
    }
  }
  // Multiple parents cannot be represented as a tree without choosing an unproven path.
  const parentById = new Map<string, string>();
  for (const [id, candidates] of parents) {
    if (candidates.size === 1 && !cyclic.has(id)) {
      const parent = candidates.values().next().value;
      if (parent !== undefined) parentById.set(id, parent);
    }
  }

  const primaryId =
    origin.status === "resolved" && !cyclic.has(displayedId(origin.memberActivityId))
      ? displayedId(origin.memberActivityId)
      : null;
  function project(id: string, source: SourceLink): ActivitySourceTreeNode {
    const removal = source.providerAbsentAt
      ? `Removed from provider ${formatDateTime(source.providerAbsentAt)}`
      : null;
    const sourceName =
      source.subsource ??
      (origin.status === "resolved" && id === primaryId ? origin.sourceName : null);
    const parentId = parentById.get(id);
    const parent = parentId ? sources.get(parentId) : undefined;
    const recordingTypeLabel =
      id === primaryId &&
      recordingType?.primaryActivityType &&
      recordingType.primaryActivityType !== recordingType.activityType
        ? formatActivityTypeLabel(recordingType.primaryActivityType)
        : null;
    const node: ActivitySourceTreeNode = {
      id,
      providerId: source.providerId,
      sourceName: source.providerId === "garmin" ? sourceName : null,
      label:
        source.providerId === "garmin" && sourceName?.trim()
          ? deviceDisplayName(sourceName)
          : providerLabel(source.providerId),
      description: removal,
      ...(recordingTypeLabel
        ? { details: [{ label: "Recording type", value: recordingTypeLabel }] }
        : {}),
      url: source.providerAbsentAt ? null : source.url,
      children: [...sources]
        .filter(([child]) => parentById.get(child) === id)
        .map(([child, link]) => project(child, link)),
    };
    if (parent || cyclic.has(id)) return node;
    const attribution = activitySourceDetails({
      status: "resolved",
      memberActivityId: id,
      providerId: source.providerId,
      sourceName,
    });
    if (!attribution?.importedVia) return node;
    node.description = removal;
    return {
      id: `${id}:recording-attribution`,
      providerId: attribution.recordingApp.provider,
      sourceName: attribution.recordingApp.provider === "garmin" ? sourceName : null,
      label: attribution.recordingApp.label,
      description: null,
      url: null,
      children: [node],
    };
  }
  let primaryRoot = primaryId;
  while (primaryRoot !== null && parentById.has(primaryRoot)) {
    primaryRoot = parentById.get(primaryRoot) ?? null;
  }
  if (primaryRoot !== null && cyclic.has(primaryRoot)) primaryRoot = null;
  let primary: ActivitySourceTreeNode | null = null;
  const otherSources: ActivitySourceTreeNode[] = [];
  for (const [id, source] of sources) {
    if (parentById.has(id)) continue;
    const node = project(id, source);
    if (id === primaryRoot) primary = node;
    else otherSources.push(node);
  }
  return { primary, otherSources };
}
