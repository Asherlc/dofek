import { HttpResponse, http } from "msw";
import { setupServer } from "msw/node";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { ClimbingTicks, type ClimbTick, MountainProjectTicks } from "./ticks.ts";

const tick: ClimbTick = {
  climbId: "105736399",
  name: "Cheddar Corner",
  date: "2026-12-01",
  discipline: "lead",
  outcome: "Flash",
};

describe("climbing ticks", () => {
  it("only routes requests to configured providers", async () => {
    const ticks = new ClimbingTicks([
      { providerId: "openbeta", routeUrl: () => null, post: async (value) => value.name },
    ]);
    expect(await ticks.post("openbeta", tick)).toBe(tick.name);
    expect(ticks.routeUrl("mountain-project", tick.climbId)).toBeNull();
    await expect(ticks.post("mountain-project", tick)).rejects.toThrow("configured");
  });

  it("keeps Mountain Project links available without a session and validates the entire ID", async () => {
    const ticks = new ClimbingTicks([new MountainProjectTicks()]);
    expect(ticks.routeUrl("mountain-project", tick.climbId)).toBe(
      "https://www.mountainproject.com/route/105736399",
    );
    expect(ticks.routeUrl("mountain-project", "123/../bad")).toBeNull();
    await expect(ticks.post("mountain-project", tick)).rejects.toThrow("manual");
  });

  it("posts once per provider concurrently with provider-specific IDs", async () => {
    const started: string[] = [];
    let release: (() => void) | undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const ticks = new ClimbingTicks([
      {
        providerId: "openbeta",
        routeUrl: () => null,
        post: async (value) => {
          started.push(value.climbId);
          await gate;
          return "ob-1";
        },
      },
      {
        providerId: "kaya",
        routeUrl: () => null,
        post: async (value) => {
          started.push(value.climbId);
          await gate;
          return "k-1";
        },
      },
      { providerId: "openbeta", routeUrl: () => null, post: async () => "duplicate" },
    ]);
    const sharedTick: Omit<ClimbTick, "climbId"> = {
      name: tick.name,
      date: tick.date,
      discipline: tick.discipline,
      outcome: tick.outcome,
      notes: "shared note",
    };
    const pending = ticks.postAll(sharedTick, { openbeta: "ob-route", kaya: "k-route" });
    await Promise.resolve();
    expect(started).toEqual(["ob-route", "k-route"]);
    release?.();
    await expect(pending).resolves.toEqual([
      { providerId: "openbeta", status: "fulfilled", value: "ob-1" },
      { providerId: "kaya", status: "fulfilled", value: "k-1" },
    ]);
  });

  it("reports missing IDs, manual providers, and unconfigured IDs independently", async () => {
    const sent: string[] = [];
    const ticks = new ClimbingTicks([
      {
        providerId: "openbeta",
        routeUrl: () => null,
        post: async (value) => {
          sent.push(`${value.climbId}:${value.name}:${value.date}:${value.notes}`);
          return "  ";
        },
      },
      new MountainProjectTicks(),
      {
        providerId: "thecrag",
        routeUrl: () => null,
        post: async (value) => {
          sent.push(value.climbId);
          return "should-not-send";
        },
      },
    ]);
    const ids = {
      openbeta: "ob",
      "mountain-project": "mp",
      thecrag: "  ",
      kaya: "kaya",
    };
    const sharedTick: Omit<ClimbTick, "climbId"> = {
      name: tick.name,
      date: tick.date,
      discipline: tick.discipline,
      outcome: tick.outcome,
      notes: "shared note",
    };
    const results = await ticks.postAll(sharedTick, ids);
    expect(sent).toEqual(["ob:Cheddar Corner:2026-12-01:shared note"]);
    expect(results.map(({ providerId, status }) => [providerId, status])).toEqual([
      ["openbeta", "rejected"],
      ["mountain-project", "rejected"],
      ["thecrag", "rejected"],
      ["kaya", "rejected"],
    ]);
  });

  it("ignores inherited route IDs and reports them as missing", async () => {
    const sent: string[] = [];
    const ticks = new ClimbingTicks([
      {
        providerId: "openbeta",
        routeUrl: () => null,
        post: async () => {
          sent.push("sent");
          return "id";
        },
      },
    ]);
    const inherited: Partial<Record<"openbeta", string>> = {};
    Object.setPrototypeOf(inherited, { openbeta: "route-1" });
    const results = await ticks.postAll(tick, inherited);
    expect(sent).toEqual([]);
    expect(results[0]).toMatchObject({ providerId: "openbeta", status: "rejected" });
  });

  it("returns mixed outcomes and rejects blank receipt IDs", async () => {
    const ticks = new ClimbingTicks([
      { providerId: "openbeta", routeUrl: () => null, post: async () => "ok" },
      {
        providerId: "kaya",
        routeUrl: () => null,
        post: async () => {
          throw new Error("offline");
        },
      },
      { providerId: "thecrag", routeUrl: () => null, post: async () => "" },
    ]);
    const results = await ticks.postAll(tick, { openbeta: "ob", kaya: "k", thecrag: "t" });
    expect(results[0]).toEqual({ providerId: "openbeta", status: "fulfilled", value: "ok" });
    expect(results[1]).toMatchObject({
      providerId: "kaya",
      status: "rejected",
      reason: new Error("offline"),
    });
    expect(results[2]).toMatchObject({ providerId: "thecrag", status: "rejected" });
  });

  describe("Mountain Project authenticated posting", () => {
    const server = setupServer();
    const submissions: URLSearchParams[] = [];
    let publicLookups = 0;
    const routeId = "105734660";
    const routeUrl = `https://www.mountainproject.com/route/${routeId}/cragmont-crack`;
    const routeTick: ClimbTick = { ...tick, climbId: routeId };
    const form = (
      styles = ["Solo", "TR", "Follow", "Lead"],
      leadStyles = ["Onsight", "Flash", "Redpoint", "Pinkpoint", "Fell/Hung"],
    ) => `
      <form id="edit-tick-form" method="post">
        <input type="hidden" name="_token" value="csrf-value">
        <input name="id" value="">
        <input name="routeId" value="${routeId}">
        <input name="pitches" value="2">
        ${styles.map((value) => `<input type="radio" name="style" value="${value}">`).join("")}
        ${leadStyles.map((value) => `<input type="radio" name="leadstyle" value="${value}">`).join("")}
      </form>`;
    const beforeList = `<div id="your-ticks"><li id="tick-12"><img class="edit-tick" data-id="12">Nov 30, 2026 · TR.</li><script>window.ok=true</script></div>`;
    const confirmedList = `<li id="tick-12"><img class="edit-tick" data-id="12">Nov 30, 2026 · TR.</li><li id="tick-13"><img class="edit-tick" data-id="13">Dec 1, 2026 · Lead.</li>`;

    beforeAll(() => server.listen({ onUnhandledFrame: "error" }));
    afterEach(() => {
      server.resetHandlers();
      submissions.length = 0;
      publicLookups = 0;
    });
    afterAll(() => server.close());

    function mockMountainProject(
      options: {
        routeId?: number;
        canonicalUrl?: string;
        list?: string;
        formHtml?: string;
        receipt?: string;
        routeStatus?: number;
        routePageStatus?: number;
        formStatus?: number;
        doneStatus?: number;
      } = {},
    ) {
      server.use(
        http.get(`https://www.mountainproject.com/api/v2/routes/${routeId}`, () => {
          publicLookups += 1;
          return HttpResponse.json(
            { id: options.routeId ?? Number(routeId), url: options.canonicalUrl ?? routeUrl },
            { status: options.routeStatus ?? 200 },
          );
        }),
        http.get(routeUrl, () =>
          HttpResponse.html(options.list ?? beforeList, { status: options.routePageStatus ?? 200 }),
        ),
        http.get(`https://www.mountainproject.com/ajax/edit-tick/${routeId}/0`, () =>
          HttpResponse.html(options.formHtml ?? form(), { status: options.formStatus ?? 200 }),
        ),
        http.post("https://www.mountainproject.com/ajax/edit-tick-done", async ({ request }) => {
          submissions.push(new URLSearchParams(await request.text()));
          return HttpResponse.html(options.receipt ?? confirmedList, {
            status: options.doneStatus ?? 200,
          });
        }),
      );
    }

    it("posts through postAll using the confirmed route and form", async () => {
      mockMountainProject();
      const provider = new MountainProjectTicks({ request: fetch });
      const results = await new ClimbingTicks([provider]).postAll(
        {
          name: "Cragmont Crack",
          date: "2026-12-01",
          discipline: "lead",
          outcome: "Flash",
          notes: "careful",
        },
        { "mountain-project": routeId },
      );
      expect(results).toEqual([
        { providerId: "mountain-project", status: "fulfilled", value: "13" },
      ]);
      expect(submissions).toHaveLength(1);
      expect(Object.fromEntries(submissions[0] ?? [])).toMatchObject({
        _token: "csrf-value",
        id: "",
        routeId,
        pitches: "2",
        style: "Lead",
        leadstyle: "Flash",
        date: "2026-12-01",
        comments: "careful",
      });
    });

    it("accepts an empty logbook container containing only a script", async () => {
      mockMountainProject({
        list: `<div id="your-ticks"><script>window.ready=true</script></div>`,
        receipt: `<li id="tick-13"><img class="edit-tick" data-id="13">Dec 01, 2026 · Lead.</li>`,
      });
      await expect(new MountainProjectTicks({ request: fetch }).post(routeTick)).resolves.toBe(
        "13",
      );
    });

    it.each([
      "https://www.mountainproject.com/route/105734660/%ZZ",
      "https://www.mountainproject.com/route/9/cragmont-crack",
      `${routeUrl}?redirect=elsewhere`,
      `${routeUrl}#section`,
      "https://www.mountainproject.com/route/105734660/bad%2Fslug",
      "https://www.mountainproject.com/route/105734660/bad%5Cslug",
      `${routeUrl}/extra`,
      "https://evil.example/route/105734660/cragmont-crack",
      "https://www.mountainproject.com/route/105734660/%",
    ])("rejects noncanonical route URL %s before submission", async (canonicalUrl) => {
      mockMountainProject({ canonicalUrl });
      await expect(new MountainProjectTicks({ request: fetch }).post(routeTick)).rejects.toThrow(
        "noncanonical route URL",
      );
      expect(submissions).toEqual([]);
    });

    const styleCases = [
      { discipline: "lead", outcome: "Flash", style: "Lead", leadstyle: "Flash" },
      { discipline: "lead", outcome: "Onsight", style: "Lead", leadstyle: "Onsight" },
      { discipline: "lead", outcome: "Redpoint", style: "Lead", leadstyle: "Redpoint" },
      { discipline: "lead", outcome: "Attempt", style: "Lead", leadstyle: "Fell/Hung" },
      { discipline: "lead", outcome: "Repeat", style: "Lead", leadstyle: undefined },
      { discipline: "top-rope", outcome: "Flash", style: "TR", leadstyle: undefined },
      { discipline: "boulder", outcome: "Attempt", style: "Attempt", leadstyle: undefined },
      { discipline: "boulder", outcome: "Flash", style: "Flash", leadstyle: undefined },
      { discipline: "boulder", outcome: "Onsight", style: "Send", leadstyle: undefined },
      { discipline: "boulder", outcome: "Redpoint", style: "Send", leadstyle: undefined },
      { discipline: "boulder", outcome: "Repeat", style: "Send", leadstyle: undefined },
    ] satisfies Array<{
      discipline: ClimbTick["discipline"];
      outcome: ClimbTick["outcome"];
      style: string;
      leadstyle: string | undefined;
    }>;

    it.each(styleCases)("maps $discipline $outcome to offered styles", async (expected) => {
      mockMountainProject({
        formHtml:
          expected.discipline === "boulder" ? form(["Flash", "Send", "Attempt"], []) : form(),
      });
      await new MountainProjectTicks({ request: fetch }).post({
        ...routeTick,
        discipline: expected.discipline,
        outcome: expected.outcome,
      });
      expect(submissions[0]?.get("style")).toBe(expected.style);
      expect(submissions[0]?.get("leadstyle") ?? undefined).toBe(expected.leadstyle);
    });

    const unsupportedCases = [
      { discipline: "lead", outcome: "Attempt", formHtml: form(["Lead"], ["Redpoint"]) },
      { discipline: "top-rope", outcome: "Attempt" },
      { discipline: "boulder", outcome: "Flash", formHtml: form(["Lead", "TR", "Attempt"]) },
      { discipline: "lead", outcome: "Flash", formHtml: form(["TR"], ["Redpoint"]) },
    ] satisfies Array<{
      discipline: ClimbTick["discipline"];
      outcome: ClimbTick["outcome"];
      formHtml?: string;
    }>;
    it.each(unsupportedCases)(
      "rejects unsupported or unavailable styles before writing: $discipline $outcome",
      async ({ discipline, outcome, formHtml }) => {
        mockMountainProject({ formHtml });
        await expect(
          new MountainProjectTicks({ request: fetch }).post({
            ...routeTick,
            discipline,
            outcome,
          }),
        ).rejects.toThrow();
        expect(submissions).toEqual([]);
      },
    );

    it.each([
      { routeId: 99 },
      { canonicalUrl: "https://evil.example/route/105734660/cragmont-crack" },
      { list: "<div>no list</div>" },
      {
        list: `<div id="your-ticks"><li id="tick-bad"><img class="edit-tick" data-id="bad"></li></div>`,
      },
      {
        list: `<div id="your-ticks"><li id="tick-12"><img class="edit-tick" data-id="12"></li><li id="tick-12"><img class="edit-tick" data-id="12"></li></div>`,
      },
      {
        list: `<div id="your-ticks"><li id="tick-12"><img class="edit-tick" data-id="13"></li></div>`,
      },
      { formHtml: form().replace('value="csrf-value"', 'value=""') },
      { formHtml: `${form()}${form()}` },
      { formHtml: "<div>not a form</div>" },
      { formHtml: form().replace(`name="routeId" value="${routeId}"`, `name="routeId" value="9"`) },
      { formHtml: form().replace('name="id" value=""', 'name="id" value="123"') },
      { formHtml: form().replace('name="pitches" value="2"', 'name="pitches" value="0"') },
    ])("rejects route/list/form mismatches before writing %j", async (options) => {
      mockMountainProject(options);
      await expect(new MountainProjectTicks({ request: fetch }).post(routeTick)).rejects.toThrow();
      expect(submissions).toEqual([]);
    });

    it.each([
      { routeStatus: 503 },
      { routePageStatus: 503 },
      { formStatus: 503 },
      { doneStatus: 503 },
    ])("checks failed HTTP responses before claiming success: %j", async (options) => {
      mockMountainProject(options);
      await expect(new MountainProjectTicks({ request: fetch }).post(routeTick)).rejects.toThrow(
        "HTTP 503",
      );
      expect(submissions.length).toBe(options.doneStatus ? 1 : 0);
    });

    it.each([
      { receipt: beforeList },
      {
        receipt: `<li id="tick-12"><img class="edit-tick" data-id="12">Nov 30, 2026 · TR.</li><li id="tick-13"><img class="edit-tick" data-id="13">Dec 2, 2026 · Lead.</li>`,
      },
      {
        receipt: `<li id="tick-12"><img class="edit-tick" data-id="12">Nov 30, 2026 · TR.</li><li id="tick-13"><img class="edit-tick" data-id="13">Dec 1, 2026 · Lead.</li><li id="tick-14"><img class="edit-tick" data-id="14">Dec 1, 2026 · Lead.</li>`,
      },
      { receipt: `<li id="tick-13"><img class="edit-tick" data-id="13">Dec 1, 2026 · Lead.</li>` },
    ])("rejects unconfirmed or ambiguous receipts", async ({ receipt }) => {
      mockMountainProject({ receipt });
      await expect(new MountainProjectTicks({ request: fetch }).post(routeTick)).rejects.toThrow();
      expect(submissions).toHaveLength(1);
    });

    it.each([
      { climbId: "0" },
      { climbId: "12345678901234567" },
      { date: "2026-02-30" },
      { notes: "a".repeat(2001) },
    ])("rejects invalid tick input before network calls", async (invalid) => {
      mockMountainProject();
      const provider = new MountainProjectTicks({ request: fetch });
      await expect(provider.post({ ...routeTick, ...invalid })).rejects.toThrow(/Invalid|Too big/);
      expect(publicLookups).toBe(0);
      expect(submissions).toEqual([]);
    });
  });
});
