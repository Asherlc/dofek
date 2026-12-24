import type {
  CatalogueAreaResult,
  CatalogueCandidate,
  CatalogueProviderId,
  CatalogueSeed,
  ClimbingCatalogueAdapter,
} from "./contracts.ts";
import type { TickProvider } from "./ticks.ts";

export const openBetaId = "00000000-0000-4000-8000-000000000021";
export const mountainProjectId = "105734660";

export const area = (
  providerId: CatalogueProviderId,
  externalId: string,
  name: string,
  ancestors: string[] = [],
  coordinates: CatalogueAreaResult["areas"][number]["coordinates"] = null,
): CatalogueAreaResult["areas"][number] => {
  const hosts = {
    kaya: "https://kaya-app.kayaclimb.com",
    "mountain-project": "https://www.mountainproject.com",
    thecrag: "https://www.thecrag.com",
    openbeta: "https://openbeta.io",
    "eight-a": "https://www.8a.nu",
  };
  return {
    externalId,
    name,
    scope: "area",
    coordinates,
    url: `${hosts[providerId]}/area/${externalId}`,
    ancestors,
  };
};

export const climb = (
  providerId: CatalogueProviderId,
  externalId: string,
  name = "Cragmont Crack",
  overrides: Partial<CatalogueCandidate> = {},
): CatalogueCandidate => {
  const hosts = {
    kaya: "https://kaya-app.kayaclimb.com",
    "mountain-project": "https://www.mountainproject.com",
    thecrag: "https://www.thecrag.com",
    openbeta: "https://openbeta.io",
    "eight-a": "https://www.8a.nu",
  };
  return {
    providerId,
    externalId,
    url: `${hosts[providerId]}/route/${externalId}`,
    name,
    kind: "route",
    setting: "outdoor",
    locations: [],
    grade: "5.10a",
    angle: null,
    tags: [],
    ...overrides,
  };
};

export function adapter(
  providerId: CatalogueProviderId,
  methods: Partial<ClimbingCatalogueAdapter> = {},
): ClimbingCatalogueAdapter {
  return {
    providerId,
    search: async () => ({ candidates: [], complete: false }),
    ...methods,
  };
}

export function logbook(providerId: CatalogueProviderId, post: TickProvider["post"]): TickProvider {
  return {
    providerId,
    routeUrl: (externalId) => `https://example.test/route/${externalId}`,
    post,
  };
}

export function required<T>(value: T | undefined): T {
  if (value === undefined) throw new Error("Expected test result item.");
  return value;
}

export const attemptTick = {
  date: "2026-12-20",
  discipline: "lead" as const,
  outcome: "Attempt" as const,
};

export const redpointTick = {
  date: "2026-12-20",
  discipline: "lead" as const,
  outcome: "Redpoint" as const,
};

export const callerTick = {
  ...redpointTick,
  grade: "5.10b",
  notes: "Caller grade and notes",
};

export const wallLocation = (id: string, name = "Wall") => [
  {
    externalId: id,
    name,
    scope: "area" as const,
    coordinates: { latitude: 37.89, longitude: -122.26 },
  },
];

export const seed: CatalogueSeed = {
  providerId: "kaya",
  externalId: "123",
  sourceUrl: null,
  name: "Recorded name",
  kind: "route",
  setting: "outdoor",
  locations: [],
};

export const native: CatalogueCandidate = {
  providerId: "kaya",
  externalId: "123",
  url: "https://kaya-app.kayaclimb.com/climb/123",
  name: "Current name",
  aliases: ["Alias"],
  references: [{ providerId: "mountain-project", externalId: "456" }],
  kind: "route",
  setting: "outdoor",
  locations: [],
  grade: "5.10a",
  angle: null,
  tags: [],
};

export const mountainProjectParentArea = {
  id: 42,
  title: "Parent",
  breadcrumbs: "California > Parent",
  parent: { id: 7, name: "California" },
  coordinates: [-122, 37],
  sections: [],
  access_notes: [],
  route_type_counts: { total: 0 },
  is_leaf: false,
  children: [{ type: "Area", id: 43, title: "Child" }],
  child_areas_count: 1,
};

export const mountainProjectCragmontArea = {
  id: 105733893,
  title: "Cragmont Park",
  breadcrumbs: "California > San Francisco Bay Area > East Bay Area > Berkeley",
  parent: { id: 105733965, name: "Berkeley" },
  coordinates: [-122.2635, 37.892],
  sections: [],
  access_notes: [],
  route_type_counts: { total: 19 },
  is_leaf: false,
  children: [
    { type: "Area", id: 105734057, title: "Northeast Face" },
    { type: "Area", id: 105734057, title: "Northeast Face" },
  ],
};

export const openBetaParentArea = {
  data: {
    area: {
      uuid: "00000000-0000-4000-8000-000000000020",
      area_name: "Parent",
      pathTokens: ["Root", "Parent"],
      ancestors: ["00000000-0000-4000-8000-000000000001", "00000000-0000-4000-8000-000000000020"],
      totalClimbs: 250,
      metadata: { lat: 37, lng: -122, mp_id: null, leaf: false },
      children: [
        {
          uuid: "00000000-0000-4000-8000-000000000021",
          area_name: "Child",
          pathTokens: ["Root", "Parent", "Child"],
          ancestors: [
            "00000000-0000-4000-8000-000000000001",
            "00000000-0000-4000-8000-000000000020",
            "00000000-0000-4000-8000-000000000021",
          ],
          metadata: { lat: 37.1, lng: -122.1, mp_id: null, leaf: true },
        },
      ],
    },
  },
};

export const kayaParentChildren = {
  data: {
    webClimbsForLocation: [],
    webLocationsForLocation: [
      {
        id: "22",
        name: "Unrelated",
        slug: "unrelated",
        latitude: null,
        longitude: null,
        location_type: { id: "3", name: "Area" },
        parent_location: { id: "99", name: "Other" },
      },
      {
        id: "23",
        name: "Gym",
        slug: "gym",
        latitude: null,
        longitude: null,
        location_type: { id: "7", name: "Gym" },
        parent_location: { id: "20", name: "Parent" },
      },
      {
        id: "21",
        name: "Child",
        slug: "child",
        latitude: "37.1",
        longitude: "-122.1",
        location_type: { id: "3", name: "Area" },
        parent_location: { id: "20", name: "Parent" },
      },
    ],
  },
};

export const kayaBishopSearchRows = [
  {
    id: "1712",
    name: "Bishop",
    slug: "bishop",
    latitude: "37.36",
    longitude: "-118.40",
    location_type: { id: "2", name: "Destination" },
    parent_location: null,
  },
  ...Array.from({ length: 25 }, (_, index) => ({
    id: String(9000 + index),
    name: "Shared Area",
    slug: `shared-${index}`,
    latitude: null,
    longitude: null,
    location_type: { id: "3", name: "Area" },
    parent_location: null,
  })),
  {
    id: "9000",
    name: "Duplicate",
    slug: "duplicate",
    latitude: null,
    longitude: null,
    location_type: { id: "3", name: "Area" },
    parent_location: null,
  },
];

export const kayaShortAreaPages = [
  {
    label: "one valid area",
    rows: [
      {
        id: "77",
        name: "Area",
        slug: "area",
        latitude: null,
        longitude: null,
        location_type: { id: "3", name: "Area" },
        parent_location: null,
      },
    ],
    complete: true,
  },
  {
    label: "duplicate area ID",
    rows: [
      {
        id: "77",
        name: "Area",
        slug: "area",
        latitude: null,
        longitude: null,
        location_type: { id: "3", name: "Area" },
        parent_location: null,
      },
      {
        id: "77",
        name: "Area duplicate",
        slug: "area-duplicate",
        latitude: null,
        longitude: null,
        location_type: { id: "3", name: "Area" },
        parent_location: null,
      },
    ],
    complete: false,
  },
  {
    label: "unsupported location type",
    rows: [
      {
        id: "77",
        name: "Area",
        slug: "area",
        latitude: null,
        longitude: null,
        location_type: { id: "3", name: "Area" },
        parent_location: null,
      },
      {
        id: "78",
        name: "Wall",
        slug: "wall",
        latitude: null,
        longitude: null,
        location_type: { id: "7", name: "Wallarea" },
        parent_location: null,
      },
    ],
    complete: false,
  },
];
