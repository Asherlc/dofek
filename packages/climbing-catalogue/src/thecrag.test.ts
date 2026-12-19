import { inspect } from "node:util";
import { describe, expect, it, vi } from "vitest";
import { TheCragLogbookClient } from "./thecrag.ts";

const ascent = {
  id: 12,
  epoch: "100",
  date: "2026-12-01",
  markdown: "private notes",
  route: { id: 15, name: "Wall", grade: "5.9", notes: "private notes" },
};
const page = {
  data: { account: { id: 123 }, page: 2, perPage: 1, numberAscents: 3, ascents: [ascent] },
};

describe("personal theCrag logbook", () => {
  it("requests one owner page and returns only ascent and route identifiers, date and published grade details by default", async () => {
    const fetchFn = vi.fn<typeof fetch>().mockImplementation(async () => Response.json(page));
    const client = new TheCragLogbookClient(fetchFn, "test-key");
    expect(await client.fetchPage(2, { since: 99 })).toEqual({
      account: { id: "123" },
      page: 2,
      perPage: 1,
      numberAscents: 3,
      ascents: [
        {
          id: "12",
          epoch: 100,
          date: "2026-12-01",
          route: { id: "15", name: "Wall", grade: "5.9" },
        },
      ],
    });
    expect(fetchFn).toHaveBeenCalledOnce();
    expect(fetchFn).toHaveBeenCalledWith(
      "https://www.thecrag.com/api/logbook/ascents?page=2&since=99",
      expect.objectContaining({
        redirect: "manual",
        cache: "no-store",
        credentials: "omit",
        headers: { "X-CData-Key": "key=test-key", Accept: "application/json" },
      }),
    );
    expect(inspect(client)).not.toContain("test-key");
    expect((await client.fetchPrivatePage(2)).ascents[0]).toMatchObject({
      markdown: "private notes",
    });
  });
  it.each([400, 401, 403, 429, 302, 500, 200])(
    "keeps upstream %i errors free of sensitive content",
    async (status) => {
      const client = new TheCragLogbookClient(
        async () => new Response("test-key private notes", { status }),
        "test-key",
      );
      const error = await client.fetchPage(1).catch((error: unknown) => error);
      expect(error).toBeInstanceOf(Error);
      expect(inspect(error)).not.toMatch(/test-key|private notes/);
    },
  );
  it("sanitizes rejected fetch and malformed ascent details", async () => {
    const fetchFn = vi
      .fn<typeof fetch>()
      .mockRejectedValueOnce(Error("test-key private notes"))
      .mockResolvedValueOnce(
        Response.json({ data: { ...page.data, ascents: [{ ...ascent, id: "private notes" }] } }),
      );
    const client = new TheCragLogbookClient(fetchFn, "test-key");
    await expect(client.fetchPage(2)).rejects.toThrow("theCrag logbook request failed");
    await expect(client.fetchPage(2)).rejects.toThrow("invalid ascent");
  });
  it("rejects invalid keys, pagination and timestamps before dispatch", async () => {
    const fetchFn = vi.fn<typeof fetch>();
    expect(() => new TheCragLogbookClient(fetchFn, "invalid\nkey")).toThrow(/key/);
    const client = new TheCragLogbookClient(fetchFn, "test-key");
    await expect(client.fetchPage(0)).rejects.toThrow();
    await expect(client.fetchPage(1, { since: -1 })).rejects.toThrow();
    expect(fetchFn).not.toHaveBeenCalled();
  });
  it("rejects an unrelated page", async () => {
    const client = new TheCragLogbookClient(async () => Response.json(page), "test-key");
    await expect(client.fetchPage(1)).rejects.toThrow(/page/);
  });
});
