import { beforeEach, describe, expect, it, vi } from "vitest";

let reportProviderAuthDiagnostic: typeof import("./provider-diagnostics.ts").reportProviderAuthDiagnostic;
let reportProviderHttpDiagnostic: typeof import("./provider-diagnostics.ts").reportProviderHttpDiagnostic;
let runWithProviderTokenDiagnostics: typeof import("./provider-token-diagnostic-context.ts").runWithProviderTokenDiagnostics;
let runTransactionEffects: typeof import("../db/transaction-effects.ts").runTransactionEffects;

const { debug, warn, captureException, add, authAdd, createCounter } = vi.hoisted(() => {
  const add = vi.fn();
  const authAdd = vi.fn();
  return {
    debug: vi.fn(),
    warn: vi.fn(),
    captureException: vi.fn(),
    add,
    authAdd,
    createCounter: vi.fn((name: string) => ({
      add: name === "provider.http.authorization_rejections" ? authAdd : add,
    })),
  };
});
vi.mock("@opentelemetry/api", () => ({
  metrics: { getMeter: () => ({ createCounter }) },
}));
vi.mock("../logger.ts", () => ({ logger: { debug, warn } }));
vi.mock("./error-reporting.ts", () => ({ captureException }));
vi.mock("../db/token-user-context.ts", () => ({
  getTokenUserId: () => "user-123",
}));

function loggedDiagnostic(): Record<string, unknown> {
  const message = warn.mock.calls[0]?.[0];
  if (typeof message !== "string") throw new Error("Expected a logged provider diagnostic");
  return JSON.parse(message.replace("[provider-diagnostics] ", ""));
}

beforeEach(async () => {
  vi.resetModules();
  vi.clearAllMocks();
  ({ reportProviderAuthDiagnostic, reportProviderHttpDiagnostic } = await import(
    "./provider-diagnostics.ts"
  ));
  ({ runWithProviderTokenDiagnostics } = await import("./provider-token-diagnostic-context.ts"));
  ({ runTransactionEffects } = await import("../db/transaction-effects.ts"));
});

it("registers the provider timeout counter with request units", () => {
  expect(createCounter).toHaveBeenCalledWith("provider.http.timeouts", {
    description: "Provider HTTP requests classified as timeouts",
    unit: "{requests}",
  });
});

it("registers the authorization rejection counter with request units", () => {
  expect(createCounter).toHaveBeenCalledWith("provider.http.authorization_rejections", {
    description: "Provider HTTP authorization rejections",
    unit: "{requests}",
  });
});

describe("reportProviderHttpDiagnostic", () => {
  it.each(["peloton", "eight-sleep", "garmin"])(
    "counts %s rejection without exposing credentials or consuming the body",
    async (providerId) => {
      const response = new Response("private response token-secret", {
        status: 401,
        headers: {
          "WWW-Authenticate": 'Bearer error="invalid_token", error_description="token-secret"',
        },
      });
      const url =
        "https://username:password@api.example.com/user/private-account?token=query-secret";
      const init = {
        method: "POST",
        headers: { Authorization: "Bearer token-secret" },
        body: "password=body-secret",
      };
      await reportProviderHttpDiagnostic(providerId, response, url, init);
      expect(await response.text()).toBe("private response token-secret");
      expect(loggedDiagnostic()).toMatchObject({
        providerId,
        userId: "user-123",
        event: "http_failed",
        method: "POST",
        origin: "https://api.example.com",
        statusCode: 401,
        category: "invalid_token",
      });
      expect(loggedDiagnostic().endpointHash).toMatch(/^[a-f0-9]{64}$/);
      expect(authAdd).toHaveBeenCalledExactlyOnceWith(1, {
        provider: providerId,
        status_code: 401,
      });
      expect(captureException).not.toHaveBeenCalled();
      const output = JSON.stringify([warn.mock.calls, captureException.mock.calls]);
      for (const secret of [
        "username",
        "password",
        "token-secret",
        "query-secret",
        "body-secret",
        "private-account",
      ])
        expect(output).not.toContain(secret);
    },
  );

  it.each([
    [403, "forbidden"],
    [500, "http_error"],
    [429, "rate_limited"],
  ])("classifies HTTP %s without guessing token expiration", async (status, category) => {
    await reportProviderHttpDiagnostic(
      "provider",
      new Response("private", { status: Number(status) }),
      new Request("https://api.example.com/me"),
    );
    expect(warn).toHaveBeenCalledWith(expect.stringContaining(`"category":"${category}"`));
    expect(captureException).not.toHaveBeenCalled();
    if (status === 403) {
      expect(authAdd).toHaveBeenCalledExactlyOnceWith(1, {
        provider: "provider",
        status_code: 403,
      });
    } else {
      expect(authAdd).not.toHaveBeenCalled();
    }
    expect(loggedDiagnostic()).not.toHaveProperty("authErrors");
  });

  it("passes successful responses through without failure telemetry", async () => {
    const response = Response.json({ ok: true });
    await reportProviderHttpDiagnostic("provider", response, new URL("https://api.example.com/me"));
    expect(warn).not.toHaveBeenCalled();
    expect(captureException).not.toHaveBeenCalled();
    expect(authAdd).not.toHaveBeenCalled();
  });

  it.each(["strava", "wahoo", "peloton"])(
    "records allowlisted auth codes for %s without leaking response fields",
    async (providerId) => {
      const response = Response.json(
        {
          error: "invalid_token",
          error_description: "access-token-secret",
          errors: [
            { resource: "AccessToken", field: "access_token", code: "expired", message: "private" },
            { resource: "secret-account", field: "secret-field", code: "secret-code" },
          ],
        },
        { status: 401 },
      );
      await reportProviderHttpDiagnostic(providerId, response, "https://api.example.com/me");
      expect(loggedDiagnostic().authErrors).toMatchObject([
        { code: "invalid_token" },
        { resource: "AccessToken", field: "access_token", code: "expired" },
      ]);
      expect(authAdd).toHaveBeenCalledExactlyOnceWith(1, {
        provider: providerId,
        status_code: 401,
      });
      expect(await response.json()).toMatchObject({ error_description: "access-token-secret" });
      const output = JSON.stringify([warn.mock.calls, captureException.mock.calls]);
      for (const secret of [
        "access-token-secret",
        "private",
        "secret-account",
        "secret-field",
        "secret-code",
      ])
        expect(output).not.toContain(secret);
    },
  );

  it("still counts rejection when an advertised JSON body is malformed", async () => {
    const response = new Response("malformed private-json", {
      status: 401,
      headers: { "Content-Type": "application/json" },
    });
    await reportProviderHttpDiagnostic("provider", response, "https://api.example.com/me");
    expect(authAdd).toHaveBeenCalledExactlyOnceWith(1, {
      provider: "provider",
      status_code: 401,
    });
    expect(captureException).not.toHaveBeenCalled();
    expect(loggedDiagnostic()).toHaveProperty("statusCode", 401);
    expect(loggedDiagnostic()).not.toHaveProperty("authErrors");
    expect(await response.text()).toBe("malformed private-json");
    expect(JSON.stringify([warn.mock.calls, captureException.mock.calls])).not.toContain(
      "private-json",
    );
  });

  it.each([401, 403])("records structured codes for HTTP %s", async (status) => {
    await reportProviderHttpDiagnostic(
      "provider",
      Response.json({ errors: [{ code: "insufficient_scope" }] }, { status }),
      "https://api.example.com/me",
    );
    expect(loggedDiagnostic().authErrors).toEqual([{ code: "insufficient_scope" }]);
    expect(authAdd).toHaveBeenCalledExactlyOnceWith(1, {
      provider: "provider",
      status_code: status,
    });
  });

  it.each([
    Response.json(null, { status: 401 }),
    Response.json({ errors: "private-invalid-errors" }, { status: 401 }),
    Response.json({ error: "private-unknown-code" }, { status: 401 }),
    new Response('{"error":"invalid_token"}', { status: 401 }),
    Response.json({ error: "invalid_token" }, { status: 500 }),
  ])("omits unverified auth evidence for response %#", async (response) => {
    await reportProviderHttpDiagnostic("provider", response.clone(), "https://api.example.com/me");
    expect(loggedDiagnostic()).not.toHaveProperty("authErrors");
  });

  it("reports body transport errors with sanitized context", async () => {
    const response = new Response(
      new ReadableStream({
        start(controller) {
          controller.error(new Error("private-read-secret"));
        },
      }),
      { status: 401, headers: { "Content-Type": "application/json" } },
    );
    await reportProviderHttpDiagnostic("provider", response, "https://api.example.com/me");
    expect(captureException).toHaveBeenCalledOnce();
    expect(captureException.mock.calls[0]?.[0].message).toBe(
      "Unable to read provider authorization diagnostic response",
    );
    expect(captureException.mock.calls[0]?.[1]).toEqual({
      tags: { provider: "provider", operation: "provider-http-diagnostics" },
    });
    expect(loggedDiagnostic()).not.toHaveProperty("authErrors");
    expect(authAdd).toHaveBeenCalledExactlyOnceWith(1, {
      provider: "provider",
      status_code: 401,
    });
    expect(JSON.stringify([warn.mock.calls, captureException.mock.calls])).not.toContain(
      "private-read-secret",
    );
  });

  it("records known expiry without inventing request timing", async () => {
    await runWithProviderTokenDiagnostics("user-123", async () => {
      reportProviderAuthDiagnostic("provider", "tokens_loaded", undefined, {
        expiresAt: new Date("2026-10-08T20:00:00Z"),
        refreshToken: null,
      });
      await reportProviderHttpDiagnostic(
        "provider",
        new Response(null, { status: 401 }),
        "https://api.example.com/me",
      );
      expect(loggedDiagnostic().tokenExpiresAt).toBe("2026-10-08T20:00:00.000Z");
      expect(loggedDiagnostic()).not.toHaveProperty("tokenExpiresInSecondsAtRequestStart");
      expect(loggedDiagnostic()).not.toHaveProperty("requestStartedAt");
    });
  });
});

describe("reportProviderAuthDiagnostic", () => {
  it.each(["tokens_missing", "tokens_deleted"] as const)(
    "clears expiry after %s",
    async (event) => {
      await runWithProviderTokenDiagnostics("user-123", async () => {
        reportProviderAuthDiagnostic("provider", "tokens_loaded", undefined, {
          expiresAt: new Date("2026-10-08T20:00:00Z"),
          refreshToken: null,
        });
        reportProviderAuthDiagnostic("provider", event);
        await reportProviderHttpDiagnostic(
          "provider",
          new Response(null, { status: 401 }),
          "https://api.example.com/me",
        );
        expect(loggedDiagnostic()).not.toHaveProperty("tokenExpiresAt");
      });
    },
  );

  it.each(["sign_in_started", "refresh_started"] as const)(
    "retains loaded expiry during %s",
    async (event) => {
      await runWithProviderTokenDiagnostics("user-123", async () => {
        reportProviderAuthDiagnostic("provider", "tokens_loaded", undefined, {
          expiresAt: new Date("2026-10-08T20:00:00Z"),
          refreshToken: null,
        });
        reportProviderAuthDiagnostic("provider", event);
        await reportProviderHttpDiagnostic(
          "provider",
          new Response(null, { status: 401 }),
          "https://api.example.com/me",
        );
        expect(loggedDiagnostic().tokenExpiresAt).toBe("2026-10-08T20:00:00.000Z");
      });
    },
  );
  it.each(["tokens_loaded", "tokens_missing", "sign_in_started", "refresh_started"] as const)(
    "reports %s immediately even when its transaction later rolls back",
    async (event) => {
      await expect(
        runTransactionEffects(async () => {
          reportProviderAuthDiagnostic("provider", event, "user-123");
          expect(debug).toHaveBeenCalledWith(expect.stringContaining(`"event":"${event}"`));
          throw new Error("rollback");
        }),
      ).rejects.toThrow("rollback");
      expect(debug).toHaveBeenCalledOnce();
    },
  );

  it.each(["tokens_saved", "tokens_deleted", "sign_in_succeeded", "refresh_succeeded"] as const)(
    "reports %s only after commit",
    async (event) => {
      await runTransactionEffects(async () => {
        reportProviderAuthDiagnostic("provider", event, "user-123");
        expect(debug).not.toHaveBeenCalled();
        expect(add).not.toHaveBeenCalled();
      });
      expect(debug).toHaveBeenCalledOnce();
      expect(debug).toHaveBeenCalledWith(expect.stringContaining(`"event":"${event}"`));
      expect(add).toHaveBeenCalledWith(1, { provider: "provider", event });
    },
  );

  it("does not report successful credential persistence when commit rejects", async () => {
    await expect(
      runTransactionEffects(async () => {
        reportProviderAuthDiagnostic("provider", "tokens_saved", "user-123");
        reportProviderAuthDiagnostic("provider", "sign_in_succeeded", "user-123");
        throw new Error("commit failed");
      }),
    ).rejects.toThrow("commit failed");
    expect(debug).not.toHaveBeenCalled();
    expect(add).not.toHaveBeenCalled();
  });

  it("records credential expiry and refresh availability without token values", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-10-06T18:00:00Z"));
    try {
      reportProviderAuthDiagnostic("peloton", "tokens_loaded", "user-123", {
        expiresAt: new Date("2026-10-06T19:00:00Z"),
        refreshToken: "refresh-secret",
      });
      expect(debug).toHaveBeenCalledWith(expect.stringContaining('"expiresInSeconds":3600'));
      expect(debug).toHaveBeenCalledWith(expect.stringContaining('"hasRefreshToken":true'));
      expect(JSON.stringify(debug.mock.calls)).not.toContain("refresh-secret");
    } finally {
      vi.useRealTimers();
    }
  });

  it("counts failed credential lifecycle events with bounded labels and retains diagnostics", () => {
    reportProviderAuthDiagnostic("garmin", "sign_in_failed", "user-123");
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('"event":"sign_in_failed"'));
    expect(add).toHaveBeenCalledWith(1, { provider: "garmin", event: "sign_in_failed" });
    expect(captureException).not.toHaveBeenCalled();
  });
});
