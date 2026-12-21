import { HttpResponse, http } from "msw";
import { setupServer } from "msw/node";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { z } from "zod";
import { KayaTicks } from "./kaya.ts";
import { ClimbingTicks, type ClimbTick } from "./ticks.ts";

const tick: ClimbTick = {
  climbId: "42",
  name: "Test Route",
  date: "2026-12-19",
  discipline: "lead",
  outcome: "Flash",
  notes: "nice",
};
const server = setupServer();

describe("Kaya ticks", () => {
  beforeAll(() => server.listen({ onUnhandledFrame: "error" }));
  afterEach(() => server.resetHandlers());
  afterAll(() => server.close());

  it("posts an ascent and returns its saved ID through ClimbingTicks", async () => {
    const requests: Array<{ query: string; variables: Record<string, unknown> }> = [];
    server.use(
      http.post("https://kaya-beta.kayaclimb.com/graphql", async ({ request }) => {
        const parsed = z
          .object({ query: z.string(), variables: z.record(z.string(), z.unknown()) })
          .parse(await request.json());
        requests.push(parsed);
        return HttpResponse.json({ data: { createAscent: { id: "71", climb: { id: "42" } } } });
      }),
    );
    const ticks = new ClimbingTicks([new KayaTicks({ request: fetch, utcOffset: "-07:00" })]);
    expect(ticks.routeUrl("kaya", tick.climbId)).toBeNull();
    await expect(ticks.post("kaya", tick)).resolves.toBe("71");
    expect(requests).toHaveLength(1);
    expect(requests[0]?.variables).toMatchObject({
      climb_id: "42",
      stiffness: 0,
      date: "2026-12-19T19:00:00.000Z",
      date_tz: "-07:00",
      ascent_type_id: "1",
      comment: "nice",
      attempts: 1,
      lead: true,
      auto_post: false,
    });
    expect(requests[0]?.query).toContain("mutation CreateAscent");
  });

  it("returns a confirmed Kaya receipt from postAll", async () => {
    server.use(
      http.post("https://kaya-beta.kayaclimb.com/graphql", () =>
        HttpResponse.json({ data: { createAscent: { id: "72", climb: { id: "42" } } } }),
      ),
    );
    const ticks = new ClimbingTicks([new KayaTicks({ request: fetch })]);
    await expect(
      ticks.postAll(
        { name: tick.name, date: tick.date, discipline: "boulder", outcome: "Onsight" },
        { kaya: tick.climbId },
      ),
    ).resolves.toEqual([{ providerId: "kaya", status: "fulfilled", value: "72" }]);
  });

  it("uses one attempt mutation and verifies the unique new session attempt", async () => {
    let sessionReads = 0;
    let attemptReads = 0;
    let mutationVariables: Record<string, unknown> | undefined;
    server.use(
      http.post("https://kaya-beta.kayaclimb.com/graphql", async ({ request }) => {
        const { query, variables } = z
          .object({ query: z.string(), variables: z.record(z.string(), z.unknown()) })
          .parse(await request.json());
        if (query.includes("sessionByDate")) {
          sessionReads += 1;
          return HttpResponse.json({ data: { sessionByDate: { id: "8" } } });
        }
        if (query.includes("attemptsForClimbSession")) {
          attemptReads += 1;
          return HttpResponse.json({
            data: {
              attemptsForClimbSession: attemptReads === 1 ? [] : [{ id: "93", climb_id: "42" }],
            },
          });
        }
        if (query.includes("addAttemptToClimb")) {
          mutationVariables = variables;
          return HttpResponse.json({
            data: { addAttemptToClimb: { id: "42", session_attempts: 1 } },
          });
        }
        return HttpResponse.json({ errors: [{ message: "unhandled" }] });
      }),
    );
    const attempt = {
      ...tick,
      outcome: "Attempt" as const,
      notes: undefined,
      discipline: "boulder" as const,
    };
    await expect(new KayaTicks({ request: fetch }).post(attempt)).resolves.toBe("93");
    expect(sessionReads).toBe(2);
    expect(attemptReads).toBe(2);
    expect(mutationVariables).toMatchObject({ climb_id: "42", date_tz: "+00:00" });
  });

  it("rejects attempt notes before any request", async () => {
    let count = 0;
    server.use(
      http.post("https://kaya-beta.kayaclimb.com/graphql", () => {
        count += 1;
        return HttpResponse.json({});
      }),
    );
    await expect(
      new KayaTicks({ request: fetch }).post({ ...tick, outcome: "Attempt" }),
    ).rejects.toThrow(/notes/);
    expect(count).toBe(0);
  });

  it("confirms an attempt when Kaya creates a session", async () => {
    let sessionReads = 0;
    server.use(
      http.post("https://kaya-beta.kayaclimb.com/graphql", async ({ request }) => {
        const { query } = z.object({ query: z.string() }).parse(await request.json());
        if (query.includes("sessionByDate")) {
          sessionReads += 1;
          return HttpResponse.json({
            data: { sessionByDate: sessionReads === 1 ? null : { id: 8 } },
          });
        }
        if (query.includes("addAttemptToClimb"))
          return HttpResponse.json({
            data: { addAttemptToClimb: { id: 42, session_attempts: 1 } },
          });
        if (query.includes("attemptsForClimbSession"))
          return HttpResponse.json({
            data: { attemptsForClimbSession: [{ id: 94, climb_id: 42 }] },
          });
        return HttpResponse.json({ errors: [{ message: "unexpected operation" }] });
      }),
    );
    await expect(
      new KayaTicks({ request: fetch }).post({
        ...tick,
        outcome: "Attempt",
        discipline: "boulder",
        notes: undefined,
      }),
    ).resolves.toBe("94");
  });

  it.each(["session", "attempts"] as const)("rejects malformed %s snapshots", async (snapshot) => {
    server.use(
      http.post("https://kaya-beta.kayaclimb.com/graphql", async ({ request }) => {
        const { query } = z.object({ query: z.string() }).parse(await request.json());
        if (query.includes("sessionByDate"))
          return HttpResponse.json({
            data: { sessionByDate: snapshot === "session" ? { id: "bad" } : { id: 8 } },
          });
        if (query.includes("attemptsForClimbSession"))
          return HttpResponse.json({
            data: { attemptsForClimbSession: [{ id: "bad", climb_id: 42 }] },
          });
        return HttpResponse.json({ data: { addAttemptToClimb: { id: 42, session_attempts: 1 } } });
      }),
    );
    await expect(
      new KayaTicks({ request: fetch }).post({ ...tick, outcome: "Attempt", notes: undefined }),
    ).rejects.toThrow(snapshot === "session" ? "invalid session" : "invalid attempts");
  });

  it.each([
    { issue: "duplicate", before: [90, 90], after: [90, 91], climb: 42, writes: 0 },
    { issue: "duplicate after save", before: [90], after: [90, 91, 91], climb: 42, writes: 1 },
    { issue: "lost", before: [90], after: [91], climb: 42, writes: 1 },
    { issue: "unchanged", before: [90], after: [90], climb: 42, writes: 1 },
    { issue: "ambiguous", before: [90], after: [90, 91, 92], climb: 42, writes: 1 },
    { issue: "wrong climb", before: [90], after: [90, 91], climb: 8, writes: 1 },
    {
      issue: "wrong attempt climb",
      before: [90],
      after: [90, 91],
      climb: 42,
      attemptClimb: 8,
      writes: 1,
    },
    {
      issue: "changed session",
      before: [90],
      after: [90, 91],
      climb: 42,
      changedSession: true,
      writes: 1,
    },
  ])(
    "rejects $issue attempt receipts",
    async ({ before, after, climb, attemptClimb, changedSession, writes }) => {
      let reads = 0;
      let mutations = 0;
      server.use(
        http.post("https://kaya-beta.kayaclimb.com/graphql", async ({ request }) => {
          const { query } = z.object({ query: z.string() }).parse(await request.json());
          if (query.includes("sessionByDate"))
            return HttpResponse.json({
              data: { sessionByDate: { id: changedSession && reads > 0 ? 9 : 8 } },
            });
          if (query.includes("attemptsForClimbSession")) {
            reads += 1;
            const ids = reads === 1 ? before : after;
            return HttpResponse.json({
              data: {
                attemptsForClimbSession: ids.map((id) => ({
                  id,
                  climb_id: reads > 1 ? (attemptClimb ?? 42) : 42,
                })),
              },
            });
          }
          if (query.includes("addAttemptToClimb")) mutations++;
          return HttpResponse.json({
            data: { addAttemptToClimb: { id: climb, session_attempts: 2 } },
          });
        }),
      );
      await expect(
        new KayaTicks({ request: fetch }).post({
          ...tick,
          outcome: "Attempt",
          discipline: "boulder",
          notes: undefined,
        }),
      ).rejects.toThrow();
      expect(mutations).toBe(writes);
    },
  );

  it("rejects HTTP and GraphQL request errors without exposing response content", async () => {
    server.use(
      http.post("https://kaya-beta.kayaclimb.com/graphql", () =>
        HttpResponse.json(
          { data: { createAscent: { id: "71", climb: { id: "42" } } }, errors: [] },
          { status: 503 },
        ),
      ),
    );
    await expect(new KayaTicks({ request: fetch }).post(tick)).rejects.toThrow("HTTP 503");
    server.use(
      http.post("https://kaya-beta.kayaclimb.com/graphql", () => new Response("not JSON")),
    );
    await expect(new KayaTicks({ request: fetch }).post(tick)).rejects.toThrow(/malformed JSON/);
    server.use(
      http.post("https://kaya-beta.kayaclimb.com/graphql", () =>
        HttpResponse.json({ errors: [{ message: "private upstream detail" }] }),
      ),
    );
    await expect(new KayaTicks({ request: fetch }).post(tick)).rejects.not.toThrow(
      "private upstream detail",
    );
  });

  it.each([
    { data: { createAscent: { id: "0", climb: { id: "42" } } } },
    { data: { createAscent: { id: "71", climb: { id: "43" } } } },
    { data: { createAscent: { id: "71", climb: { id: "42" } } }, errors: [{ message: "private" }] },
    { data: { createAscent: { id: "invalid", climb: { id: "42" } } } },
    { data: { createAscent: { id: "71", climb: { id: "invalid" } } } },
  ])("rejects malformed or partial ascent receipts", async (body) => {
    server.use(http.post("https://kaya-beta.kayaclimb.com/graphql", () => HttpResponse.json(body)));
    await expect(new KayaTicks({ request: fetch }).post(tick)).rejects.toThrow();
  });

  it.each([
    ["Flash", "1", 1],
    ["Onsight", "2", 1],
    ["Redpoint", "3", null],
    ["Repeat", "4", null],
  ] as const)("maps %s to Kaya ascent values", async (outcome, ascentType, attempts) => {
    let variables: Record<string, unknown> | undefined;
    server.use(
      http.post("https://kaya-beta.kayaclimb.com/graphql", async ({ request }) => {
        variables = z
          .object({ variables: z.record(z.string(), z.unknown()) })
          .parse(await request.json()).variables;
        return HttpResponse.json({ data: { createAscent: { id: 80, climb: { id: 42 } } } });
      }),
    );
    await expect(new KayaTicks({ request: fetch }).post({ ...tick, outcome })).resolves.toBe("80");
    expect(variables).toMatchObject({ ascent_type_id: ascentType, attempts });
  });

  it.each([
    ["top-rope", false],
    ["boulder", null],
  ] as const)("maps %s to its lead variable", async (discipline, lead) => {
    let variables: Record<string, unknown> | undefined;
    server.use(
      http.post("https://kaya-beta.kayaclimb.com/graphql", async ({ request }) => {
        variables = z
          .object({ variables: z.record(z.string(), z.unknown()) })
          .parse(await request.json()).variables;
        return HttpResponse.json({ data: { createAscent: { id: 80, climb: { id: 42 } } } });
      }),
    );
    await new KayaTicks({ request: fetch }).post({ ...tick, discipline, outcome: "Flash" });
    expect(variables).toMatchObject({ lead });
  });

  it.each(["0", "01", "1.2"])("rejects invalid climb ID %s without a request", async (climbId) => {
    let count = 0;
    server.use(
      http.post("https://kaya-beta.kayaclimb.com/graphql", () => {
        count += 1;
        return HttpResponse.json({});
      }),
    );
    await expect(new KayaTicks({ request: fetch }).post({ ...tick, climbId })).rejects.toThrow();
    expect(count).toBe(0);
  });
});
