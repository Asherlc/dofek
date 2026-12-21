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

  it.each([
    ["cross-origin", false, "https://example.test/api/node/id/42?show=ancestors"],
    ["redirected", true, "https://www.thecrag.com/api/node/id/42?show=ancestors"],
  ] as const)("rejects %s responses before parsing", async (_label, redirected, responseUrl) => {
    const json = vi.fn(async () => detail);
    const response = new Response(JSON.stringify(detail));
    vi.spyOn(response, "json").mockImplementation(json);
    vi.spyOn(response, "redirected", "get").mockReturnValue(redirected);
    vi.spyOn(response, "url", "get").mockReturnValue(responseUrl);
    const adapter = new TheCragCatalogueAdapter({
      request: async () => response,
      environment: "production",
    });
    await expect(
      adapter.search({ ...seed, providerId: "thecrag", externalId: "42" }),
    ).rejects.toMatchObject({ reason: "invalid_response" });
    expect(json).not.toHaveBeenCalled();
    expect(response.bodyUsed).toBe(false);
  });

  it("sanitizes HTTP 403 and invalid JSON errors", async () => {
    const forbidden = new TheCragCatalogueAdapter({
      request: async () => new Response("private response", { status: 403 }),
      environment: "production",
    });
    await expect(
      forbidden.search({ ...seed, providerId: "thecrag", externalId: "42" }),
    ).rejects.toMatchObject({
      reason: "http",
      status: 403,
      message: "theCrag catalogue lookup failed.",
    });

    const malformedJson = new TheCragCatalogueAdapter({
      request: async () => new Response("not json"),
      environment: "production",
    });
    await expect(
      malformedJson.search({ ...seed, providerId: "thecrag", externalId: "42" }),
    ).rejects.toMatchObject({ reason: "invalid_response" });
  });

  it.each([
    new TypeError("private transport details"),
    { statusCode: "429" },
    Object.assign(new Error("out of range"), { statusCode: 99 }),
  ])("sanitizes non-HTTP transport failures", async (error) => {
    const adapter = new TheCragCatalogueAdapter({
      request: async () => {
        throw error;
      },
      environment: "production",
    });
    await expect(
      adapter.search({ ...seed, providerId: "thecrag", externalId: "42" }),
    ).rejects.toMatchObject({
      reason: "transport",
      status: null,
      message: "theCrag catalogue lookup failed.",
    });
  });

  it("uses theCrag reference ID instead of an unrelated seed provider ID", async () => {
    const request = vi.fn<typeof fetch>().mockResolvedValue(Response.json(detail));
    const adapter = new TheCragCatalogueAdapter({ request, environment: "production" });
    const result = await adapter.search({
      ...seed,
      providerId: "eight-a",
      externalId: "999",
      references: [
        { providerId: "eight-a", externalId: "888" },
        { providerId: "thecrag", externalId: "42" },
      ],
    });
    expect(request).toHaveBeenCalledOnce();
    expect(String(request.mock.calls[0]?.[0])).toContain("/api/node/id/42?");
    expect(result.candidates.map(({ externalId }) => externalId)).toEqual(["42"]);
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

  it("loads at most five unique details and stops before another alias lookup", async () => {
    const request = vi.fn<typeof fetch>().mockImplementation(async (input) => {
      const url = new URL(String(input));
      if (url.pathname === "/api/lookup/node")
        return Response.json({
          data: Array.from({ length: 7 }, (_, index) => ({
            id: String(index + 40),
            name: seed.name,
            type: "route",
          })),
        });
      const id = url.pathname.split("/").at(-1);
      return Response.json({ data: { ...detail.data, id } });
    });
    const adapter = new TheCragCatalogueAdapter({ request, environment: "production" });
    const result = await adapter.search({ ...seed, aliases: ["Second Alias", "Third Alias"] });
    expect(result.candidates).toHaveLength(5);
    expect(request).toHaveBeenCalledTimes(6);
    expect(
      request.mock.calls.filter(([input]) => String(input).includes("/api/lookup/node")),
    ).toHaveLength(1);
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

  it("rejects malformed lookup shapes with a sanitized error", async () => {
    const adapter = new TheCragApiCatalogueAdapter({
      request: async () => Response.json({ data: { id: "42", name: "Test Route" } }),
      environment: "production",
    });
    await expect(adapter.search(seed)).rejects.toMatchObject({
      reason: "invalid_response",
      message: "theCrag catalogue lookup failed.",
    });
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
