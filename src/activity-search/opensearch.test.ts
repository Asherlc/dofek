import { randomUUID } from "node:crypto";
import { HttpResponse, http } from "msw";
import { setupServer } from "msw/node";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { ActivitySearchIndex } from "./opensearch.ts";

const endpoint = "https://search.example.test";
const indexPath = `${endpoint}/dofek-activity-search-v1`;
const fixtureUsername = "fixture-reader";
const fixturePassword = randomUUID();
const userId = "a0000000-0000-4000-8000-000000000001";
const activityId = "a0000000-0000-4000-8000-000000000002";
const firstActivityId = "00000000-0000-0000-0000-000000000000";
const checkpoint = { version: "1794952647000000000", userId, activityId };
const server = setupServer();

beforeAll(() => server.listen({ onUnhandledFrame: "error" }));
afterEach(() => server.resetHandlers());
afterAll(() => server.close());

function index(Index = ActivitySearchIndex) {
  const url = new URL(endpoint);
  url.username = fixtureUsername;
  url.password = fixturePassword;
  return new Index(url.href);
}

function runMutation<T>(request: (requestId: string) => Promise<T>) {
  return request("fixture-mutation");
}

describe("ActivitySearchIndex", () => {
  it.each([
    "not a service URL",
    "http://reader:fixture@search.example.test",
    "https://search.example.test",
    "https://reader@search.example.test",
  ])("rejects service URLs without HTTPS and both credentials", (url) => {
    expect(() => new ActivitySearchIndex(url)).toThrow(
      "Activity search requires an HTTPS service URL with credentials.",
    );
  });

  it("sanitizes unsuccessful erasure responses", async () => {
    server.use(
      http.post(`${indexPath}/_delete_by_query`, () =>
        HttpResponse.json({ reason: "private request detail" }, { status: 503 }),
      ),
    );

    await expect(index().eraseAccount(userId, runMutation)).rejects.toThrow(
      "Activity search request failed with HTTP 503.",
    );
  });

  it("checks deletion in the account's documents and rejects a partial erase", async () => {
    server.use(
      http.post(`${indexPath}/_delete_by_query`, async ({ request }) => {
        expect(new URL(request.url).searchParams.get("refresh")).toBe("true");
        expect(await request.json()).toEqual({ query: { term: { userId } } });
        return HttpResponse.json({ timed_out: false, version_conflicts: 1, failures: [] });
      }),
    );

    await expect(index().eraseAccount(userId, runMutation)).rejects.toThrow(
      "OpenSearch did not erase every activity.",
    );
  });

  it("requires zero visible results after deleting the account", async () => {
    server.use(
      http.post(`${indexPath}/_delete_by_query`, () =>
        HttpResponse.json({ timed_out: false, version_conflicts: 0, failures: [] }),
      ),
      http.post(`${indexPath}/_search`, () =>
        HttpResponse.json({ hits: { total: { value: 1, relation: "eq" } } }),
      ),
    );
    await expect(index().eraseAccount(userId, runMutation)).rejects.toThrow(
      "OpenSearch still contains activities for the erased account.",
    );
  });

  it.each([0, 1])(
    "checks stored segments after erasure (%i deleted documents)",
    async (deleted) => {
      server.use(
        http.post(`${indexPath}/_delete_by_query`, () =>
          HttpResponse.json({ timed_out: false, version_conflicts: 0, failures: [] }),
        ),
        http.post(`${indexPath}/_search`, async ({ request }) => {
          expect(await request.json()).toEqual({
            size: 0,
            track_total_hits: true,
            query: { term: { userId } },
          });
          return HttpResponse.json({ hits: { total: { value: 0, relation: "eq" } } });
        }),
        http.post(`${indexPath}/_mget`, () => HttpResponse.json({ docs: [{ found: false }] })),
        http.post(`${indexPath}/_forcemerge`, ({ request }) => {
          expect(new URL(request.url).searchParams.get("only_expunge_deletes")).toBe("true");
          return HttpResponse.json({ _shards: { failed: 0 } });
        }),
        http.get(`${indexPath}/_stats/docs`, () =>
          HttpResponse.json({ _shards: { failed: 0 }, _all: { primaries: { docs: { deleted } } } }),
        ),
      );

      if (deleted === 0) {
        await expect(index().eraseAccount(userId, runMutation)).resolves.toBeUndefined();
      } else {
        await expect(index().eraseAccount(userId, runMutation)).rejects.toThrow(
          "OpenSearch retains deleted activity segments.",
        );
      }
    },
  );

  it.each([
    { label: "untagged", publicationRevision: undefined },
    { label: "tagged", publicationRevision: 2 },
  ])(
    "removes the erased account from the backfill checkpoint before purging segments ($label state)",
    async ({ publicationRevision }) => {
      const revision = publicationRevision ? { publicationRevision } : {};
      let checkpointReplaced = false;
      server.use(
        http.post(`${indexPath}/_delete_by_query`, () =>
          HttpResponse.json({ timed_out: false, version_conflicts: 0, failures: [] }),
        ),
        http.post(`${indexPath}/_search`, () =>
          HttpResponse.json({ hits: { total: { value: 0, relation: "eq" } } }),
        ),
        http.post(`${indexPath}/_mget`, async ({ request }) => {
          expect(await request.json()).toEqual({ ids: ["activity-search-state"] });
          return HttpResponse.json({
            docs: [{ found: true, _source: { state: { checkpoint, ready: true, ...revision } } }],
          });
        }),
        http.post(`${indexPath}/_bulk`, async ({ request }) => {
          const body = await request.text();
          expect(body).not.toContain(userId);
          expect(body).not.toContain(activityId);
          expect(body).toContain(checkpoint.version);
          expect(
            body
              .trim()
              .split("\n")
              .map((line) => JSON.parse(line)),
          ).toEqual([
            { index: { _id: "activity-search-state" } },
            {
              state: {
                checkpoint: {
                  version: checkpoint.version,
                  userId: firstActivityId,
                  activityId: firstActivityId,
                },
                ready: true,
                ...revision,
              },
            },
          ]);
          checkpointReplaced = true;
          return HttpResponse.json({ items: [{ index: { status: 200 } }] });
        }),
        http.post(`${indexPath}/_forcemerge`, () => {
          expect(checkpointReplaced).toBe(true);
          return HttpResponse.json({ _shards: { failed: 0 } });
        }),
        http.get(`${indexPath}/_stats/docs`, () =>
          HttpResponse.json({
            _shards: { failed: 0 },
            _all: { primaries: { docs: { deleted: 0 } } },
          }),
        ),
      );
      await expect(index().eraseAccount(userId, runMutation)).resolves.toBeUndefined();
    },
  );

  it("stops erasure when checkpoint scrubbing is not committed", async () => {
    let segmentPurgeStarted = false;
    server.use(
      http.post(`${indexPath}/_delete_by_query`, () =>
        HttpResponse.json({ timed_out: false, version_conflicts: 0, failures: [] }),
      ),
      http.post(`${indexPath}/_search`, () =>
        HttpResponse.json({ hits: { total: { value: 0, relation: "eq" } } }),
      ),
      http.post(`${indexPath}/_mget`, () =>
        HttpResponse.json({
          docs: [{ found: true, _source: { state: { checkpoint, ready: true } } }],
        }),
      ),
      http.post(`${indexPath}/_bulk`, async ({ request }) => {
        expect(request.headers.get("x-opaque-id")).toBe("fixture-mutation");
        expect(await request.text()).toContain(firstActivityId);
        return HttpResponse.json({ items: [{ index: { status: 429 } }] });
      }),
      http.post(`${indexPath}/_forcemerge`, () => {
        segmentPurgeStarted = true;
        return HttpResponse.json({ _shards: { failed: 0 } });
      }),
    );

    await expect(index().eraseAccount(userId, runMutation)).rejects.toThrow(
      "OpenSearch did not scrub the activity checkpoint.",
    );
    expect(segmentPurgeStarted).toBe(false);
  });
});
