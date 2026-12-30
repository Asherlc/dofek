import { statSync } from "node:fs";
import http from "node:http";
import { performance } from "node:perf_hooks";
import { PassThrough } from "node:stream";
import { TRPCError } from "@trpc/server";
import express from "express";
import { beforeEach, describe, expect, it, type MockInstance, vi } from "vitest";
import type { Context } from "./trpc.ts";
import type { TrpcTiming } from "./trpc-timing.ts";

const mockDbExecute = vi.fn(async () => [{ ok: 1 }]);
const mockQueueWaitUntilReady = vi.fn(async () => undefined);
const mockQueueGetJobCounts = vi.fn(async () => ({ waiting: 0 }));
const mockQueueClose = vi.fn(async () => undefined);
const mockQueue = {
  waitUntilReady: mockQueueWaitUntilReady,
  getJobCounts: mockQueueGetJobCounts,
  close: mockQueueClose,
};
const mockLoggerInfo = vi.fn();
const slowRequestLogs = () =>
  mockLoggerInfo.mock.calls.filter(([message]) => message === "trpc.slow_request");
const mockHttpRequestDurationObserve = vi.fn();
const mockSentryCaptureException = vi.fn();
const mockInitSentry = vi.fn();
const mockGetDefaultMetricStreamEventPublisher = vi.fn();
const mockValidateAccountErasureLedgerKeyring = vi.fn();
const mockReconcileAccountErasureRestoreIntents = vi.fn(async () => ({ recoveredRequestIds: [] }));
const mockAccountErasureRestoreLedger = {
  findIntent: vi.fn(async () => null),
  listIntentReferences: vi.fn(async () => []),
  listIntentsForIdentities: vi.fn(async () => []),
  recordIntent: vi.fn(async () => undefined),
};
const mockCreateAccountErasureRestoreLedgerFromEnv = vi.fn(() => mockAccountErasureRestoreLedger);
const mockCreateExpressMiddleware = vi.fn(
  (_options: {
    createContext: (input: {
      req: { headers: Record<string, string | string[] | undefined> };
      res: { locals: Record<string, unknown> };
    }) => Promise<Context>;
    onError?: (input: { error: TRPCError; path?: string }) => void;
  }) => express.Router(),
);
const mockFitFileImportQueue = { ...mockQueue, name: "fit-file-import" };
const mockFitFileImportBatchQueue = { ...mockQueue, name: "fit-file-import-batch" };
const mockZipEntryExtractQueue = { ...mockQueue, name: "zip-entry-extract" };
const mockCheckReadiness = vi.fn(async () => ({
  status: "ok" as const,
  checks: {
    postgres: "ok" as const,
    clickhouse: "ok" as const,
    queues: "ok" as const,
  },
}));
const mockCreateExternalWriteApiRouter = vi.fn(() => {
  const router = express.Router();
  router.get("/__test_external_mount", (_req, res) => res.sendStatus(204));
  return router;
});
const mockCreateDeveloperClientsRouter = vi.fn(() => {
  const router = express.Router();
  router.get("/__test_developer_mount", (_req, res) => res.sendStatus(204));
  return router;
});
const mockCreateAppStoreWebhookRouter = vi.fn(() => {
  const router = express.Router();
  router.post("/", (_req, res) => res.sendStatus(204));
  return router;
});
const mockCreateWebhookRouter = vi.fn(() => express.Router());

vi.mock("@bull-board/express", () => ({
  ExpressAdapter: vi.fn(function vitestConstructor() {
    return { setBasePath: vi.fn(), getRouter: vi.fn(() => express.Router()) };
  }),
}));

vi.mock("@bull-board/api", () => ({
  createBullBoard: vi.fn(),
}));

vi.mock("@trpc/server/adapters/express", () => ({
  createExpressMiddleware: mockCreateExpressMiddleware,
}));

vi.mock("@bull-board/api/bullMQAdapter", () => ({
  BullMQAdapter: vi.fn(function vitestConstructor() {
    return {};
  }),
}));

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  return {
    ...actual,
    existsSync: vi.fn((path: Parameters<typeof actual.existsSync>[0]) =>
      typeof path === "string" &&
      (path.endsWith("/web/dist") || path.endsWith("/web/dist/index.html"))
        ? true
        : actual.existsSync(path),
    ),
    readFileSync: vi.fn((...args: Parameters<typeof actual.readFileSync>) =>
      typeof args[0] === "string" && args[0].endsWith("/web/dist/index.html")
        ? "<!doctype html><html><body>Dofek</body></html>"
        : actual.readFileSync(...args),
    ),
  };
});

// Return a defined sentinel object so wiring tests can distinguish `{}` (mutant)
// from `{ db: fakeDb }` (real wiring). Without this, `toHaveBeenCalledWith({ db: fakeDb })`
// passes even when `{ db }` is mutated to `{}` because `fakeDb` was `undefined` and
// `{}` deep-equals `{ db: undefined }`.
vi.mock("dofek/db", () => ({ createDatabaseFromEnv: vi.fn(() => ({ execute: mockDbExecute })) }));
vi.mock("dofek/db/clickhouse", () => ({
  bootstrapClickHouseFromEnv: vi.fn(),
  createClickHouseClientFromEnv: vi.fn(),
}));
vi.mock("../../../src/metric-stream/redpanda-producer.ts", () => ({
  getDefaultMetricStreamEventPublisher: mockGetDefaultMetricStreamEventPublisher,
}));
vi.mock("../../../src/account-erasure/identity.ts", () => ({
  validateAccountErasureLedgerKeyring: mockValidateAccountErasureLedgerKeyring,
}));
vi.mock("../../../src/account-erasure/remote-snapshot.ts", () => ({
  createEncryptedAccountErasureSnapshot: vi.fn(),
}));
vi.mock("../../../src/account-erasure/restore-ledger.ts", () => ({
  createAccountErasureRestoreLedgerFromEnv: mockCreateAccountErasureRestoreLedgerFromEnv,
  createLazyAccountErasureRestoreLedger: mockCreateAccountErasureRestoreLedgerFromEnv,
}));
vi.mock("../../../src/account-erasure/restore-reconciliation.ts", () => ({
  reconcileAccountErasureRestoreIntents: mockReconcileAccountErasureRestoreIntents,
}));
vi.mock("dofek/jobs/queues", () => ({
  createActivityDeleteAnalyticsQueue: vi.fn(() => mockQueue),
  createExportQueue: vi.fn(() => mockQueue),
  createFitFileImportBatchQueue: vi.fn(() => mockFitFileImportBatchQueue),
  createFitFileImportQueue: vi.fn(() => mockFitFileImportQueue),
  createImportQueue: vi.fn(() => mockQueue),
  getImportQueue: vi.fn(() => mockQueue),
  createPostSyncQueue: vi.fn(() => mockQueue),
  createScheduledSyncQueue: vi.fn(() => mockQueue),
  createSyncQueue: vi.fn(() => mockQueue),
  getSyncQueue: vi.fn(() => mockQueue),
  createZipEntryExtractQueue: vi.fn(() => mockZipEntryExtractQueue),
}));
vi.mock("../repositories/clickhouse-activity-sensor-store.ts", () => ({
  ClickHouseActivitySensorStore: vi.fn(),
}));
vi.mock("../repositories/limited-activity-sensor-store.ts", () => ({
  LimitedActivitySensorStore: vi.fn(),
}));
vi.mock("./lib/sentry.ts", () => ({
  initSentry: mockInitSentry,
  sentryErrorHandler: vi.fn(
    () => (_error: unknown, _req: unknown, _res: unknown, next: (error?: unknown) => void) =>
      next(),
  ),
}));
vi.mock("@sentry/node", () => ({ captureException: mockSentryCaptureException }));
vi.mock("./logger.ts", () => ({
  logger: { info: mockLoggerInfo, warn: vi.fn(), error: vi.fn() },
}));
vi.mock("./mcp/route.ts", () => ({ createMcpRouter: vi.fn(() => express.Router()) }));
vi.mock("../router.ts", () => ({ appRouter: {} }));
vi.mock("../auth/admin.ts", () => ({
  isAdmin: vi.fn(() => (_req: unknown, _res: unknown, next: () => void) => next()),
}));
vi.mock("./auth/cookies.ts", () => ({
  getSessionCredentialFromRequest: vi.fn(() => ({ sessionId: undefined, source: "none" })),
  getSessionIdFromRequest: vi.fn(),
}));
vi.mock("./auth/session.ts", () => ({
  validateSession: vi.fn(() => (_req: unknown, _res: unknown, next: () => void) => next()),
  lookupSession: vi.fn(),
  sessionRejectionReasons: ["missing", "expired", "unrecognized_or_revoked"],
}));
vi.mock("./billing/access-window-repository.ts", () => ({ getAccessWindowForUser: vi.fn() }));
vi.mock("./lib/metrics.ts", () => ({
  httpRequestDuration: { observe: mockHttpRequestDurationObserve },
  registry: { registerMetric: vi.fn(), contentType: "text/plain", metrics: vi.fn(async () => "") },
}));
vi.mock("./lib/readiness.ts", () => ({ checkReadiness: mockCheckReadiness }));
vi.mock("../routes/activity-export.ts", () => ({
  createActivityExportRouter: vi.fn(() => express.Router()),
}));
vi.mock("./routes/auth/index.ts", () => ({ createAuthRouter: vi.fn(() => express.Router()) }));
vi.mock("../routes/export.ts", () => ({ createExportRouter: vi.fn(() => express.Router()) }));
vi.mock("./routes/external-write-api.ts", () => ({
  createExternalWriteApiRouter: mockCreateExternalWriteApiRouter,
}));
vi.mock("./routes/developer-clients.ts", () => ({
  createDeveloperClientsRouter: mockCreateDeveloperClientsRouter,
}));
vi.mock("./routes/ingest-zos-health.ts", () => ({
  createIngestZosHealthRouter: vi.fn(() => express.Router()),
}));
vi.mock("./routes/ingest-zos-imu.ts", () => ({
  createIngestZosImuRouter: vi.fn(() => express.Router()),
}));
vi.mock("./routes/companion-pairing.ts", () => ({
  createCompanionPairingRouter: vi.fn(() => express.Router()),
}));
vi.mock("./routes/companion-token.ts", () => ({
  createCompanionTokenHttpRouter: vi.fn(() => {
    const router = express.Router();
    router.get("/current", (_req, res) => {
      res.status(200).json({ state: "connected" });
    });
    return router;
  }),
}));
vi.mock("../routes/stripe-webhook.ts", () => ({
  createStripeWebhookRouter: vi.fn(() => express.Router()),
}));
vi.mock("./routes/app-store-webhook.ts", () => ({
  createAppStoreWebhookRouter: mockCreateAppStoreWebhookRouter,
}));
vi.mock("./routes/webhooks.ts", () => ({ createWebhookRouter: mockCreateWebhookRouter }));

import { getSessionCredentialFromRequest } from "./auth/cookies.ts";
import { lookupSession, validateSession } from "./auth/session.ts";
import { getAccessWindowForUser } from "./billing/access-window-repository.ts";
import { BillingProfileNotFoundError } from "./repositories/billing-repository.ts";
import { makeMockSensorStore } from "./routers/test-helpers.ts";

const { createApp, main, createGracefulShutdownHandler, createStartupShutdownGate } = await import(
  "./index.ts"
);

function request(
  app: express.Express,
  method: string,
  path: string,
  headers: http.OutgoingHttpHeaders = {},
): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const server = app.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      if (!addr || typeof addr === "string") {
        server.close();
        reject(new Error("unexpected address"));
        return;
      }
      const req = http.request(
        { hostname: "127.0.0.1", port: addr.port, path, method, headers },
        (res) => {
          let body = "";
          res.on("data", (chunk) => (body += chunk));
          res.on("end", () => {
            server.close();
            resolve({ status: res.statusCode ?? 0, body });
          });
        },
      );
      req.on("error", (err) => {
        server.close();
        reject(err);
      });
      req.end();
    });
  });
}

function requestClosingBeforeResponse(
  app: express.Express,
  procedureStarted: Promise<void>,
): Promise<void> {
  return new Promise((resolve, reject) => {
    const server = app.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      if (!addr || typeof addr === "string") {
        server.close();
        reject(new Error("unexpected address"));
        return;
      }
      const req = http.request(
        {
          hostname: "127.0.0.1",
          port: addr.port,
          path: "/api/trpc/synthetic?input=private-url-sentinel&token=private-token-sentinel",
          method: "GET",
        },
        () => reject(new Error("unexpected response")),
      );
      req.on("error", (error) => {
        if (error instanceof Error && "code" in error && error.code === "ECONNRESET") {
          return;
        }
        reject(error);
      });
      req.once("close", () => {
        server.close(() => resolve());
      });
      req.end();
      void procedureStarted.then(() => {
        req.destroy();
      });
    });
  });
}

describe("createApp", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockDbExecute.mockResolvedValue([{ ok: 1 }]);
    mockQueueWaitUntilReady.mockResolvedValue(undefined);
    mockQueueGetJobCounts.mockResolvedValue({ waiting: 0 });
    mockQueueClose.mockResolvedValue(undefined);
    mockCheckReadiness.mockResolvedValue({
      status: "ok",
      checks: {
        postgres: "ok",
        clickhouse: "ok",
        queues: "ok",
      },
    });
    mockLoggerInfo.mockReset();
    mockSentryCaptureException.mockReset();
  });

  it.each([
    { total: 100, accessWindowDuration: 10 },
    { total: 101, accessWindowDuration: 10 },
    { total: 149, accessWindowDuration: 10 },
    { total: 150, accessWindowDuration: 10 },
    { total: 108, accessWindowDuration: 5 },
    { total: 321, accessWindowDuration: 154 },
    { total: 500, accessWindowDuration: 0 },
    { total: 500, accessWindowDuration: 0, compression: true },
  ])("slow query $total ms ($compression)", async (sample) => {
    const { total, accessWindowDuration, compression = false } = sample;
    const { createDatabaseFromEnv } = await import("dofek/db");
    const { router, publicProcedure, protectedProcedure } = await import("./trpc.ts");
    let elapsed = 0;
    const dateSpy = vi.spyOn(Date, "now").mockImplementation(() => 1_000_000 + elapsed);
    let firstOutcome: unknown;
    let failOutcome: PromiseSettledResult<unknown> | undefined;
    let finishSpy: MockInstance<TrpcTiming["finish"]> | undefined;
    const closed = Promise.withResolvers<void>();
    try {
      vi.mocked(getSessionCredentialFromRequest).mockImplementationOnce(() => {
        elapsed = 3;
        return { sessionId: "session-id", source: "bearer" };
      });
      vi.mocked(lookupSession).mockImplementationOnce(async () => {
        elapsed += 20;
        return {
          kind: "valid",
          userId: "user-1",
          authenticatedAt: new Date("2026-07-28T00:00:00.000Z"),
        };
      });
      vi.mocked(getAccessWindowForUser).mockImplementationOnce(async () => {
        elapsed += accessWindowDuration;
        return undefined;
      });
      const testRouter = router({
        ok: publicProcedure.query(() => {
          elapsed += 30;
          return "ok";
        }),
        fail: protectedProcedure.query(() => {
          elapsed += 20;
          throw new Error("private-sentinel");
        }),
      });
      mockCreateExpressMiddleware.mockImplementationOnce(({ createContext }) =>
        express.Router().use(async (req, res) => {
          const context = await createContext({ req, res });
          const timing = context.trpcTiming;
          if (!timing) throw new Error("expected trpcTiming in context");
          finishSpy = vi.spyOn(timing, "finish");
          res.once("close", () => closed.resolve());
          const caller = testRouter.createCaller(context);
          firstOutcome = await caller.ok();
          [failOutcome] = await Promise.allSettled([caller.fail()]);
          if (compression) {
            res.setHeader("Content-Type", "text/plain");
            res.write("small synthetic response ".repeat(100));
          }
          elapsed = total;
          res.end();
        }),
      );
      const app = createApp(createDatabaseFromEnv(), makeMockSensorStore());
      const response = await request(
        app,
        "GET",
        "/api/trpc/synthetic",
        compression ? { "accept-encoding": "gzip" } : {},
      );
      await closed.promise;

      expect(response.status).toBe(200);
      expect(finishSpy).toHaveBeenCalledTimes(1);
      expect(firstOutcome).toBe("ok");
      expect(failOutcome?.status).toBe("rejected");
      if (total <= 100) {
        expect(slowRequestLogs()).toEqual([]);
      } else {
        expect(slowRequestLogs()).toEqual([
          [
            "trpc.slow_request",
            {
              totalMs: total,
              contextMs: 23 + accessWindowDuration,
              sessionMs: 20,
              accessWindowMs: accessWindowDuration,
              tailMs: total - (73 + accessWindowDuration),
              beforeWriteHeadMs: compression ? 0 : total - (73 + accessWindowDuration),
              writeHeadToFinishMs: compression ? total - (73 + accessWindowDuration) : 0,
              writeHeadToApplicationEndMs: compression ? total - (73 + accessWindowDuration) : 0,
              applicationEndToRawEndMs: 0,
              rawEndToFinishMs: 0,
              compression,
              eventLoopActiveMs: expect.any(Number),
              omittedCount: 0,
              procedures: JSON.stringify([
                {
                  procedure: "ok",
                  offsetMs: 23 + accessWindowDuration,
                  durationMs: 30,
                  outcome: "ok",
                },
                {
                  procedure: "fail",
                  offsetMs: 53 + accessWindowDuration,
                  durationMs: 20,
                  outcome: "error",
                },
              ]),
            },
          ],
        ]);
      }
      expect(JSON.stringify(slowRequestLogs())).not.toContain("private-sentinel");
    } finally {
      dateSpy.mockRestore();
    }
  });

  it("records one early-close summary at socket close with pending and completed procedures", async () => {
    const { createDatabaseFromEnv } = await import("dofek/db");
    const { router, publicProcedure } = await import("./trpc.ts");
    let elapsed = 0;
    const dateSpy = vi.spyOn(Date, "now").mockImplementation(() => 1_000_000 + elapsed);
    const gate = Promise.withResolvers<void>();
    const started = Promise.withResolvers<void>();
    const closed = Promise.withResolvers<void>();
    const result = Promise.withResolvers<string>();
    try {
      const testRouter = router({
        done: publicProcedure.query(() => {
          elapsed = 60;
          return "done";
        }),
        deferred: publicProcedure.query(async () => {
          elapsed = 200;
          started.resolve();
          await gate.promise;
          return "private-deferred-result";
        }),
      });
      mockCreateExpressMiddleware.mockImplementationOnce(({ createContext }) =>
        express.Router().use(async (req, res) => {
          const context = await createContext({ req, res });
          const caller = testRouter.createCaller(context);
          await caller.done();
          res.once("close", () => closed.resolve());
          void caller.deferred().then(result.resolve, result.reject);
        }),
      );
      const app = createApp(createDatabaseFromEnv(), makeMockSensorStore());

      await requestClosingBeforeResponse(app, started.promise);
      await closed.promise;

      expect(slowRequestLogs()).toEqual([
        [
          "trpc.slow_request",
          {
            totalMs: 200,
            contextMs: 0,
            sessionMs: 0,
            closedBeforeFinish: true,
            omittedCount: 0,
            procedures: JSON.stringify([
              { procedure: "done", offsetMs: 0, durationMs: 60, outcome: "ok" },
            ]),
            pendingProcedures: JSON.stringify([{ procedure: "deferred", offsetMs: 60 }]),
          },
        ],
      ]);
      expect(slowRequestLogs()[0]?.[1]).not.toHaveProperty("accessWindowMs");

      gate.resolve();
      await expect(result.promise).resolves.toBe("private-deferred-result");
      expect(slowRequestLogs()).toHaveLength(1);
      const serialized = JSON.stringify(mockLoggerInfo.mock.calls);
      for (const sentinel of [
        "private-url-sentinel",
        "private-token-sentinel",
        "private-deferred-result",
      ]) {
        expect(serialized).not.toContain(sentinel);
      }
    } finally {
      gate.resolve();
      dateSpy.mockRestore();
    }
  });

  it.each([
    { name: "fast query", totalMs: 90, isQuery: true },
    { name: "slow mutation-only", totalMs: 200, isQuery: false },
  ])("suppresses early-close logging for a $name", async ({ totalMs, isQuery }) => {
    const { createDatabaseFromEnv } = await import("dofek/db");
    const { router, publicProcedure } = await import("./trpc.ts");
    let elapsed = 0;
    const dateSpy = vi.spyOn(Date, "now").mockImplementation(() => 1_000_000 + elapsed);
    const started = Promise.withResolvers<void>();
    const closed = Promise.withResolvers<void>();
    const result = Promise.withResolvers<string>();
    try {
      const resolver = async () => {
        elapsed = totalMs;
        started.resolve();
        return "ok";
      };
      const testRouter = isQuery
        ? router({ deferred: publicProcedure.query(resolver) })
        : router({ deferred: publicProcedure.mutation(resolver) });
      mockCreateExpressMiddleware.mockImplementationOnce(({ createContext }) =>
        express.Router().use(async (req, res) => {
          const context = await createContext({ req, res });
          res.once("close", () => closed.resolve());
          void testRouter.createCaller(context).deferred().then(result.resolve, result.reject);
        }),
      );
      const app = createApp(createDatabaseFromEnv(), makeMockSensorStore());

      await requestClosingBeforeResponse(app, started.promise);
      await closed.promise;
      await expect(result.promise).resolves.toBe("ok");

      expect(slowRequestLogs()).toEqual([]);
    } finally {
      dateSpy.mockRestore();
    }
  });

  it("does not throw or log when a response closes before tRPC context creation", async () => {
    const { createDatabaseFromEnv } = await import("dofek/db");
    const started = Promise.withResolvers<void>();
    const gate = Promise.withResolvers<void>();
    let closeError: unknown;
    let sawTiming: unknown = "unset";
    try {
      mockCreateExpressMiddleware.mockImplementationOnce(() =>
        express.Router().use(async (_req, res) => {
          // Deliberately skip createContext so res.locals.trpcTiming stays unset.
          sawTiming = res.locals.trpcTiming;
          try {
            res.emit("close");
          } catch (error) {
            closeError = error;
          }
          started.resolve();
          await gate.promise;
        }),
      );
      const app = createApp(createDatabaseFromEnv(), makeMockSensorStore());

      await requestClosingBeforeResponse(app, started.promise);

      expect(sawTiming).toBeUndefined();
      expect(closeError).toBeUndefined();
      expect(slowRequestLogs()).toEqual([]);
    } finally {
      gate.resolve();
    }
  });

  it("returns 404 for non-existent routes", async () => {
    const { createDatabaseFromEnv } = await import("dofek/db");
    const fakeDb = createDatabaseFromEnv();
    const app = createApp(fakeDb, makeMockSensorStore());
    const res = await request(app, "GET", "/api/nonexistent");
    expect(res.status).toBe(404);
  });

  it("finishes successful password login timing from the response finish event", async () => {
    const { createDatabaseFromEnv } = await import("dofek/db");
    const { createAuthRouter } = await import("./routes/auth/index.ts");
    const finishPasswordLogin = vi.fn();
    let elapsed = 1_000;
    vi.mocked(createAuthRouter).mockImplementationOnce(() => {
      const router = express.Router();
      router.get("/__test_password_login", (_req, res) => {
        res.locals.finishPasswordLogin = finishPasswordLogin;
        elapsed = 1_400;
        res.sendStatus(204);
      });
      return router;
    });
    const performanceSpy = vi.spyOn(performance, "now").mockImplementation(() => elapsed);
    const dateSpy = vi.spyOn(Date, "now").mockReturnValue(100);
    try {
      const app = createApp(createDatabaseFromEnv(), makeMockSensorStore());
      await request(app, "GET", "/__test_password_login");
      expect(finishPasswordLogin).toHaveBeenCalledExactlyOnceWith(1_000, 1_400);
    } finally {
      dateSpy.mockRestore();
      performanceSpy.mockRestore();
    }
  });

  it("serves the shared issuer discovery document at the root", async () => {
    const { createDatabaseFromEnv } = await import("dofek/db");
    const app = createApp(createDatabaseFromEnv(), makeMockSensorStore());
    const res = await request(app, "GET", "/.well-known/oauth-authorization-server", {
      host: "app.example.test",
      "x-forwarded-proto": "https",
    });
    expect(res.status).toBe(200);
    expect(JSON.parse(res.body)).toMatchObject({
      authorization_endpoint: "https://app.example.test/authorize",
      token_endpoint: "https://app.example.test/token",
    });
  });

  it("passes the configured MCP auth rate limit to the resource router", async () => {
    const { createDatabaseFromEnv } = await import("dofek/db");
    const { createMcpRouter } = await import("./mcp/route.ts");
    const fakeDb = createDatabaseFromEnv();
    const sensorStore = makeMockSensorStore();
    const mcpAuthRateLimit = { limit: 17 };

    createApp(fakeDb, sensorStore, { mcpAuthRateLimit });

    expect(createMcpRouter).toHaveBeenCalledWith(
      expect.objectContaining({
        db: fakeDb,
        rateLimit: mcpAuthRateLimit,
      }),
    );
  });

  it("reports healthy at /healthz when not shutting down", async () => {
    const { createDatabaseFromEnv } = await import("dofek/db");
    const fakeDb = createDatabaseFromEnv();
    const app = createApp(fakeDb, makeMockSensorStore());

    const res = await request(app, "GET", "/healthz");

    expect(res.status).toBe(200);
    expect(JSON.parse(res.body)).toEqual({ status: "ok" });
  });

  it("fails /healthz once a graceful shutdown has started", async () => {
    const { createDatabaseFromEnv } = await import("dofek/db");
    const fakeDb = createDatabaseFromEnv();
    const app = createApp(fakeDb, makeMockSensorStore(), {
      isShuttingDown: () => true,
    });

    const res = await request(app, "GET", "/healthz");

    expect(res.status).toBe(503);
    expect(JSON.parse(res.body)).toEqual({ status: "shutting_down" });
  });

  it("rejects a whitespace-only OpenAI Apps challenge token", async () => {
    const { createDatabaseFromEnv } = await import("dofek/db");
    vi.stubEnv("OPENAI_APPS_CHALLENGE_TOKEN", "   ");

    try {
      expect(() => createApp(createDatabaseFromEnv(), makeMockSensorStore())).toThrow(
        "OPENAI_APPS_CHALLENGE_TOKEN environment variable is required",
      );
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("rejects a whitespace-only explicit OpenAI Apps challenge token", async () => {
    const { createDatabaseFromEnv } = await import("dofek/db");

    expect(() =>
      createApp(createDatabaseFromEnv(), makeMockSensorStore(), {
        openAiAppsChallengeToken: "   ",
      }),
    ).toThrow("OPENAI_APPS_CHALLENGE_TOKEN environment variable is required");
  });

  it("rejects a missing OpenAI Apps challenge token", async () => {
    const { createDatabaseFromEnv } = await import("dofek/db");
    vi.stubEnv("OPENAI_APPS_CHALLENGE_TOKEN", undefined);

    try {
      expect(() => createApp(createDatabaseFromEnv(), makeMockSensorStore())).toThrow(
        "OPENAI_APPS_CHALLENGE_TOKEN environment variable is required",
      );
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("redacts sensitive query parameters in request logs", async () => {
    const { createDatabaseFromEnv } = await import("dofek/db");
    const app = createApp(createDatabaseFromEnv(), makeMockSensorStore());

    const res = await request(app, "GET", "/api/nonexistent?session=secret-session&foo=visible");
    const codeRes = await request(app, "GET", "/api/nonexistent?code=secret-code&foo=visible");
    const tokenRes = await request(
      app,
      "POST",
      "/api/webhooks/garmin?token=private-receiver-token",
    );

    expect(res.status).toBe(404);
    expect(codeRes.status).toBe(404);
    expect(tokenRes.status).toBe(503);
    expect(mockLoggerInfo).toHaveBeenCalledWith(
      expect.stringMatching(/\/api\/nonexistent\?session=%5B[A-Z]+%5D&foo=visible/),
    );
    expect(mockLoggerInfo).toHaveBeenCalledWith(
      expect.stringMatching(/\/api\/nonexistent\?code=%5B[A-Z]+%5D&foo=visible/),
    );
    expect(mockLoggerInfo.mock.calls[0]?.[0]).not.toContain("code=");
    expect(mockLoggerInfo.mock.calls[1]?.[0]).not.toContain("session=");
    expect(mockLoggerInfo).not.toHaveBeenCalledWith(expect.stringContaining("secret-session"));
    expect(mockLoggerInfo).not.toHaveBeenCalledWith(expect.stringContaining("secret-code"));
    expect(mockLoggerInfo).toHaveBeenCalledWith(
      expect.stringMatching(/garmin\?token=%5B[A-Z]+%5D/),
    );
    expect(mockLoggerInfo).not.toHaveBeenCalledWith(
      expect.stringContaining("private-receiver-token"),
    );
  });

  it("logs and measures targeted OIDC paths with a fixed route and no query data", async () => {
    const { createDatabaseFromEnv } = await import("dofek/db");
    const app = createApp(createDatabaseFromEnv(), makeMockSensorStore());

    await request(
      app,
      "GET",
      "/authorize/synthetic-uid?code=synthetic-secret&state=synthetic-state",
    );

    expect(mockLoggerInfo).toHaveBeenCalledWith(
      expect.stringMatching(/\[web\] GET \/authorize\/:uid \d+ \d+ms/),
    );
    expect(mockHttpRequestDurationObserve).toHaveBeenCalledWith(
      expect.objectContaining({ method: "GET", route: "/authorize/:uid" }),
      expect.any(Number),
    );
    const serializedLogs = JSON.stringify(mockLoggerInfo.mock.calls);
    const serializedMetrics = JSON.stringify(mockHttpRequestDurationObserve.mock.calls);
    for (const serialized of [serializedLogs, serializedMetrics]) {
      expect(serialized).not.toContain("synthetic-uid");
      expect(serialized).not.toContain("synthetic-secret");
      expect(serialized).not.toContain("synthetic-state");
    }
  });

  it.each([
    [
      "GET",
      "/authorize/synthetic-uid/synthetic-extra?code=synthetic-secret&state=synthetic-state",
      "/authorize/:uid",
    ],
    ["GET", "/authorize//?code=synthetic-secret&state=synthetic-state", "/authorize/:uid"],
    ["POST", "/token/synthetic-extra?code=synthetic-secret&state=synthetic-state", "/token"],
    ["POST", "/token//?code=synthetic-secret", "/token"],
    [
      "GET",
      "/interaction/synthetic-uid?code=synthetic-secret&state=synthetic-state",
      "/interaction/:uid",
    ],
    [
      "POST",
      "/interaction/synthetic-uid?code=synthetic-secret&state=synthetic-state",
      "/interaction/:uid",
    ],
    [
      "GET",
      "/Interaction/synthetic-uid?code=synthetic-secret&state=synthetic-state",
      "/interaction/:uid",
    ],
    [
      "GET",
      "/interaction/synthetic-uid/synthetic-extra?code=synthetic-secret&state=synthetic-state",
      "/interaction/:uid",
    ],
    ["GET", "/interaction?code=synthetic-secret&state=synthetic-state", "/interaction/:uid"],
    ["GET", "/interaction/?code=synthetic-secret&state=synthetic-state", "/interaction/:uid"],
    ["GET", "/interaction//?code=synthetic-secret&state=synthetic-state", "/interaction/:uid"],
    [
      "POST",
      "/interaction//synthetic-uid?code=synthetic-secret&state=synthetic-state",
      "/interaction/:uid",
    ],
  ] as const)(
    "logs and measures OIDC web paths outside issuer timing %s with a fixed route",
    async (method, path, route) => {
      const { createDatabaseFromEnv } = await import("dofek/db");
      const app = createApp(createDatabaseFromEnv(), makeMockSensorStore());

      const response = await request(app, method, path);

      expect
        .soft(mockLoggerInfo)
        .toHaveBeenCalledWith(
          expect.stringContaining(`[web] ${method} ${route} ${response.status} `),
        );
      expect.soft(mockLoggerInfo).toHaveBeenCalledWith(expect.stringMatching(/ \d+ms$/));
      expect
        .soft(mockHttpRequestDurationObserve)
        .toHaveBeenCalledWith({ method, route, status_code: response.status }, expect.any(Number));
      expect(mockLoggerInfo).not.toHaveBeenCalledWith("mcp.oidc.timing", expect.anything());
      const serializedLogs = JSON.stringify(mockLoggerInfo.mock.calls);
      const serializedMetrics = JSON.stringify(mockHttpRequestDurationObserve.mock.calls);
      for (const serialized of [serializedLogs, serializedMetrics]) {
        expect(serialized).not.toContain("synthetic-uid");
        expect(serialized).not.toContain("synthetic-extra");
        expect(serialized).not.toContain("synthetic-secret");
        expect(serialized).not.toContain("synthetic-state");
      }
    },
  );

  it.each(["/interactions/synthetic-path", "/api/interaction/synthetic-uid"])(
    "retains standard request logging for unmatched interaction-like paths",
    async (path) => {
      const { createDatabaseFromEnv } = await import("dofek/db");
      const app = createApp(createDatabaseFromEnv(), makeMockSensorStore());
      const response = await request(app, "POST", `${path}?foo=visible`);
      expect(mockLoggerInfo).toHaveBeenCalledWith(
        expect.stringContaining(`[web] POST ${path}?foo=visible ${response.status} `),
      );
      expect(mockHttpRequestDurationObserve).toHaveBeenCalledWith(
        { method: "POST", route: path, status_code: response.status },
        expect.any(Number),
      );
    },
  );

  it("reports malformed request URLs and continues logging", async () => {
    const { createDatabaseFromEnv } = await import("dofek/db");
    const app = createApp(createDatabaseFromEnv(), makeMockSensorStore());

    vi.stubGlobal(
      "URL",
      vi.fn(() => {
        throw new TypeError("malformed request URL");
      }),
    );
    try {
      const res = await request(app, "GET", "/api/nonexistent");

      expect(res.status).toBe(404);
      expect(mockSentryCaptureException).toHaveBeenCalledWith(expect.any(TypeError), {
        tags: { context: "request-url-logging" },
      });
      expect(mockLoggerInfo).toHaveBeenCalledWith(expect.stringContaining("/api/nonexistent"));
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("does not serve the SPA shell for missing JavaScript assets", async () => {
    const { createDatabaseFromEnv } = await import("dofek/db");
    const fakeDb = createDatabaseFromEnv();
    const app = createApp(fakeDb, makeMockSensorStore());

    const res = await request(app, "GET", "/assets/strength.lazy-missing.js");

    expect(res.status).toBe(404);
    expect(res.body).not.toContain("<!doctype html>");
  });

  it("serves the SPA shell for client-side routes", async () => {
    const { createDatabaseFromEnv } = await import("dofek/db");
    const fakeDb = createDatabaseFromEnv();
    const app = createApp(fakeDb, makeMockSensorStore());

    const res = await request(app, "GET", "/strength");

    expect(res.status).toBe(200);
    expect(res.body).toContain("<!doctype html>");
  });

  it.each(["/robots.txt", "/llms.txt", "/missing/image.png"])(
    "returns 404 instead of the SPA shell for missing file-like path %s",
    async (path) => {
      const { createDatabaseFromEnv } = await import("dofek/db");
      const fakeDb = createDatabaseFromEnv();
      const app = createApp(fakeDb, makeMockSensorStore());

      const res = await request(app, "GET", path);

      expect(res.status).toBe(404);
      expect(res.body).not.toContain("<!doctype html>");
    },
  );

  it("registers the ingest route using createIngestZosHealthRouter", async () => {
    const { createIngestZosHealthRouter } = await import("./routes/ingest-zos-health.ts");
    const { createDatabaseFromEnv } = await import("dofek/db");
    const fakeDb = createDatabaseFromEnv();
    createApp(fakeDb, makeMockSensorStore());
    expect(createIngestZosHealthRouter).toHaveBeenCalled();
  });

  it("registers FIT import flow queues in Bull Board", async () => {
    const { BullMQAdapter } = await import("@bull-board/api/bullMQAdapter");
    const { createDatabaseFromEnv } = await import("dofek/db");
    vi.mocked(BullMQAdapter).mockClear();

    createApp(createDatabaseFromEnv(), makeMockSensorStore());

    expect(BullMQAdapter).toHaveBeenCalledWith(mockFitFileImportQueue);
    expect(BullMQAdapter).toHaveBeenCalledWith(mockFitFileImportBatchQueue);
    expect(BullMQAdapter).toHaveBeenCalledWith(mockZipEntryExtractQueue);
  });

  it("passes db to createIngestZosHealthRouter", async () => {
    const { createIngestZosHealthRouter } = await import("./routes/ingest-zos-health.ts");
    const { createDatabaseFromEnv } = await import("dofek/db");
    const fakeDb = createDatabaseFromEnv();
    createApp(fakeDb, makeMockSensorStore());
    expect(createIngestZosHealthRouter).toHaveBeenCalledWith({ db: fakeDb });
  });

  it("passes db to createIngestZosImuRouter", async () => {
    const { createIngestZosImuRouter } = await import("./routes/ingest-zos-imu.ts");
    const { createDatabaseFromEnv } = await import("dofek/db");
    const fakeDb = createDatabaseFromEnv();

    createApp(fakeDb, makeMockSensorStore());

    expect(createIngestZosImuRouter).toHaveBeenCalledWith({ db: fakeDb });
  });

  it("mounts the App Store webhook at its public path with its database dependency", async () => {
    const { createAppStoreWebhookRouter } = await import("./routes/app-store-webhook.ts");
    const { createDatabaseFromEnv } = await import("dofek/db");
    const fakeDb = createDatabaseFromEnv();

    const app = createApp(fakeDb, makeMockSensorStore());

    expect(createAppStoreWebhookRouter).toHaveBeenCalledWith({ db: fakeDb });
    expect((await request(app, "POST", "/api/webhooks/app-store")).status).toBe(204);
  });

  it("passes the Intervals.icu webhook secret into the shared webhook router", async () => {
    const { createDatabaseFromEnv } = await import("dofek/db");
    const { createWebhookRouter } = await import("./routes/webhooks.ts");
    const fakeDb = createDatabaseFromEnv();
    const fakeSecret = "intervals-icu-webhook-test-secret";
    vi.mocked(createWebhookRouter).mockClear();
    vi.stubEnv("INTERVALS_ICU_WEBHOOK_SECRET", fakeSecret);

    try {
      createApp(fakeDb, makeMockSensorStore());
      expect(createWebhookRouter).toHaveBeenCalledWith({
        db: fakeDb,
        syncQueue: mockQueue,
        intervalsIcuWebhookSecret: fakeSecret,
      });
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("passes db to companion route modules", async () => {
    const { createCompanionPairingRouter } = await import("./routes/companion-pairing.ts");
    const { createCompanionTokenHttpRouter } = await import("./routes/companion-token.ts");
    const { createDatabaseFromEnv } = await import("dofek/db");
    const fakeDb = createDatabaseFromEnv();

    createApp(fakeDb, makeMockSensorStore());

    expect(createCompanionPairingRouter).toHaveBeenCalledWith({ db: fakeDb });
    expect(createCompanionTokenHttpRouter).toHaveBeenCalledWith({ db: fakeDb });
  });

  it("mounts the developer-client router with its required repository", async () => {
    const { createDatabaseFromEnv } = await import("dofek/db");
    const { DeveloperClientRepository } = await import(
      "./repositories/developer-client-repository.ts"
    );
    const fakeDb = createDatabaseFromEnv();
    const app = createApp(fakeDb, makeMockSensorStore());

    expect(mockCreateDeveloperClientsRouter).toHaveBeenCalledWith({
      db: fakeDb,
      repository: expect.any(DeveloperClientRepository),
    });
    expect(
      (await request(app, "GET", "/api/developer/clients/__test_developer_mount")).status,
    ).toBe(204);
  });

  it("does not apply the password-login rate limit to companion status checks", async () => {
    const { createDatabaseFromEnv } = await import("dofek/db");
    const app = createApp(createDatabaseFromEnv(), makeMockSensorStore());

    const responses = await Promise.all(
      Array.from({ length: 31 }, () => request(app, "GET", "/api/companion-token/current")),
    );

    expect(responses.every((response) => response.status === 200)).toBe(true);
  });

  it("reports the original cause of unexpected tRPC failures", async () => {
    const { createDatabaseFromEnv } = await import("dofek/db");
    createApp(createDatabaseFromEnv(), makeMockSensorStore());
    const middlewareOptions = mockCreateExpressMiddleware.mock.calls.at(-1)?.[0];
    const databaseError = new Error(
      "Failed query: SELECT user_id FROM fitness.session WHERE id = $1",
    );

    middlewareOptions?.onError?.({
      error: new TRPCError({ code: "INTERNAL_SERVER_ERROR", cause: databaseError }),
      path: "training.get",
    });

    expect(mockSentryCaptureException).toHaveBeenCalledWith(databaseError, {
      tags: { trpcPath: "training.get" },
    });
  });

  it("sets missing credential HealthKit rejection context without session validation", async () => {
    const { createDatabaseFromEnv } = await import("dofek/db");
    const fakeDb = createDatabaseFromEnv();
    createApp(fakeDb, makeMockSensorStore());
    const middlewareOptions = mockCreateExpressMiddleware.mock.calls.at(-1)?.[0];
    vi.mocked(getSessionCredentialFromRequest).mockReturnValueOnce({
      sessionId: undefined,
      source: "none",
    });

    const context = await middlewareOptions?.createContext({
      req: { headers: {} },
      res: { locals: {} },
    });

    expect(context).toMatchObject({
      userId: null,
      healthKitAuthRejectionReason: "missing",
      healthKitAuthSessionSource: "none",
    });
    expect(lookupSession).not.toHaveBeenCalled();
  });

  it("creates a fresh sensor-window request map for each signed-in request", async () => {
    const { createDatabaseFromEnv } = await import("dofek/db");
    vi.mocked(getSessionCredentialFromRequest).mockReturnValue({
      sessionId: "session-id",
      source: "bearer",
    });
    vi.mocked(lookupSession).mockResolvedValue({
      kind: "valid",
      userId: "user-1",
      authenticatedAt: new Date("2026-07-28T00:00:00.000Z"),
    });
    vi.mocked(getAccessWindowForUser).mockResolvedValue(undefined);
    createApp(createDatabaseFromEnv(), makeMockSensorStore());
    const middlewareOptions = mockCreateExpressMiddleware.mock.calls.at(-1)?.[0];

    const first = await middlewareOptions?.createContext({
      req: { headers: {} },
      res: { locals: {} },
    });
    const second = await middlewareOptions?.createContext({
      req: { headers: {} },
      res: { locals: {} },
    });

    expect(first?.sensorWindowRequests).toBeInstanceOf(Map);
    expect(second?.sensorWindowRequests).toBeInstanceOf(Map);
    expect(first?.sensorWindowRequests).not.toBe(second?.sensorWindowRequests);
    expect(first?.correlationLoads).toBeInstanceOf(Map);
    expect(second?.correlationLoads).toBeInstanceOf(Map);
    expect(first?.correlationLoads).not.toBe(second?.correlationLoads);

    vi.mocked(getSessionCredentialFromRequest).mockReturnValueOnce({
      sessionId: undefined,
      source: "none",
    });
    const anonymous = await middlewareOptions?.createContext({
      req: { headers: {} },
      res: { locals: {} },
    });

    expect(anonymous?.sensorWindowRequests).toBeUndefined();
    expect(anonymous?.correlationLoads).toBeUndefined();
  });

  it("returns ready when Postgres, ClickHouse, and queues are reachable", async () => {
    const { createDatabaseFromEnv } = await import("dofek/db");
    const fakeDb = createDatabaseFromEnv();
    const sensorStore = makeMockSensorStore([{ ok: 1 }]);
    const app = createApp(fakeDb, sensorStore);

    const res = await request(app, "GET", "/readyz");

    expect(res.status).toBe(200);
    expect(JSON.parse(res.body)).toEqual({
      status: "ok",
      checks: {
        postgres: "ok",
        clickhouse: "ok",
        queues: "ok",
      },
    });
    expect(mockCheckReadiness).toHaveBeenCalledWith({
      db: fakeDb,
      sensorStore,
    });
  });

  it("returns unavailable when a readiness dependency fails", async () => {
    mockCheckReadiness.mockResolvedValueOnce({
      status: "error",
      checks: {
        postgres: "error",
        clickhouse: "ok",
        queues: "ok",
      },
    });
    const { createDatabaseFromEnv } = await import("dofek/db");
    const fakeDb = createDatabaseFromEnv();
    const app = createApp(fakeDb, makeMockSensorStore([{ ok: 1 }]));

    expect((await request(app, "GET", "/healthz")).status).toBe(200);
    const res = await request(app, "GET", "/readyz");

    expect(res.status).toBe(503);
    expect(JSON.parse(res.body)).toEqual({
      status: "error",
      checks: {
        postgres: "error",
        clickhouse: "ok",
        queues: "ok",
      },
    });
  });

  it("collapses logo requests to the fixed route in logs and metrics for every method", async () => {
    const { createDatabaseFromEnv } = await import("dofek/db");
    const app = createApp(createDatabaseFromEnv(), makeMockSensorStore());

    await request(app, "HEAD", "/logos/synthetic-logo.svg?v=synthetic-secret");

    expect(mockLoggerInfo).toHaveBeenCalledWith(
      expect.stringMatching(/^\[web\] HEAD \/logos\/\* \d+ \d+ms$/),
    );
    expect(mockHttpRequestDurationObserve).toHaveBeenCalledWith(
      { method: "HEAD", route: "/logos/*", status_code: expect.any(Number) },
      expect.any(Number),
    );
  });

  it.each([
    { method: "GET", path: "/synthetic-static-file.svg", added: 0 },
    { method: "HEAD", path: "/logos/synthetic-logo.svg", added: 0 },
    { method: "GET", path: "/logos/synthetic-logo.svg", added: 1 },
  ])("limits logo pipe observers to logo GETs %#", async ({ method, path, added }) => {
    const { createDatabaseFromEnv } = await import("dofek/db");
    const pipeListenerDeltas: number[] = [];
    const staticSpy = vi
      .spyOn(express, "static")
      .mockImplementation((_root, options) => (_req: express.Request, res: express.Response) => {
        const before = res.listenerCount("pipe");
        options?.setHeaders?.(res, _req.url, statSync(import.meta.filename));
        pipeListenerDeltas.push(res.listenerCount("pipe") - before);
        res.status(200).end();
      });
    try {
      const app = createApp(createDatabaseFromEnv(), makeMockSensorStore());
      const res = await request(app, method, path);
      expect(res.status).toBe(200);
    } finally {
      staticSpy.mockRestore();
    }
    expect(pipeListenerDeltas).toEqual([added]);
  });

  it("cleans up logo timing and logs only the fixed route for a missing static file", async () => {
    const { createDatabaseFromEnv } = await import("dofek/db");
    const staticSpy = vi
      .spyOn(express, "static")
      .mockImplementation(() => (_req, _res, next) => next());
    const app = createApp(createDatabaseFromEnv(), makeMockSensorStore());
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    try {
      const res = await request(app, "GET", "/logos/missing.svg");
      expect(res.status).toBe(404);
      expect(vi.getTimerCount()).toBe(0);
      expect(mockLoggerInfo.mock.calls).toEqual([
        [expect.stringMatching(/^\[web\] GET \/logos\/\* 404 \d+ms$/)],
      ]);
    } finally {
      staticSpy.mockRestore();
      vi.useRealTimers();
    }
  });

  it.each([
    { label: "before headers", afterHeaders: false },
    { label: "during transfer after headers", afterHeaders: true },
  ])("cleans up logo timing when the client disconnects $label", async ({ afterHeaders }) => {
    const { createDatabaseFromEnv } = await import("dofek/db");
    const responseClosed = Promise.withResolvers<void>();
    const staticSpy = vi
      .spyOn(express, "static")
      .mockImplementation((_root, options) => (_req: express.Request, res: express.Response) => {
        res.once("close", responseClosed.resolve);
        if (afterHeaders) {
          options?.setHeaders?.(res, _req.url, statSync(import.meta.filename));
          const file = new PassThrough();
          file.pipe(res);
          file.write("first");
        }
        res.destroy();
      });
    const app = createApp(createDatabaseFromEnv(), makeMockSensorStore());
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    try {
      await expect(request(app, "GET", "/logos/disconnect.svg")).rejects.toMatchObject({
        code: "ECONNRESET",
      });
      await responseClosed.promise;
      expect(vi.getTimerCount()).toBe(0);
      expect(mockLoggerInfo.mock.calls).toEqual([]);
    } finally {
      staticSpy.mockRestore();
      vi.useRealTimers();
    }
  });

  it.each([
    {
      label: "plain 100ms",
      path: "/logos/synthetic-logo.svg?v=synthetic-secret",
      total: 100,
      firstChunk: null,
    },
    {
      label: "plain 101ms",
      path: "/logos/synthetic-logo.svg?v=synthetic-secret",
      total: 101,
      firstChunk: null,
    },
    {
      label: "encoded separator",
      path: `/logos${encodeURIComponent("/")}synthetic-logo.svg?v=synthetic-secret`,
      total: 101,
      firstChunk: null,
    },
    {
      label: "encoded prefix",
      path: "/%6C%6F%67%6F%73/synthetic-logo.svg?v=synthetic-secret",
      total: 101,
      firstChunk: null,
    },
    {
      label: "parent segment",
      path: "/synthetic/../logos/synthetic-logo.svg?v=synthetic-secret",
      total: 101,
      firstChunk: null,
    },
    {
      label: "encoded parent segment",
      path: "/synthetic/%2e%2e/logos/synthetic-logo.svg?v=synthetic-secret",
      total: 101,
      firstChunk: null,
    },
    {
      label: "early first chunk",
      path: "/logos/synthetic-logo.svg",
      total: 150,
      firstChunk: 80,
    },
    {
      label: "late first chunk",
      path: "/logos/synthetic-logo.svg",
      total: 150,
      firstChunk: 120,
    },
  ])("logs logo timings above 100ms for $label", async ({ path, total, firstChunk }) => {
    const { createDatabaseFromEnv } = await import("dofek/db");
    let elapsed = 0;
    const busy = firstChunk === 80;
    const active = busy ? 60 : 1;
    const performanceNowSpy = vi.spyOn(performance, "now").mockImplementation(() => elapsed);
    const eventLoopUtilizationMock = vi
      .spyOn(performance, "eventLoopUtilization")
      .mockImplementation((previous) =>
        previous
          ? { active, idle: 60 - active, utilization: active / 60 }
          : { active: 0, idle: 0, utilization: 0 },
      );
    const dateSpy = vi.spyOn(Date, "now").mockImplementation(() => 1_000_000 + elapsed);
    const staticSpy = vi
      .spyOn(express, "static")
      .mockImplementation((_root, options) => (_req: express.Request, res: express.Response) => {
        if (!busy) {
          elapsed = 25;
          vi.advanceTimersByTime(25);
          elapsed = 50;
          vi.advanceTimersByTime(25);
        }
        elapsed = 60;
        options?.setHeaders?.(res, _req.url, statSync(import.meta.filename));
        if (firstChunk === null) {
          elapsed = total;
          res.status(200).end();
          return;
        }
        const file = new PassThrough();
        file.pipe(res);
        elapsed = firstChunk;
        file.write("first-");
        elapsed = 130;
        file.end("last");
        elapsed = total;
      });
    try {
      const app = createApp(createDatabaseFromEnv(), makeMockSensorStore());
      vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
      const res = await request(app, "GET", path);
      expect(res.status).toBe(200);
      expect(res.body).toBe(firstChunk === null ? "" : "first-last");
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      staticSpy.mockRestore();
      dateSpy.mockRestore();
      performanceNowSpy.mockRestore();
      eventLoopUtilizationMock.mockRestore();
      vi.useRealTimers();
    }
    const logoLog = mockLoggerInfo.mock.calls.find(
      ([message]) => typeof message === "string" && message.startsWith("[web] GET /logos/*"),
    );
    expect(logoLog?.[0]).toMatch(/^\[web\] GET \/logos\/\* 200 \d+ms$/);
    if (total > 100) {
      expect(logoLog?.[1]).toEqual({
        logo_to_static_ms: 0,
        logo_lookup_ms: 60,
        logo_lookup_event_loop_active_ms: active,
        logo_lookup_max_tick_lateness_ms: busy ? 35 : 0,
        ...(firstChunk !== null ? { logo_first_chunk_ms: firstChunk - 60 } : {}),
        logo_transfer_ms: total - 60,
      });
    } else {
      expect(logoLog).toHaveLength(1);
    }
    expect(mockHttpRequestDurationObserve).toHaveBeenCalledWith(
      { method: "GET", route: "/logos/*", status_code: 200 },
      expect.any(Number),
    );
  });
});

describe("main", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockGetDefaultMetricStreamEventPublisher.mockReset();
    mockReconcileAccountErasureRestoreIntents.mockResolvedValue({
      recoveredRequestIds: [],
    });
  });

  it("rejects a blank OpenAI Apps challenge token before initializing dependencies", async () => {
    vi.stubEnv("OPENAI_APPS_CHALLENGE_TOKEN", "   ");
    const listen = vi.spyOn(express.application, "listen");

    try {
      await expect(main()).rejects.toThrow(
        "OPENAI_APPS_CHALLENGE_TOKEN environment variable is required",
      );
      expect(mockValidateAccountErasureLedgerKeyring).not.toHaveBeenCalled();
      expect(listen).not.toHaveBeenCalled();
    } finally {
      listen.mockRestore();
      vi.unstubAllEnvs();
    }
  });

  it("rejects a missing OpenAI Apps challenge token before initializing dependencies", async () => {
    vi.stubEnv("OPENAI_APPS_CHALLENGE_TOKEN", undefined);
    const listen = vi.spyOn(express.application, "listen");

    try {
      await expect(main()).rejects.toThrow(
        "OPENAI_APPS_CHALLENGE_TOKEN environment variable is required",
      );
      expect(mockValidateAccountErasureLedgerKeyring).not.toHaveBeenCalled();
      expect(listen).not.toHaveBeenCalled();
    } finally {
      listen.mockRestore();
      vi.unstubAllEnvs();
    }
  });

  it("does not initialize traffic dependencies when restore reconciliation fails", async () => {
    vi.stubEnv("DATABASE_URL", "postgres://health:health@db:5432/health");
    vi.stubEnv("CLICKHOUSE_URL", "http://default:health@clickhouse:8123");
    const restoreError = new Error("restore intent reconciliation failed");
    mockReconcileAccountErasureRestoreIntents.mockRejectedValueOnce(restoreError);
    const listen = vi.spyOn(express.application, "listen");

    try {
      await expect(main()).rejects.toThrow(restoreError);
      expect(mockInitSentry).toHaveBeenCalled();
      expect(mockGetDefaultMetricStreamEventPublisher).not.toHaveBeenCalled();
      expect(listen).not.toHaveBeenCalled();
    } finally {
      listen.mockRestore();
      vi.unstubAllEnvs();
    }
  });

  it("does not listen when the metric-stream producer cannot connect", async () => {
    vi.stubEnv("DATABASE_URL", "postgres://health:health@db:5432/health");
    vi.stubEnv("CLICKHOUSE_URL", "http://default:health@clickhouse:8123");
    const brokerError = new Error("connect ECONNREFUSED redpanda:9092");
    mockGetDefaultMetricStreamEventPublisher.mockRejectedValue(brokerError);
    const listen = vi.spyOn(express.application, "listen");

    try {
      await expect(main()).rejects.toThrow(brokerError);
      expect(listen).not.toHaveBeenCalled();
    } finally {
      listen.mockRestore();
      vi.unstubAllEnvs();
    }
  });

  it("passes the connected metric-stream publisher to request context", async () => {
    vi.stubEnv("DATABASE_URL", "postgres://health:health@db:5432/health");
    vi.stubEnv("CLICKHOUSE_URL", "http://default:health@clickhouse:8123");
    const metricStreamPublisher = { publishRows: vi.fn() };
    mockGetDefaultMetricStreamEventPublisher.mockResolvedValue(metricStreamPublisher);
    const listen = vi.spyOn(express.application, "listen").mockReturnValue(new http.Server());

    try {
      await main();
      const middlewareOptions = mockCreateExpressMiddleware.mock.calls.at(-1)?.[0];
      expect(middlewareOptions).toBeDefined();
      const context = await middlewareOptions?.createContext({
        req: { headers: {} },
        res: { locals: {} },
      });
      expect(context?.metricStreamPublisher).toBe(metricStreamPublisher);
    } finally {
      listen.mockRestore();
      vi.unstubAllEnvs();
    }
  });

  it("waits for dependency readiness before opening the listening socket", async () => {
    vi.stubEnv("DATABASE_URL", "postgres://health:health@db:5432/health");
    vi.stubEnv("CLICKHOUSE_URL", "http://default:health@clickhouse:8123");
    mockGetDefaultMetricStreamEventPublisher.mockResolvedValue({ publishRows: vi.fn() });
    mockCheckReadiness.mockResolvedValueOnce({
      status: "error",
      checks: { postgres: "error", clickhouse: "error", queues: "ok" },
    });
    const listen = vi.spyOn(express.application, "listen").mockReturnValue(new http.Server());

    try {
      await expect(main()).rejects.toThrow(
        "Web startup dependencies are unavailable: postgres, clickhouse",
      );
      expect(listen).not.toHaveBeenCalled();
    } finally {
      listen.mockRestore();
      vi.unstubAllEnvs();
    }
  });

  it("wires markShuttingDown through to /healthz", async () => {
    vi.stubEnv("DATABASE_URL", "postgres://health:health@db:5432/health");
    vi.stubEnv("CLICKHOUSE_URL", "http://default:health@clickhouse:8123");
    mockGetDefaultMetricStreamEventPublisher.mockResolvedValue({ publishRows: vi.fn() });

    let capturedApp: express.Express | undefined;
    const listen = vi.spyOn(express.application, "listen").mockImplementation(function mockListen(
      this: express.Express,
    ) {
      capturedApp = this;
      return new http.Server();
    });

    try {
      const result = await main();
      expect(result.server).toBeDefined();
      listen.mockRestore();
      if (!capturedApp) throw new Error("createApp's Express app was not captured");

      const beforeShutdown = await request(capturedApp, "GET", "/healthz");
      expect(beforeShutdown.status).toBe(200);

      result.markShuttingDown();

      const afterShutdown = await request(capturedApp, "GET", "/healthz");
      expect(afterShutdown.status).toBe(503);
    } finally {
      listen.mockRestore();
      vi.unstubAllEnvs();
    }
  });

  it("passes the request timezone to access-window resolution", async () => {
    const { createDatabaseFromEnv } = await import("dofek/db");
    const fakeDb = createDatabaseFromEnv();
    vi.mocked(getSessionCredentialFromRequest).mockReturnValue({
      sessionId: "session-id",
      source: "bearer",
    });
    vi.mocked(lookupSession).mockResolvedValue({
      kind: "valid",
      userId: "user-1",
      authenticatedAt: new Date("2026-07-28T00:00:00.000Z"),
    });
    createApp(fakeDb, makeMockSensorStore());
    const middlewareOptions = mockCreateExpressMiddleware.mock.calls.at(-1)?.[0];

    await middlewareOptions?.createContext({
      req: { headers: { "x-timezone": "America/Los_Angeles" } },
      res: { locals: {} },
    });

    expect(getAccessWindowForUser).toHaveBeenCalledWith(fakeDb, "user-1", "America/Los_Angeles");
  });

  it("uses UTC for access-window resolution when the timezone header is absent", async () => {
    const { createDatabaseFromEnv } = await import("dofek/db");
    const fakeDb = createDatabaseFromEnv();
    vi.mocked(getSessionCredentialFromRequest).mockReturnValue({
      sessionId: "session-id",
      source: "bearer",
    });
    vi.mocked(lookupSession).mockResolvedValue({
      kind: "valid",
      userId: "user-1",
      authenticatedAt: new Date("2026-07-28T00:00:00.000Z"),
    });
    createApp(fakeDb, makeMockSensorStore());
    const middlewareOptions = mockCreateExpressMiddleware.mock.calls.at(-1)?.[0];

    await middlewareOptions?.createContext({ req: { headers: {} }, res: { locals: {} } });

    expect(getAccessWindowForUser).toHaveBeenCalledWith(fakeDb, "user-1", "UTC");
  });

  it("passes the normalized upload attempt ID from an HTTP request into tRPC context", async () => {
    const { createDatabaseFromEnv } = await import("dofek/db");
    mockCreateExpressMiddleware.mockImplementationOnce(({ createContext }) => {
      const router = express.Router();
      router.post("/whoopBleSync.pushRealtimeData", async (req, res) => {
        const context = await createContext({ req, res });
        res.json({ uploadAttemptId: context.uploadAttemptId });
      });
      return router;
    });
    const app = createApp(createDatabaseFromEnv(), makeMockSensorStore());
    const uploadAttemptId = "5469db30-09c7-4121-91de-65e8adfbe2a0";

    const response = await request(app, "POST", "/api/trpc/whoopBleSync.pushRealtimeData", {
      "x-dofek-upload-attempt-id": uploadAttemptId.toUpperCase(),
    });

    expect(response).toEqual({ status: 200, body: JSON.stringify({ uploadAttemptId }) });
  });

  it("omits a non-string upload attempt ID from the request context", async () => {
    const { createDatabaseFromEnv } = await import("dofek/db");
    createApp(createDatabaseFromEnv(), makeMockSensorStore());
    const middlewareOptions = mockCreateExpressMiddleware.mock.calls.at(-1)?.[0];

    const context = await middlewareOptions?.createContext({
      req: { headers: {} },
      res: { locals: { uploadAttemptId: 42 } },
    });

    expect(context).toBeDefined();
    expect(context?.uploadAttemptId).toBeUndefined();
  });

  it.each([
    ["missing", undefined, undefined],
    ["expired", "session-id", { kind: "rejected", reason: "expired" }],
    [
      "unrecognized_or_revoked",
      "deleted-session-id",
      { kind: "rejected", reason: "unrecognized_or_revoked" },
    ],
  ] as const)(
    "records sessionRejectionReason %s in response locals with an upload attempt and no session",
    async (sessionRejectionReason, sessionId, lookupResult) => {
      const { createDatabaseFromEnv } = await import("dofek/db");
      vi.mocked(getSessionCredentialFromRequest).mockReturnValue({
        sessionId,
        source: sessionId === undefined ? "none" : "bearer",
      });
      if (lookupResult !== undefined) {
        vi.mocked(lookupSession).mockResolvedValue(lookupResult);
      }
      createApp(createDatabaseFromEnv(), makeMockSensorStore());
      const middlewareOptions = mockCreateExpressMiddleware.mock.calls.at(-1)?.[0];
      const locals: Record<string, unknown> = {
        uploadAttemptId: "5469db30-09c7-4121-91de-65e8adfbe2a0",
      };
      const res = { locals };

      const context = await middlewareOptions?.createContext({
        req: { headers: {} },
        res,
      });

      expect(context?.userId).toBeNull();
      expect(context).not.toHaveProperty("sessionRejectionReason");
      expect(res.locals.sessionRejectionReason).toBe(sessionRejectionReason);
      expect(getAccessWindowForUser).not.toHaveBeenCalled();
      if (sessionId !== undefined) {
        expect(lookupSession).toHaveBeenCalledExactlyOnceWith(expect.anything(), sessionId);
      } else {
        expect(lookupSession).not.toHaveBeenCalled();
      }
    },
  );

  it("leaves sessionRejectionReason unset in locals when a rejected request has no upload attempt ID", async () => {
    const { createDatabaseFromEnv } = await import("dofek/db");
    vi.mocked(getSessionCredentialFromRequest).mockReturnValue({
      sessionId: "session-id",
      source: "bearer",
    });
    vi.mocked(lookupSession).mockResolvedValue({ kind: "rejected", reason: "expired" });
    createApp(createDatabaseFromEnv(), makeMockSensorStore());
    const middlewareOptions = mockCreateExpressMiddleware.mock.calls.at(-1)?.[0];
    const locals: Record<string, unknown> = {};
    const res = { locals };

    const context = await middlewareOptions?.createContext({
      req: { headers: {} },
      res,
    });

    expect(context?.userId).toBeNull();
    expect(context).not.toHaveProperty("sessionRejectionReason");
    expect(res.locals).not.toHaveProperty("sessionRejectionReason");
  });

  it("leaves sessionRejectionReason unset for a valid session in context creation", async () => {
    const { createDatabaseFromEnv } = await import("dofek/db");
    vi.mocked(getSessionCredentialFromRequest).mockReturnValue({
      sessionId: "session-id",
      source: "bearer",
    });
    vi.mocked(lookupSession).mockResolvedValue({
      kind: "valid",
      userId: "user-1",
      authenticatedAt: new Date("2026-07-28T00:00:00.000Z"),
    });
    createApp(createDatabaseFromEnv(), makeMockSensorStore());
    const middlewareOptions = mockCreateExpressMiddleware.mock.calls.at(-1)?.[0];
    const locals: Record<string, unknown> = {};
    const res = { locals };

    const context = await middlewareOptions?.createContext({
      req: { headers: {} },
      res,
    });

    expect(context?.userId).toBe("user-1");
    expect(context).not.toHaveProperty("sessionRejectionReason");
    expect(res.locals).not.toHaveProperty("sessionRejectionReason");
    expect(lookupSession).toHaveBeenCalledExactlyOnceWith(expect.anything(), "session-id");
    expect(vi.mocked(validateSession)).not.toHaveBeenCalled();
  });

  it.each([
    { name: "missing profile", accessError: new BillingProfileNotFoundError() },
    { name: "unexpected failure", accessError: new Error("synthetic access failure") },
  ])("propagates access-window $name and finishes context timing", async ({ accessError }) => {
    const { createDatabaseFromEnv } = await import("dofek/db");
    const { TrpcTiming } = await import("./trpc-timing.ts");
    const fakeDb = createDatabaseFromEnv();
    let now = 1000;
    const dateSpy = vi.spyOn(Date, "now").mockImplementation(() => now);
    vi.mocked(getSessionCredentialFromRequest).mockReturnValue({
      sessionId: "session-id",
      source: "bearer",
    });
    vi.mocked(lookupSession).mockImplementationOnce(async () => {
      now = 1030;
      return {
        kind: "valid",
        userId: "user-1",
        authenticatedAt: new Date("2026-07-28T00:00:00.000Z"),
      };
    });
    vi.mocked(getAccessWindowForUser).mockImplementationOnce(async () => {
      now = 1280;
      throw accessError;
    });
    createApp(fakeDb, makeMockSensorStore());
    const middlewareOptions = mockCreateExpressMiddleware.mock.calls.at(-1)?.[0];
    const locals: Record<string, unknown> = {};
    const res = { locals };

    const context = middlewareOptions?.createContext({ req: { headers: {} }, res });
    await (accessError instanceof BillingProfileNotFoundError
      ? expect(context).rejects.toMatchObject({
          code: "NOT_FOUND",
          message: "Authenticated user profile not found",
        })
      : expect(context).rejects.toBe(accessError));
    dateSpy.mockRestore();

    const timing = res.locals.trpcTiming;
    if (!(timing instanceof TrpcTiming)) {
      throw new Error("expected request timing collector");
    }
    expect(timing.contextMs).toBe(280);
    expect(timing.accessWindowMs).toBe(250);
  });

  it("rejects an invalid request timezone before access-window resolution", async () => {
    const { createDatabaseFromEnv } = await import("dofek/db");
    const fakeDb = createDatabaseFromEnv();
    vi.mocked(getSessionCredentialFromRequest).mockReturnValue({
      sessionId: "session-id",
      source: "bearer",
    });
    vi.mocked(lookupSession).mockResolvedValue({
      kind: "valid",
      userId: "user-1",
      authenticatedAt: new Date("2026-07-28T00:00:00.000Z"),
    });
    createApp(fakeDb, makeMockSensorStore());
    const middlewareOptions = mockCreateExpressMiddleware.mock.calls.at(-1)?.[0];

    await expect(
      middlewareOptions?.createContext({
        req: { headers: { "x-timezone": "Not/A_Timezone" } },
        res: { locals: {} },
      }),
    ).rejects.toMatchObject({
      code: "BAD_REQUEST",
      message: "Invalid x-timezone header",
    });
    expect(getAccessWindowForUser).not.toHaveBeenCalled();
  });

  it("mounts the external write API router with the application database", async () => {
    const { createDatabaseFromEnv } = await import("dofek/db");
    const fakeDb = createDatabaseFromEnv();

    createApp(fakeDb, makeMockSensorStore());

    expect(mockCreateExternalWriteApiRouter).toHaveBeenCalledWith({ db: fakeDb });

    const app = createApp(fakeDb, makeMockSensorStore());
    const router = Reflect.get(app, "router");
    const routerStack =
      router &&
      (typeof router === "object" || typeof router === "function") &&
      "stack" in router &&
      Array.isArray(router.stack)
        ? router.stack
        : [];
    const externalRouter = mockCreateExternalWriteApiRouter.mock.results.at(-1)?.value;
    expect(
      routerStack.some(
        (layer) =>
          layer &&
          typeof layer === "object" &&
          "handle" in layer &&
          layer.handle === externalRouter,
      ),
    ).toBe(true);
  });
});

describe("createGracefulShutdownHandler", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("marks shutting down immediately, then drains before closing and exiting cleanly", async () => {
    const markShuttingDown = vi.fn();
    const onExit = vi.fn();
    let closeCallback: ((err?: Error) => void) | undefined;
    const server = {
      close: vi.fn((callback: (err?: Error) => void) => {
        closeCallback = callback;
      }),
    };

    const shutdown = createGracefulShutdownHandler({
      server,
      markShuttingDown,
      drainDelayMs: 1000,
      forceExitAfterMs: 2000,
      onExit,
    });
    shutdown("SIGTERM");

    expect(markShuttingDown).toHaveBeenCalledOnce();
    expect(server.close).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(1000);
    expect(server.close).toHaveBeenCalledOnce();
    expect(onExit).not.toHaveBeenCalled();

    closeCallback?.();
    await vi.advanceTimersByTimeAsync(0);
    expect(onExit).toHaveBeenCalledWith(0);

    onExit.mockClear();
    await vi.advanceTimersByTimeAsync(2000);
    expect(onExit).not.toHaveBeenCalled();
  });

  it("defaults to process.exit when no onExit override is given", async () => {
    const processExit = vi.spyOn(process, "exit").mockImplementation(() => undefined);
    let closeCallback: ((err?: Error) => void) | undefined;
    const server = {
      close: vi.fn((callback: (err?: Error) => void) => {
        closeCallback = callback;
      }),
    };

    try {
      const shutdown = createGracefulShutdownHandler({
        server,
        markShuttingDown: vi.fn(),
        drainDelayMs: 0,
        forceExitAfterMs: 1000,
      });
      shutdown("SIGTERM");

      await vi.advanceTimersByTimeAsync(0);
      closeCallback?.();
      await vi.advanceTimersByTimeAsync(0);

      expect(processExit).toHaveBeenCalledWith(0);
    } finally {
      processExit.mockRestore();
    }
  });

  it("force-exits if the server never finishes closing within the drain window", async () => {
    const onExit = vi.fn();
    const server = { close: vi.fn() };

    const shutdown = createGracefulShutdownHandler({
      server,
      markShuttingDown: vi.fn(),
      drainDelayMs: 1000,
      forceExitAfterMs: 2000,
      onExit,
    });
    shutdown("SIGTERM");

    await vi.advanceTimersByTimeAsync(3000);

    expect(onExit).toHaveBeenCalledWith(1);
  });

  it("exits with a failure code when closing the server errors", async () => {
    const onExit = vi.fn();
    let closeCallback: ((err?: Error) => void) | undefined;
    const server = {
      close: vi.fn((callback: (err?: Error) => void) => {
        closeCallback = callback;
      }),
    };

    const shutdown = createGracefulShutdownHandler({
      server,
      markShuttingDown: vi.fn(),
      drainDelayMs: 0,
      forceExitAfterMs: 1000,
      onExit,
    });
    shutdown("SIGTERM");

    await vi.advanceTimersByTimeAsync(0);
    closeCallback?.(new Error("close failed"));

    expect(onExit).toHaveBeenCalledWith(1);
  });

  it("ignores a second signal once a shutdown is already in progress", () => {
    const markShuttingDown = vi.fn();
    const server = { close: vi.fn() };

    const shutdown = createGracefulShutdownHandler({
      server,
      markShuttingDown,
      drainDelayMs: 1000,
      forceExitAfterMs: 1000,
    });
    shutdown("SIGTERM");
    shutdown("SIGINT");

    expect(markShuttingDown).toHaveBeenCalledOnce();
  });
});

describe("createStartupShutdownGate", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("buffers a signal received before the server is ready, then drains once it is", async () => {
    const markShuttingDown = vi.fn();
    const server = { close: vi.fn() };
    const gate = createStartupShutdownGate();

    gate.handleSignal("SIGTERM");
    expect(markShuttingDown).not.toHaveBeenCalled();
    expect(server.close).not.toHaveBeenCalled();

    gate.onReady({ server, markShuttingDown });
    expect(markShuttingDown).toHaveBeenCalledOnce();

    await vi.advanceTimersByTimeAsync(10_000);
    expect(server.close).toHaveBeenCalledOnce();
  });

  it("does nothing extra when no signal arrived before the server became ready", () => {
    const markShuttingDown = vi.fn();
    const server = { close: vi.fn() };
    const gate = createStartupShutdownGate();

    gate.onReady({ server, markShuttingDown });

    expect(markShuttingDown).not.toHaveBeenCalled();
    expect(server.close).not.toHaveBeenCalled();
  });

  it("drains immediately for a signal received after the server is ready", async () => {
    const markShuttingDown = vi.fn();
    const server = { close: vi.fn() };
    const gate = createStartupShutdownGate();

    gate.onReady({ server, markShuttingDown });
    gate.handleSignal("SIGTERM");

    expect(markShuttingDown).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(server.close).toHaveBeenCalledOnce();
  });

  it("ignores a second signal once already shutting down", () => {
    const markShuttingDown = vi.fn();
    const server = { close: vi.fn() };
    const gate = createStartupShutdownGate();

    gate.onReady({ server, markShuttingDown });
    gate.handleSignal("SIGTERM");
    gate.handleSignal("SIGINT");

    expect(markShuttingDown).toHaveBeenCalledOnce();
  });
});
