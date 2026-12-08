import {
  createRateLimitAwareFetch,
  ProviderRequestTimeoutError,
  ProviderServiceUnavailableError,
} from "@dofek/provider-http/rate-limit";
import { WhoopClient } from "@dofek/whoop/client";
import { HttpResponse, http } from "msw";
import { setupServer } from "msw/node";
import { beforeEach, expect, it, vi } from "vitest";
import { runWithTokenUser } from "../db/token-user-context.ts";
import { runTransactionEffects } from "../db/transaction-effects.ts";
import { reportProviderAuthDiagnostic } from "./provider-diagnostics.ts";
import { createProviderRateLimitFetch } from "./provider-rate-limit-fetch.ts";
import { redactProviderServiceUnavailableError } from "./provider-transport-error.ts";
import {
  isMetricsOnlyUpstreamHttpFailure,
  isRecordedUpstreamHttpServerError,
} from "./upstream-http-metrics.ts";

const { addTimeout, addUpstreamError, warn } = vi.hoisted(() => ({
  addTimeout: vi.fn(),
  addUpstreamError: vi.fn(),
  warn: vi.fn(),
}));
vi.mock("@opentelemetry/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@opentelemetry/api")>()),
  metrics: {
    getMeter: () => ({
      createCounter: (name: string) => {
        if (name === "provider.http.timeouts") return { add: addTimeout };
        if (name === "external.http.server_errors") return { add: addUpstreamError };
        return { add: vi.fn() };
      },
    }),
  },
}));
vi.mock("../logger.ts", () => ({ logger: { warn, debug: vi.fn() } }));
vi.mock("./error-reporting.ts", () => ({ captureException: vi.fn() }));
vi.mock("./provider-adaptive-rate-limit.ts", () => ({
  providerAdaptiveRateLimitStore: {
    awaitAdmission: vi.fn(),
    recordRateLimit: vi.fn(),
    recordSuccess: vi.fn(),
  },
}));

beforeEach(() => vi.clearAllMocks());

it.each([undefined, "context-user"])(
  "attributes explicit-user HTTP failures when the active context is %s",
  async (contextUser) => {
    const fetchFn = createProviderRateLimitFetch(
      "peloton",
      vi.fn().mockResolvedValue(new Response(null, { status: 401 })),
      { userId: "explicit-user" },
    );
    const request = () => fetchFn("https://api.onepeloton.com/api/me");
    await (contextUser ? runWithTokenUser(contextUser, request) : request());
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('"userId":"explicit-user"'));
  },
);

it.each([undefined, null])(
  "uses the active user context when the HTTP user is %s",
  async (userId) => {
    const fetchFn = createProviderRateLimitFetch(
      "peloton",
      vi.fn().mockResolvedValue(new Response(null, { status: 401 })),
      { userId },
    );
    await runWithTokenUser("context-user", () => fetchFn("https://api.onepeloton.com/api/me"));
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('"userId":"context-user"'));
  },
);

it("instruments provider failures through the canonical HTTP wrapper", async () => {
  const response = new Response("Unauthorized", { status: 401 });
  const fetchFn = createProviderRateLimitFetch("peloton", vi.fn().mockResolvedValue(response));
  expect(await fetchFn("https://api.onepeloton.com/api/me")).toBe(response);
  expect(warn).toHaveBeenCalledWith(expect.stringContaining('"event":"http_failed"'));
});

it.each([
  [503, true],
  [455, false],
])(
  "records a provider service-unavailable response according to its HTTP %i status",
  async (status, metricOnly) => {
    const fetchFn = createProviderRateLimitFetch(
      "peloton",
      vi.fn().mockResolvedValue(new Response("unavailable", { status })),
      { additionalServiceUnavailableStatusCodes: [455] },
    );
    const error = await fetchFn("https://api.onepeloton.com/api/me").catch(
      (failure: unknown) => failure,
    );
    expect(error).toBeInstanceOf(ProviderServiceUnavailableError);
    expect(isRecordedUpstreamHttpServerError(error)).toBe(metricOnly);
    const redacted = redactProviderServiceUnavailableError(
      error,
      "Provider temporarily unavailable",
    );
    expect(redacted).not.toHaveProperty("cause");
    expect(isRecordedUpstreamHttpServerError(redacted)).toBe(metricOnly);
    if (metricOnly) {
      expect(addUpstreamError).toHaveBeenCalledExactlyOnceWith(1, {
        service: "peloton",
        operation: "request",
        status_code: 503,
      });
    } else {
      expect(addUpstreamError).not.toHaveBeenCalled();
    }
  },
);

it("keeps the canonical wrapper idempotent so diagnostics and admission are not duplicated", () => {
  const fetchFn = createProviderRateLimitFetch("peloton", vi.fn());
  expect(createProviderRateLimitFetch("peloton", fetchFn)).toBe(fetchFn);
});

it.each([true, false])(
  "counts a WHOOP workout 5xx only when retries fail (recovers=%s)",
  async (recovers) => {
    let attempts = 0;
    const server = setupServer(
      http.get("*/developer/v2/activity/workout", () => {
        attempts += 1;
        return recovers && attempts === 2
          ? HttpResponse.json({ records: [], next_token: null })
          : HttpResponse.text("Unavailable", { status: 503 });
      }),
    );
    server.listen({ onUnhandledFrame: "error" });
    try {
      const fetchFn = createProviderRateLimitFetch("whoop", globalThis.fetch, {
        deferUpstreamHttpFailure: true,
      });
      const client = new WhoopClient(
        { accessToken: "test", refreshToken: "test", expiresInSeconds: 3600, userId: 1 },
        fetchFn,
      );
      const result = await client.listDeveloperWorkouts().catch((error: unknown) => error);
      expect(addUpstreamError).not.toHaveBeenCalled();
      if (recovers) {
        expect(result).toEqual({ records: [], next_token: null });
        expect(attempts).toBe(2);
      } else {
        expect(attempts).toBe(4);
        expect(isMetricsOnlyUpstreamHttpFailure(result)).toBe(true);
        expect(addUpstreamError).toHaveBeenCalledExactlyOnceWith(1, {
          service: "whoop",
          operation: "request",
          status_code: 503,
        });
      }
    } finally {
      server.close();
    }
  },
);

it.each([true, false])(
  "counts an unreadable 503 once with deferred recording %s",
  async (deferUpstreamHttpFailure) => {
    const bodyFailure = new TypeError("response body truncated");
    const body = new ReadableStream({ start: (controller) => controller.error(bodyFailure) });
    const fetchFn = createProviderRateLimitFetch(
      "peloton",
      vi.fn().mockResolvedValue(new Response(body, { status: 503 })),
      { deferUpstreamHttpFailure },
    );
    await expect(fetchFn("https://api.onepeloton.com/api/me")).rejects.toBe(bodyFailure);
    expect(addUpstreamError).toHaveBeenCalledExactlyOnceWith(1, {
      service: "peloton",
      operation: "request",
      status_code: 503,
    });
    expect(isRecordedUpstreamHttpServerError(bodyFailure)).toBe(false);
  },
);

it("preserves package-level fetch wrapper idempotence", () => {
  const fetchFn = createRateLimitAwareFetch(vi.fn(), { providerId: "peloton" });
  expect(createProviderRateLimitFetch("peloton", fetchFn)).toBe(fetchFn);
});

it("counts a classified connection reset exactly once under its provider", async () => {
  const reset = Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" });
  const failure = new TypeError("fetch failed", { cause: reset });
  const fetchFn = createProviderRateLimitFetch("kaya", vi.fn().mockRejectedValue(failure), {
    userId: "private-user",
  });

  await expect(
    createProviderRateLimitFetch("kaya", fetchFn)("https://api.example.com"),
  ).rejects.toMatchObject({ name: "ProviderRequestTimeoutError", cause: failure });
  expect(addTimeout).toHaveBeenCalledExactlyOnceWith(1, { provider: "kaya" });
});

it("counts a request deadline and preserves unrelated failures and caller aborts", async () => {
  const timeout = vi.spyOn(AbortSignal, "timeout");
  const deadline = AbortSignal.abort(new DOMException("Deadline reached", "TimeoutError"));
  const requestError = new Error("unexpected request failure");
  const fetchFn = createProviderRateLimitFetch("openbeta", async (_input, init) => {
    init?.signal?.throwIfAborted();
    throw requestError;
  });
  try {
    timeout.mockReturnValueOnce(deadline);
    await expect(fetchFn("https://api.example.com")).rejects.toBeInstanceOf(
      ProviderRequestTimeoutError,
    );
    await expect(fetchFn("https://api.example.com")).rejects.toBe(requestError);
    const abort = AbortSignal.abort(new DOMException("Caller cancelled", "AbortError"));
    await expect(fetchFn("https://api.example.com", { signal: abort })).rejects.toBe(abort.reason);
    expect(addTimeout).toHaveBeenCalledExactlyOnceWith(1, { provider: "openbeta" });
  } finally {
    timeout.mockRestore();
  }
});

it.each(["strava", "wahoo"])(
  "records %s credentials expiring during a request",
  async (providerId) => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-10-08T14:00:00Z"));
    try {
      const fetchFn = createProviderRateLimitFetch(providerId, async () => {
        vi.setSystemTime(new Date("2026-10-08T14:00:16Z"));
        return Response.json(
          { errors: [{ code: "expired", resource: "AccessToken", field: "access_token" }] },
          { status: 401 },
        );
      });
      await runWithTokenUser("user", async () => {
        reportProviderAuthDiagnostic(providerId, "tokens_loaded", "user", {
          expiresAt: new Date("2026-10-08T14:00:10Z"),
          refreshToken: "refresh-secret",
        });
        await fetchFn("https://api.example.com/me");
      });
      const diagnostic = JSON.parse(warn.mock.calls[0]?.[0].replace("[provider-diagnostics] ", ""));
      expect(diagnostic).toMatchObject({
        tokenExpiresAt: "2026-10-08T14:00:10.000Z",
        tokenExpiresInSecondsAtRequestStart: 10,
        tokenExpiresInSecondsAtResponse: -6,
        hasRefreshToken: true,
        requestStartedAt: "2026-10-08T14:00:00.000Z",
        requestDurationMs: 16000,
      });
      expect(JSON.stringify(warn.mock.calls)).not.toContain("refresh-secret");
    } finally {
      vi.useRealTimers();
    }
  },
);

it("does not attach another user's credential metadata to an explicit-user request", async () => {
  await runWithTokenUser("context-user", async () => {
    reportProviderAuthDiagnostic("peloton", "tokens_loaded", "context-user", {
      expiresAt: new Date("2026-10-08T22:00:00Z"),
      refreshToken: "private-refresh-token",
    });
    const fetchFn = createProviderRateLimitFetch(
      "peloton",
      vi.fn().mockResolvedValue(new Response(null, { status: 401 })),
      { userId: "explicit-user" },
    );
    await fetchFn("https://api.example.com/me");
    const diagnostic = JSON.parse(warn.mock.calls[0]?.[0].replace("[provider-diagnostics] ", ""));
    expect(diagnostic.userId).toBe("explicit-user");
    expect(diagnostic.tokenExpiresAt).toBeUndefined();
  });
});

it("keeps the loaded expiry when a credential save rolls back", async () => {
  await runWithTokenUser("user", async () => {
    reportProviderAuthDiagnostic("wahoo", "tokens_loaded", "user", {
      expiresAt: new Date("2026-10-08T20:00:00Z"),
      refreshToken: null,
    });
    await expect(
      runTransactionEffects(async () => {
        reportProviderAuthDiagnostic("wahoo", "tokens_saved", "user", {
          expiresAt: new Date("2026-10-08T22:00:00Z"),
          refreshToken: null,
        });
        throw new Error("rollback");
      }),
    ).rejects.toThrow("rollback");
    const fetchFn = createProviderRateLimitFetch(
      "wahoo",
      vi.fn().mockResolvedValue(new Response(null, { status: 401 })),
    );
    await fetchFn("https://api.example.com/me");
    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining('"tokenExpiresAt":"2026-10-08T20:00:00.000Z"'),
    );
  });
});
