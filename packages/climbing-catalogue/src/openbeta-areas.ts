import { z } from "zod";
import { cataloguePlainText } from "./area-context.ts";
import type { CatalogueAreaResult, CatalogueLocation, CatalogueSeed } from "./contracts.ts";
import { catalogueAreasAreNearby, normalizeCatalogueName } from "./matching.ts";
import { isUsStateName } from "./us-states.ts";
export const uuid = z.uuid();
export const metadata = z.object({
  lat: z.number().finite().min(-90).max(90).nullish(),
  lng: z.number().finite().min(-180).max(180).nullish(),
  mp_id: z.union([z.string().regex(/^\d+$/), z.literal("")]).nullish(),
});
export const labels = new Map([
  ["trad", ["Trad", "trad"]],
  ["sport", ["Sport", "sport"]],
  ["bouldering", ["Bouldering", "boulder"]],
  ["deepwatersolo", ["Deep water solo", "deep_water_solo"]],
  ["alpine", ["Alpine", "alpine"]],
  ["snow", ["Snow", "snow"]],
  ["ice", ["Ice", "ice"]],
  ["mixed", ["Mixed", "mixed"]],
  ["aid", ["Aid", "aid"]],
  ["tr", ["Top rope", "top_rope"]],
]);

export const areaSchema = z.object({
  uuid,
  area_name: z.string().trim().min(1),
  metadata: metadata.extend({ leaf: z.boolean().nullish() }),
  pathTokens: z.array(z.string().min(1)).nullish(),
  ancestors: z.array(uuid).nullish(),
});
const areaSummarySchema = areaSchema.extend({ totalClimbs: z.number().int().nonnegative() });
export const contextAreaSchema = areaSummarySchema.extend({
  content: z
    .object({ description: z.string().nullish(), areaLocation: z.string().nullish() })
    .nullish(),
  aggregate: z
    .object({
      byGrade: z
        .array(z.object({ label: z.string().min(1), count: z.number().int().nonnegative() }))
        .nullish(),
      byDiscipline: z
        .record(z.string(), z.object({ total: z.number().int().nonnegative() }).nullable())
        .nullish(),
      byGradeBand: z.record(z.string(), z.number().int().nonnegative()).nullish(),
    })
    .nullish(),
});
export const contextFields = `content { description areaLocation } aggregate { byGrade { label count } byDiscipline { trad { total } sport { total } bouldering { total } tr { total } } byGradeBand { unknown beginner intermediate advanced expert } }`;
export const hydratedAreaSchema = contextAreaSchema.extend({ climbs: z.array(z.unknown()) });
export const areaFields =
  "uuid area_name pathTokens ancestors totalClimbs metadata { lat lng mp_id leaf }";
export const childAreaFields =
  "children { uuid area_name pathTokens ancestors metadata { lat lng mp_id leaf } }";

export function coordinates(value: z.infer<typeof metadata>) {
  return value.lat == null || value.lng == null
    ? null
    : { latitude: value.lat, longitude: value.lng };
}

export function areaLocation(area: z.infer<typeof areaSchema>): CatalogueLocation {
  return {
    externalId: area.uuid,
    name: area.area_name,
    scope: "area",
    coordinates: coordinates(area.metadata),
  };
}

export function uniqueAreas(rows: CatalogueAreaResult["areas"]) {
  const areas = new Map<string, CatalogueAreaResult["areas"][number]>();
  for (const row of rows) if (!areas.has(row.externalId)) areas.set(row.externalId, row);
  return [...areas.values()].slice(0, 25);
}

export function discoveredArea(
  area: z.infer<typeof areaSchema>,
): CatalogueAreaResult["areas"][number] {
  return {
    externalId: area.uuid,
    name: area.area_name,
    scope: "area",
    coordinates: coordinates(area.metadata),
    url: `https://openbeta.io/area/${area.uuid}`,
    ancestors: area.pathTokens?.slice(0, -1) ?? [],
    ...(isUsStateName(area.area_name) &&
    area.pathTokens?.length === 2 &&
    area.pathTokens[0] === "USA"
      ? { regionKind: "us-state" as const }
      : {}),
  };
}

export function contextLocation(area: z.infer<typeof contextAreaSchema>): CatalogueLocation {
  const sections: NonNullable<CatalogueLocation["context"]>["sections"] = [];
  for (const [key, label] of [
    ["description", "Description"],
    ["areaLocation", "Location"],
  ] as const) {
    const text = cataloguePlainText(area.content?.[key]);
    if (text) sections.push({ sourceKey: `content.${key}`, label, text, inheritedFrom: null });
  }
  const statistics = [{ sourceKey: "totalClimbs", label: "Total climbs", value: area.totalClimbs }];
  for (const grade of area.aggregate?.byGrade ?? [])
    statistics.push({
      sourceKey: `aggregate.byGrade.${grade.label}`,
      label: grade.label,
      value: grade.count,
    });
  for (const [key, count] of Object.entries(area.aggregate?.byDiscipline ?? {})) {
    if (count)
      statistics.push({
        sourceKey: `aggregate.byDiscipline.${key}`,
        label: labels.get(key)?.[0] ?? key,
        value: count.total,
      });
  }
  for (const [key, value] of Object.entries(area.aggregate?.byGradeBand ?? {}))
    statistics.push({ sourceKey: `aggregate.byGradeBand.${key}`, label: key, value });
  return {
    ...areaLocation(area),
    context: {
      url: `https://openbeta.io/area/${area.uuid}`,
      type: null,
      sections,
      tags: [],
      statistics,
    },
  };
}

export function matchesArea(
  seed: CatalogueSeed,
  local: CatalogueLocation,
  area: z.infer<typeof areaSchema>,
): boolean {
  if (local.externalId && seed.providerId === "openbeta") return local.externalId === area.uuid;
  if (local.externalId && seed.providerId === "mountain-project" && area.metadata.mp_id)
    return local.externalId === area.metadata.mp_id;
  return (
    normalizeCatalogueName(local.name ?? "") === normalizeCatalogueName(area.area_name) &&
    catalogueAreasAreNearby(local, areaLocation(area))
  );
}
