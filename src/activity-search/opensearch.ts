import { z } from "zod";

const ACTIVITY_SEARCH_INDEX = "dofek-activity-search-v1";

const checkpointSchema = z.object({
  version: z.string().regex(/^\d+$/),
  userId: z.uuid(),
  activityId: z.uuid(),
});

const stateSchema = z.object({
  checkpoint: checkpointSchema.optional(),
  ready: z.boolean(),
  publicationRevision: z.number().int().positive().optional(),
});
const stateDocumentSchema = z.discriminatedUnion("found", [
  z.object({ found: z.literal(false) }),
  z.object({ found: z.literal(true), _source: z.object({ state: stateSchema }) }),
]);
const stateResultSchema = z.object({ docs: z.tuple([stateDocumentSchema]) });

type RunMutation = <T>(request: (requestId: string) => Promise<T>) => Promise<T>;

const operationSchema = z.object({ status: z.number().int() });
const checkpointScrubResultSchema = z.object({
  items: z.tuple([z.object({ index: operationSchema })]),
});
const eraseResultSchema = z.object({
  timed_out: z.boolean(),
  version_conflicts: z.number().int().nonnegative(),
  failures: z.array(z.unknown()),
});
const countResultSchema = z.object({
  hits: z.object({
    total: z.object({ value: z.number().int().nonnegative(), relation: z.literal("eq") }),
  }),
});
const shardResultSchema = z.object({ _shards: z.object({ failed: z.literal(0) }) });
const segmentStatsSchema = shardResultSchema.extend({
  _all: z.object({ primaries: z.object({ docs: z.object({ deleted: z.number().int() }) }) }),
});
const requestTimeoutMs = 30_000;
const stateId = "activity-search-state";
const firstActivityId = "00000000-0000-0000-0000-000000000000";

export class ActivitySearchIndex {
  readonly #origin: string;
  readonly #authorization: string;

  constructor(uri: string) {
    const url = URL.parse(uri);
    if (url?.protocol !== "https:" || !url.username || !url.password) {
      throw new Error("Activity search requires an HTTPS service URL with credentials.");
    }
    this.#origin = url.origin;
    this.#authorization = `Basic ${Buffer.from(
      `${decodeURIComponent(url.username)}:${decodeURIComponent(url.password)}`,
    ).toString("base64")}`;
  }

  async #request(
    path: string,
    options: { method: string; body?: string; ndjson?: boolean },
    runMutation?: RunMutation,
  ): Promise<unknown> {
    const send = async (requestId?: string) => {
      const response = await fetch(`${this.#origin}/${ACTIVITY_SEARCH_INDEX}/${path}`, {
        method: options.method,
        body: options.body,
        headers: {
          authorization: this.#authorization,
          "content-type": options.ndjson ? "application/x-ndjson" : "application/json",
          ...(requestId ? { "x-opaque-id": requestId } : {}),
        },
        redirect: "error",
        signal: AbortSignal.timeout(requestTimeoutMs),
      });
      if (!response.ok) {
        throw new Error(`Activity search request failed with HTTP ${response.status}.`);
      }
      return response.json();
    };
    return runMutation ? runMutation(send) : send();
  }

  async #loadState() {
    const {
      docs: [document],
    } = stateResultSchema.parse(
      await this.#request("_mget", {
        method: "POST",
        body: JSON.stringify({ ids: [stateId] }),
      }),
    );
    return document.found ? document._source.state : { ready: false };
  }

  async #scrubCheckpoint(
    state: z.infer<typeof stateSchema>,
    runMutation: RunMutation,
  ): Promise<void> {
    const data = checkpointScrubResultSchema.parse(
      await this.#request(
        "_bulk?refresh=wait_for",
        {
          method: "POST",
          body: [JSON.stringify({ index: { _id: stateId } }), JSON.stringify({ state }), ""].join(
            "\n",
          ),
          ndjson: true,
        },
        runMutation,
      ),
    );
    if (data.items[0].index.status < 200 || data.items[0].index.status >= 300) {
      throw new Error("OpenSearch did not scrub the activity checkpoint.");
    }
  }

  async eraseAccount(userId: string, runMutation: RunMutation): Promise<void> {
    const result = eraseResultSchema.parse(
      await this.#request(
        "_delete_by_query?refresh=true",
        {
          method: "POST",
          body: JSON.stringify({ query: { term: { userId } } }),
        },
        runMutation,
      ),
    );
    if (result.timed_out || result.version_conflicts !== 0 || result.failures.length !== 0) {
      throw new Error("OpenSearch did not erase every activity.");
    }
    const resultCount = countResultSchema.parse(
      await this.#request("_search?allow_partial_search_results=false", {
        method: "POST",
        body: JSON.stringify({ size: 0, track_total_hits: true, query: { term: { userId } } }),
      }),
    );
    if (resultCount.hits.total.value !== 0)
      throw new Error("OpenSearch still contains activities for the erased account.");

    const state = await this.#loadState();
    if (state.checkpoint?.userId === userId) {
      // Clear the erased IDs from the legacy checkpoint so it can safely resume.
      await this.#scrubCheckpoint(
        {
          ...state,
          checkpoint: {
            version: state.checkpoint.version,
            userId: firstActivityId,
            activityId: firstActivityId,
          },
        },
        runMutation,
      );
    }

    shardResultSchema.parse(
      await this.#request("_forcemerge?only_expunge_deletes=true", { method: "POST" }, runMutation),
    );
    const stats = segmentStatsSchema.parse(await this.#request("_stats/docs", { method: "GET" }));
    if (stats._all.primaries.docs.deleted !== 0)
      throw new Error("OpenSearch retains deleted activity segments.");
  }
}
