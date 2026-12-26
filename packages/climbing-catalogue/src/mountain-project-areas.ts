import { z } from "zod";
import { cataloguePlainText } from "./area-context.ts";
import type { CatalogueCoverage, CatalogueLocation } from "./contracts.ts";
export const origin = "https://www.mountainproject.com";
export const coordinates = z.tuple([
  z.number().finite().min(-180).max(180),
  z.number().finite().min(-90).max(90),
]);

export const areaSchema = z.object({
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
export const areaHit = z.object({
  id: z.string().regex(/^areas\.\d+$/),
  title: z.string().trim().min(1),
  type: z.literal("Area"),
  location: coordinates.nullish(),
  breadcrumbs: z.string().nullish(),
  url: z.url(),
});

export function ancestry(breadcrumbs?: string | null) {
  return breadcrumbs?.split(" > ").filter(Boolean) ?? [];
}
export function childAreasCoverage(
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
export function mountainProjectSections(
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
export function areaLocation(area: z.infer<typeof areaSchema>): CatalogueLocation {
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

export function position(point: z.infer<typeof coordinates> | null | undefined) {
  return point ? { longitude: point[0], latitude: point[1] } : null;
}
