import { z } from "zod";
import { gpsCoordinatesSchema, numericWallAngleSchema } from "./geometry.ts";

export const catalogueProviderSchema = z.enum([
  "kaya",
  "mountain-project",
  "thecrag",
  "openbeta",
  "eight-a",
]);
const identityEvidence = {
  references: z
    .array(z.strictObject({ providerId: catalogueProviderSchema, externalId: z.string().min(1) }))
    .optional(),
  aliases: z.array(z.string().trim().min(1)).optional(),
};
export const catalogueTagSchema = z.strictObject({
  kind: z.enum(["steepness", "hold", "climb_type", "other"]),
  sourceKey: z.string(),
  label: z.string().min(1),
  category: z.string().nullable(),
  scope: z.enum(["direct", "inherited"]),
  inheritedFrom: z.string().nullable(),
});
export const catalogueAreaContextSchema = z.strictObject({
  url: z.url(),
  type: z.string().trim().min(1).nullable(),
  sections: z.array(
    z.strictObject({
      sourceKey: z.string().min(1),
      label: z.string().trim().min(1),
      text: z.string().trim().min(1),
      inheritedFrom: z.string().trim().min(1).nullable(),
    }),
  ),
  tags: z.array(catalogueTagSchema.extend({ count: z.number().int().nonnegative().nullable() })),
  statistics: z.array(
    z.strictObject({
      sourceKey: z.string().min(1),
      label: z.string().trim().min(1),
      value: z.number().finite(),
    }),
  ),
});
export const catalogueLocationSchema = z
  .strictObject({
    externalId: z.string().nullable(),
    name: z.string().nullable(),
    scope: z.enum(["climb", "area"]),
    coordinates: gpsCoordinatesSchema.nullable(),
    context: catalogueAreaContextSchema.optional(),
  })
  .refine((location) => location.scope === "area" || !location.context, {
    message: "Parent context belongs to an area, not a route point.",
  });
export const catalogueSeedSchema = z.strictObject({
  providerId: z.string().min(1),
  externalId: z.string().nullable(),
  sourceUrl: z.url().nullable(),
  name: z.string().trim().min(1).nullable(),
  kind: z.enum(["route", "boulder"]).nullable(),
  setting: z.enum(["indoor", "outdoor"]).nullable(),
  locations: z.array(catalogueLocationSchema),
  ...identityEvidence,
});
const origins = {
  kaya: "https://kaya-app.kayaclimb.com",
  "mountain-project": "https://www.mountainproject.com",
  thecrag: "https://www.thecrag.com",
  openbeta: "https://openbeta.io",
  "eight-a": "https://www.8a.nu",
};
export const catalogueCandidateSchema = z
  .strictObject({
    providerId: catalogueProviderSchema,
    externalId: z.string().min(1),
    url: z.url(),
    name: z.string().trim().min(1).nullable(),
    kind: z.enum(["route", "boulder"]).nullable(),
    setting: z.enum(["indoor", "outdoor"]).nullable(),
    locations: z.array(catalogueLocationSchema),
    grade: z.string().nullable(),
    pitches: z
      .array(
        z.strictObject({
          pitchNumber: z.number().int().positive(),
          grades: z.record(z.string(), z.string().trim().min(1)),
        }),
      )
      .optional(),
    angle: numericWallAngleSchema.nullable(),
    tags: z.array(catalogueTagSchema),
    ...identityEvidence,
  })
  .refine(
    (candidate) => {
      const url = new URL(candidate.url);
      return (
        url.origin === origins[candidate.providerId] &&
        !url.username &&
        !url.password &&
        candidate.locations.every((location) => {
          if (!location.context) return true;
          const area = new URL(location.context.url);
          return area.origin === origins[candidate.providerId] && !area.username && !area.password;
        })
      );
    },
    { message: "Catalogue source URL must belong to the recorded provider." },
  );
export const catalogueCoverageSchema = z.enum(["confirmed", "truncated", "unverified"]);
/**
 * `confirmed`: the provider's response proves the list is complete.
 * `truncated`: rows are known or signalled to be missing, such as a cap or interrupted page.
 * `unverified`: nothing indicates missing rows, but the provider cannot prove completeness.
 */
export type CatalogueCoverage = z.infer<typeof catalogueCoverageSchema>;
/** Reads coverage, treating results from adapters that only report `complete` conservatively. */
export function catalogueCoverage(result: {
  complete: boolean;
  coverage?: CatalogueCoverage | undefined;
}): CatalogueCoverage {
  return result.coverage ?? (result.complete ? "confirmed" : "unverified");
}
/** Builds `coverage` with the deprecated `complete` boolean derived from it. */
export function coverageResult(coverage: CatalogueCoverage) {
  return { complete: coverage === "confirmed", coverage };
}
function coverageAgrees(complete: boolean, coverage: CatalogueCoverage | undefined) {
  return coverage === undefined || complete === (coverage === "confirmed");
}
export const catalogueSourceResultSchema = z
  .strictObject({
    providerId: catalogueProviderSchema,
    adapterId: z.string().min(1).optional(),
    /** @deprecated Use `searchCoverage`; true only when it is `confirmed`. */
    searchComplete: z.boolean(),
    searchCoverage: catalogueCoverageSchema.optional(),
    searchArea: catalogueLocationSchema.optional(),
    matches: z.array(
      z.strictObject({
        confidence: z.enum(["source", "reference", "corroborated", "possible"]),
        candidate: catalogueCandidateSchema,
        evidence: z.array(z.string()).optional(),
      }),
    ),
  })
  .refine(
    (source) => source.matches.every((match) => match.candidate.providerId === source.providerId),
    {
      message: "Catalogue matches must belong to the recorded source provider.",
      path: ["matches"],
    },
  )
  .refine((source) => coverageAgrees(source.searchComplete, source.searchCoverage), {
    message: "searchComplete must be true only for confirmed coverage.",
    path: ["searchCoverage"],
  });
export type CatalogueProviderId = z.infer<typeof catalogueProviderSchema>;
export type CatalogueLocation = z.infer<typeof catalogueLocationSchema>;
export type CatalogueAreaContext = z.infer<typeof catalogueAreaContextSchema>;
export type CatalogueSeed = z.infer<typeof catalogueSeedSchema>;
export type CatalogueCandidate = z.infer<typeof catalogueCandidateSchema>;
export type CatalogueSearchResult = z.infer<typeof catalogueSearchResultSchema>;

export type CatalogueSourceResult = z.infer<typeof catalogueSourceResultSchema>;
export type CatalogueMatch = CatalogueSourceResult["matches"][number];

export type ClimbingCatalogueAttribution = {
  sourceLabel: string;
  providerId: CatalogueProviderId;
  externalId: string;
  url: string;
};

export type ClimbingCatalogueClimbSource = {
  adapterId?: string;
  climb: CatalogueCandidate;
  attribution: ClimbingCatalogueAttribution;
  confidence?: CatalogueMatch["confidence"];
  evidence?: readonly string[];
};

export type ClimbingCatalogueClimb = {
  climb: CatalogueCandidate;
  attribution: ClimbingCatalogueAttribution;
  sources: readonly ClimbingCatalogueClimbSource[];
  verifiedIds: Partial<Record<CatalogueProviderId, string>>;
};

export const catalogueAreaResultSchema = z
  .strictObject({
    areas: z.array(
      z.strictObject({
        externalId: z.string().min(1),
        name: z.string().trim().min(1),
        scope: z.literal("area"),
        coordinates: gpsCoordinatesSchema.nullable(),
        url: z.url(),
        ancestors: z.array(z.string().min(1)),
        parentExternalId: z.string().min(1).optional(),
        childAreasCount: z.number().int().nonnegative().optional(),
        regionKind: z.literal("us-state").optional(),
      }),
    ),
    /** @deprecated Use `coverage`; true only when it is `confirmed`. */
    complete: z.boolean(),
    coverage: catalogueCoverageSchema.optional(),
  })
  .refine((result) => coverageAgrees(result.complete, result.coverage), {
    message: "complete must be true only for confirmed coverage.",
    path: ["coverage"],
  });
export type CatalogueAreaResult = z.infer<typeof catalogueAreaResultSchema>;
export type ClimbingCatalogueAreaSource = {
  area: CatalogueAreaResult["areas"][number];
  adapterId?: string;
  attribution: ClimbingCatalogueAttribution;
};

export type ClimbingCatalogueArea = {
  area: CatalogueAreaResult["areas"][number];
  attribution: ClimbingCatalogueAttribution;
  sources: readonly ClimbingCatalogueAreaSource[];
  nestedPath?: readonly string[];
};

export const catalogueSearchResultSchema = z
  .strictObject({
    candidates: z.array(catalogueCandidateSchema),
    /** Native ID verified by reading the supplied source URL. */
    resolvedSourceId: z.string().min(1).optional(),
    /** Additional observations, including duplicates and rows excluded by name filtering. */
    evidence: z.array(catalogueCandidateSchema).optional(),
    /** @deprecated Use `coverage`; true only when it is `confirmed`. */
    complete: z.boolean(),
    coverage: catalogueCoverageSchema.optional(),
    searchArea: catalogueLocationSchema.optional(),
    childAreas: catalogueAreaResultSchema.optional(),
    childAreasFailed: z.boolean().optional(),
  })
  .refine((result) => coverageAgrees(result.complete, result.coverage), {
    message: "complete must be true only for confirmed coverage.",
    path: ["coverage"],
  });
export function validateAreaResult(providerId: CatalogueProviderId, result: CatalogueAreaResult) {
  const parsed = catalogueAreaResultSchema.parse(result);
  for (const area of parsed.areas) {
    const url = new URL(area.url);
    if (url.origin !== origins[providerId] || url.username || url.password)
      throw new Error("Unexpected provider in catalogue area URL.");
  }
  return { ...parsed, coverage: catalogueCoverage(parsed) };
}
export const areaNameSchema = z.string().trim().min(1);
export const nearbySchema = gpsCoordinatesSchema.extend({
  radiusMeters: z.number().positive().max(50000),
});
export type CatalogueTarget = { scope: "area" | "climb"; id: string; url?: string };
export type CataloguePhoto = {
  url: string;
  id?: string;
  credit?: string | null;
  targets?: { id: string; type: string }[];
};
export type CatalogueDetails = {
  name: string;
  url: string;
  grade?: string | null;
  sections?: (CatalogueAreaContext["sections"][number] & {
    publisherId?: string | null;
    copyrightId?: string | null;
    credit?: string | null;
  })[];
  photos?: CataloguePhoto[];
  photoCount?: number | null;
  topos?: { id: string; width: number; height: number }[];
  firstAscent?: string | null;
  rating?: number | null;
};
export type CataloguePost = {
  postId: string;
  sourceUrl?: string | null;
  text?: string | null;
  caption?: string | null;
  photoUrl?: string | null;
  videoUrl?: string | null;
};
export interface ClimbingCatalogueAdapter {
  getDetailsBatch?(targets: readonly CatalogueTarget[]): Promise<(CatalogueDetails | Error)[]>;
  getDetails?(target: CatalogueTarget): Promise<CatalogueDetails>;
  getPhotos?(target: CatalogueTarget, first: number): Promise<CataloguePhoto[]>;
  getPosts?(target: CatalogueTarget, first: number): Promise<CataloguePost[]>;
  getMediaLinks?(
    target: CatalogueTarget,
    first: number,
  ): Promise<{ id: string; url: string; thumbnailUrl?: string | null }[]>;
  searchNearby?(
    latitude: number,
    longitude: number,
    radiusMeters: number,
  ): Promise<CatalogueAreaResult>;
  searchAreas?(name: string): Promise<CatalogueAreaResult>;
  getAreaRoutes?(
    areaId: string,
    options?: { includeChildren?: boolean; expectedChildAreasCount?: number },
  ): Promise<CatalogueSearchResult>;
  readonly providerId: CatalogueProviderId;
  readonly adapterId?: string;
  search(
    seed: CatalogueSeed,
    recordedLocations?: CatalogueSeed["locations"],
  ): Promise<CatalogueSearchResult>;
}

export function catalogueAdapterId(
  adapter: Pick<ClimbingCatalogueAdapter, "adapterId" | "providerId">,
): string {
  return adapter.adapterId ?? adapter.providerId;
}
