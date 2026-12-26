import type { ClimbingCatalogueArea } from "./catalogue.ts";
import {
  type CatalogueAreaResult,
  type ClimbingCatalogueAdapter,
  validateAreaResult,
} from "./contracts.ts";
import { catalogueAreasAreNearby, normalizeCatalogueName } from "./matching.ts";
import { isGenericRegionalLabel } from "./matching-groups.ts";

export async function addNestedChildPaths(
  children: ClimbingCatalogueArea[],
  searchAreas: NonNullable<ClimbingCatalogueAdapter["searchAreas"]>,
): Promise<ClimbingCatalogueArea[]> {
  const parents = children.flatMap((child) =>
    child.sources.filter(
      (source) =>
        source.attribution.providerId === "mountain-project" &&
        (source.area.childAreasCount ?? 0) > 0,
    ),
  );
  if (!parents.length) return children;

  const pinCounts = new Map<string, Set<string>>();
  for (const child of children)
    for (const source of child.sources) {
      const point = source.area.coordinates;
      if (!point) continue;
      const key = `${source.attribution.providerId}:${point.latitude},${point.longitude}`;
      const ids = pinCounts.get(key) ?? new Set<string>();
      ids.add(source.area.externalId);
      pinCounts.set(key, ids);
    }
  const eligibleChildren = children.filter(
    (child) =>
      !child.sources.some(
        (source) =>
          source.attribution.providerId === "mountain-project" ||
          source.attribution.providerId === "thecrag",
      ) &&
      !child.sources.some((source) => {
        const point = source.area.coordinates;
        return (
          point &&
          (pinCounts.get(`${source.attribution.providerId}:${point.latitude},${point.longitude}`)
            ?.size ?? 0) >= 3
        );
      }),
  );
  const candidates = eligibleChildren.flatMap((child) =>
    child.sources.flatMap((source) => {
      const name = normalizeCatalogueName(source.area.name);
      return source.area.coordinates && name && name.length <= 60 && !isGenericRegionalLabel(name)
        ? [{ child, source, name }]
        : [];
    }),
  );
  const childrenByName = new Map<string, Set<ClimbingCatalogueArea>>();
  for (const { child, name } of candidates) {
    const rows = childrenByName.get(name) ?? new Set<ClimbingCatalogueArea>();
    rows.add(child);
    childrenByName.set(name, rows);
  }
  const candidatesByChild = new Map<ClimbingCatalogueArea, (typeof candidates)[number][]>();
  for (const candidate of candidates) {
    if (childrenByName.get(candidate.name)?.size !== 1) continue;
    const rows = candidatesByChild.get(candidate.child) ?? [];
    rows.push(candidate);
    candidatesByChild.set(candidate.child, rows);
  }
  const names = [...childrenByName]
    .filter(([, rows]) => rows.size === 1)
    .map(([name]) => name)
    .slice(0, 36);
  if (!names.length) return children;
  const hits = new Map<string, CatalogueAreaResult["areas"]>();
  const batches = Array.from({ length: Math.ceil(names.length / 12) }, (_, index) =>
    names.slice(index * 12, index * 12 + 12),
  );
  await Promise.all(
    batches.map(async (batch) => {
      try {
        const result = validateAreaResult(
          "mountain-project",
          await searchAreas(batch.map((name) => `"${name}"`).join(" | ")),
        );
        for (const name of batch) {
          const exact = result.areas.filter((hit) => normalizeCatalogueName(hit.name) === name);
          hits.set(name, exact);
        }
      } catch {
        // A failed or malformed ancestry batch does not affect direct child results.
      }
    }),
  );

  return children.map((child) => {
    const rows = candidatesByChild.get(child) ?? [];
    if (!rows.length) return child;
    const reliablePins = child.sources.flatMap((source) =>
      source.area.coordinates ? [source.area] : [],
    );
    const paths = rows.flatMap(({ source, name }) => {
      const matchingHits = (hits.get(name) ?? []).filter(
        (hit) =>
          hit.coordinates && reliablePins.every((pin) => catalogueAreasAreNearby(pin, hit, 2000)),
      );
      if (
        new Set(matchingHits.map((hit) => JSON.stringify([hit.externalId, hit.ancestors]))).size !==
        1
      )
        return [];
      const hit = matchingHits[0];
      if (!hit) return [];
      return parents.flatMap((parentSource) => {
        const lastChildAncestor = source.area.ancestors.at(-1);
        const lastParentAncestor = parentSource.area.ancestors.at(-1);
        if (
          !lastChildAncestor ||
          !lastParentAncestor ||
          normalizeCatalogueName(lastChildAncestor) !== normalizeCatalogueName(lastParentAncestor)
        )
          return [];
        const prefix = [...parentSource.area.ancestors, parentSource.area.name];
        if (
          !prefix.every(
            (part, index) =>
              normalizeCatalogueName(hit.ancestors[index] ?? "") === normalizeCatalogueName(part),
          )
        )
          return [];
        const path = [parentSource.area.name, ...hit.ancestors.slice(prefix.length)];
        const normalizedPath = path.map(normalizeCatalogueName);
        return !normalizedPath.includes(name) &&
          new Set(normalizedPath).size === normalizedPath.length
          ? [{ parentId: parentSource.attribution.externalId, path }]
          : [];
      });
    });
    const first = paths[0];
    const agrees =
      first &&
      paths.every(
        (candidate) =>
          candidate.parentId === first.parentId &&
          candidate.path.length === first.path.length &&
          candidate.path.every((name, index) => name === first.path[index]),
      );
    return agrees ? { ...child, nestedPath: first.path } : child;
  });
}
