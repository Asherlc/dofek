import { describe, expect, it, vi } from "vitest";
import type { CatalogueSeed } from "./contracts.ts";
import { TheCragApiCatalogueAdapter, TheCragCatalogueAdapter } from "./thecrag.ts";

const seed: CatalogueSeed = {
  providerId: "eight-a",
  externalId: null,
  sourceUrl: null,
  name: "Test Route",
  kind: "route",
  setting: "outdoor",
  locations: [],
};
const detail = {
  data: {
    id: "42",
    type: "route",
    name: "Test Route",
    grade: "6a",
    flags: { IsSport: 1 },
    ancestors: [
      { id: 7, name: "Test Crag" },
      { id: 8, name: "Test Wall" },
    ],
  },
};

describe("TheCragCatalogueAdapter", () => {
  it("loads a native route ID directly and preserves root-to-leaf ancestry", async () => {
    const request = vi.fn<typeof fetch>().mockResolvedValue(Response.json(detail));
    const adapter = new TheCragCatalogueAdapter({ request, environment: "production" });
    const result = await adapter.search({ ...seed, providerId: "thecrag", externalId: "42" });
    expect(request).toHaveBeenCalledOnce();
    expect(request).toHaveBeenCalledWith(
      "https://www.thecrag.com/api/node/id/42?show=ancestors",
      expect.objectContaining({ method: "GET", redirect: "error", credentials: "same-origin" }),
    );
    expect(result).toMatchObject({
      complete: true,
      candidates: [{ externalId: "42", grade: "6a" }],
    });
    expect(result.candidates[0]?.locations.map((location) => location.name)).toEqual([
      "Test Crag",
      "Test Wall",
    ]);
  });

  it("looks up route candidates by name and aliases using the world ancestor", async () => {
    const request = vi.fn<typeof fetch>().mockImplementation(async (input) => {
      const url = new URL(String(input));
      if (url.pathname === "/api/lookup/node")
        return Response.json({
          data: [
            { id: 41, name: "Test Route", type: "area", qualifier: "ignored" },
            { id: 42, name: "Test Route", type: "route", qualifier: "ignored" },
          ],
        });
      return Response.json(detail);
    });
    const adapter = new TheCragCatalogueAdapter({ request, environment: "sandpit" });
    const result = await adapter.search({ ...seed, aliases: ["Alias Route", "Test Route"] });
    const lookup = new URL(String(request.mock.calls[0]?.[0]));
    expect(lookup.origin).toBe("https://sandpit.thecrag.com");
    expect(lookup.searchParams.get("ancestor")).toBe("7546063");
    expect(lookup.searchParams.get("page-size")).toBe("25");
    expect(request.mock.calls.every(([, init]) => init?.credentials === "same-origin")).toBe(true);
    expect(request.mock.calls.every(([, init]) => init?.redirect === "error")).toBe(true);
    expect(request.mock.contexts.every((receiver) => receiver === undefined)).toBe(true);
    expect(result.candidates.map(({ externalId }) => externalId)).toEqual(["42"]);
    expect(result.complete).toBe(false);
  });

  it("rejects a mismatched detail ID and malformed responses with clean errors", async () => {
    const adapter = new TheCragCatalogueAdapter({
      request: async () => Response.json({ data: { ...detail.data, id: "99" } }),
      environment: "production",
    });
    await expect(
      adapter.search({ ...seed, providerId: "thecrag", externalId: "42" }),
    ).rejects.toThrow("theCrag catalogue lookup failed.");
  });

  it("does not let an unrelated first lookup suppress a later alias match and limits lookup requests", async () => {
    const request = vi.fn<typeof fetch>().mockImplementation(async (input) => {
      const url = new URL(String(input));
      if (url.pathname === "/api/lookup/node")
        return Response.json({
          data: [{ id: "42", name: "Other Name", type: "route", qualifier: null }],
        });
      return Response.json(detail);
    });
    const adapter = new TheCragCatalogueAdapter({ request, environment: "production" });
    const result = await adapter.search({
      ...seed,
      name: "Unrelated",
      aliases: ["Other Name", "Another", "Fourth", "Fifth"],
    });
    expect(
      request.mock.calls.filter(([url]) => String(url).includes("/api/lookup/node")),
    ).toHaveLength(3);
    expect(result.candidates.map(({ externalId }) => externalId)).toEqual(["42"]);
  });

  it("uses the official fuzzy route endpoint, safely encodes names, and shares detail lookup", async () => {
    const request = vi.fn<typeof fetch>().mockImplementation(async (input) => {
      const url = new URL(String(input));
      if (url.pathname.includes("fuzzy-search"))
        return Response.json({ data: [{ id: "42", name: "A/B Route", type: "route" }] });
      return Response.json(detail);
    });
    const adapter = new TheCragApiCatalogueAdapter({ request, environment: "sandpit" });
    const result = await adapter.search({ ...seed, name: "A/B Route" });
    const lookup = String(request.mock.calls[0]?.[0]);
    expect(lookup.startsWith("https://sandpit.thecrag.com/")).toBe(true);
    expect(lookup).toContain(
      "/api/facet/nodes/of-node-type/route/at/7546063/fuzzy-search/A%2FB%20Route/",
    );
    expect(lookup).toContain("page=1&perPage=25");
    expect(String(request.mock.calls[1]?.[0])).toBe(
      "https://sandpit.thecrag.com/api/node/id/42?show=ancestors",
    );
    expect(request.mock.calls.map(([, init]) => init?.credentials)).toEqual(["omit", "omit"]);
    expect(request.mock.calls.every(([, init]) => init?.redirect === "error")).toBe(true);
    expect(result.candidates.map(({ externalId }) => externalId)).toEqual(["42"]);
  });

  it.each([".", ".."])("skips official lookup for path segment %s", async (name) => {
    const request = vi.fn<typeof fetch>().mockResolvedValue(Response.json({ data: [] }));
    const adapter = new TheCragApiCatalogueAdapter({ request, environment: "production" });
    const result = await adapter.search({ ...seed, name });
    expect(request).not.toHaveBeenCalled();
    expect(result).toEqual({ candidates: [], complete: false });
  });

  it("uses native IDs directly in API mode and sanitizes request failures", async () => {
    const request = vi
      .fn<typeof fetch>()
      .mockRejectedValue({ statusCode: 503, responseBody: "private" });
    const adapter = new TheCragApiCatalogueAdapter({ request, environment: "production" });
    await expect(
      adapter.search({ ...seed, providerId: "thecrag", externalId: "42" }),
    ).rejects.toMatchObject({
      reason: "http",
      status: 503,
      message: "theCrag catalogue lookup failed.",
    });
    expect(request).toHaveBeenCalledOnce();
    expect(String(request.mock.calls[0]?.[0])).toBe(
      "https://www.thecrag.com/api/node/id/42?show=ancestors",
    );
    expect(request.mock.calls[0]?.[1]).toMatchObject({ credentials: "omit", redirect: "error" });
  });
});
