import { HttpResponse, http } from "msw";
import { setupServer } from "msw/node";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import type { CatalogueSeed } from "./contracts.ts";
import { TheCragCatalogueAdapter } from "./thecrag.ts";

const api = "https://www.thecrag.com/api";
const server = setupServer();
beforeAll(() => server.listen({ onUnhandledFrame: "error" }));
afterEach(() => server.resetHandlers());
afterAll(() => server.close());

const seed: CatalogueSeed = {
  providerId: "openbeta",
  externalId: null,
  sourceUrl: null,
  name: "One",
  kind: null,
  setting: null,
  locations: [],
};

function adapter() {
  return new TheCragCatalogueAdapter({ request: fetch, environment: "production" });
}

describe("theCrag coverage", () => {
  it.each([
    { label: "200 unique rows", count: 200, repeated: 0, coverage: "unverified" },
    { label: "201 unique rows", count: 201, repeated: 0, coverage: "truncated" },
    { label: "a repeated row", count: 2, repeated: 1, coverage: "truncated" },
  ])("reports $label as $coverage", async ({ count, repeated, coverage }) => {
    const unique = Array.from({ length: count }, (_, index) => ({
      id: String(index + 100),
      name: `Row ${index}`,
      parentID: "42",
    }));
    const rows = [...unique, ...unique.slice(0, repeated)];
    server.use(
      http.get(`${api}/node/id/42`, () =>
        HttpResponse.json({ data: { id: "42", type: "area", name: "Test Area", ancestors: [] } }),
      ),
      http.get(`${api}/node/id/42/children/route`, () =>
        HttpResponse.json({ data: rows.map((row) => ({ ...row, type: "route" })) }),
      ),
      http.get(`${api}/node/id/42/children/area`, () =>
        HttpResponse.json({
          query: { id: "42" },
          data: rows.map((row) => ({ ...row, type: "area" })),
        }),
      ),
    );
    const result = await adapter().getAreaRoutes("42", { includeChildren: true });
    expect(result.candidates).toHaveLength(Math.min(count, 200));
    expect(result.childAreas?.areas).toHaveLength(Math.min(count, 200));
    expect(result).toMatchObject({ complete: false, coverage, childAreas: { coverage } });
  });

  it("reports a full lookup page as truncated for areas and routes", async () => {
    server.use(
      http.get(`${api}/lookup/node`, () =>
        HttpResponse.json({
          data: Array.from({ length: 25 }, (_, index) => ({
            id: index + 1,
            name: `Area ${index}`,
            type: "area",
          })),
        }),
      ),
    );
    expect((await adapter().searchAreas("Area")).coverage).toBe("truncated");
    expect(await adapter().search(seed)).toMatchObject({ candidates: [], coverage: "truncated" });
  });

  it("reports names beyond the three-lookup budget as truncated", async () => {
    const searched: (string | null)[] = [];
    server.use(
      http.get(`${api}/lookup/node`, ({ request }) => {
        searched.push(new URL(request.url).searchParams.get("search"));
        return HttpResponse.json({ data: [] });
      }),
    );
    const within = await adapter().search({ ...seed, aliases: ["Two", "Three"] });
    expect(within.coverage).toBe("unverified");
    const beyond = await adapter().search({ ...seed, aliases: ["Two", "Three", "Four"] });
    expect(beyond.coverage).toBe("truncated");
    expect(searched).toHaveLength(6);
  });
});
