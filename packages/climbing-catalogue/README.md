# @dofek/climbing-catalogue

Cross-provider climbing route search and conservative identity matching, with
source attribution and human-readable evidence. Independent of Dofek application
packages, databases, queues, caches, and UI frameworks.

```sh
npm install @dofek/climbing-catalogue
```

Requires Node.js 22.14 or newer. Ships ESM JavaScript and TypeScript declarations.

## Unified catalogue

Use `ClimbingCatalogue` for provider-agnostic area, route, and climb discovery.
Configure read adapters once; pass returned area and climb items directly to the
next operation.

```ts
import { ClimbingCatalogue } from "@dofek/climbing-catalogue/catalogue";
import { MountainProjectCatalogueAdapter } from "@dofek/climbing-catalogue/mountain-project";
import { OpenBetaCatalogueAdapter } from "@dofek/climbing-catalogue/openbeta";

const catalogue = new ClimbingCatalogue({
  adapters: [new MountainProjectCatalogueAdapter(fetch), new OpenBetaCatalogueAdapter(fetch)],
});

const { areas, coverage, issues } = await catalogue.searchAreas("Cragmont Park");
const selected = areas[0];
if (selected) {
  const { climbs, childAreas } = await catalogue.getAreaRoutes(selected);
  console.log(coverage, issues, climbs[0]?.attribution, childAreas);
}
```

`searchNearby(latitude, longitude, radiusMeters)` uses the same area result
shape. `getAreaRoutes` asks each source represented by the selected area for
direct child areas and direct routes. A lookup that cannot resolve one source
produces a failure for that source. Routes from the other sources remain.
Child areas are returned as selectable area items; following one does not
recursively load its descendants. When a source recorded `childAreasCount`
from a parent listing, the facade reuses that count for the matching source
if the child area response omits its own count.

Pass an async `childAreaNamesById` callback to `getAreaRoutes(area, { childAreaNamesById })`. It receives the direct children’s attributions in one batch and returns a `Map` from `providerId:externalId` to each child’s own child names. The catalogue makes no extra provider requests.

Named browse callers may opt into `getAreaRoutes(area, { includeChildPaths: true })`. When returned direct children include Mountain Project areas with subareas, the catalogue can make up to three parallel, quoted OR searches of at most 12 distinct safe child names each through the configured Mountain Project adapter. The [path resolver](src/nested-child-paths.ts) requires a unique guide hit under a listed parent. It checks nearby pins or, for children without any coordinates, consistent country and region ancestry across every source. Only a confirmed path supplies `nestedPath`. A unique nearby exact positive can place a child even when a batch is truncated. Missing results never imply absence. Unresolved, ambiguous, distant, or malformed results are left unplaced. No ancestry searches run by default, and no search is made for each row.

Only complete searches support shortened labels for paths or sibling matches. A truncated or unverified search can still supply a unique exact match. When a pinned child could match a listed park or bouldering area by a shorter name, the resolver scopes the existing batch to the public Mountain Project parent if all immediate ancestors agree on its safe normalized name. A shorter label can join a listed sibling only when the search identifies that sibling by native ID, the parent agrees, the guides are distinct, and every available pin is within 200 metres of the hit. A named rock inside a park keeps its own row.

For search and direct listings, [matching](src/matching-groups.ts) can combine several IDs from one guide when a distinctive label, exact pin, native parent ID and full ancestry agree. A pin shared by other labels disqualifies the match. [KAYA](src/kaya.ts) exposes the native parent ID when available. For cached direct children, the [catalogue](src/catalogue.ts) can use the verified listing parent internally. If any adapter contradicts the verified listing parent, the catalogue excludes that native ID from grouping and path discovery across all adapters. The original guide records stay available.

When upper hierarchies differ, [matching names and immediate parents](src/matching-groups.ts)
can identify one area if both pins are within 100 metres. Direct children of a
unified area can match without both pins, and child-list grouping can use
sibling-only regional aliases or shared child-name evidence.
Broad child listings with the same normalized label and immediate parent can
also use up to 150 km when at least eight distinctive shared child names cover
75% of the larger child list.
Each entry in
[`sources`](https://github.com/Asherlc/dofek/blob/main/packages/climbing-catalogue/src/catalogue.ts)
retains its adapter ID, provider ID, external ID, URL, and original ancestry.

`searchClimbs(name)` returns grouped suggestions with each candidate's original
provider result, match evidence, URL, provider ID, and external ID. Check
`coverage` and `issues` on every result: unsupported operations, truncated lists,
and provider failures remain visible.

### Coverage

Every adapter result, `childAreas` list, and catalogue result has a `coverage`:

| Value | Meaning |
| --- | --- |
| `confirmed` | The provider's response proves the list is complete. |
| `truncated` | Rows are missing or a sign of missing rows was seen: a full page or cap, an interrupted later page, repeated rows, or counts that disagree. |
| `unverified` | Nothing suggests missing rows, but the provider supplies no way to prove completeness. |

Only `truncated` lists produce an `incomplete` issue. An `unverified` list is
ordinary data, so do not present it as missing results. A combined result is
`truncated` if any provider list is, `confirmed` only if every list is, and
otherwise `unverified`. Failed and unsupported lookups count as `unverified` and
keep their own issues. For coverage by provider, use `ClimbingCatalogueSearch`.

`complete` is deprecated. It stays on every result and is true only when coverage
is `confirmed`; `searchComplete` and `searchCoverage` pair the same way on
`ClimbingCatalogueSearch.search` results. Custom adapters may still return only
`complete`: `true` is read as `confirmed` and `false` as `unverified`. Return
`coverage: "truncated"` to raise an issue. Identity matching requires `confirmed`
coverage, as defined in [the contracts](src/contracts.ts).

Configure `logbooks` with caller-owned `TickProvider` instances to enable
`postTick(selectedClimb, tick)`. The selected climb supplies its primary name
and native ID; the caller supplies the date, discipline, and outcome, with
optional grade and notes. Writes go only to configured logbooks using the primary native identity
and unambiguous, conflict-free explicit provider references. Display grouping
and name similarity never authorize another provider write. The result includes
one outcome per configured logbook and explicit unresolved, missing, skipped,
and failed states. A Mountain Project logbook without an authorized session is
reported as skipped for manual entry. Each configured provider receives at most
one write attempt per call. The catalogue treats each call to `postTick` as a new tick.
After a partial result, check the logbook for any unconfirmed write. Replaying
the entire call can duplicate ticks that already succeeded.

The facade does not load credentials, grant provider permissions, or persist
results. A returned climb selection carries its native candidate and only
verified destination IDs for tick posting. Direct reference groups are checked
against returned candidates and conflicting identity facts. A primary's
explicit provider reference is eligible for an absent target only when no
competing claim or conflicting observation exists. If either provider failed,
[retained results](src/catalogue-references.ts) stay visible but cannot authorize a
cross-provider write. The selected climb keeps its own native ID.
[Name-filtered hits](src/mountain-project.ts) still count as evidence against a write.
Display-only grouping never authorizes a
write. Pass a selection returned by this facade to `postTick`; constructing or
altering selections yourself bypasses the discovery checks. Only configured
logbooks contribute outcomes or determine completion. Configure each adapter's transport and token or application-key policy
according to that provider's section below. Public providers can return
incomplete data; `coverage` records only what their responses establish.
`ClimbingCatalogueSearch` and the provider adapters remain available for callers
that need their lower-level source-specific results.

## Region search

`searchAreas` is a name lookup. It returns same-named places anywhere, so a
query like `"California"` can include crags in Wales, Nevada, or Mexico that
happen to share the name. `searchRegions` resolves a region name instead:

```ts
const { regions } = await catalogue.searchRegions("California");
const picked = regions.length === 1 && regions[0]?.resolved ? regions[0] : undefined;
if (picked) {
  console.log(picked.region.area.name);
  console.log(picked.areas.map((area) => area.area.name));
  console.log(picked.unlocatedAreas.map((area) => area.area.name));
}
```

Open a region without asking only when there is exactly one entry and its
`resolved` is `true`; otherwise ask. A US state or country match is resolved,
but the name can still have several entries (Georgia the US state and Georgia
the country). Names that are not a US state or country return every name match
as candidates, ordered by how many other matches they contain, and only a sole
candidate is resolved. A state or country name for which only same-named places
elsewhere were found, for example while a guide is down, is not resolved. Guide
failures do not change `resolved` for other names, so check `issues` if a sole
candidate during an outage matters to you.

Each entry holds the matched area as `region`. `areas` contains other name hits
confirmed inside that region. `unlocatedAreas` contains name hits whose location
is not established; they must not be presented as being in the region (KAYA
often omits the state). To list the places inside a region, call
`getAreaRoutes(region.region)` and use `childAreas`. Name hits are only matches
on the name, not the region's contents.

To apply the same judgement to area or climb results, use
`catalogueRegionPlacement`:

```ts
import { catalogueRegionPlacement } from "@dofek/climbing-catalogue/regions";

const { climbs } = await catalogue.searchClimbs("Midnight Lightning");
const inYosemite = climbs.filter(
  (climb) => catalogueRegionPlacement(climb, "Yosemite") === "inside",
);
```

It returns `"inside"`, `"unlocated"`, or `"outside"` and makes no provider
requests. It accepts catalogue areas and climbs, including one cached provider
record wrapped as `{ sources: [{ attribution: { providerId }, area }] }` (or
`climb` in place of `area`). For a US state or country, one guide placing a
result elsewhere makes it `"outside"` even if another gives only a country or a
crag name. It is `"unlocated"` when another places it in the region, or files
the region under its sovereign (China > Hong Kong). A climb with only one area
label from Mountain Project (cached from 0.1.12 or earlier) or OpenBeta (no
[path tokens](https://raw.githubusercontent.com/OpenBeta/openbeta-graphql/develop/src/graphql/schema/Climb.gql))
does not establish a state or country. Do not present `"unlocated"` results as
being in the region. US state and country names are judged by each source's location path.
Any other name is matched as whole words against area names, ancestors, and climb
locations, so a same-named place elsewhere also counts. Country spellings come
from [`Intl.DisplayNames`](https://developer.mozilla.org/en-US/docs/Web/JavaScript/Reference/Global_Objects/Intl/DisplayNames)
and [i18n-iso-countries](https://github.com/michaelwittig/node-i18n-iso-countries).

Mountain Project breadcrumbs for US areas start at the state, and other
countries sit under `International` (for example
<https://www.mountainproject.com/area/105708959>), so region resolution
normalizes those paths before comparing them.

[Region resolution](src/region-resolution.ts) compares rooted paths after
normalizing country spellings. Repeated claims from one guide, missing paths,
and conflicting paths keep places separate. For a local feature with only
country and state context or a known leaf, pins must be within 100 m. A deeper
regional path allows representative points up to 2 km apart, including the
[Yosemite Valley example](src/region-resolution.test.ts). An unlocated listing
cannot bridge conflicting pins. State and country selection uses its own rules.

## Optional GraphQL reads

Install the optional peer `graphql@17.1.0` to import
`@dofek/climbing-catalogue/graphql`. Other entry points do not load GraphQL.
[GraphQL.js](https://github.com/graphql/graphql-js) runs the
[read-only schema](src/graphql.ts) in process. Create a fresh root for every
operation so that credentials, batched requests and results stay scoped to
one caller. The caller supplies adapters, deadlines and rate limits.

```ts
import { graphql } from "graphql";
import { catalogueSchema, createCatalogueRoot } from "@dofek/climbing-catalogue/graphql";
import { MountainProjectCatalogueAdapter } from "@dofek/climbing-catalogue/mountain-project";

const result = await graphql({
  schema: catalogueSchema,
  rootValue: createCatalogueRoot([new MountainProjectCatalogueAdapter(fetch)]),
  source: `query Guide($id: ID!, $includePhotos: Boolean!) {
    climb(provider: MOUNTAIN_PROJECT, id: $id) {
      name grade description protection firstAscent
      sources { providerId externalId url }
      photos(first: 1) @include(if: $includePhotos) { url credit }
    }
  }`,
  variableValues: { id: "105833505", includePhotos: true },
});
```

Use `searchClimbs`, `searchAreas` or `searchNearby` to discover grouped results.
Inspect `coverage`, `issues` and `sources`. Fields on a group describe its primary
source. [Nested reads and lookup caches](src/graphql.ts) use that source’s adapter,
including when both theCrag adapters are present. To choose a different source, pass its provider, native ID and URL to
`area` or `climb`. KAYA detail reads need the URL for its slug, as do 8a.nu
climbs. KAYA community requests only need an ID. An ID alone echoes the
selection without proving that a remote record exists.

Search and area climb lists default to 20 items. For direct routes select
`climbs(first: 10)` and `climbsCoverage(first: 10)` with the same limit. A list
shortened by `first` is `truncated`.
Media and comment lists default to five items. All `first` arguments accept
1 through 50. Limits bound returned items. Discovery still uses its existing
request budgets. Optional detail and community reads run only for selected
fields. Several fields share one provider response. Distinct nested items
can each require remote reads. Use small limits for interactive queries.

Check GraphQL `errors` even when `data` is present. Unavailable fields resolve
to null. An empty collection indicates no matches in the returned sample.
A provider failure produces a field error and can leave other fields usable.
Use `sections` to preserve labels, inherited context and publisher credits.
Keep error causes internal to the calling application. They can include
provider diagnostics that the serialized GraphQL response omits.

- [Mountain Project](https://www.mountainproject.com/api/v2/routes/105833505)
  provides text sections, access notes, first ascent and a thumbnail.
- [KAYA's public operations](https://kaya-app.kayaclimb.com/static/js/main.43b335fd.chunk.js)
  supply location photos, climb media links and bounded posts. Comments expose
  public ascent text and post captions separately. Climb photos come from
  the selected post sample. Media links can point to external video pages.
- [OpenBeta media](https://github.com/OpenBeta/openbeta-graphql/blob/develop/src/graphql/schema/Media.gql)
  keeps tagged targets for photos shown in an area gallery. Relative paths use
  the [production media host](https://openbeta.io/climb/9e9f275c-859b-5612-aa78-4fb21dad6d8f).
  [Photo licenses vary](https://docs.openbeta.io/how-to-contribute/contributing-data/photos/).
- [8a.nu crags](https://vlcapi.vertical-life.info/outdoor/v1/web/crags/sportclimbing/lebanon/beit-mery)
  may provide an image. A [route gallery count](https://vlcapi.vertical-life.info/outdoor/v1/web/crags/sportclimbing/lebanon/beit-mery/sectors/sector-6/routes/friendly-fire)
  does not supply the gallery.
- With authorized [theCrag API access](https://www.thecrag.com/article/API),
  the [reader](src/thecrag.ts) uses `show=info,topo` for labeled text and topo
  metadata. [DataLoader](https://github.com/graphql/dataloader) batches concurrent
  node reads in groups of up to 50. Keep `publisherId`, `copyrightId`, `credit`
  and `inheritedFrom` with the text. Confirm permission before storing or
  redistributing content. Ambiguous IDs fail independently. Invalid optional
  entries are omitted with their text and credits, so sections and topos may
  be partial. Photo counts and topo IDs do not imply image access.

## Search

```ts
import { ClimbingCatalogueSearch } from "@dofek/climbing-catalogue";
import { MountainProjectCatalogueAdapter } from "@dofek/climbing-catalogue/mountain-project";
import { OpenBetaCatalogueAdapter } from "@dofek/climbing-catalogue/openbeta";

const search = new ClimbingCatalogueSearch([
  new MountainProjectCatalogueAdapter(fetch),
  new OpenBetaCatalogueAdapter(fetch),
]);

const sources = await search.search({
  providerId: "mountain-project",
  externalId: "105736399",
  sourceUrl: "https://www.mountainproject.com/route/105736399/cheddar-corner",
  name: "Cheddar Corner",
  kind: "route",
  setting: "outdoor",
  locations: [],
});

for (const source of sources) {
  console.log(source.providerId, source.searchCoverage);
  for (const match of source.matches) {
    console.log(match.confidence, match.candidate.url, match.evidence);
  }
}
```

When a seed has an external ID, all its provider's adapters run first. The
current name, aliases, references, and locations inform subsequent discovery
without changing the original seed. A location conflict between native
observations or with another provider's candidate prevents confirmation.
Provider results validate before matching.
An unsuccessful provider request rejects with `CatalogueSearchError`, an
[`AggregateError`](https://tc39.es/ecma262/multipage/control-abstraction-objects.html#sec-aggregate-error-objects)
whose `errors` retains the original failures, whose `sources` retains successful
source results, whose `failures` pairs each failed provider ID with its original
error, and whose message has one display line per failed provider.
When a later page or detail read fails, `sources` retains validated rows with
`truncated` coverage and `failures` identifies the interrupted adapter. A failed
first lookup has no rows to preserve. Skipped searches have `unverified` coverage.
A failed native lookup without usable results leaves other discovery on the
original seed. The native lookup runs once. Callers own error reporting, user messages,
caching, scheduling, and retry policy; see the [search implementation](src/search.ts).

All seed fields shown above are required; `externalId`, `sourceUrl`, `name`,
`kind`, and `setting` may be null. Optional `aliases` and `references` carry
source-declared identity evidence. No user ID or log-entry ID is needed.
Location ancestry is ordered root to leaf. Each location has nullable `externalId`
and `name`, `scope: "area" | "climb"`, and nullable
`coordinates: { latitude, longitude }`. Area coordinates and route coordinates
remain distinct observations.

### Optional theCrag route search

Both adapters from `@dofek/climbing-catalogue/thecrag` can be configured
together. They keep the canonical `thecrag` provider ID for native route URLs,
references, attribution, identity, and ticks, and expose distinct adapter IDs
`thecrag-web` and `thecrag-api`. Both accept `{ request, environment }`.

- `TheCragCatalogueAdapter` uses the [website's JSON autocomplete endpoint](https://github.com/intiluha/thecrag-android-unofficial/blob/4fac383c953b3f45a5356adfec7e639aea6a8208/docs/research/api.md).
  Both autocomplete and route details use [same-origin credentials](https://developer.mozilla.org/en-US/docs/Web/API/Request/credentials).
  On a signed-in page at `https://www.thecrag.com`, pass the browser's
  `fetch` as `request` and select `environment: "production"`. The browser
  manages the session. A page on another origin or a Node process cannot
  inherit that login. Outside the page, supply a request function bound
  to an authorized session. Anonymous requests can fail: on 2026-12-25,
  anonymous Node requests to the autocomplete endpoint received a Cloudflare
  "Sorry, you have been blocked" page with HTTP 403. That is a refusal of the
  client, not a malformed request; use approved
  [API access](https://www.thecrag.com/article/API) rather than working around it.
- `TheCragApiCatalogueAdapter` uses [theCrag's documented facet search](https://www.thecrag.com/article/API)
  with a route filter and fuzzy name matching. Supply a request function that
  adds the approved application key in `X-CData-Key` on every request.
  This adapter sets `credentials: "omit"` for both search and details.

```ts
import { ClimbingCatalogue } from "@dofek/climbing-catalogue/catalogue";
import {
  TheCragApiCatalogueAdapter,
  TheCragCatalogueAdapter,
} from "@dofek/climbing-catalogue/thecrag";

const catalogue = new ClimbingCatalogue({
  adapters: [
    new TheCragCatalogueAdapter({ request: webRequest, environment: "production" }),
    new TheCragApiCatalogueAdapter({ request: apiRequest, environment: "production" }),
  ],
});
```

Select `"sandpit"` or `"production"` explicitly. Check the provider's access
terms for the selected endpoints. Neither adapter retries via the other.
Keep sandpit results separate from production. The environment selects
the request host, while candidate links use the canonical public origin.

A native theCrag ID uses one detail request. Cross-provider
search uses up to three seed names/aliases under the world ancestor, filters
route hits, and loads at most five unique matching route details. Each lookup
requests up to 25 hits. The adapter reports
`unverified` discovery because the lookup API does not establish that all
matching routes were returned, or `truncated` when a lookup page is full or a
name or route limit is reached. Published route grades and root-to-leaf
ancestors are included when supplied by the detail response. Route kind and
setting remain unknown unless explicit source evidence is available. No theCrag
catalogue response is cached by this package.

### Optional theCrag website sign-in (Node.js)

Use this unofficial flow only with permission to automate the account and
access the selected endpoints. Check [theCrag's usage policy](https://www.thecrag.com/en/terms)
and [API access requirements](https://www.thecrag.com/article/API) first.
Website sign-in does not grant application API access.

```ts
import { signInToTheCrag } from "@dofek/climbing-catalogue/thecrag";

// Supply credentials from the caller's secure input.
const adapter = await signInToTheCrag({
  request: fetch,
  environment: "production",
  username,
  password,
});
const result = await adapter.searchAreas("Cragmont Park");
```

Pass the returned adapter to `ClimbingCatalogue` like any other read adapter.
Use Node's fetch or a trusted equivalent that respects redirect settings,
exposes response cookies, and never logs or stores headers or bodies. Each
call uses a fresh [in-memory cookie jar](https://github.com/salesforce/tough-cookie)
scoped to one environment. Keep the adapter private to that user. Discard it
when finished. This releases the local session reference without logging out
on the server. The adapter retains no password and never signs in again
automatically. If the session expires, ask the user to sign in again.
Pass `onDiagnostic` to receive a sanitized error if the transport cannot
release the login response body. Cleanup does not block account verification.

The [observed form submission and account check](https://github.com/intiluha/thecrag-android-unofficial/blob/4fac383c953b3f45a5356adfec7e639aea6a8208/app/src/main/kotlin/xyz/intiluha/thecrag/data/auth/AuthRepository.kt#L50-L72)
use a per-session form token and verify the account after a redirect.
[Catalogue reads](https://github.com/intiluha/thecrag-android-unofficial/blob/4fac383c953b3f45a5356adfec7e639aea6a8208/app/src/main/kotlin/xyz/intiluha/thecrag/data/remote/SessionInterceptor.kt#L89-L108)
send the [`ApacheSessionID` session cookie](https://github.com/intiluha/thecrag-android-unofficial/blob/4fac383c953b3f45a5356adfec7e639aea6a8208/app/src/main/kotlin/xyz/intiluha/thecrag/data/remote/PersistentCookieJar.kt#L48-L54)
with `cookieAuth=1`. This flow has only been tested
with simulated responses. Changes to the form or additional interactive
checks can prevent sign-in. It does not configure tick writes or logbook imports.

## Discover areas and routes

Use the same `search` instance for public discovery. Nearby search accepts
decimal degrees and a positive radius in metres up to 50,000. It returns areas.
Select an area before requesting its direct routes.

Area discovery can recover an exact US state destination from KAYA's public [destination sitemap](https://kayaclimb.com/s3_sitemap/destination_sitemap_master_0.xml) when KAYA's name search omits it. The sitemap only supplies a candidate slug; the adapter validates the destination through KAYA's public GraphQL lookup and requires its direct parent to be United States. State-root grouping requires provider evidence of a top-level state destination and an exact state name. It does not change nearby searches, child discovery, or local crag matching. The shared state-name set uses USPS's [official state names](https://pe.usps.com/text/pub28/28apb.htm). KAYA's sitemap and GraphQL responses are public upstream data and can be incomplete or change independently.

Mountain Project returns an empty root-parent sentinel for [California's area](https://www.mountainproject.com/api/v2/areas/105708959); the adapter accepts only `{ id: 0, name: "" }` as absence and rejects other invalid parent IDs.

```ts
const nearby = await search.searchNearby(37.73059, -119.619, 1000);
const sources = await search.searchAreas("Manure Pile Buttress");
for (const source of sources) {
  if (source.status !== "ok") continue;
  const area = source.areas[0];
  if (!area) continue;
  const routes = await search.getAreaRoutes(source.adapterId, area.externalId, {
    includeChildren: true,
  });
  if (routes.status === "ok") {
    for (const route of routes.candidates) {
      console.log(route.providerId, route.url, route.grade, route.pitches);
    }
  }
}
```

Both area searches return one result per configured adapter in input order.
Each result identifies the adapter and the canonical provider. Check `status`
before reading its data. `getAreaRoutes` accepts an adapter ID, or a provider
ID when exactly one configured adapter uses that provider. When both theCrag
adapters are configured, pass `thecrag-web` or `thecrag-api`; a bare `thecrag`
lookup is ambiguous and throws. An unknown adapter returns `failed` with a null
`providerId`. The facade uses the original source attribution to report that
failure and retains results from the other sources.
The optional third argument `{ includeChildren: true }` asks for direct child
areas in the same result. Shared validation deduplicates children by native ID
and checks each child against its provider before returning it. Interrupted
pagination can return a partial listing. Providers that cannot list children
omit `childAreas`. Area records may include optional `childAreasCount` from a parent
listing. Pass that value as `expectedChildAreasCount` on a later
`getAreaRoutes` call for the same provider and area ID when the detail response
omits its own count.

- `ok` carries `areas` or `candidates` with `searchArea`. Check `coverage` even
  when the list is empty. Areas include the native ID, URL, name, root-to-parent
  labels and nullable area coordinates. These candidates have no identity
  confidence until matched against a seed.
- `unsupported` means the capability or requested provider is unavailable.
  Other adapters can continue implementing only `search`.
- `failed` carries the provider error. Successful results from other providers
  remain available. Invalid area names or nearby inputs reject before dispatch.

Kaya uses the public GraphQL `webSearchForLocation`, `webSearchForGym`,
`webClimbsForLocation`, and `webLocationsForLocation` operations in the
[observed web client bundle](https://kaya-app.kayaclimb.com/static/js/main.43b335fd.chunk.js).
Area discovery combines `webSearchForLocation` with `webSearchForGym` in one
request against the live GraphQL endpoint `https://kaya-beta.kayaclimb.com/graphql`,
echoing gym areas with a `gym:<id>` external ID, the
[Kaya gym profile URL](https://kaya-app.kayaclimb.com/gym/touchstonepacificpipe),
and country, region, and city ancestry when present.
Area routes are filtered to the deepest matching outdoor location,
deduplicated by climb ID, and paginated in batches of 25. It echoes the
requested area with null name/coordinates when no returned climb confirms it.
Gym routes read `webClimbsForGym(gym_id)` at the live GraphQL endpoint
`https://kaya-beta.kayaclimb.com/graphql` in batches of 25 with offsets capped
at 150. A full page at offset 150 marks the list as truncated. Unnamed gym
climbs use color, grade and #climbId.
When children are requested, climb and child pages share an offset and are
fetched together while both lists continue to progress. Each list stops
independently on a short page or when a page adds no new raw IDs. Later-page
unavailability or cancellation returns collected data as `truncated`, as do
repeated rows. First-page
errors, authentication failures, malformed responses, and other errors still
throw. Kaya retries an INTERNAL_SERVER_ERROR once.
Only outdoor locations have child pages and no fixed climb page limit.
Fully paged climb results are unverified because public totals are unavailable.
Area search returns up to 25 outdoor locations and 25 gyms independently.
Destination, area, and subarea type IDs `2`, `3`, and `4` are included while
other types are excluded. The public climb shape omits wallarea data and nearby
discovery is unsupported. Area results include the reported parent chain,
bounded to three levels. Missing parent data remains an empty ancestry.
The caller supplies the token resolver; access and consent remain governed by
Kaya's permissions.

TheCrag browser area search uses `/api/lookup/node` and filters `type: area`;
browser use of secondary endpoints may require special permission under the
[site API terms](https://www.thecrag.com/article/API).
The app adapter uses the documented area prefix endpoint and does not fall back
to browser lookup. App access requires the caller-authorized application key;
the adapter omits browser credentials. The app facet response has not been
verified with a real application key. Both area searches return at most 25
results and are `unverified` because these responses provide no verified total,
or `truncated` when the page is full.
theCrag direct child-area reads use `/api/node/id/{id}/children/area` only when
requested and are `unverified` because the response supplies no verified total.
If that optional request fails or returns malformed data, validated routes remain
available and the facade reports a failed child-area issue.
Nearby search walks nested map
children, preserves ancestor names, range-checks centers, deduplicates IDs, and
filters by distance. Area URLs use the site's
[`/en/climbing/world/area/{id}`](https://www.thecrag.com/en/climbing/world/area/11740915)
form. Area route reads validate direct parent IDs and route types, reuse route
detail conversion, and are `unverified`, or `truncated` past the 200-route cap or when rows repeat. See the [official API overview](https://www.thecrag.com/article/API)
and [published API samples](https://github.com/intiluha/thecrag-android-unofficial/tree/4fac383c953b3f45a5356adfec7e639aea6a8208/docs/api-samples).

[Mountain Project](src/mountain-project.ts) uses one
[search request](https://www.mountainproject.com/api/v2/search?q=Yosemite&from=0)
(POST with type `Area`) or one
[area read](https://www.mountainproject.com/api/v2/areas/105734057).
It reads direct route and area children from that same area response; child-area
completeness is asserted only when a child count confirms the list. Parent
listings keep each child's optional `child_areas_count` on that provider area
record as `childAreasCount`, including zero. Direct `getAreaRoutes` callers can
pass the same value as `expectedChildAreasCount` when a later area response
omits its own count. Catalogue selection forwards the count from the matching
provider source only. Conflicting counts, mismatches, duplicates, and capped
lists are `truncated`; non-leaves without a count are `unverified`. Direct routes
of a non-leaf are `unverified` because its route total includes descendants, or
`truncated` past 200 routes.
No verified radius query is available.
The observed [multi-pitch route JSON](https://www.mountainproject.com/api/v2/routes/105833505)
provides a pitch count and a summary grade, which cannot establish pitch grades.

[OpenBeta](src/openbeta.ts) uses the [GraphQL API](https://api.openbeta.io)
for `areas`, `cragsWithin` and `area`. Nearby results are
`unverified`, or `truncated` past the area limit. One viewport is filtered by great-circle distance from the
area coordinates. The viewport clips at ±180° longitude and approximates its
width using latitude, so it can miss areas across the date line or near the poles.
Each area search returns at most 25 areas per provider. Route reads stop at
200 direct climbs. With `includeChildren`, OpenBeta reads direct `children` from
the initial area query, including for non-leaf and oversized areas; see the
upstream [Area definition](https://raw.githubusercontent.com/OpenBeta/openbeta-graphql/develop/src/graphql/schema/Area.gql).
OpenBeta checks area metadata first and skips expansion of non-leaf or oversized
areas. Neither adapter recursively descends into subareas.

OpenBeta [published pitches](https://github.com/OpenBeta/openbeta-graphql/blob/develop/src/graphql/schema/Climb.gql)
appear in optional `candidate.pitches` in ascending `pitchNumber` order with
literal grade-system keys in `grades`. Missing, ungraded, nonpositive or
ambiguously repeated graded numbers are omitted. Gaps remain. A climb point
that repeats its parent's coordinates is left unknown. The parent retains its
area-scoped position.

## Source area context

Area locations may include optional `context` with a source URL, nullable literal
area type, plain-text sections, attributed tags with nullable source counts, and
source statistics. Sections and tags retain inherited-area labels when supplied.
These remain area observations: descriptions, counts and categorical steepness
do not become route measurements. Climb-scoped locations cannot carry this
context; see the [schemas](src/contracts.ts) and [plain-text projection](src/area-context.ts).

| Source | Area fields and hydration boundary |
| --- | --- |
| KAYA | Inline public and authenticated native destination/area/subarea fields supply descriptions, access text, type and access flags. Gym profiles retain address and website context. The separately verified native selection excludes unsupported public-only short descriptions. Parent references retain native IDs; no recursive location query is added. See the [reader](src/kaya.ts) and [native location client](https://set.plastick.rocks/location-11950.js.map). |
| Mountain Project | A native route's local area and its immediate parent supply source sections, access notes and route-type counts. Name-discovery hits lack a proven parent ID, so their area context remains unavailable rather than guessed. See the [reader](src/mountain-project.ts). |
| OpenBeta | The local area and immediate parent supply description/location text and source grade/discipline totals. Area reads are shared within a search and validate native UUIDs. See the [reader](src/openbeta.ts) and upstream [Area schema](https://github.com/OpenBeta/openbeta-graphql/blob/develop/src/graphql/schema/Area.gql). |
| 8a.nu / Vertical-Life | Verified crag and broader area records supply descriptions/access, crag flags with literal counts, and source statistics. Native crag/area identities are checked before attaching context. See the [reader](src/vertical-life.ts). |

Absent fields stay absent or nullable; each reader retains its observed source
contract rather than synthesizing tags from prose. Hydration requests are shared
within a search; callers own longer-lived caching, as defined by the
[adapter interface](src/contracts.ts) and readers above.

## Match decisions

[Climb search](src/catalogue.ts) ranks groups by their strongest matching name
before pagination. An exact primary name comes first, followed by declared
aliases and then suggestions. Equal ranks preserve source order. Accent and
leading article variants are suggestions. Short queries require a complete
word. Generic labels such as “Unnamed” and “V4” need independent ID evidence.

The [matcher](src/matching.ts) compares duplicate observations and competing
references across adapters. A disputed native record stays visible with a
warning. Contradictory kinds, settings or locations block inferred identity.
The [display groups](src/catalogue-references.ts) keep grade variants and source labels.
Without an explicit reference, grouping requires compatible outdoor evidence,
matching kind and local name, compatible known grades and nearby area pins.
Every pair must agree. Ambiguous chains and same-provider alternatives stay
separate.

The [search coordinator](src/search.ts) uses IDs verified by native URL
lookups and includes each observed native name in subsequent discovery.
[OpenBeta](src/openbeta.ts) checks up to three otherwise unmatched name hits
when the search exhausted a short list and a Mountain Project ID can prove a
rename. A matching ID is required to retain those results. [KAYA](src/kaya.ts)
uses a numeric reference for authenticated lookup and never derives an ID
from a slug.

| Confidence | Meaning |
| --- | --- |
| `source` | The recorded provider and external ID match; contradictions remain in the evidence. |
| `reference` | An explicit provider reference links the climbs without conflicting evidence. |
| `corroborated` | Exact/alias name, known kind, outdoor setting, compatible nearby local areas, complete discovery, and one plausible candidate support identity. |
| `possible` | A discovery suggestion requiring review; fuzzy names never establish identity. |

These are evidence-based suggestions, not instructions to merge records. A
complete search is scoped to its returned `searchArea` when supplied; an empty
incomplete result does not establish absence. Grades and tags stay attributed
to each provider. Catalogue search writes nothing and selects no stored winner.
See the [matching implementation](src/matching.ts) and its [regressions](src/matching.test.ts).

## Provider adapters and transport

Each adapter implements `ClimbingCatalogueAdapter` with a `providerId` and
`search(seed, recordedLocations?): Promise<CatalogueSearchResult>`. Optional
`adapterId` defaults to `providerId`. Catalogue registration rejects empty or
duplicate adapter IDs and allows adapters that share a provider ID, including
both theCrag adapters. Provider IDs are reserved for the provider's sole
adapter. When several adapters share a provider, give each a distinct ID
outside the provider namespace. Climb and area lookup results, failures, and
facade issues include `adapterId` so partial successes stay distinguishable.
The facade keeps one climb per native ID with separate adapter observations
and a single tick target.
Areas with the same native ID stay together. Every located observation must
support a match before areas from different providers can be grouped.

The optional `recordedLocations` preserve the logged ancestry when native
lookup enriches the search seed. Direct adapter calls can omit them. Use a subset of providers or supply
your own adapter for one of the supported provider namespaces.
[Adapter contract](src/contracts.ts) · [Search implementation](src/search.ts)

| Subpath | Export | Constructor |
| --- | --- | --- |
| `kaya` | `KayaCatalogueAdapter` | `(fetchFn, getAccessToken)` |
| `mountain-project` | `MountainProjectCatalogueAdapter` | `(fetchFn = fetch)` |
| `openbeta` | `OpenBetaCatalogueAdapter` | `(fetchFn)` |
| `vertical-life` | `VerticalLifeCatalogueAdapter` | `(fetchFn)` |
| `thecrag` | `TheCragCatalogueAdapter` | `({ request, environment })` |
| `thecrag` | `TheCragApiCatalogueAdapter` | `({ request, environment })` |

Kaya's token resolver returns `Promise<string | null>`; return null for public
metadata or resolve the current user's access token for authenticated details.
Supply your own rate-limited fetch, request deadlines, or specialized transport.
The caller supplies credentials. Only the optional theCrag sign-in helper
establishes a session.
The Kaya adapter classifies a GraphQL response as
`KayaCatalogueUnavailableError` when every error has code
`INTERNAL_SERVER_ERROR`, including responses with HTTP 200. Each KAYA read that
returns this server error is sent once more immediately through the caller's
fetch. If that retry fails, or answers with GraphQL errors or no data, the
first server error stands, although cancellation still surfaces as cancellation. There are no other
retries. Initial requests throw this error with a safe message for the caller's
retry policy. During area pagination, a classified error on a later page
returns collected routes and children as `truncated`.

Vertical-Life uses the `eight-a` provider namespace and public outdoor route
search. Area name search uses one
[collection search](https://vlcapi.vertical-life.info/collection/v1/web/search?query=Yosemite&pageIndex=0&pageSize=10&entityTypes%5B%5D=0&entityTypes%5B%5D=1)
request with `entityTypes[]=0` and `entityTypes[]=1`, `pageIndex=0` and
`pageSize=25`. Broader areas and crags share the area result shape. Area IDs use
`area:{id}:{countrySlug}:{areaSlug}` and crag IDs use
`crag:{id}:{category}:{countrySlug}:{cragSlug}` so the two namespaces stay
distinct and roundtrip to the public
[area](https://www.8a.nu/areas/united-states/yosemite-ca) and
[crag](https://www.8a.nu/crags/bouldering/united-states/camp-4) paths. Search
hits may omit coordinates. Completeness requires the unique returned hits to
match `totalAreas + totalCrags`; a short page is not enough, because the live
search can return fewer than the requested page size. Nearby search uses one
[map items](https://vlcapi.vertical-life.info/collection/v1/web/map/items?south_west_latitude=37.72&south_west_longitude=-119.63&north_east_latitude=37.76&north_east_longitude=-119.58&zoom=14&page_index=0&page_size=50)
page per bounding box, converts the radius to a conservative box using the same
6,371 km Earth radius as the nearby filter, keeps type `0` crags with a
`unified_id`, validates coordinates, and applies the exact nearby filter.
Longitude uses `asin(sin(angular radius) / cos(latitude))`; searches that
reach a pole request every longitude, and boxes that cross the antimeridian
are split into two requests.
Area polygons are omitted, and nearby results are `unverified`, or `truncated`
when a map page is full or 25 areas are found. Area route
reads validate the namespaced ID against the public
[area](https://vlcapi.vertical-life.info/collection/v1/web/areas/united-states/yosemite-ca)
or [crag](https://vlcapi.vertical-life.info/outdoor/v1/web/crags/bouldering/united-states/camp-4)
detail `unifiedId` and path. Broad areas return no direct climbs; with
`includeChildren` they read one
[crag list](https://vlcapi.vertical-life.info/outdoor/v1/web/crags?pageIndex=0&sortField=totalascents&category=69&order=desc&countrySlug=united-states&areaSlug=yosemite-ca)
page, keep crags whose country and area slugs match, and leave child
coordinates null. Child completeness requires every returned crag to match,
no duplicate IDs, and `pagination.hasNext` to be false. Crag route
reads use one public
[type 3 search](https://vlcapi.vertical-life.info/collection/v1/web/search?query=Camp%204&pageIndex=0&pageSize=20&entityTypes%5B%5D=3)
by the confirmed crag name, keep hits whose `cragId`, category, country slug
and crag slug match, reuse the existing candidate ancestry, and attach the
loaded crag coordinates and context without another request. That list is
`unverified` because the full crag climb list requires login, or `truncated`
when the single public search page is full or repeats a climb. Crag reads omit child areas because there is no verified public
sector listing. Native detail lookup
uses an 8a.nu route URL and validates its unified ID against the recorded ID. Discovery shares a
three-page budget across names; incomplete results remain suggestions. Hits are
screened before parent hydration:
an exact name or alias passes unless a known recorded area matches no hit label,
country name or slug, while a fuzzy name needs a matching non-country local area;
native IDs, explicit references and direct URLs remain eligible on their own.
A verified crag may omit the broader area slug, but a conflicting non-null slug
or wrong crag identity is rejected. Coordinates, wall angles and tags are
left unknown when absent from the response. The transport reads the observed
[collection search](https://vlcapi.vertical-life.info/collection/v1/web/search?query=Midnight%20Lightning&pageIndex=0&pageSize=5&entityTypes%5B%5D=3),
[outdoor detail](https://vlcapi.vertical-life.info/outdoor/v1/web/crags/bouldering/united-states/camp-4/sectors/unknown-sector-5dd83/routes/midnight-lightning),
[Friendly search](https://vlcapi.vertical-life.info/collection/v1/web/search?query=Friendly&pageIndex=0&pageSize=20&entityTypes%5B%5D=3),
[Friendly route detail](https://vlcapi.vertical-life.info/outdoor/v1/web/crags/sportclimbing/lebanon/beit-mery/sectors/sector-6/routes/friendly-fire)
and [Friendly crag detail](https://vlcapi.vertical-life.info/outdoor/v1/web/crags/sportclimbing/lebanon/beit-mery)
contracts used by the [deployed web client](https://www.8a.nu/_nuxt/BvPRvgJk.js).
The search record's `zlaggableId` matches the detail record's `unifiedId`;
the detail record's separate `zlaggableId` is not the catalogue identity
([example search](https://vlcapi.vertical-life.info/collection/v1/web/search?query=Midnight%20Lightning&pageIndex=0&pageSize=5&entityTypes%5B%5D=3),
[example detail](https://vlcapi.vertical-life.info/outdoor/v1/web/crags/bouldering/united-states/camp-4/sectors/unknown-sector-5dd83/routes/midnight-lightning)).

The adapters read observed application endpoints and may need updates when
providers change them. They are unofficial and unaffiliated with the providers.
Source references: [Kaya web application](https://kaya-app.kayaclimb.com/),
[Mountain Project route JSON](https://www.mountainproject.com/api/v2/routes/105734660),
[OpenBeta GraphQL schema](https://github.com/OpenBeta/openbeta-graphql/blob/develop/src/graphql/schema/Climb.gql).
Use only data you are authorized to access and follow each provider's terms.

TheCrag public-page catalogue enrichment is not included. Its site policy
prohibits screen scraping for programmatic access, and its general integration
guide says API access requires a legal agreement. The personal Logbook Read API
remains a separate, account-scoped source for an owner's ascents. See the
[usage policy](https://www.thecrag.com/en/terms), [API integration guide](https://www.thecrag.com/en/article/extend),
and [personal logbook API](https://www.thecrag.com/en/article/logbookreadapi).

### Personal theCrag ascents

```ts
import { TheCragLogbookClient } from "@dofek/climbing-catalogue/thecrag";

const logbook = new TheCragLogbookClient(fetch, personalKey);
const page = await logbook.fetchPage(1);
```

The [personal API](https://www.thecrag.com/article/logbookreadapi) grants
read access to the active supporter's own logbook, including private notes.
The owner supplies the key. Each call reads one page with an optional
`{ since, signal }`, where `since` is an exclusive Unix timestamp in seconds.
Check `page`, `perPage` and `numberAscents` before requesting more. Calls count
against the owner's weekly budget.

The [client](src/thecrag.ts) sends the key only in the request header, refuses
redirects and requests no caching. Use a trusted transport that never logs
headers or bodies. `fetchPage` returns account ID, pagination and ascent summaries
with ID, epoch, date and route ID, name and grade. Only the explicit
`fetchPrivatePage` import returns full ascent records, which may contain notes.
Treat both results as private. Keep any cache scoped to the owner and connection.
Neither method registers a search adapter or forwards data to another provider.

## Pure matching and schemas

```ts
import { matchCatalogueCandidates } from "@dofek/climbing-catalogue/matching";
import { catalogueSeedSchema } from "@dofek/climbing-catalogue/contracts";

const seed = catalogueSeedSchema.parse(input);
const matches = matchCatalogueCandidates(seed, providerResult, seed.locations);
```

`matching` exports name normalization, query-name preparation, name comparison,
local-area selection, the 100-metre proximity policy, and candidate matching.
`contracts` exports Zod schemas for seeds, locations, tags, candidates, search
results, and attributed source results, with named inferred types for each
except tags. Use `CatalogueCandidate["tags"][number]` for a candidate tag. `geometry`
exports coordinate and numeric wall-angle schemas. `kaya-tags` exposes literal
Kaya tag decoding independently of the search adapter. Import subpaths when
only one provider or pure contract is needed.

## Logbook ticks

`ClimbingTicks.postAll(tickWithoutClimbId, providerClimbIds)` attempts each
distinct configured provider concurrently when its route ID is supplied.
Missing route IDs reject individually.
Explicitly supplied unconfigured providers return `rejected` without a write.
Each result contains either the saved tick ID (`value`) or failure (`reason`).
The method does not retry. Share notes only when their visibility is appropriate
for every selected logbook. Check the logbook before retrying an uncertain post.

```ts
import { ClimbingTicks, MountainProjectTicks } from "@dofek/climbing-catalogue/ticks";
import { KayaTicks } from "@dofek/climbing-catalogue/kaya";
import { OpenBetaTicks } from "@dofek/climbing-catalogue/openbeta";
import { TheCragTicks } from "@dofek/climbing-catalogue/thecrag";
import { VerticalLifeTicks } from "@dofek/climbing-catalogue/vertical-life";

const ticks = new ClimbingTicks([
  new KayaTicks({ request: authenticatedKayaFetch, utcOffset: "-08:00" }),
  new MountainProjectTicks({ request: authenticatedMountainProjectFetch }),
  new OpenBetaTicks({ userId: confirmedOpenBetaUuid, request: authenticatedOpenBetaFetch }),
  new TheCragTicks({
    accountId: confirmedTheCragAccountId,
    auth: "web-session",
    request: authenticatedTheCragSessionFetch,
    environment: approvedTheCragEnvironment,
    leadStyle: (id) => confirmedLeadStyles.get(id) ?? null,
  }),
  new VerticalLifeTicks({
    routeUrl: (id) => confirmedEightAUrls.get(id) ?? null,
    request: authenticatedEightAFetch,
  }),
]);

const tickWithoutClimbId = {
  name: "Midnight Lightning",
  date: "2026-12-01",
  discipline: "boulder" as const,
  outcome: "Flash" as const,
  notes: "Shared with each selected logbook",
};
const providerClimbIds = {
  "mountain-project": "105835104",
  openbeta: confirmedOpenBetaClimbUuid,
  "eight-a": "36615",
  kaya: confirmedKayaClimbId,
  thecrag: confirmedTheCragRouteNodeId,
};
const results = await ticks.postAll(tickWithoutClimbId, providerClimbIds);
for (const result of results) {
  if (result.status === "fulfilled") console.log(result.providerId, result.value);
  else console.error(result.providerId, result.reason);
}
```

This example posts to KAYA, Mountain Project, OpenBeta, theCrag and Vertical-Life.
Use `post(providerId, tick)` for a single destination.

Supply confirmed provider climb IDs. A name match alone is insufficient.
Restrict each authenticated request function to its provider's endpoints
and reject redirects. OpenBeta requires the confirmed user UUID and bearer
authentication for its GraphQL tick mutation. Vertical-Life uses the caller's
authenticated 8a.nu web session only for
`https://www.8a.nu/api/unification/collection/v1/web/ascents/outdoor`; its
public detail lookup uses ordinary `fetch`.
Vertical-Life reads the public detail for a confirmed 8a.nu outdoor route, such
as the [Midnight Lightning route](https://www.8a.nu/crags/bouldering/united-states/camp-4/sectors/unknown-sector-5dd83/routes/midnight-lightning), and
posts to the observed outdoor ascents endpoint. Its detail `unifiedId` must
match the tick's climb ID; the payload uses the distinct native `zlaggableId`.
The detail must include a nonnegative integer `gradeIndex`; it supplies the
default grade proposal without treating the optional display grade as a
proposal. `Flash`, `Onsight`, `Redpoint`,
`Attempt`, and `Repeat` map to `f`, `os`, `rp`, `go`, and `rp` respectively;
Repeat also sets `repeat: true`. Top-rope uses type `tr` and the mapped outcome
as its subtype; `tries` is zero for `rp` and `go` (including Repeat), and null
for `tr`. These observed fields are grounded in the deployed
[8a.nu ascent client](https://www.8a.nu/_nuxt/XS8-vCgK.js),
[native detail client](https://www.8a.nu/_nuxt/BRZ_h8ia.js), and
[ascent form](https://www.8a.nu/_nuxt/vFnqs492.js). The library does not
perform live validation or submit writes during tests; no live submissions were
tested. The caller owns sign-in, consent, credential storage, duplicate
prevention, and storing returned receipts before reporting success. Keep
TheCrag personal keys read-only; see [its personal logbook section](#personal-thecrag-ascents).

Mountain Project route links work without authentication. Posting requires
a caller-supplied Mountain Project web session. The adapter checks the public
[route JSON](https://www.mountainproject.com/api/v2/routes/105734660), then
uses the session to read the canonical route page and
`/ajax/edit-tick/{routeId}/0` and to submit `/ajax/edit-tick-done` on
`https://www.mountainproject.com`. It uses the form's pitch count and accepts
up to 2,000 characters of notes.

- The [rope form](https://www.mountainproject.com/route/105734660/cragmont-crack)
  records lead attempts as `Fell/Hung`, repeats as unqualified leads, and
  Flash, Onsight and Redpoint by name. Top-rope successes use `TR`.
  The form cannot represent a failed top-rope attempt, so it rejects that case.
- The [boulder form](https://www.mountainproject.com/route/105835104/midnight-lightning)
  preserves Flash and Attempt and maps other outcomes to Send.

A receipt requires all prior tick IDs and exactly one new ID matching the
requested date. Avoid concurrent writes to the same route in one account.
Check the logbook before retrying an unclear result. Tests simulate saves.

KAYA requires the numeric climb ID from the catalogue and a caller-supplied
request with bearer authentication for the [KAYA GraphQL endpoint](https://kaya-beta.kayaclimb.com/graphql).
Use the catalogue URL for links because it includes the climb slug. Set
`utcOffset` to the offset at the climb on the tick date. The adapter uses local
noon and defaults to UTC when the offset is omitted.

[KAYA distinguishes sends from attempts](https://kayaclimb.com/support-articles/logging-your-climbs-on-kaya).
The operations below were observed in the [Android client](https://play.google.com/store/apps/details?id=com.project9a.redpoint)
3.55.4 (1681), in `assets/index.android.bundle`. Tests use simulated responses.

- `createAscent` returns the saved ascent ID. Flash, Onsight, Redpoint and
  Repeat use ascent type IDs 1, 2, 3 and 4 respectively. The adapter sends
  notes as a comment, sets `auto_post` to false and omits the display grade.
- `addAttemptToClimb` returns a climb and count. The adapter compares
  `attemptsForClimbSession` IDs before and after the write using the session
  from `sessionByDate`. It requires exactly one new ID. Avoid concurrent
  writes to that climb and check the logbook if confirmation fails. Attempts
  cannot carry notes, so KAYA rejects those ticks before sending a request.

The [OpenBeta tick schema](https://github.com/OpenBeta/openbeta-graphql/blob/develop/src/graphql/schema/Tick.gql)
and [tick form](https://github.com/OpenBeta/open-tacos/blob/develop/src/components/users/TickForm.tsx)
define the available fields and combinations. A tick uses a local calendar date.
Top-rope successes and boulder redpoints or onsights use Send. Lead results
retain the recorded outcome.

### Posting to theCrag

The caller supplies a request function that authenticates both POSTs.
Choose the mode that matches your authorized access. The writer never
switches modes or reads credentials from a browser.

- `auth: "application"` (default) uses the [documented application API](https://www.thecrag.com/article/API).
  The guide describes OAuth, application approval and the sandpit for testing.
  It currently says that applications for non-commercial access are closed.
- `auth: "web-session"` uses the [signed-in request format observed in an unofficial client](https://github.com/intiluha/thecrag-android-unofficial/blob/4fac383c953b3f45a5356adfec7e639aea6a8208/app/src/main/kotlin/xyz/intiluha/thecrag/data/auth/AuthApi.kt#L35-L65).
  It appends `?cookieAuth=1` to both API URLs. Supply a request function
  bound to the climber's existing authorized session. This mode is unofficial
  and does not grant permission to automate an account. Follow
  [theCrag's usage policy](https://www.thecrag.com/en/terms).

Keep credentials and IDs scoped to the selected environment. The
[personal logbook key](https://www.thecrag.com/en/article/logbookreadapi)
is read-only and cannot enable either mode.

Supply decimal strings for the account ID and route node ID. A lead needs
`leadStyle(nodeId)` to return `"Sport"` or `"Trad"`. Missing or unknown styles
reject before either request. Flash, Onsight and Attempt keep their meaning.
Boulder redpoints use `send` and repeats use `repeat`. Top-rope redpoints
and repeats use `clean`. A lead repeat uses the generic `tick` and loses
the repeat distinction. The API receives [gear style codes](https://github.com/intiluha/thecrag-android-unofficial/blob/4fac383c953b3f45a5356adfec7e639aea6a8208/app/src/main/kotlin/xyz/intiluha/thecrag/data/logbook/Logbook.kt#L292-L312)
such as `sport` or `top-rope`. Notes become a comment. The route supplies its grade.

The writer posts the same version 2 JSON to `/api/ascent/create/validate`
and then `/api/ascent/create`. A [validation response](https://github.com/intiluha/thecrag-android-unofficial/blob/4fac383c953b3f45a5356adfec7e639aea6a8208/docs/api-samples/ascent_validate_reply.json)
can echo the submitted data without an `ok` field. In that case the account,
route, version, gear style, tick and date must all match. Web-session validation
always requires a matching account and route, even when `ok` is present. Only the
[creation response](https://github.com/intiluha/thecrag-android-unofficial/blob/4fac383c953b3f45a5356adfec7e639aea6a8208/docs/api-samples/ascent_create_reply.json)
can confirm a saved `ascentID`. Tests simulate both responses. Check the
logbook before retrying a write whose result could not be confirmed.

## Development

```sh
pnpm --dir packages/climbing-catalogue test
pnpm --dir packages/climbing-catalogue build
pnpm --dir packages/climbing-catalogue typecheck
```

Tests run without databases, credentials, or live provider requests. Packaging
uses pnpm's [publish configuration overrides](https://pnpm.io/package_json#publishconfig)
to expose compiled files while workspace consumers use TypeScript sources.
