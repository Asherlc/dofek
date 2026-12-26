import { http } from "msw";
import { vi } from "vitest";
import type { CatalogueSeed } from "../contracts.ts";
import { OpenBetaCatalogueAdapter } from "../openbeta.ts";
import { server } from "./server.ts";

export const id = "6cc9b5d5-02d5-555a-948b-e2fffc9bd82c";
export const areaId = "7120fcf9-ae19-5adc-ab0d-d04f749c2e91";
export const seed = {
  providerId: "kaya",
  externalId: null,
  sourceUrl: null,
  name: "Cragmont Crack",
  kind: null,
  setting: null,
  locations: [],
} satisfies CatalogueSeed;
export function climb(overrides = {}) {
  return {
    uuid: id,
    name: "Cragmont Crack",
    type: { trad: true, tr: true, sport: false, bouldering: false },
    grades: { yds: "5.6", french: "4c" },
    metadata: { lat: 0, lng: 0 },
    parent: { uuid: areaId, area_name: "Northeast Face", metadata: { lat: 37.89, lng: -122.26 } },
    pathTokens: ["Northeast Face"],
    ancestors: [areaId],
    ...overrides,
  };
}
export function page(
  found = 1,
  current = 1,
  hits = [{ document: { climbUUID: id, climbName: "Cragmont Crack" } }],
) {
  return { found, page: current, hits, search_cutoff: false };
}
export function client(values: unknown[]) {
  const next = () => Response.json(values.shift());
  server.use(
    http.get("https://typesense-01.openbeta.io/collections/climbs/documents/search", next),
    http.post("https://api.openbeta.io", next),
  );
  // Record the transport options while MSW serves the responses.
  return vi.fn(fetch);
}
export function lookup(overrides = {}) {
  return testAdapter(
    client([{ data: { climb: climb(overrides) } }]),
    climb(overrides).parent,
  ).search({
    ...seed,
    providerId: "openbeta",
    externalId: id,
  });
}

export function testAdapter(fetchFn: typeof fetch, parent = climb().parent) {
  server.use(
    http.post("https://api.openbeta.io", async ({ request }) => {
      const body = await request.clone().json();
      if (body?.query?.includes("CatalogueParentContext"))
        return Response.json({
          data: {
            area: {
              uuid: body.variables.uuid,
              area_name: parent.area_name,
              metadata: parent.metadata,
              totalClimbs: 0,
            },
          },
        });
    }),
  );
  return new OpenBetaCatalogueAdapter(async (input, init) => {
    const body = init?.body ? JSON.parse(String(init.body)) : null;
    return body?.query?.includes("CatalogueParentContext")
      ? fetch(input, init)
      : fetchFn(input, init);
  });
}
