import { createDatabaseFromEnv } from "dofek/db";
import express from "express";
import { expect, it, vi } from "vitest";
import { createOidcRouter } from "./mcp/oauth-route.ts";
import { createMcpRouter } from "./mcp/route.ts";
import { makeMockSensorStore } from "./routers/test-helpers.ts";
import { createActivityApiRouter } from "./routes/activity-api.ts";
import { createActivityFitRouter } from "./routes/activity-fit.ts";

vi.mock("dofek/db", () => ({
  createDatabaseFromEnv: vi.fn(() => ({ execute: vi.fn() })),
}));

vi.mock("dofek/jobs/queues", async (importOriginal) => {
  const actual = await importOriginal<typeof import("dofek/jobs/queues")>();
  return {
    ...actual,
    getImportQueue: vi.fn(),
    createFitFileImportQueue: vi.fn(),
    createFitFileImportBatchQueue: vi.fn(),
    createZipEntryExtractQueue: vi.fn(),
    createSyncQueue: vi.fn(),
    createExportQueue: vi.fn(),
    createScheduledSyncQueue: vi.fn(),
    createPostSyncQueue: vi.fn(),
    createActivityDeleteAnalyticsQueue: vi.fn(),
  };
});

vi.mock("@bull-board/express", () => ({
  ExpressAdapter: vi.fn(function vitestConstructor() {
    return { setBasePath: vi.fn(), getRouter: vi.fn(() => express.Router()) };
  }),
}));
vi.mock("@bull-board/api", () => ({ createBullBoard: vi.fn() }));
vi.mock("@bull-board/api/bullMQAdapter", () => ({
  BullMQAdapter: vi.fn(function vitestConstructor() {
    return {};
  }),
}));
vi.mock("./routes/auth/index.ts", () => ({ createAuthRouter: vi.fn(() => express.Router()) }));
vi.mock("./router.ts", () => ({ appRouter: {} }));
vi.mock("@trpc/server/adapters/express", () => ({
  createExpressMiddleware: vi.fn(() => express.Router()),
}));
const issuerProvider = { issuer: "test-provider" };
vi.mock("./mcp/oauth-route.ts", () => ({
  createOidcRouter: vi.fn(() => ({ router: express.Router(), provider: issuerProvider })),
}));
vi.mock("./mcp/route.ts", () => ({ createMcpRouter: vi.fn(() => express.Router()) }));
vi.mock("./routes/activity-api.ts", () => ({
  createActivityApiRouter: vi.fn(() => express.Router()),
}));
vi.mock("./routes/activity-fit.ts", () => ({
  createActivityFitRouter: vi.fn(() => express.Router()),
}));
vi.mock("./lib/sentry.ts", () => ({
  initSentry: vi.fn(),
  sentryErrorHandler: vi.fn(() => express.Router()),
}));

it("passes the application database to the activity FIT route", async () => {
  const { createApp } = await import("./index.ts");
  const db = createDatabaseFromEnv();
  createApp(db, makeMockSensorStore(), { openAiAppsChallengeToken: "test-token" });
  expect(createActivityFitRouter).toHaveBeenCalledExactlyOnceWith({ db });
  expect(vi.mocked(createActivityFitRouter).mock.calls[0]?.[0].db).toBe(db);

  const provider = vi.mocked(createOidcRouter).mock.results[0]?.value.provider;
  expect(provider).toBe(issuerProvider);
  expect(createActivityApiRouter).toHaveBeenCalledWith({ db, provider });
  expect(createMcpRouter).toHaveBeenCalledWith(
    expect.objectContaining({ db, provider: issuerProvider }),
  );
});
