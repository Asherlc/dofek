import { inspect } from "node:util";
import { describe, expect, it, vi } from "vitest";
import { TheCragAccessError, TheCragLogbookClient } from "./thecrag.ts";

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
  it.each([
    [400, /denied logbook access \(400\)/],
    [401, /401.*reconnect/],
    [403, /denied logbook access \(403\)/],
    [429, /429.*weekly usage budget/],
    [302, /request failed \(302\)/],
    [500, /request failed \(500\)/],
    [200, /invalid logbook JSON/],
  ] as const)("keeps upstream %i errors free of sensitive content", async (status, message) => {
    const client = new TheCragLogbookClient(
      async () => new Response("test-key private notes", { status }),
      "test-key",
    );
    const error = await client.fetchPage(1).catch((error: unknown) => error);
    expect(error).toBeInstanceOf(Error);
    expect(error).toHaveProperty("message", expect.stringMatching(message));
    if (status === 400 || status === 401 || status === 403) {
      expect(error).toBeInstanceOf(TheCragAccessError);
      expect(error).toHaveProperty("status", status);
    }
    expect(inspect(error)).not.toMatch(/test-key|private notes/);
  });
  it("keeps a denial actionable even when the response has no body", async () => {
    const client = new TheCragLogbookClient(
      async () => new Response(null, { status: 403 }),
      "test-key",
    );
    await expect(client.fetchPage(1)).rejects.toMatchObject({ status: 403 });
  });
  it.each([true, false])(
    "preserves the denial when body cleanup fails (diagnostics enabled: %s)",
    async (enabled) => {
      const onDiagnostic = vi.fn();
      const body = new ReadableStream();
      // Observe the detached cleanup promise so a failed handler fails this test directly.
      let handled: Promise<unknown> | undefined;
      vi.spyOn(body, "cancel").mockImplementation(() => {
        const cancellation = Promise.reject<void>(new TypeError("private notes"));
        const handle = cancellation.catch.bind(cancellation);
        vi.spyOn(cancellation, "catch").mockImplementation((handler) => {
          handled = handle(handler);
          return handled;
        });
        return cancellation;
      });
      const client = new TheCragLogbookClient(
        async () => new Response(body, { status: 400 }),
        "test-key",
        enabled ? { onDiagnostic } : {},
      );
      await expect(client.fetchPage(1)).rejects.toMatchObject({ status: 400 });
      await expect(handled).resolves.toBeUndefined();
      if (enabled) {
        expect(onDiagnostic).toHaveBeenCalledWith(
          expect.objectContaining({ cause: "TypeError" }),
          "logbook_response_cancel",
        );
        expect(inspect(onDiagnostic.mock.calls)).not.toContain("private notes");
      }
    },
  );
  it("retains a caller-sanitized transport failure", async () => {
    const safe = new Error("offline");
    const client = new TheCragLogbookClient(
      async () => {
        throw new Error("sensitive");
      },
      "test-key",
      { transportError: () => safe },
    );
    await expect(client.fetchPage(1)).rejects.toBe(safe);
  });
  it("rejects a malformed owner envelope without carrying private details into the error", async () => {
    const client = new TheCragLogbookClient(
      async () => Response.json({ ...page, data: { ...page.data, account: null } }),
      "test-key",
    );
    const error = await client.fetchPrivatePage(2).catch((error: unknown) => error);
    expect(error).toHaveProperty("message", expect.stringContaining("invalid logbook response"));
    expect(inspect(error)).not.toContain("private notes");
  });
  it.each([
    ["https://www.thecrag.com/api/logbook/ascents?page=2", false, true],
    ["https://www.thecrag.com/api/logbook/ascents?page=2", true, false],
    ["https://example.org/api/logbook/ascents?page=2", false, false],
  ] as const)(
    "checks response origin %s and redirect flag %s before decoding private ascents",
    async (url, redirected, allowed) => {
      const response = Response.json(page);
      vi.spyOn(response, "url", "get").mockReturnValue(url);
      vi.spyOn(response, "redirected", "get").mockReturnValue(redirected);
      const client = new TheCragLogbookClient(async () => response, "test-key");
      if (allowed) await expect(client.fetchPage(2)).resolves.toMatchObject({ page: 2 });
      else {
        await expect(client.fetchPage(2)).rejects.toThrow(/unexpected theCrag logbook redirect/i);
        expect(response.bodyUsed).toBe(false);
      }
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
    expect(() => new TheCragLogbookClient(fetchFn, "  ")).toThrow(TheCragAccessError);
    // Plain JavaScript callers can omit a required constructor argument.
    expect(() => Reflect.construct(TheCragLogbookClient, [fetchFn])).toThrow(TheCragAccessError);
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
