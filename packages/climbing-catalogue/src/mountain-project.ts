import { z } from "zod";
import { cataloguePlainText } from "./area-context.ts";
import {
  areaNameSchema,
  type CatalogueAreaResult,
  type CatalogueCandidate,
  type CatalogueCoverage,
  type CatalogueDetails,
  type CatalogueLocation,
  type CatalogueSearchResult,
  type CatalogueSeed,
  type CatalogueTarget,
  type ClimbingCatalogueAdapter,
  catalogueCandidateSchema,
  coverageResult,
} from "./contracts.ts";
import { catalogueNameMatch, catalogueSearchNames, referencedId } from "./matching.ts";
import { InterruptedSearch, interruptSearch } from "./search.ts";
import { isUsStateName } from "./us-states.ts";

const origin = "https://www.mountainproject.com";
const coordinates = z.tuple([
  z.number().finite().min(-180).max(180),
  z.number().finite().min(-90).max(90),
]);
const routeUrl = z.url().refine((value) => {
  const url = new URL(value);
  return (
    url.origin === origin &&
    !url.username &&
    !url.password &&
    /^\/route\/\d+(?:\/[^/]*)?$/.test(url.pathname)
  );
});
const hitSchema = z.object({
  id: z.string().regex(/^routes\.\d+$/),
  type: z.literal("Route"),
  title: z.string().min(1),
  url: routeUrl,
  breadcrumbs: z.string(),
  difficulty: z.object({ string: z.string() }).nullish(),
  location: coordinates.nullish(),
  tags: z.array(z.string()),
});
const searchSchema = z.object({
  total: z.object({ value: z.number().int().nonnegative(), relation: z.enum(["eq", "gte"]) }),
  hits: z.array(z.object({ _source: hitSchema })),
});
const detailSchema = z.object({
  id: z.number().int().positive(),
  title: z.string().min(1),
  url: routeUrl,
  parent: z.object({
    id: z.number().int().positive(),
    name: z.string(),
    coordinates: coordinates.nullish(),
  }),
  difficulty: z.string().nullish(),
  types: z.array(z.string()),
});
const areaSchema = z.object({
  id: z.number().int().positive(),
  title: z.string().min(1),
  breadcrumbs: z.string().optional(),
  parent: z
    .union([
      z.object({ id: z.literal(0), name: z.literal("") }),
      z.object({ id: z.number().int().positive(), name: z.string() }),
    ])
    .nullish()
    .transform((parent) => (parent && parent.id === 0 ? null : parent)),
  coordinates: coordinates.nullish(),
  sections: z.array(z.object({ title: z.string().min(1), html: z.string() })),
  access_notes: z.array(z.object({ title: z.string().min(1), html: z.string() })),
  route_type_counts: z.record(z.string(), z.number().int().nonnegative()),
  child_areas_count: z.number().int().nonnegative().optional(),
});
const areaHit = z.object({
  id: z.string().regex(/^areas\.\d+$/),
  title: z.string().trim().min(1),
  type: z.literal("Area"),
  location: coordinates.nullish(),
  breadcrumbs: z.string().nullish(),
  url: z.url(),
});
const routeChild = z.object({
  type: z.literal("Route"),
  id: z.number().int().positive(),
  title: z.string().trim().min(1),
  difficulty: z.string().nullish(),
  route_types: z.array(z.string()),
});
const routeList = areaSchema.extend({
  is_leaf: z.boolean(),
  children: z.array(
    z.union([
      routeChild,
      z.object({
        type: z.literal("Area"),
        id: z.number().int().positive(),
        title: z.string().trim().min(1),
        coordinates: coordinates.nullish(),
        breadcrumbs: z.string().nullish(),
        child_areas_count: z.number().int().nonnegative().optional(),
      }),
    ]),
  ),
});
function ancestry(breadcrumbs?: string | null) {
  return breadcrumbs?.split(" > ").filter(Boolean) ?? [];
}
function childAreasCoverage(
  listedCount: number | undefined,
  carriedCount: number | undefined,
  rowCount: number,
  uniqueCount: number,
  isLeaf: boolean,
): CatalogueCoverage {
  if (rowCount > 200 || uniqueCount !== rowCount) return "truncated";
  if (listedCount !== undefined && carriedCount !== undefined && listedCount !== carriedCount)
    return "truncated";
  const expectedCount = listedCount ?? carriedCount;
  if (expectedCount !== undefined) return rowCount === expectedCount ? "confirmed" : "truncated";
  return isLeaf ? "confirmed" : "unverified";
}
function mountainProjectSections(
  area: Pick<z.infer<typeof areaSchema>, "sections" | "access_notes">,
) {
  const sections: NonNullable<CatalogueLocation["context"]>["sections"] = [];
  for (const key of ["sections", "access_notes"] as const) {
    area[key].forEach((section, index) => {
      const text = cataloguePlainText(section.html);
      if (text)
        sections.push({
          sourceKey: `${key}.${index}`,
          label: section.title,
          text,
          inheritedFrom: null,
        });
    });
  }
  return sections;
}
function areaLocation(area: z.infer<typeof areaSchema>): CatalogueLocation {
  return {
    externalId: String(area.id),
    name: area.title,
    scope: "area",
    coordinates: position(area.coordinates),
    context: {
      url: `${origin}/area/${area.id}`,
      type: null,
      sections: mountainProjectSections(area),
      tags: [],
      statistics: Object.entries(area.route_type_counts).map(([key, value]) => ({
        sourceKey: `route_type_counts.${key}`,
        label: key === "total" ? "Total" : key,
        value,
      })),
    },
  };
}
function tags(types: string[]): CatalogueCandidate["tags"] {
  return types.map((label) => ({
    kind: "climb_type",
    sourceKey: "type",
    label,
    category: null,
    scope: "direct",
    inheritedFrom: null,
  }));
}
function position(point: z.infer<typeof coordinates> | null | undefined) {
  return point ? { longitude: point[0], latitude: point[1] } : null;
}
function hitCandidate(hit: z.infer<typeof hitSchema>): CatalogueCandidate {
  return catalogueCandidateSchema.parse({
    providerId: "mountain-project",
    externalId: hit.id.slice(7),
    url: hit.url,
    name: hit.title,
    kind: hit.tags.includes("Boulder") ? "boulder" : "route",
    setting: "outdoor",
    grade: hit.difficulty?.string ?? null,
    angle: null,
    tags: tags(hit.tags),
    locations: hit.breadcrumbs
      ? ancestry(hit.breadcrumbs).map((name, index, all) => ({
          externalId: null,
          name,
          scope: "area" as const,
          coordinates: index === all.length - 1 ? position(hit.location) : null,
        }))
      : [],
  });
}

export class MountainProjectCatalogueAdapter implements ClimbingCatalogueAdapter {
  readonly providerId = "mountain-project";
  readonly #fetchFn: typeof fetch;
  constructor(fetchFn: typeof fetch = globalThis.fetch) {
    this.#fetchFn = fetchFn;
  }

  async #request(url: string, init?: RequestInit): Promise<unknown> {
    const response = await this.#fetchFn(url, { ...init, redirect: "error" });
    if (!response.ok)
      throw new Error(
        `Mountain Project catalogue request failed (HTTP ${response.status}); retry catalogue enrichment later.`,
      );
    if (response.redirected || (response.url && new URL(response.url).origin !== origin))
      throw new Error("Mountain Project catalogue returned an unexpected redirect.");
    return response.json().then(undefined, (cause: unknown) => {
      throw new Error("Mountain Project catalogue returned malformed JSON; retry later.", {
        cause,
      });
    });
  }

  async getDetails({ scope, id }: CatalogueTarget): Promise<CatalogueDetails> {
    if (!/^[1-9]\d*$/.test(id)) throw new Error("Invalid Mountain Project ID.");
    const resource = scope === "area" ? "areas" : "routes";
    const record = areaSchema
      .pick({ id: true, title: true, sections: true, access_notes: true })
      .extend({
        difficulty: z.string().nullish(),
        thumbnail: z.httpUrl().nullish(),
        first_ascent: z.string().nullish(),
        rating: z.number().nullish(),
      })
      .parse(await this.#request(`${origin}/api/v2/${resource}/${id}`));
    if (String(record.id) !== id) throw new Error("Unexpected Mountain Project detail identity.");
    return {
      name: record.title,
      url: `${origin}/${scope === "area" ? "area" : "route"}/${id}`,
      grade: record.difficulty,
      sections: mountainProjectSections(record),
      firstAscent: record.first_ascent,
      rating: record.rating,
      photos: record.thumbnail ? [{ url: record.thumbnail }] : [],
    };
  }
  async #area(id: string): Promise<z.infer<typeof areaSchema>> {
    const area = areaSchema.safeParse(await this.#request(`${origin}/api/v2/areas/${id}`));
    if (!area.success || String(area.data.id) !== id)
      throw new Error(
        "Mountain Project catalogue area details are invalid or identify another area; retry later.",
      );
    return area.data;
  }

  #searchPage(name: string, from: number, type: "Route" | "Area") {
    return this.#request(`${origin}/api/v2/search?q=${encodeURIComponent(name)}&from=${from}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ types: [type], filter: [], sort: [] }),
    });
  }

  async searchAreas(name: string): Promise<CatalogueAreaResult> {
    const page = searchSchema
      .extend({ hits: z.array(z.object({ _source: areaHit })) })
      .parse(await this.#searchPage(areaNameSchema.parse(name), 0, "Area"));
    const areas = page.hits.slice(0, 25).map(({ _source: hit }) => {
      const externalId = hit.id.slice(6);
      const url = new URL(hit.url);
      if (
        url.origin !== origin ||
        url.username ||
        url.password ||
        !url.pathname.startsWith(`/area/${externalId}/`)
      )
        throw new Error("Inconsistent Mountain Project area identity.");
      return {
        externalId,
        url: hit.url,
        name: hit.title,
        scope: "area" as const,
        coordinates: position(hit.location),
        ancestors: ancestry(hit.breadcrumbs),
        ...(isUsStateName(hit.title) && hit.breadcrumbs === ""
          ? { regionKind: "us-state" as const }
          : {}),
      };
    });
    return {
      areas,
      ...coverageResult(
        page.total.relation === "eq" &&
          areas.length === page.total.value &&
          new Set(areas.map((area) => area.externalId)).size === areas.length
          ? "confirmed"
          : "truncated",
      ),
    };
  }

  async getAreaRoutes(
    areaId: string,
    options?: { includeChildren?: boolean; expectedChildAreasCount?: number },
  ): Promise<CatalogueSearchResult> {
    if (!/^[1-9]\d*$/.test(areaId)) throw new Error("Mountain Project area ID must be numeric.");
    const expectedChildAreasCount = options?.expectedChildAreasCount;
    if (
      expectedChildAreasCount !== undefined &&
      (!Number.isInteger(expectedChildAreasCount) || expectedChildAreasCount < 0)
    )
      throw new Error("Mountain Project expected child area count must be a nonnegative integer.");
    const area = routeList.parse(await this.#request(`${origin}/api/v2/areas/${areaId}`));
    if (String(area.id) !== areaId) throw new Error("Unexpected Mountain Project area identity.");
    const searchArea = areaLocation(area);
    const names = ancestry(area.breadcrumbs);
    const parentIsBreadcrumb =
      area.parent != null && area.parent.id !== area.id && names.at(-1) === area.parent.name;
    const locations = names.map(
      (name, index): CatalogueLocation => ({
        name,
        scope: "area",
        coordinates: null,
        externalId:
          parentIsBreadcrumb && index === names.length - 1 ? String(area.parent?.id) : null,
      }),
    );
    locations.push(searchArea);
    const routeRows = area.children.filter((child) => child.type === "Route");
    const candidates = routeRows.slice(0, 200).map((route) =>
      catalogueCandidateSchema.parse({
        providerId: this.providerId,
        externalId: String(route.id),
        url: `${origin}/route/${route.id}`,
        name: route.title,
        kind: route.route_types.includes("Boulder") ? "boulder" : "route",
        setting: "outdoor",
        grade: route.difficulty ?? null,
        angle: null,
        tags: tags(route.route_types),
        locations,
      }),
    );
    const repeatedRoutes =
      new Set(candidates.map((route) => route.externalId)).size !== candidates.length;
    const countsAgree =
      candidates.length === area.children.length &&
      candidates.length === area.route_type_counts.total;
    // A non-leaf total includes descendants, so it can only contradict the direct route list.
    const countsConflict = area.is_leaf
      ? !countsAgree
      : (area.route_type_counts.total ?? Number.POSITIVE_INFINITY) < routeRows.length;
    const coverage: CatalogueCoverage =
      routeRows.length > 200 || repeatedRoutes || countsConflict
        ? "truncated"
        : area.is_leaf
          ? "confirmed"
          : "unverified";
    const childAreaRows = area.children.filter((child) => child.type === "Area");
    const childAreaResults = new Map<string, CatalogueAreaResult["areas"][number]>();
    for (const child of childAreaRows) {
      const externalId = String(child.id);
      const childArea = {
        externalId,
        name: child.title,
        scope: "area" as const,
        coordinates: position(child.coordinates),
        url: `${origin}/area/${child.id}`,
        ancestors:
          !parentIsBreadcrumb && names.at(-1) === area.title ? names : [...names, area.title],
        ...(child.child_areas_count !== undefined
          ? { childAreasCount: child.child_areas_count }
          : {}),
      };
      const existing = childAreaResults.get(externalId);
      if (!existing) {
        childAreaResults.set(externalId, childArea);
        continue;
      }
      if (existing.childAreasCount !== childArea.childAreasCount) {
        const { childAreasCount: _disputedCount, ...withoutCount } = existing;
        childAreaResults.set(externalId, withoutCount);
      }
    }
    const listedChildAreasCount = area.child_areas_count;
    const carriedChildAreasCount = options?.includeChildren ? expectedChildAreasCount : undefined;
    const childAreas = options?.includeChildren
      ? {
          areas: [...childAreaResults.values()].slice(0, 200),
          ...coverageResult(
            childAreasCoverage(
              listedChildAreasCount,
              carriedChildAreasCount,
              childAreaRows.length,
              childAreaResults.size,
              area.is_leaf,
            ),
          ),
        }
      : undefined;
    return {
      searchArea,
      candidates,
      ...coverageResult(coverage),
      ...(childAreas ? { childAreas } : {}),
    };
  }

  async search(seed: CatalogueSeed): Promise<CatalogueSearchResult> {
    const reference = referencedId(seed, this.providerId);
    const own = seed.providerId === this.providerId;
    const sourceUrl = own ? seed.sourceUrl : null;
    if (own || reference) {
      const source = {
        sourceUrl,
        externalId:
          (own ? seed.externalId : null) ??
          reference ??
          (sourceUrl ? URL.parse(sourceUrl)?.pathname.split("/")[2] : null) ??
          null,
      };
      if (source.externalId !== null && !/^\d+$/.test(source.externalId))
        throw new Error("Mountain Project catalogue source ID must be numeric.");
      if (source.sourceUrl && !routeUrl.safeParse(source.sourceUrl).success)
        throw new Error(
          "Mountain Project catalogue source URL must be a Mountain Project route URL.",
        );
      if (source.externalId) {
        if (
          source.sourceUrl &&
          new URL(source.sourceUrl).pathname.split("/")[2] !== source.externalId
        )
          throw new Error("Mountain Project catalogue source URL and route ID disagree.");
        const detail = detailSchema.safeParse(
          await this.#request(`${origin}/api/v2/routes/${source.externalId}`),
        );
        if (!detail.success || String(detail.data.id) !== source.externalId)
          throw new Error(
            "Mountain Project catalogue returned invalid route details; retry later.",
          );
        const route = detail.data;
        if (new URL(route.url).pathname.split("/")[2] !== source.externalId)
          throw new Error("Mountain Project catalogue returned inconsistent route identity.");
        const candidate = catalogueCandidateSchema.parse({
          providerId: this.providerId,
          externalId: String(route.id),
          url: route.url,
          name: route.title,
          kind: route.types.includes("Boulder") ? "boulder" : "route",
          setting: "outdoor",
          grade: route.difficulty ?? null,
          angle: null,
          tags: tags(route.types),
          locations: [
            {
              externalId: String(route.parent.id),
              name: route.parent.name,
              scope: "area",
              coordinates: position(route.parent.coordinates),
            },
          ],
        });
        const result = {
          candidates: [candidate],
          ...(sourceUrl && !seed.externalId ? { resolvedSourceId: candidate.externalId } : {}),
        };
        try {
          const local = await this.#area(String(route.parent.id));
          const names = ancestry(local.breadcrumbs);
          candidate.locations = [
            ...names.map(
              (name): CatalogueLocation => ({
                externalId: null,
                name,
                scope: "area",
                coordinates: null,
              }),
            ),
            areaLocation(local),
          ];
          if (local.parent && local.parent.id !== local.id) {
            const parent = areaLocation(await this.#area(String(local.parent.id)));
            candidate.locations.splice(Math.max(0, names.length - 1), names.length ? 1 : 0, parent);
          }
          return { ...result, ...coverageResult("confirmed") };
        } catch (error) {
          throw new InterruptedSearch(error, { ...result, ...coverageResult("truncated") });
        }
      }
    }
    const candidates: CatalogueCandidate[] = [];
    const evidence: CatalogueCandidate[] = [];
    const seen = new Map<string, Set<string>>();
    const pending = catalogueSearchNames(seed).map((name) => ({
      name,
      from: 0,
      seen: new Set<string>(),
    }));
    if (!pending.length) return { candidates: [], ...coverageResult("unverified") };
    let partial = false;
    try {
      for (let page = 0; page < 3 && pending.length; page++) {
        const current = pending.shift();
        if (!current) break;
        const parsed = searchSchema.safeParse(
          await this.#searchPage(current.name, current.from, "Route"),
        );
        if (!parsed.success)
          throw new Error(
            "Mountain Project catalogue returned an invalid search response; retry later.",
          );
        const { hits, total } = parsed.data;
        let repeated = false;
        for (const { _source: hit } of hits) {
          if (current.seen.has(hit.id)) repeated = true;
          current.seen.add(hit.id);
          if (new URL(hit.url).pathname.split("/")[2] !== hit.id.slice(7))
            throw new Error("Mountain Project catalogue returned inconsistent route identity.");
          const observations = seen.get(hit.id) ?? new Set<string>();
          const key = JSON.stringify(hit);
          if (observations.has(key)) continue;
          if (observations.size) repeated = true;
          observations.add(key);
          seen.set(hit.id, observations);
          if (
            [seed.name, ...(seed.aliases ?? [])].some(
              (name) => catalogueNameMatch(name, { name: hit.title }) !== null,
            )
          )
            candidates.push(hitCandidate(hit));
          else evidence.push(hitCandidate(hit));
        }
        current.from += hits.length;
        if (repeated) partial = true;
        else if (total.relation === "eq" && current.from >= total.value) continue;
        else if (!hits.length) partial = true;
        else pending.push(current);
      }
    } catch (error) {
      interruptSearch(error, candidates, evidence);
    }
    return {
      candidates,
      ...(evidence.length ? { evidence } : {}),
      ...coverageResult(!partial && pending.length === 0 ? "confirmed" : "truncated"),
    };
  }
}
