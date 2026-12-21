import { inspect } from "node:util";
import { HttpResponse, http } from "msw";
import { setupServer } from "msw/node";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { TheCragAccessError, TheCragLogbookClient, TheCragTicks } from "./thecrag.ts";
import { ClimbingTicks, type ClimbTick } from "./ticks.ts";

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
    for (const invalidKey of ["invalid\nkey", "secret\r\n", "secret\u007f", "secret\u0100"])
      expect(() => new TheCragLogbookClient(fetchFn, invalidKey)).toThrow(TheCragAccessError);
    expect(() => new TheCragLogbookClient(fetchFn, "  ")).toThrow(TheCragAccessError);
    expect(() => new TheCragLogbookClient(fetchFn, "key\t123\xe9")).not.toThrow();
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

describe("TheCrag ticks", () => {
  const server = setupServer();
  const tick: ClimbTick = {
    climbId: "42",
    name: "Test route",
    date: "2026-12-19",
    discipline: "lead",
    outcome: "Flash",
    notes: "clean",
  };
  const validationEcho = {
    account: "123",
    node: "42",
    version: 2,
    tick: "flash",
    date: tick.date,
    climbedGearStyle: "sport",
  };

  beforeAll(() => server.listen({ onUnhandledFrame: "error" }));
  afterEach(() => server.resetHandlers());
  afterAll(() => server.close());

  it("validates then creates a tick through the caller transport", async () => {
    const requests: Array<{ path: string; body: unknown }> = [];
    server.use(
      http.post(
        /^https:\/\/sandpit\.thecrag\.com\/api\/ascent\/create(?:\/validate)?$/,
        async ({ request }) => {
          requests.push({
            path: request.url,
            body: z.object({ data: z.record(z.string(), z.unknown()) }).parse(await request.json()),
          });
          return HttpResponse.json(
            {
              ok: requests.length === 1 ? {} : { ascentID: 99 },
              data: { account: 123, node: 42 },
            },
            { status: 202 },
          );
        },
      ),
    );
    const ticks = new ClimbingTicks([
      new TheCragTicks({
        request: fetch,
        accountId: "123",
        environment: "sandpit",
        leadStyle: () => "Sport",
      }),
    ]);
    expect(ticks.routeUrl("thecrag", "42")).toBe("https://www.thecrag.com/route/42");
    await expect(ticks.post("thecrag", tick)).resolves.toBe("99");
    expect(requests.map(({ path }) => path)).toEqual([
      "https://sandpit.thecrag.com/api/ascent/create/validate",
      "https://sandpit.thecrag.com/api/ascent/create",
    ]);
    expect(requests[0]?.body).toEqual({
      data: {
        account: 123,
        node: 42,
        version: 2,
        climbedGearStyle: "sport",
        tick: "flash",
        date: tick.date,
        comment: "clean",
      },
    });
    expect(requests[1]?.body).toEqual(requests[0]?.body);
  });

  it("posts through web-session from postAll and accepts data-only validation", async () => {
    const urls: URL[] = [];
    const payloads: unknown[] = [];
    server.use(
      http.post(
        /^https:\/\/www\.thecrag\.com\/api\/ascent\/create(?:\/validate)?$/,
        async ({ request }) => {
          urls.push(new URL(request.url));
          payloads.push(
            z.object({ data: z.record(z.string(), z.unknown()) }).parse(await request.json()),
          );
          return urls.length === 1
            ? HttpResponse.json({ data: validationEcho }, { status: 202 })
            : HttpResponse.json({ ok: { ascentID: 99 } }, { status: 202 });
        },
      ),
    );
    const provider = new TheCragTicks({
      request: fetch,
      accountId: "123",
      environment: "production",
      auth: "web-session",
      leadStyle: () => "Sport",
    });
    await expect(
      new ClimbingTicks([provider]).postAll(
        { name: tick.name, date: tick.date, discipline: "lead", outcome: "Flash" },
        { thecrag: "42" },
      ),
    ).resolves.toMatchObject([{ status: "fulfilled", value: "99" }]);
    expect(urls.map((url) => `${url.pathname}${url.search}`)).toEqual([
      "/api/ascent/create/validate?cookieAuth=1",
      "/api/ascent/create?cookieAuth=1",
    ]);
    expect(payloads[0]).toEqual(payloads[1]);
  });

  it.each([
    { ok: {} },
    { ok: {}, data: { node: 42 } },
    { ok: {}, data: { ...validationEcho, date: "2024-12-31" } },
    { data: validationEcho, error: { tick: "invalid" } },
    { data: { ...validationEcho, node: "43" } },
    { data: validationEcho, ok: [] },
    { data: { account: 123, node: 42 } },
    { data: { ...validationEcho, climbedGearStyle: "trad" } },
    { data: { ...validationEcho, tick: "redpoint" } },
    { data: { ...validationEcho, version: 1 } },
  ])("rejects invalid web-session validation before create (%#)", async (body) => {
    let calls = 0;
    server.use(
      http.post(/^https:\/\/www\.thecrag\.com\/api\/ascent\/create(?:\/validate)?$/, () => {
        calls++;
        return HttpResponse.json(body, { status: 202 });
      }),
    );
    const provider = new TheCragTicks({
      request: fetch,
      accountId: "123",
      environment: "production",
      auth: "web-session",
      leadStyle: () => "Sport",
    });
    await expect(provider.post(tick)).rejects.toThrow();
    expect(calls).toBe(1);
  });

  it("rejects data-only create responses without retrying and validates auth mode", async () => {
    let writes = 0;
    server.use(
      http.post(
        /^https:\/\/www\.thecrag\.com\/api\/ascent\/create(?:\/validate)?$/,
        ({ request }) => {
          const isValidation = new URL(request.url).pathname.endsWith("/validate");
          if (!isValidation) writes++;
          return HttpResponse.json(
            isValidation ? { data: validationEcho } : { data: { ascentID: 99 } },
            { status: 202 },
          );
        },
      ),
    );
    const provider = new TheCragTicks({
      request: fetch,
      accountId: "123",
      environment: "production",
      auth: "web-session",
      leadStyle: () => "Sport",
    });
    await expect(provider.post(tick)).rejects.toThrow(/saved tick ID/);
    expect(writes).toBe(1);
    expect(() =>
      Reflect.construct(TheCragTicks, [
        { request: fetch, accountId: "123", environment: "production", auth: "other" },
      ]),
    ).toThrow(/auth/);
  });

  it.each([
    ["boulder", "Repeat", "boulder", "repeat"],
    ["lead", "Repeat", "sport", "tick"],
    ["top-rope", "Repeat", "top-rope", "clean"],
    ["lead", "Redpoint", "sport", "redpoint"],
    ["boulder", "Redpoint", "boulder", "send"],
    ["top-rope", "Redpoint", "top-rope", "clean"],
    ["boulder", "Onsight", "boulder", "onsight"],
    ["top-rope", "Attempt", "top-rope", "attempt"],
  ] as const)("maps %s %s to %s/%s", async (discipline, outcome, style, tickValue) => {
    const payloads: unknown[] = [];
    server.use(
      http.post(
        /^https:\/\/www\.thecrag\.com\/api\/ascent\/create(?:\/validate)?$/,
        async ({ request }) => {
          payloads.push(
            z.object({ data: z.record(z.string(), z.unknown()) }).parse(await request.json()),
          );
          return HttpResponse.json(
            { ok: payloads.length === 1 ? {} : [{ ascentID: "101" }] },
            { status: 202 },
          );
        },
      ),
    );
    const provider = new TheCragTicks({
      request: fetch,
      accountId: "123",
      environment: "production",
      leadStyle: () => (discipline === "lead" ? "Sport" : null),
    });
    await provider.post({ ...tick, discipline, outcome });
    expect(payloads[0]).toMatchObject({ data: { climbedGearStyle: style, tick: tickValue } });
  });

  it("uses postAll and requires lead style before sending", async () => {
    let calls = 0;
    server.use(
      http.post(/^https:\/\/www\.thecrag\.com\/api\/ascent\/create(?:\/validate)?$/, () => {
        calls += 1;
        return HttpResponse.json({ ok: calls === 1 ? {} : { ascentID: 22 } }, { status: 202 });
      }),
    );
    const ticks = new ClimbingTicks([
      new TheCragTicks({ request: fetch, accountId: "123", environment: "production" }),
    ]);
    await expect(ticks.post("thecrag", tick)).rejects.toThrow(/explicit/);
    expect(calls).toBe(0);
    await expect(
      ticks.postAll(
        { name: tick.name, date: tick.date, discipline: "boulder", outcome: "Flash" },
        { thecrag: "42" },
      ),
    ).resolves.toMatchObject([{ status: "fulfilled", value: "22" }]);
  });

  it.each([
    { status: 200, body: { ok: {} } },
    { status: 202, body: { ok: {}, errors: ["bad"] } },
    { status: 202, body: { ok: [] } },
    { status: 202, body: { ok: [{ ascentID: 4 }, { ascentID: 5 }] } },
  ])("fails closed on invalid validation receipt", async ({ status, body }) => {
    let calls = 0;
    server.use(
      http.post(/^https:\/\/www\.thecrag\.com\/api\/ascent\/create(?:\/validate)?$/, () => {
        calls += 1;
        return HttpResponse.json(body, { status });
      }),
    );
    const provider = new TheCragTicks({
      request: fetch,
      accountId: "123",
      environment: "production",
      leadStyle: () => "Sport",
    });
    await expect(provider.post(tick)).rejects.toThrow();
    expect(calls).toBe(1);
  });

  it("rejects a mismatched top-level validation node without creating", async () => {
    let calls = 0;
    server.use(
      http.post(/^https:\/\/www\.thecrag\.com\/api\/ascent\/create(?:\/validate)?$/, () => {
        calls += 1;
        return HttpResponse.json({ ok: {}, data: { account: "123", node: 43 } }, { status: 202 });
      }),
    );
    const provider = new TheCragTicks({
      request: fetch,
      accountId: "123",
      environment: "production",
      leadStyle: () => "Sport",
    });
    await expect(provider.post(tick)).rejects.toThrow(/mismatched/);
    expect(calls).toBe(1);
  });

  it.each([
    { ok: {} },
    { ok: { ascentID: 0 } },
    { ok: { ascentID: "9" }, data: { account: 124 } },
    { ok: { ascentID: "9" }, error: { comment: "private" } },
    { ok: [{ ascentID: 1 }, { ascentID: 2 }] },
  ])("rejects unconfirmed saves without retrying", async (body) => {
    let writes = 0;
    server.use(
      http.post("https://www.thecrag.com/api/ascent/create/validate", () =>
        HttpResponse.json(
          {
            ok: {},
            data: {
              account: "123",
              node: "42",
              version: 2,
              tick: "flash",
              date: tick.date,
              climbedGearStyle: "boulder",
            },
          },
          { status: 202 },
        ),
      ),
      http.post("https://www.thecrag.com/api/ascent/create", () => {
        writes++;
        return HttpResponse.json(body, { status: 202 });
      }),
    );
    const provider = new TheCragTicks({
      request: fetch,
      accountId: "123",
      environment: "production",
    });
    await expect(provider.post({ ...tick, discipline: "boulder" })).rejects.toThrow(/theCrag/);
    expect(writes).toBe(1);
  });

  it("sanitizes transport exceptions and never retries failed requests", async () => {
    let calls = 0;
    server.use(
      http.post("https://www.thecrag.com/api/ascent/create/validate", () => {
        calls++;
        return HttpResponse.error();
      }),
    );
    const provider = new TheCragTicks({
      request: fetch,
      accountId: "123",
      environment: "production",
      leadStyle: () => "Sport",
    });
    await expect(provider.post(tick)).rejects.toThrow("theCrag tick request failed.");
    expect(calls).toBe(1);
  });

  it.each(["0", "01", "9007199254740992"])("rejects unsafe IDs %s", async (id) => {
    expect(
      () => new TheCragTicks({ request: fetch, accountId: id, environment: "production" }),
    ).toThrow();
    const provider = new TheCragTicks({
      request: fetch,
      accountId: "123",
      environment: "production",
      leadStyle: () => "Trad",
    });
    await expect(provider.post({ ...tick, climbId: id })).rejects.toThrow();
    expect(provider.routeUrl(id)).toBeNull();
  });

  it("rejects an impossible date before resolving lead style", async () => {
    const leadStyle = vi.fn(() => "Sport" as const);
    const provider = new TheCragTicks({
      request: fetch,
      accountId: "123",
      environment: "sandpit",
      leadStyle,
    });
    await expect(provider.post({ ...tick, date: "2026-02-29" })).rejects.toThrow();
    expect(leadStyle).not.toHaveBeenCalled();
  });
});
