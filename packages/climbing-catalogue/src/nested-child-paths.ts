import {
  type CatalogueAreaResult,
  type ClimbingCatalogueAdapter,
  type ClimbingCatalogueArea,
  validateAreaResult,
} from "./contracts.ts";
import { catalogueAreasAreNearby, normalizeCatalogueName } from "./matching.ts";
import { isGenericRegionalLabel } from "./matching-groups.ts";
import { canonicalCountryKey, knownPaths } from "./region-paths.ts";

function childName(name: string) {
  return normalizeCatalogueName(name)
    .normalize("NFD")
    .replace(/\p{M}/gu, "")
    .replace(/^mt /u, "mount ");
}

function shorterLabel(name: string) {
  return childName(name).replace(/ (?:state park|national park|park|boulders)$/u, "");
}

function safeLabel(name: string) {
  return name.length > 0 && name.length <= 60 && !isGenericRegionalLabel(name);
}

// A suffix is only a search hint. A sibling merge requires the actual listed
// guide ID, the same parent and agreement with every available pin.
function listedSibling(
  children: readonly ClimbingCatalogueArea[],
  child: ClimbingCatalogueArea,
  hit: CatalogueAreaResult["areas"][number],
) {
  const parent = hit.ancestors.at(-1);
  if (
    !parent ||
    !child.sources.every(({ area }) => childName(area.ancestors.at(-1) ?? "") === childName(parent))
  )
    return;
  const siblings = children.filter((row) =>
    row.sources.some(
      ({ attribution, area }) =>
        attribution.providerId === "mountain-project" &&
        area.externalId === hit.externalId &&
        childName(area.name) === childName(hit.name) &&
        area.ancestors.length === hit.ancestors.length &&
        area.ancestors.every((part, index) => part === hit.ancestors[index]),
    ),
  );
  const [sibling] = siblings;
  if (!sibling || siblings.length !== 1) return;
  const providers = new Set(sibling.sources.map(({ attribution }) => attribution.providerId));
  if (child.sources.some(({ attribution }) => providers.has(attribution.providerId))) return;
  if (
    [...sibling.sources, ...child.sources].every(
      ({ area }) => !area.coordinates || catalogueAreasAreNearby(area, hit, 200),
    )
  )
    return sibling;
}

// Without a pin require the full country and regional ancestry, not just
// the last ancestor. All sources in the row must describe the same region.
function regionalPrefix(child: ClimbingCatalogueArea) {
  const paths = knownPaths(child);
  const prefix = paths[0]?.path.slice(0, -1);
  if (
    !prefix?.[1] ||
    !canonicalCountryKey(prefix[0] ?? "") ||
    paths.length !== child.sources.length
  )
    return;
  if (
    paths.every(
      ({ path, rooted }) =>
        rooted &&
        path.length === prefix.length + 1 &&
        prefix.every((part, index) => part && part === path[index]),
    )
  )
    return prefix;
}

export async function addNestedChildPaths(
  children: ClimbingCatalogueArea[],
  searchAreas: NonNullable<ClimbingCatalogueAdapter["searchAreas"]>,
  canMatch: (child: ClimbingCatalogueArea) => boolean = () => true,
): Promise<ClimbingCatalogueArea[]> {
  const matchable = children.filter(canMatch);
  const parents = matchable.flatMap((child) =>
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
  const eligibleChildren = matchable.filter(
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
  const candidates = eligibleChildren.flatMap((child) => {
    const prefix = child.sources.some((source) => source.area.coordinates)
      ? undefined
      : regionalPrefix(child);
    return child.sources.flatMap((source) => {
      const name = childName(source.area.name);
      return (source.area.coordinates || prefix) && safeLabel(name)
        ? [{ child, source, name, prefix }]
        : [];
    });
  });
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
    // Truncated guide responses depend on which names share a batch. Keep
    // short queries together and make the cap independent of cache row order.
    .sort(
      (left, right) =>
        left.split(" ").length - right.split(" ").length || left.localeCompare(right, "en"),
    )
    .slice(0, 36);
  if (!names.length) return children;
  const hits = new Map<string, CatalogueAreaResult["areas"]>();
  const batches = Array.from({ length: Math.ceil(names.length / 12) }, (_, index) =>
    names.slice(index * 12, index * 12 + 12),
  );
  await Promise.all(
    batches.map(async (batch) => {
      try {
        const terms = batch.map((name) => `"${name}"`).join(" | ");
        // Only scope a sibling lookup using the public guide's own ancestry.
        const parent = childName(parents[0]?.area.ancestors.at(-1) ?? "");
        const rows = candidates.filter(({ name }) => batch.includes(name));
        const scope =
          safeLabel(parent) &&
          parents.every(({ area }) => childName(area.ancestors.at(-1) ?? "") === parent) &&
          rows.every(({ source }) => childName(source.area.ancestors.at(-1) ?? "") === parent) &&
          rows.some(
            ({ source, name }) =>
              source.area.coordinates &&
              name.includes(" ") &&
              parents.some(
                ({ area }) => shorterLabel(area.name) === name && childName(area.name) !== name,
              ),
          );
        const result = validateAreaResult(
          "mountain-project",
          await searchAreas(scope ? `(${terms}) +"${parent}"` : terms),
        );
        for (const name of batch) {
          hits.set(
            name,
            result.areas.filter(
              (hit) =>
                childName(hit.name) === name ||
                (result.coverage === "confirmed" &&
                  name.includes(" ") &&
                  shorterLabel(hit.name) === name),
            ),
          );
        }
      } catch {
        // A failed or malformed ancestry batch does not affect direct child results.
      }
    }),
  );

  const aliases = new Map<ClimbingCatalogueArea, Set<ClimbingCatalogueArea>>();
  const placed = children.map((child) => {
    const rows = candidatesByChild.get(child) ?? [];
    if (!rows.length) return child;
    const reliablePins = child.sources.flatMap((source) =>
      source.area.coordinates ? [source.area] : [],
    );
    const paths = rows.flatMap(({ source, name, prefix }) => {
      const local = (hits.get(name) ?? []).filter((hit) => {
        if (!hit.coordinates) return false;
        if (!prefix) return reliablePins.every((pin) => catalogueAreasAreNearby(pin, hit, 2000));
        const [path] = knownPaths({
          sources: [{ area: hit, attribution: { providerId: "mountain-project" } }],
        });
        return prefix.every((part, index) => path?.path[index] === part);
      });
      // A rock inside a similarly named park is a child, not an alias.
      const exact = local.filter((hit) => childName(hit.name) === name);
      const matchingHits = exact.length ? exact : local;
      if (
        new Set(matchingHits.map((hit) => JSON.stringify([hit.externalId, hit.ancestors]))).size !==
        1
      )
        return [];
      const hit = matchingHits[0];
      if (!hit) return [];
      if (
        !exact.length &&
        reliablePins.length &&
        rows.length === child.sources.length &&
        rows.every((row) => row.name === name)
      ) {
        const sibling = listedSibling(matchable, child, hit);
        if (sibling) {
          const matches = aliases.get(sibling) ?? new Set<ClimbingCatalogueArea>();
          matches.add(child);
          aliases.set(sibling, matches);
          return [];
        }
      }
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
        const normalizedPath = path.map(childName);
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
  const merged = new Set<ClimbingCatalogueArea>();
  const combined = placed.map((row) => {
    const matches = aliases.get(row);
    if (matches?.size !== 1) return row;
    const [alias] = matches;
    if (!alias) return row;
    merged.add(alias);
    return { ...row, sources: [...row.sources, ...alias.sources] };
  });
  return combined.filter((row) => !merged.has(row));
}
