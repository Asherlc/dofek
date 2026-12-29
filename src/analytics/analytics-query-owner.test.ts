// cspell:ignore xsource
import { randomUUID } from "node:crypto";
import { PassThrough, Readable } from "node:stream";
import { ClickHouseError, createClient } from "@clickhouse/client";
import { HttpResponse, http } from "msw";
import { setupServer } from "msw/node";
import { Client, type PoolClient } from "pg";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import type { ClickHouseClient } from "../db/clickhouse.ts";
import { createDatabase } from "../db/index.ts";
import { captureException } from "../lib/error-reporting.ts";
import {
  analyticsDeliveryGroupIngestionTimes,
  analyticsDeliveryGroupIntentId,
} from "./analytics-delivery-group.ts";
import { analyticsDeliveryGroupFixture } from "./analytics-delivery-group-test-helpers.ts";
import {
  ANALYTICS_PUBLICATION_RESOURCE,
  withAnalyticsQueryOwner,
} from "./analytics-query-owner.ts";
import { completedExecResult } from "./test-helpers.ts";

const loggerInfo = vi.hoisted(() => vi.fn());
const loggerError = vi.hoisted(() => vi.fn());
vi.mock("../logger.ts", () => ({
  logger: { info: loggerInfo, error: loggerError, warn: vi.fn(), debug: vi.fn() },
}));
vi.mock("../lib/error-reporting.ts", () => ({ captureException: vi.fn() }));
const database = createDatabase("postgres://unit:unit@localhost/unit");
afterAll(async () => database.$client.end());
afterEach(() => {
  vi.mocked(captureException).mockClear();
  loggerInfo.mockClear();
  loggerError.mockClear();
  vi.restoreAllMocks();
});

const ingestedAt = "2026-11-04T00:00:00.000001Z";
const kafkaFirst = {
  transport: "kafka" as const,
  epoch: "capture-one",
  topic: "sensor",
  partition: 0,
  offset: "9007199254740993",
};

function fixture(previous?: {
  intentId?: string | null;
  quiescent?: boolean;
  terminal?: boolean;
  loseOwnerAfterAdmit?: boolean;
  corruptRegistration?: boolean;
  corruptCompletion?: boolean;
  failLock?: boolean;
  failReservation?: boolean;
  failReuse?: boolean;
}) {
  const registrations: string[] = [],
    terminals: string[] = [],
    trace: string[] = [],
    locks: string[] = [],
    unlocks: string[] = [],
    writeIntentClears: string[] = [],
    sourceGroupClears: string[] = [],
    quiesced: string[] = [],
    reservations: string[] = [],
    reuseProofs: number[] = [],
    queries: string[] = [];
  let ownerId = "",
    intentId: string | null = null,
    ownerVisible = true;
  const release = vi.fn();
  const session: PoolClient = Object.assign(new Client(), { release });
  const fake = new Proxy(session, {
    get(target, key) {
      if (key === "query")
        return async (statement: string, values: unknown[] = []) => {
          const result = (rows: object[]) => ({ rowCount: rows.length, rows });
          queries.push(statement);
          if (statement.includes("pg_advisory_lock")) {
            if (previous?.failLock) throw new Error("advisory lock unavailable");
            locks.push(String(values[0]));
            return result([]);
          }
          if (statement.includes("pg_advisory_unlock")) {
            unlocks.push(String(values[0] ?? ""));
            return result([]);
          }
          if (statement.startsWith("SELECT quiescent"))
            return result([
              {
                quiescent: previous?.quiescent ?? true,
                intent_id: previous?.intentId ?? null,
                query_terminal: previous?.terminal ?? true,
              },
            ]);
          if (statement.includes("backend_pid=pg_backend_pid()")) {
            ownerId = String(values[1]);
            intentId = String(values[2]);
            if (previous?.loseOwnerAfterAdmit) ownerVisible = false;
            return result([{ ingested_at: ingestedAt, intent_id: intentId }]);
          }
          if (/SET query_id=/.test(statement)) {
            registrations.push(String(values[2]));
            trace.push("register");
            if (previous?.corruptRegistration)
              return result([{ owner_id: "other", intent_id: intentId, query_id: values[2] }]);
            return result([{ owner_id: ownerId, intent_id: intentId, query_id: values[2] }]);
          }
          if (/SET query_terminal=true/.test(statement)) {
            terminals.push(String(values[2]));
            if (previous?.corruptCompletion)
              return result([{ owner_id: "other", intent_id: intentId, query_id: values[2] }]);
            return result([{ owner_id: ownerId, intent_id: intentId, query_id: values[2] }]);
          }
          if (
            statement.includes("group_positions_digest") &&
            statement.includes("SET intent_id=NULL")
          ) {
            sourceGroupClears.push(String(values[2]));
            intentId = null;
            return result([]);
          }
          if (statement.includes("SET intent_id=NULL")) {
            writeIntentClears.push(String(values[0]));
            intentId = null;
            return result([]);
          }
          if (statement.includes("SET quiescent=true")) {
            quiesced.push(ownerId);
            return result([]);
          }
          if (statement.includes("SET ingested_at=")) {
            reservations.push(String(values[2]));
            if (previous?.failReservation) return result([]);
            return result([{ owner_id: ownerId }]);
          }
          if (statement.includes("analytics_stream_state")) {
            reuseProofs.push(1);
            if (previous?.failReuse) return result([]);
            return result([{ owner_id: ownerId }]);
          }
          if (statement.startsWith("SELECT owner_id"))
            return ownerVisible ? result([{ owner_id: ownerId }]) : result([]);
          return result([]);
        };
      const value = Reflect.get(target, key, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  vi.spyOn(database.$client, "connect").mockImplementation(async () => fake);
  const input = { resourceId: randomUUID(), intentId: randomUUID() };
  const client: ClickHouseClient = {
    exec: async () => {
      trace.push("native-command");
      return completedExecResult("0");
    },
    command: async () => undefined,
    query: async () => ({ json: async () => [] }),
    insert: async () => undefined,
  };
  return {
    registrations,
    terminals,
    trace,
    input,
    client,
    locks,
    unlocks,
    writeIntentClears,
    sourceGroupClears,
    quiesced,
    reservations,
    reuseProofs,
    queries,
    release,
    session: fake,
  };
}

describe("analytics query owner input contracts", () => {
  it("registers and completes a synchronous child without inventing a remote query ID", async () => {
    const context = fixture();
    await withAnalyticsQueryOwner(database, context.client, context.input, async (owner) => {
      await owner.client.command({ query: "SELECT before" });
      expect(
        await owner.runSynchronousDbt(async () => {
          expect(context.registrations.at(-1)).toBe("null");
          context.trace.push("spawn");
          await expect(owner.client.command({ query: "SELECT overlap" })).rejects.toThrow("serial");
          await expect(owner.runSynchronousDbt(async () => 0)).rejects.toThrow("serial");
          return 0;
        }),
      ).toBe(0);
      await owner.client.command({ query: "SELECT after" });
    });
    expect(context.trace).toEqual([
      "register",
      "native-command",
      "register",
      "spawn",
      "register",
      "native-command",
    ]);
    expect(context.terminals[0]).toBe("null");
    expect(context.quiesced).toHaveLength(1);
  });

  it.each(["nonzero", "error", "session"])(
    "retains an uncertain child barrier on %s",
    async (mode) => {
      const context = fixture();
      await expect(
        withAnalyticsQueryOwner(database, context.client, context.input, async (owner) => {
          await owner.runSynchronousDbt(async () => {
            if (mode === "error") throw new Error("child failed");
            if (mode === "session") context.session.emit("error", new Error("session lost"));
            return mode === "nonzero" ? 1 : 0;
          });
        }),
      ).rejects.toThrow();
      expect(context.registrations).toEqual(["null"]);
      expect(context.terminals).toEqual([]);
      expect(context.quiesced).toEqual([]);
      expect(context.writeIntentClears).toEqual([]);
      if (mode === "session")
        expect(captureException).toHaveBeenLastCalledWith(expect.any(Error), {
          tags: { source: "analytics-query-owner", owner_session_error_observed: "true" },
        });
    },
  );

  it("rejects another child after a caught uncertain child failure", async () => {
    const context = fixture();
    await expect(
      withAnalyticsQueryOwner(database, context.client, context.input, async (owner) => {
        await expect(
          owner.runSynchronousDbt(async () => {
            throw new Error("child failed");
          }),
        ).rejects.toThrow("child failed");
        await expect(owner.runSynchronousDbt(async () => 0)).rejects.toThrow(
          "unknown request outcome",
        );
      }),
    ).rejects.toThrow("unknown request outcome");
    expect(context.registrations).toEqual(["null"]);
    expect(context.quiesced).toEqual([]);
  });

  it("rejects a child retained beyond the owner callback", async () => {
    const context = fixture();
    let run: () => Promise<number> = async () => {
      throw new Error("fixture not entered");
    };
    const spawn = vi.fn(async () => 0);
    await withAnalyticsQueryOwner(database, context.client, context.input, async (owner) => {
      run = () => owner.runSynchronousDbt(spawn);
    });
    await expect(run()).rejects.toThrow("closed");
    expect(spawn).not.toHaveBeenCalled();
  });

  it("retains non-terminal admission when the callback returns with a child outstanding", async () => {
    const context = fixture();
    let finish!: () => void;
    const held = new Promise<void>((resolve) => {
      finish = resolve;
    });
    let child: Promise<unknown> | undefined;
    const active = withAnalyticsQueryOwner(
      database,
      context.client,
      context.input,
      async (owner) => {
        child = owner
          .runSynchronousDbt(async () => {
            await held;
            return 0;
          })
          .then(
            () => null,
            (error: unknown) => error,
          );
      },
    ).then(
      () => null,
      (error: unknown) => error,
    );
    await vi.waitFor(() => expect(context.registrations).toEqual(["null"]));
    finish();
    expect(await active).toMatchObject({
      message: expect.stringMatching(/returned before|closed/),
    });
    await child;
    expect(context.terminals).toEqual([]);
    expect(context.quiesced).toEqual([]);
  });
  it.each([
    [{ resourceId: "", intentId: randomUUID() }, /resourceId/i],
    [{ resourceId: randomUUID(), intentId: "" }, /intentId/i],
    [{ resourceId: "", intentId: "" }, /resourceId|intentId/i],
  ] as const)("rejects blank write ownership input %#", async (input, pattern) => {
    const context = fixture();
    await expect(
      withAnalyticsQueryOwner(database, context.client, input, async () => undefined),
    ).rejects.toThrow(pattern);
  });
});

describe("analytics query owner serial terminal invariant", () => {
  it("rejects a tagged HTTP 200 command error instead of retiring the intent", async () => {
    const context = fixture();
    const tag = "0123456789abcdef";
    const message = "Code: 395. DB::Exception: late failure (FUNCTION_THROW_IF_VALUE_IS_NON_ZERO)";
    const server = setupServer(
      http.post(
        "http://clickhouse.invalid/",
        () =>
          new HttpResponse(
            `\r\n__exception__\r\n${tag}\r\n${message}\r\n${Buffer.byteLength(message)} ${tag}\r\n__exception__\r\n`,
            { headers: { "x-clickhouse-exception-tag": tag } },
          ),
      ),
    );
    server.listen();
    const nativeClient = createClient({ url: "http://clickhouse.invalid" });
    try {
      await expect(
        withAnalyticsQueryOwner(database, nativeClient, context.input, async (owner) => {
          await owner.client.command({ query: "INSERT INTO fence VALUES ('hash')" });
        }),
      ).rejects.toThrow(/late failure/);
      expect(context.writeIntentClears).toEqual([]);
    } finally {
      await nativeClient.close();
      server.close();
    }
  });
  it("keeps streamed command in flight until EOF and registers no successor early", async () => {
    const context = fixture();
    const response = new PassThrough();
    let reachedExec!: () => void;
    const reached = new Promise<void>((resolve) => {
      reachedExec = resolve;
    });
    const client: ClickHouseClient = {
      ...context.client,
      exec: async (options) => {
        if (context.registrations.length > 1) return completedExecResult("2");
        expect(options.query_id).toBe(context.registrations[0]);
        expect(options.clickhouse_settings).toMatchObject({
          wait_end_of_query: 1,
          async_insert: 0,
        });
        reachedExec();
        return completedExecResult("1", response);
      },
    };
    await withAnalyticsQueryOwner(database, client, context.input, async (owner) => {
      const pending = owner.client.command({
        query: "INSERT fixture FORMAT JSONEachRow",
      });
      await reached;
      await expect(owner.client.command({ query: "SELECT successor" })).rejects.toThrow(
        /serial requests/i,
      );
      expect(context.registrations).toHaveLength(1);
      response.end();
      await pending;
      expect(response.readableEnded).toBe(true);
      await owner.client.command({ query: "SELECT successor" });
    });
    expect(context.registrations).toHaveLength(2);
  });

  it.each(["premature-close", "response-error", "native-response-error"])(
    "does not confirm a streamed request after %s",
    async (kind) => {
      const context = fixture();
      const response = new Readable({
        read() {
          if (kind === "native-response-error")
            this.destroy(
              new ClickHouseError({
                message: "response failed",
                code: "241",
                type: "MEMORY_LIMIT_EXCEEDED",
              }),
            );
          else if (kind === "response-error") this.destroy(new Error("response failed"));
          else this.destroy();
        },
      });
      const client: ClickHouseClient = {
        ...context.client,
        exec: async () => completedExecResult("1", response),
      };
      await expect(
        withAnalyticsQueryOwner(database, client, context.input, async (owner) => {
          await expect(owner.client.command({ query: "INSERT fixture" })).rejects.toThrow(
            kind === "premature-close" ? /premature close/i : /response failed/,
          );
          await expect(owner.client.command({ query: "SELECT successor" })).rejects.toThrow(
            /verified recovery/i,
          );
        }),
      ).rejects.toThrow(/verified recovery/i);
      expect(context.registrations).toHaveLength(1);
    },
  );

  it("permits a successor after command rejects with a consumed native error response", async () => {
    const context = fixture();
    let rejected = false;
    const client: ClickHouseClient = {
      ...context.client,
      exec: async () => {
        if (rejected) return completedExecResult("2");
        rejected = true;
        throw new ClickHouseError({
          message: "memory",
          code: "241",
          type: "MEMORY_LIMIT_EXCEEDED",
        });
      },
    };
    await withAnalyticsQueryOwner(database, client, context.input, async (owner) => {
      await expect(owner.client.command({ query: "INSERT fixture" })).rejects.toMatchObject({
        code: "241",
      });
      await owner.client.command({ query: "SELECT successor" });
    });
    expect(context.registrations).toHaveLength(2);
  });
  it("does not register a successor until the predecessor response body is consumed", async () => {
    const context = fixture();
    let releaseBody = () => {},
      signalBody = () => {};
    const body = new Promise<void>((resolve) => {
      releaseBody = resolve;
    });
    const reachedBody = new Promise<void>((resolve) => {
      signalBody = resolve;
    });
    const client: ClickHouseClient = {
      ...context.client,
      query: async () => {
        context.trace.push("native-query");
        return {
          json: async () => {
            signalBody();
            await body;
            context.trace.push("body-consumed");
            return [];
          },
        };
      },
    };
    await withAnalyticsQueryOwner(database, client, context.input, async (owner) => {
      const pending = owner.client.query({ query: "SELECT 1", format: "JSONEachRow" });
      await reachedBody;
      await expect(owner.client.command({ query: "SELECT 2" })).rejects.toThrow("serial requests");
      expect(context.registrations).toHaveLength(1);
      releaseBody();
      await pending;
      await owner.client.command({ query: "SELECT 2" });
    });
    expect(context.trace).toEqual([
      "register",
      "native-query",
      "body-consumed",
      "register",
      "native-command",
    ]);
  });
  it("allows a successor only after a fully consumed native error response", async () => {
    const context = fixture();
    let rejected = false;
    const client: ClickHouseClient = {
      ...context.client,
      exec: async () => {
        if (!rejected) {
          rejected = true;
          context.trace.push("native-error");
          throw new ClickHouseError({
            message: "memory",
            code: "241",
            type: "MEMORY_LIMIT_EXCEEDED",
          });
        }
        context.trace.push("native-command");
        return completedExecResult("0");
      },
    };
    await withAnalyticsQueryOwner(database, client, context.input, async (owner) => {
      await expect(owner.client.command({ query: "SELECT 1" })).rejects.toMatchObject({
        code: "241",
      });
      await owner.client.command({ query: "SELECT 2" });
    });
    expect(context.trace).toEqual(["register", "native-error", "register", "native-command"]);
  });
  it("retains the predecessor identity after an unknown transport error", async () => {
    const context = fixture();
    const client: ClickHouseClient = {
      ...context.client,
      exec: async () => {
        throw new Error("socket lost");
      },
    };
    await expect(
      withAnalyticsQueryOwner(database, client, context.input, async (owner) => {
        await expect(owner.client.command({ query: "INSERT fixture" })).rejects.toThrow(
          "socket lost",
        );
        await expect(owner.client.command({ query: "SELECT successor" })).rejects.toThrow(
          "verified recovery",
        );
      }),
    ).rejects.toThrow("verified recovery");
    expect(context.registrations).toHaveLength(1);
  });
});

describe("analytics query owner release and fencing", () => {
  it("admits write ownership then unlocks and releases a healthy session without destroy", async () => {
    const context = fixture();
    await withAnalyticsQueryOwner(database, context.client, context.input, async () => undefined);
    expect(context.locks).toEqual([`dofek.analytics.query-owner:${context.input.resourceId}`]);
    expect(context.unlocks).toEqual([`dofek.analytics.query-owner:${context.input.resourceId}`]);
    expect(context.writeIntentClears).toEqual([context.input.resourceId]);
    expect(context.quiesced).toHaveLength(1);
    expect(context.release).toHaveBeenCalledWith(false);
    expect(captureException).not.toHaveBeenCalled();
  });

  it("refuses a write while a different intent is already pending", async () => {
    const context = fixture({ intentId: "pending-other" });
    await expect(
      withAnalyticsQueryOwner(database, context.client, context.input, async () => undefined),
    ).rejects.toThrow(/pending intent pending-other/i);
    expect(loggerError).not.toHaveBeenCalled();
    expect(context.writeIntentClears).toEqual([]);
    expect(context.quiesced).toEqual([]);
    expect(context.unlocks).toEqual([`dofek.analytics.query-owner:${context.input.resourceId}`]);
    expect(context.release).toHaveBeenCalledWith(false);
  });

  it("logs a safe replay warning for a mismatched publication intent", async () => {
    const context = fixture({ intentId: "sensitive-pending-intent" });
    const requestedIntent = "different-sensitive-intent";
    await expect(
      withAnalyticsQueryOwner(
        database,
        context.client,
        { resourceId: ANALYTICS_PUBLICATION_RESOURCE, intentId: requestedIntent },
        async () => undefined,
      ),
    ).rejects.toThrow(/pending intent/i);

    expect(loggerError.mock.calls).toEqual([
      ["Analytics resource metric-stream-source has pending intent requiring verified replay"],
    ]);
    expect(context.writeIntentClears).toEqual([]);
  });

  it("requires an insert-capable ClickHouse client for write ownership", async () => {
    const context = fixture();
    const client = { ...context.client, insert: undefined };
    await expect(
      withAnalyticsQueryOwner(database, client, context.input, async () => undefined),
    ).rejects.toThrow(/insert-capable/i);
    expect(context.writeIntentClears).toEqual([]);
    expect(context.release).toHaveBeenCalledWith(false);
  });

  it("fails closed when registration proof does not match the admitted owner", async () => {
    const context = fixture({ corruptRegistration: true });
    await expect(
      withAnalyticsQueryOwner(database, context.client, context.input, async (owner) => {
        await owner.client.command({ query: "SELECT 1" });
      }),
    ).rejects.toThrow(/registration did not confirm/i);
    expect(context.registrations).toHaveLength(1);
    expect(context.writeIntentClears).toEqual([]);
    expect(context.quiesced).toEqual([]);
  });

  it("rejects further work after the Postgres session reports an error", async () => {
    const context = fixture();
    await expect(
      withAnalyticsQueryOwner(database, context.client, context.input, async (owner) => {
        context.session.emit("error", new Error("session dropped"));
        await expect(owner.assertActive()).rejects.toThrow(/lost its session/i);
        await expect(owner.client.command({ query: "SELECT 1" })).rejects.toThrow(
          /lost its session/i,
        );
      }),
    ).rejects.toThrow(/lost its session/i);
    expect(context.unlocks).toEqual([]);
    expect(context.release).toHaveBeenCalledWith(true);
    expect(captureException).toHaveBeenCalledWith(expect.any(Error), {
      tags: { source: "analytics-query-owner-session" },
    });
  });

  it("fails when the owner row is no longer active for this session", async () => {
    const context = fixture({ loseOwnerAfterAdmit: true });
    await expect(
      withAnalyticsQueryOwner(database, context.client, context.input, async (owner) => {
        await expect(owner.assertActive()).rejects.toThrow(/no longer active/i);
      }),
    ).rejects.toThrow(/no longer active/i);
    // Release re-checks owner activity before unlock; a lost owner fences unlock and
    // destroys the session instead of pretending the handoff completed.
    expect(context.quiesced).toEqual([]);
    expect(context.unlocks).toEqual([]);
    expect(context.release).toHaveBeenCalledWith(true);
  });

  it("rejects returning while a ClickHouse request is still in flight", async () => {
    const context = fixture();
    let resolveCommand!: () => void;
    const held = new Promise<void>((resolve) => {
      resolveCommand = resolve;
    });
    const client: ClickHouseClient = {
      ...context.client,
      exec: async () => {
        await held;
        return completedExecResult("0");
      },
    };
    const pending = withAnalyticsQueryOwner(database, client, context.input, async (owner) => {
      void owner.client.command({ query: "SELECT held" });
      return undefined;
    });
    await vi.waitFor(() => expect(context.registrations).toHaveLength(1));
    resolveCommand();
    await expect(pending).rejects.toThrow(/returned before its request completed/i);
    expect(context.writeIntentClears).toEqual([]);
  });

  it("clears a durable source-group intent after a terminal native write failure", async () => {
    const group = analyticsDeliveryGroupFixture([kafkaFirst]);
    const intentId = analyticsDeliveryGroupIntentId(group);
    const context = fixture();
    const client: ClickHouseClient = {
      ...context.client,
      exec: async () => {
        throw new ClickHouseError({
          message: "memory",
          code: "241",
          type: "MEMORY_LIMIT_EXCEEDED",
        });
      },
    };
    await expect(
      withAnalyticsQueryOwner(
        database,
        client,
        { resourceId: context.input.resourceId, intentId },
        async (owner) => {
          await owner.client.command({ query: "INSERT fixture" });
        },
      ),
    ).rejects.toMatchObject({ code: "241" });
    expect(context.sourceGroupClears).toEqual([intentId]);
    expect(context.quiesced).toHaveLength(1);
    expect(context.unlocks).toEqual([`dofek.analytics.query-owner:${context.input.resourceId}`]);
    expect(context.release).toHaveBeenCalledWith(false);
  });

  it("reports owner orchestration failures with the owner capture tag", async () => {
    const context = fixture({ intentId: "pending-other" });
    await expect(
      withAnalyticsQueryOwner(database, context.client, context.input, async () => undefined),
    ).rejects.toThrow(/pending intent/i);
    expect(vi.mocked(captureException).mock.calls).toEqual([
      [expect.any(Error), { tags: { source: "analytics-query-owner" } }],
    ]);
  });

  it.each([
    [false, true],
    [true, false],
    [false, false],
  ] as const)("refuses blocked previous quiescent=%s terminal=%s", async (quiescent, terminal) => {
    const { client, input, queries, unlocks, release } = fixture({ quiescent, terminal });
    const operation = vi.fn(async () => undefined);
    const refused = withAnalyticsQueryOwner(database, client, input, operation);
    await expect(refused).rejects.toThrow("is BLOCKED");
    expect(operation).not.toHaveBeenCalled();
    expect(queries).toHaveLength(4);
    expect(unlocks).toEqual([`dofek.analytics.query-owner:${input.resourceId}`]);
    expect(release).toHaveBeenCalledWith(false);
    expect(captureException).toHaveBeenCalledExactlyOnceWith(expect.any(Error), {
      tags: {
        source: "analytics-query-owner",
        previous_owner_quiescent: String(quiescent),
        previous_query_terminal: String(terminal),
      },
    });
  });
});

describe("analytics query owner high-water reservation", () => {
  it("advances and reuses a durable ingestion reservation for the admitted intent", async () => {
    const group = analyticsDeliveryGroupFixture([
      kafkaFirst,
      { ...kafkaFirst, offset: "9007199254740994" },
    ]);
    const intentId = analyticsDeliveryGroupIntentId(group);
    const context = fixture();
    const groupThrough = analyticsDeliveryGroupIngestionTimes(ingestedAt, group.memberCount).at(-1);
    const maximum = analyticsDeliveryGroupIngestionTimes(ingestedAt, 500).at(-1);
    if (groupThrough === undefined || maximum === undefined)
      throw new Error("expected ingestion high-water reservation");
    const pastHighWater = analyticsDeliveryGroupIngestionTimes(maximum, 2).at(-1);
    if (pastHighWater === undefined) throw new Error("expected past-high-water timestamp");
    await withAnalyticsQueryOwner(
      database,
      context.client,
      { resourceId: context.input.resourceId, intentId },
      async (owner) => {
        expect(owner.ingestedAt).toBe(ingestedAt);
        await expect(owner.reserveIngestionThrough("2020-01-01T00:00:00.000000Z")).rejects.toThrow(
          /outside this owners bounded reservation/i,
        );
        // Exact base and exact 500-slot high-water remain inside the closed interval.
        await owner.reserveIngestionThrough(ingestedAt);
        await owner.reserveIngestionThrough(groupThrough);
        await owner.reserveIngestionThrough(maximum);
        await expect(owner.reserveIngestionThrough(pastHighWater)).rejects.toThrow(
          /outside this owners bounded reservation/i,
        );
        await owner.reuseIngestionReservation({
          ...group,
          ingestedAt,
          intentId,
        });
        await expect(
          owner.reuseIngestionReservation({
            ...group,
            ingestedAt,
            intentId:
              "source-group:0000000000000000000000000000000000000000000000000000000000000000",
          }),
        ).rejects.toThrow(/does not belong to this intent/i);
      },
    );
    expect(context.reservations).toEqual([ingestedAt, groupThrough, maximum]);
    expect(context.reuseProofs).toEqual([1]);
    expect(context.writeIntentClears).toEqual([context.input.resourceId]);
    expect(context.release).toHaveBeenCalledWith(false);
  });

  it("fails closed when reservation or reuse proof loses the admitted owner", async () => {
    const group = analyticsDeliveryGroupFixture([kafkaFirst]);
    const intentId = analyticsDeliveryGroupIntentId(group);
    const lostReservation = fixture({ failReservation: true });
    await expect(
      withAnalyticsQueryOwner(
        database,
        lostReservation.client,
        { resourceId: lostReservation.input.resourceId, intentId },
        async (owner) => {
          await owner.reserveIngestionThrough(ingestedAt);
        },
      ),
    ).rejects.toThrow(/lost its owner or high-watermark/i);

    const lostReuse = fixture({ failReuse: true });
    await expect(
      withAnalyticsQueryOwner(
        database,
        lostReuse.client,
        { resourceId: lostReuse.input.resourceId, intentId },
        async (owner) => {
          await owner.reuseIngestionReservation({ ...group, ingestedAt, intentId });
        },
      ),
    ).rejects.toThrow(/missing, changed or exceeds its high-watermark/i);
  });

  it("rejects reuse when the admitted intent id does not match the group digest identity", async () => {
    const group = analyticsDeliveryGroupFixture([kafkaFirst]);
    const intentId = analyticsDeliveryGroupIntentId(group);
    const context = fixture();
    await withAnalyticsQueryOwner(
      database,
      context.client,
      { resourceId: context.input.resourceId, intentId },
      async (owner) => {
        await expect(
          owner.reuseIngestionReservation({
            ...group,
            positionsDigest: "0".repeat(64),
            ingestedAt,
            intentId,
          }),
        ).rejects.toThrow(/does not belong to this intent/i);
      },
    );
    expect(context.reuseProofs).toEqual([]);
  });
});

describe("analytics query owner serial registration and release boundaries", () => {
  it("does not unlock when advisory lock acquisition fails before ownership", async () => {
    const context = fixture({ failLock: true });
    await expect(
      withAnalyticsQueryOwner(database, context.client, context.input, async () => undefined),
    ).rejects.toThrow(/advisory lock unavailable/i);
    expect(context.locks).toEqual([]);
    expect(context.unlocks).toEqual([]);
    expect(context.quiesced).toEqual([]);
    expect(context.release).toHaveBeenCalledWith(true);
  });

  it("replays the same pending intent without treating it as a foreign fence", async () => {
    const intentId = randomUUID();
    const context = fixture({ intentId });
    await withAnalyticsQueryOwner(
      database,
      context.client,
      { resourceId: context.input.resourceId, intentId },
      async () => undefined,
    );
    expect(context.writeIntentClears).toEqual([context.input.resourceId]);
    expect(context.quiesced).toHaveLength(1);
    expect(context.release).toHaveBeenCalledWith(false);
  });

  it("marks only the final registered request terminal after serial successors", async () => {
    const context = fixture();
    await withAnalyticsQueryOwner(database, context.client, context.input, async (owner) => {
      await owner.client.command({ query: "SELECT 1" });
      await owner.client.command({ query: "SELECT 2" });
    });
    expect(context.registrations).toHaveLength(2);
    expect(context.terminals).toEqual([context.registrations[1]]);
    expect(context.writeIntentClears).toEqual([context.input.resourceId]);
  });

  it("skips completion marking when the owner never registered a request", async () => {
    const context = fixture();
    await withAnalyticsQueryOwner(database, context.client, context.input, async () => undefined);
    expect(context.registrations).toEqual([]);
    expect(context.terminals).toEqual([]);
    expect(context.writeIntentClears).toEqual([context.input.resourceId]);
  });

  it("fails closed when completion proof does not match the admitted owner", async () => {
    const context = fixture({ corruptCompletion: true });
    await expect(
      withAnalyticsQueryOwner(database, context.client, context.input, async (owner) => {
        await owner.client.command({ query: "SELECT 1" });
      }),
    ).rejects.toThrow(/completion did not confirm/i);
    expect(context.terminals).toHaveLength(1);
    expect(context.writeIntentClears).toEqual([]);
    expect(context.quiesced).toEqual([]);
    expect(context.release).toHaveBeenCalledWith(true);
  });

  it("publishes through insert on the owned write client", async () => {
    const context = fixture();
    const inserts: string[] = [];
    const client: ClickHouseClient = {
      ...context.client,
      insert: async (options) => {
        inserts.push(String(options.query_id));
      },
    };
    await withAnalyticsQueryOwner(database, client, context.input, async (owner) => {
      const insert = owner.client.insert;
      if (insert === undefined) throw new Error("owned write client must expose insert");
      await insert({
        table: "fixture",
        values: [{ value: 1 }],
        format: "JSONEachRow",
      });
    });
    expect(inserts).toEqual([context.registrations[0]]);
    expect(context.terminals).toEqual([context.registrations[0]]);
  });

  it("does not clear a non source-group intent after a terminal native write failure", async () => {
    const context = fixture();
    const client: ClickHouseClient = {
      ...context.client,
      exec: async () => {
        throw new ClickHouseError({
          message: "memory",
          code: "241",
          type: "MEMORY_LIMIT_EXCEEDED",
        });
      },
    };
    await expect(
      withAnalyticsQueryOwner(database, client, context.input, async (owner) => {
        await owner.client.command({ query: "INSERT fixture" });
      }),
    ).rejects.toMatchObject({ code: "241" });
    expect(context.sourceGroupClears).toEqual([]);
    expect(context.writeIntentClears).toEqual([]);
    expect(context.quiesced).toHaveLength(1);
  });

  it.each([
    "source-group:not-a-digest",
    `xsource-group:${"ab".repeat(32)}`,
    `source-group:${"ab".repeat(32)}trailing`,
  ])("does not clear a malformed source-group intent %s", async (intentId) => {
    const context = fixture();
    const client: ClickHouseClient = {
      ...context.client,
      exec: async () => {
        throw new ClickHouseError({
          message: "memory",
          code: "241",
          type: "MEMORY_LIMIT_EXCEEDED",
        });
      },
    };
    await expect(
      withAnalyticsQueryOwner(
        database,
        client,
        { resourceId: context.input.resourceId, intentId },
        async (owner) => {
          await owner.client.command({ query: "INSERT fixture" });
        },
      ),
    ).rejects.toMatchObject({ code: "241" });
    expect(context.sourceGroupClears).toEqual([]);
  });
});

describe("analytics query owner advisory lock timing", () => {
  it("logs advisory wait and hold once after session release for the publication resource", async () => {
    const context = fixture();
    vi.spyOn(performance, "now")
      .mockReturnValueOnce(1_000)
      .mockReturnValueOnce(1_250)
      .mockReturnValueOnce(2_000);

    await withAnalyticsQueryOwner(
      database,
      context.client,
      { resourceId: ANALYTICS_PUBLICATION_RESOURCE, intentId: context.input.intentId },
      async () => undefined,
    );

    expect(context.release).toHaveBeenCalledOnce();
    expect(loggerInfo).toHaveBeenCalledOnce();
    expect(loggerInfo).toHaveBeenCalledWith("analytics_query_owner.advisory_lock_timing", {
      advisory_lock_wait_ms: 250,
      advisory_lock_hold_ms: 750,
    });
    expect(loggerInfo.mock.invocationCallOrder[0]).toBeGreaterThan(
      context.release.mock.invocationCallOrder[0] ?? Number.POSITIVE_INFINITY,
    );
  });

  it("logs advisory wait and null hold after session release when lock acquisition fails", async () => {
    const context = fixture({ failLock: true });
    vi.spyOn(performance, "now").mockReturnValueOnce(1_000).mockReturnValueOnce(1_400);

    await expect(
      withAnalyticsQueryOwner(
        database,
        context.client,
        { resourceId: ANALYTICS_PUBLICATION_RESOURCE, intentId: context.input.intentId },
        async () => undefined,
      ),
    ).rejects.toThrow(/advisory lock unavailable/i);

    expect(context.release).toHaveBeenCalledWith(true);
    expect(loggerInfo).toHaveBeenCalledOnce();
    expect(loggerInfo).toHaveBeenCalledWith("analytics_query_owner.advisory_lock_timing", {
      advisory_lock_wait_ms: 400,
      advisory_lock_hold_ms: null,
    });
    expect(loggerInfo.mock.invocationCallOrder[0]).toBeGreaterThan(
      context.release.mock.invocationCallOrder[0] ?? Number.POSITIVE_INFINITY,
    );
  });

  it("does not log advisory lock timing for other resources", async () => {
    const context = fixture();

    await withAnalyticsQueryOwner(database, context.client, context.input, async () => undefined);

    expect(context.release).toHaveBeenCalledWith(false);
    expect(loggerInfo).not.toHaveBeenCalled();
  });
});
