import { z } from "zod";

const coordinate = z.union([
  z.number().finite(),
  z
    .string()
    .regex(/^-?\d+(?:\.\d+)?$/)
    .transform(Number),
]);

const named = z.object({ id: z.string().min(1), name: z.string().min(1) });

export const locationTextFields = [
  ["description", "Description"],
  ["description_bouldering", "Bouldering description"],
  ["description_routes", "Routes description"],
  ["description_short_bouldering", "Bouldering summary"],
  ["description_short_routes", "Routes summary"],
  ["access_description_bouldering", "Bouldering access"],
  ["access_description_routes", "Routes access"],
  ["access_issues_description_bouldering", "Bouldering access issues"],
  ["access_issues_description_routes", "Routes access issues"],
  ["closed_date", "Closed date"],
  ["address", "Address"],
  ["city", "City"],
  ["postal_code", "Postal code"],
  ["region", "Region"],
  ["country", "Country"],
  ["website", "Website"],
] as const;

export const locationFlagFields = [
  ["is_closed", "Closed"],
  ["is_access_sensitive", "Access sensitive"],
  ["is_official", "Official"],
] as const;

const parentLocation = named.extend({ slug: z.string().min(1).nullish() });
const parentLocationAtDepth2 = parentLocation.extend({
  parent_location: parentLocation.nullish(),
});
const parentLocationAtDepth3 = parentLocation.extend({
  parent_location: parentLocationAtDepth2.nullish(),
});

export const location = named.extend({
  slug: z.string().min(1).nullish(),
  location_type: named.nullish(),
  parent_location: parentLocationAtDepth3.nullish(),
  description: z.string().nullish(),
  description_bouldering: z.string().nullish(),
  description_routes: z.string().nullish(),
  description_short_bouldering: z.string().nullish(),
  description_short_routes: z.string().nullish(),
  access_description_bouldering: z.string().nullish(),
  access_description_routes: z.string().nullish(),
  access_issues_description_bouldering: z.string().nullish(),
  access_issues_description_routes: z.string().nullish(),
  closed_date: z.string().nullish(),
  address: z.string().nullish(),
  city: z.string().nullish(),
  postal_code: z.string().nullish(),
  region: z.string().nullish(),
  country: z.string().nullish(),
  website: z.string().nullish(),
  is_closed: z.boolean().nullish(),
  is_access_sensitive: z.boolean().nullish(),
  is_official: z.boolean().nullish(),
  latitude: coordinate.pipe(z.number().min(-90).max(90)).nullish(),
  longitude: coordinate.pipe(z.number().min(-180).max(180)).nullish(),
});

export const climbSchema = z.object({
  id: z.string().regex(/^\d+$/),
  slug: z.string().min(1),
  name: z
    .string()
    .trim()
    .transform((name) => name || null)
    .nullable(),
  climb_type: z.object({ name: z.string() }).nullable(),
  grade: z.object({ name: z.string() }).nullable(),
  gym: location.nullable(),
  board: location.nullable(),
  destination: location.nullable(),
  area: location.nullable(),
  subarea: location.nullable(),
  angle: z.number().finite().nullable(),
});

export const searchSchema = z.object({
  data: z.object({ webSearchForClimb: z.array(climbSchema) }),
  errors: z.array(z.unknown()).optional(),
});

export const areaSchema = location.extend({
  id: z.string().regex(/^\d+$/),
  name: z.string().trim().min(1),
  slug: z.string().min(1),
  location_type: named,
});

export const gymRowSchema = areaSchema.omit({ location_type: true });

export const areasSchema = z.object({
  data: z.object({
    webSearchForLocation: z.array(areaSchema),
    webSearchForGym: z.array(gymRowSchema),
  }),
  errors: z.array(z.unknown()).optional(),
});

export const climbsForLocationSchema = z.object({
  data: z.object({ webClimbsForLocation: z.array(climbSchema) }),
  errors: z.array(z.unknown()).optional(),
});

export const climbsAndChildrenForLocationSchema = z.object({
  data: z.object({
    webClimbsForLocation: z.array(climbSchema),
    webLocationsForLocation: z.array(areaSchema),
  }),
  errors: z.array(z.unknown()).optional(),
});

export const locationChildrenSchema = z.object({
  data: z.object({ webLocationsForLocation: z.array(areaSchema) }),
  errors: z.array(z.unknown()).optional(),
});

const gymClimbSchema = climbSchema.extend({
  color: z.object({ name: z.string() }).nullish(),
  lead: z.boolean().nullish(),
});

export const gymClimbsForGymSchema = z.object({
  data: z.object({ webClimbsForGym: z.array(gymClimbSchema) }),
  errors: z.array(z.unknown()).optional(),
});

export function gymClimbName(climb: Pick<ClassifiedClimb, "id" | "color" | "grade">): string {
  const parts = [climb.color?.name, climb.grade?.name].filter(
    (part): part is string => typeof part === "string" && part.trim().length > 0,
  );
  if (parts.length === 0) return `#${climb.id}`;
  return [...parts, `#${climb.id}`].join(" ");
}

const parentLocationSelection = `parent_location { id name parent_location { id name parent_location { id name } } }`;
const locationChildSelection = `id name slug latitude longitude location_type { id name } ${parentLocationSelection}`;
export const kayaPageSize = 25;

export const locationQuery = `query CatalogueLocations($name:String!,$offset:Int!,$count:Int!) { webSearchForLocation(name:$name,offset:$offset,count:$count) { id name slug latitude longitude location_type { id name } ${parentLocationSelection} } webSearchForGym(term:$name,offset:$offset,count:$count) { id name slug latitude longitude city region country } }`;

export const stateLocationQuery = `query CatalogueStateLocation($slug:String!){webLocation(slug:$slug){${locationChildSelection}}}`;

export const sitemapUrl = "https://kayaclimb.com/s3_sitemap/destination_sitemap_master_0.xml";

const nativeLocationFields = `id slug name latitude longitude description description_bouldering description_routes access_description_bouldering access_issues_description_bouldering access_issues_description_routes location_type { id name } parent_location { id slug name } is_access_sensitive is_closed closed_date`;

export const publicLocationFields = `id slug name latitude longitude description description_bouldering description_routes description_short_bouldering description_short_routes access_description_bouldering access_description_routes access_issues_description_bouldering access_issues_description_routes location_type { id name } parent_location { id slug name } is_access_sensitive is_closed closed_date`;

const publicClimbFields = `id slug name climb_type { name } grade { name } gym { id slug name latitude longitude address city postal_code region country website is_official } board { id name } destination { ${publicLocationFields} } area { ${publicLocationFields} } subarea { ${publicLocationFields} } angle`;

export const gymClimbsQuery = `query CatalogueGymClimbs($gym_id:ID!,$offset:Int!,$count:Int!){ webClimbsForGym(gym_id:$gym_id,offset:$offset,count:$count) { ${publicClimbFields} color{name} lead } }`;

export const kayaGymMaxOffset = 150;

export const nativeClimbFields = `id slug name climb_type { name } grade { name } gym { id slug name latitude longitude address city postal_code region country website is_official } board { id name } destination { ${nativeLocationFields} } area { ${nativeLocationFields} } subarea { ${nativeLocationFields} } angle`;

export const query = `query CatalogueClimbs($name:String!,$offset:Int!,$count:Int!) { webSearchForClimb(name:$name,offset:$offset,count:$count) { ${publicClimbFields} } }`;

export const locationClimbsQuery = `query CatalogueLocationClimbs($location_id:ID!,$offset:Int!,$count:Int!) { webClimbsForLocation(location_id:$location_id,offset:$offset,count:$count) { ${publicClimbFields} } }`;

export const locationClimbsWithChildrenQuery = `query CatalogueLocationClimbs($location_id:ID!,$offset:Int!,$count:Int!) { webClimbsForLocation(location_id:$location_id,offset:$offset,count:$count) { ${publicClimbFields} } webLocationsForLocation(location_id:$location_id,offset:$offset,count:$count) { ${locationChildSelection} } }`;

export const locationChildrenQuery = `query CatalogueLocationChildren($location_id:ID!,$offset:Int!,$count:Int!) { webLocationsForLocation(location_id:$location_id,offset:$offset,count:$count) { ${locationChildSelection} } }`;

export const nativeSchema = z.object({
  data: z.object({
    climb: climbSchema.extend({
      lead: z.boolean().nullable(),
      is_trad: z.boolean().nullable(),
      tags: z.array(
        z.object({
          id: z.union([z.string().min(1), z.number().int()]),
          name: z.string().refine((name) => name.trim().length > 0),
          tag_type_id: z.union([z.string().min(1), z.number().int()]),
        }),
      ),
    }),
  }),
  errors: z.array(z.unknown()).optional(),
});

export type ClassifiedClimb = z.infer<typeof climbSchema> & {
  color?: { name: string } | null;
  lead?: boolean | null;
  is_trad?: boolean | null;
  tags?: z.infer<typeof nativeSchema>["data"]["climb"]["tags"];
};
