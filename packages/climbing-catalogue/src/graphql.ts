import DataLoader from "dataloader";
import { buildSchema, GraphQLError } from "graphql";
import { ZodError } from "zod";
import { attribution, ClimbingCatalogue } from "./catalogue.ts";
import {
  type CatalogueCandidate,
  type CatalogueDetails,
  type CatalogueProviderId,
  type CatalogueTarget,
  type ClimbingCatalogueAdapter,
  catalogueAdapterId,
  catalogueCoverage,
  catalogueCoverageSchema,
  coverageResult,
} from "./contracts.ts";
import { ClimbingCatalogueSearch } from "./search.ts";

const providers = {
  MOUNTAIN_PROJECT: "mountain-project",
  OPENBETA: "openbeta",
  KAYA: "kaya",
  THECRAG: "thecrag",
  EIGHT_A: "eight-a",
} satisfies Record<string, CatalogueProviderId>;

const fields = `
  provider: Provider!
  id: ID!
  url: String
  name: String
  description: String
  access: String
  sections: [Section!]
  rating: Float
  photoCount: Int
  photos(first: Int! = 5): [Photo!]
  videos(first: Int! = 5): [Video!]
  comments(first: Int! = 5): [Comment!]
  topos: [Topo!]
  sources: [Source!]
`;

export const catalogueSchema = buildSchema(`
  enum Provider { ${Object.keys(providers).join(" ")} }
  enum Coverage { ${catalogueCoverageSchema.options.join(" ")} }
  type Query {
    searchClimbs(name:String!, first:Int! = 20): ClimbResults
    searchAreas(name:String!, first:Int! = 20): AreaResults
    searchNearby(latitude:Float!, longitude:Float!, radiusMeters:Float!, first:Int! = 20): AreaResults
    area(provider:Provider!, id:ID!, url:String): Area
    climb(provider:Provider!, id:ID!, url:String): Climb
  }
  type Source { providerId: String!, externalId: ID!, sourceLabel: String!, url: String! }
  type Issue { providerId: String!, status: String! }
  type ClimbResults { climbs: [Climb!]!, complete: Boolean! @deprecated(reason: "Use coverage."), coverage: Coverage!, issues: [Issue!]! }
  type AreaResults { areas: [Area!]!, complete: Boolean! @deprecated(reason: "Use coverage."), coverage: Coverage!, issues: [Issue!]! }
  type Area {
    ${fields}
    climbs(first: Int! = 20): [Climb!]
    climbsComplete(first: Int! = 20): Boolean @deprecated(reason: "Use climbsCoverage.")
    climbsCoverage(first: Int! = 20): Coverage
  }
  type Climb {
    ${fields}
    grade: String
    protection: String
    firstAscent: String
  }
  type Section { sourceKey:String!, label:String!, text:String!, inheritedFrom:String, publisherId:ID, copyrightId:ID, credit:String }
  type Photo { id:ID, url:String!, credit:String, targets:[Target!] }
  type Target { id:ID!, type:String! }
  type Video { id:ID!, url:String!, thumbnailUrl:String }
  type Comment { sourceUrl:String, postId:ID!, text:String, caption:String, photoUrl:String, videoUrl:String }
  type Topo { id:ID!, width:Int!, height:Int! }
`);

type Selection = { provider: keyof typeof providers; id: string; url?: string | null };
type Limit = { first: number };
function limit({ first }: Limit) {
  if (first < 1 || first > 50) throw new GraphQLError("first must be between 1 and 50.");
  return first;
}

function memoize<Result>() {
  const pending = new Map<string, Promise<Result>>();
  return (key: string, read: () => Promise<Result>) => {
    let result = pending.get(key);
    if (!result) {
      result = read().catch(sourceFailure);
      pending.set(key, result);
    }
    return result;
  };
}

function sourceFailure(error: unknown): never {
  throw new GraphQLError("Catalogue source request failed.", {
    cause: error,
    extensions: { code: error instanceof ZodError ? "INVALID_PROVIDER_DATA" : "PROVIDER_FAILED" },
  });
}

/** Create once per GraphQL operation. Never share a root across callers. */
export function createCatalogueRoot(sources: readonly ClimbingCatalogueAdapter[]): object {
  const adapters = [...sources];
  const catalogue = new ClimbingCatalogue({ adapters });
  const search = new ClimbingCatalogueSearch(adapters);
  const areaSearch = memoize<Awaited<ReturnType<typeof catalogue.searchAreas>>>();
  const climbSearch = memoize<Awaited<ReturnType<typeof catalogue.searchClimbs>>>();
  const details = memoize<CatalogueDetails>();
  const batches = new Map<string, DataLoader<CatalogueTarget, CatalogueDetails, string>>();
  for (const adapter of adapters) {
    if (adapter.getDetailsBatch)
      batches.set(
        catalogueAdapterId(adapter),
        new DataLoader(adapter.getDetailsBatch.bind(adapter), {
          cacheKeyFn: (target) => JSON.stringify([target.scope, target.id, target.url]),
          maxBatchSize: 50,
        }),
      );
  }
  const routes = memoize<Awaited<ReturnType<typeof search.getAreaRoutes>>>();
  const photos = memoize<Awaited<ReturnType<NonNullable<ClimbingCatalogueAdapter["getPhotos"]>>>>();
  const links =
    memoize<Awaited<ReturnType<NonNullable<ClimbingCatalogueAdapter["getMediaLinks"]>>>>();
  const posts = memoize<Awaited<ReturnType<NonNullable<ClimbingCatalogueAdapter["getPosts"]>>>>();

  function node(
    providerId: CatalogueProviderId,
    target: CatalogueTarget,
    summary?: { name: string | null; grade?: string | null },
    adapterId?: string,
  ) {
    const adapter = adapters.find(
      (item) =>
        item.providerId === providerId && (!adapterId || catalogueAdapterId(item) === adapterId),
    );
    if (!adapter) throw new GraphQLError("Catalogue provider is not configured.");
    const lookupId = catalogueAdapterId(adapter);
    const key = JSON.stringify([lookupId, target.scope, target.id, target.url]);
    const batch = batches.get(lookupId);
    const getDetails = adapter.getDetails?.bind(adapter);
    const getPhotos = adapter.getPhotos?.bind(adapter);
    const getMediaLinks = adapter.getMediaLinks?.bind(adapter);
    const getPosts = adapter.getPosts?.bind(adapter);
    const detail = () =>
      batch
        ? batch.load(target).catch(sourceFailure)
        : getDetails && details(key, () => getDetails(target));
    const section = async (pattern: RegExp) =>
      (await detail())?.sections
        ?.filter((item) => pattern.test(item.label) || pattern.test(item.sourceKey))
        .map((item) => item.text)
        .join("\n") || null;
    const readPosts = (first: number) =>
      getPosts && posts(key + first, () => getPosts(target, first));
    const readRoutes = async () => {
      const result = await routes(key, () =>
        search.getAreaRoutes(adapterId ?? providerId, target.id),
      );
      if (result.status === "failed")
        throw new GraphQLError("Area route lookup failed.", {
          cause: result.error,
          extensions: {},
        });
      return result.status === "ok" ? result : null;
    };
    return {
      provider: providerId.toUpperCase().replaceAll("-", "_"),
      id: target.id,
      url: async () => (summary ? target.url : (await detail())?.url),
      sources: async () => {
        const url = summary ? target.url : (await detail())?.url;
        return url ? [attribution(providerId, target.id, url)] : [];
      },
      name: async () => (summary ? summary.name : (await detail())?.name),
      grade: async () => (summary ? summary.grade : (await detail())?.grade),
      description: () => section(/description/i),
      access: () => section(/access|approach|getting there|^content\.(area)?location$/i),
      protection: () => section(/protection/i),
      sections: async () => (await detail())?.sections,
      rating: async () => (await detail())?.rating,
      firstAscent: async () => (await detail())?.firstAscent,
      photoCount: async () => (await detail())?.photoCount,
      topos: async () => (await detail())?.topos,
      photos: async (args: Limit) => {
        const first = limit(args);
        if (getPhotos) return photos(key + first, () => getPhotos(target, first));
        if (getPosts && target.scope === "climb")
          return (await readPosts(first))
            ?.flatMap((post) => (post.photoUrl ? [{ url: post.photoUrl }] : []))
            .slice(0, first);
        return (await detail())?.photos?.slice(0, first);
      },
      videos: (args: Limit) => {
        const first = limit(args);
        return getMediaLinks && links(key + first, () => getMediaLinks(target, first));
      },
      comments: (args: Limit) => readPosts(limit(args)),
      climbs: async (args: Limit) => {
        const first = limit(args);
        return (await readRoutes())?.candidates
          .slice(0, first)
          .map((climb) => climbNode(climb, lookupId));
      },
      climbsComplete: async (args: Limit) => {
        const first = limit(args);
        const result = await readRoutes();
        return result?.complete && result.candidates.length <= first;
      },
      climbsCoverage: async (args: Limit) => {
        const first = limit(args);
        const result = await readRoutes();
        return (
          result && (result.candidates.length > first ? "truncated" : catalogueCoverage(result))
        );
      },
    };
  }
  function climbNode(climb: CatalogueCandidate, adapterId?: string) {
    return node(
      climb.providerId,
      { scope: "climb", id: climb.externalId, url: climb.url },
      climb,
      adapterId,
    );
  }
  function selected(scope: CatalogueTarget["scope"], input: Selection) {
    return node(providers[input.provider], { scope, id: input.id, url: input.url ?? undefined });
  }
  function areas(result: Awaited<ReturnType<typeof catalogue.searchAreas>>, first: number) {
    return {
      ...coverageResult(result.areas.length > first ? "truncated" : result.coverage),
      issues: result.issues,
      areas: result.areas.slice(0, first).map(({ area, attribution, sources }) => ({
        ...node(
          attribution.providerId,
          { scope: "area", id: area.externalId, url: area.url },
          area,
          sources[0]?.adapterId,
        ),
        sources: sources.map((source) => source.attribution),
      })),
    };
  }
  return {
    area: (input: Selection) => selected("area", input),
    climb: (input: Selection) => selected("climb", input),
    searchClimbs: async (args: Limit & { name: string }) => {
      const first = limit(args);
      const result = await climbSearch(args.name, () => catalogue.searchClimbs(args.name));
      return {
        ...coverageResult(result.climbs.length > first ? "truncated" : result.coverage),
        issues: result.issues,
        climbs: result.climbs.slice(0, first).map(({ climb, sources }) => ({
          ...climbNode(climb, sources[0]?.adapterId),
          sources: sources.map((source) => source.attribution),
        })),
      };
    },
    searchAreas: async (args: Limit & { name: string }) => {
      const first = limit(args);
      return areas(
        await areaSearch(`name:${args.name}`, () => catalogue.searchAreas(args.name)),
        first,
      );
    },
    searchNearby: async (
      args: Limit & { latitude: number; longitude: number; radiusMeters: number },
    ) => {
      const first = limit(args);
      return areas(
        await areaSearch(JSON.stringify([args.latitude, args.longitude, args.radiusMeters]), () =>
          catalogue.searchNearby(args.latitude, args.longitude, args.radiusMeters),
        ),
        first,
      );
    },
  };
}
