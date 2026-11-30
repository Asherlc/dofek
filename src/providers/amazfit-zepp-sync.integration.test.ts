import { ProviderServiceUnavailableError } from "@dofek/provider-http/rate-limit";
import { HttpResponse, http } from "msw";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { TEST_USER_ID } from "../db/schema/core.ts";
import { setupTestDatabase, type TestContext } from "../db/test-helpers.ts";
import { ensureProvider, saveTokens } from "../db/tokens.ts";
import * as errorReporting from "../lib/error-reporting.ts";
import { createIntegrationMswFixture } from "../test/early-msw-lifecycle.ts";
import { failOnUnhandledExternalRequest } from "../test/msw.ts";
import { AmazfitZeppProvider, encodeZeppTokenScopes } from "./amazfit-zepp.ts";
import { SyncRun } from "./sync-run.ts";
import { SyncWindow } from "./sync-window.ts";

const server = createIntegrationMswFixture();

describe("AmazfitZeppProvider.sync() (integration)", () => {
  let ctx: TestContext;

  beforeAll(async () => {
    ctx = await setupTestDatabase();
    server.activate({ onUnhandledFrame: failOnUnhandledExternalRequest });
    await ensureProvider(
      ctx.db,
      "amazfit-zepp",
      "Amazfit/Zepp",
      "https://api-mifit.zepp.com",
      TEST_USER_ID,
    );
    await saveTokens(
      ctx.db,
      "amazfit-zepp",
      {
        accessToken: "app-token",
        refreshToken: "login-token",
        expiresAt: new Date("2099-01-01T00:00:00Z"),
        scopes: encodeZeppTokenScopes("user-123"),
      },
      TEST_USER_ID,
    );
  }, 60_000);

  afterEach(() => {
    server.resetHandlers();
  });

  afterAll(async () => {
    server.deactivate();
    if (ctx) await ctx.cleanup();
  });

  it("keeps a typed HTTP 503 band_data outage out of Sentry", async () => {
    using reportError = vi.spyOn(errorReporting, "captureException");
    server.use(
      http.get(
        "https://api-mifit.zepp.com/v1/data/band_data.json",
        () => new HttpResponse("unavailable", { status: 503 }),
      ),
      http.get("https://api-mifit.zepp.com/v1/sport/run/history.json", () =>
        HttpResponse.json({ code: 1, data: { next: -1, summary: [] } }),
      ),
    );

    const provider = new AmazfitZeppProvider();
    const result = await provider.sync(
      new SyncRun({
        db: ctx.db,
        userId: TEST_USER_ID,
        window: SyncWindow.fromSince({ since: new Date("2026-02-01T00:00:00Z") }),
      }),
    );

    expect(result.errors).toMatchObject([{ message: expect.stringContaining("band_data:") }]);
    const cause = result.errors[0]?.cause;
    expect(cause).toBeInstanceOf(ProviderServiceUnavailableError);
    expect(cause).toMatchObject({ statusCode: 503 });
    expect(reportError).not.toHaveBeenCalled();
  });
});
