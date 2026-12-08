import { once } from "node:events";
import { HttpResponse, http } from "msw";
import { setupServer } from "msw/node";
import { afterEach, describe, expect, it, vi } from "vitest";
import { admissionDelayMs, createInitialAdaptiveState } from "./adaptive-rate-limit.ts";
import {
  createRateLimitAwareFetch,
  fetchWithRateLimitHandling,
  isProviderConnectFailure,
  isServiceUnavailableStatus,
  observedServiceUnavailableStatus,
  PROVIDER_HTTP_REQUEST_TIMEOUT_MS,
  ProviderRateLimitError,
  ProviderRequestTimeoutError,
  ProviderServiceUnavailableError,
  parseRetryAfterHeader,
} from "./rate-limit.ts";
import type { AdaptiveRateLimitStore } from "./rate-limit-types.ts";

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

it.each([
  { status: 429, description: "rate limit exceeded" },
  { status: 502, description: "service unavailable" },
])(
  "keeps HTTP $status messages actionable and response bodies diagnostic",
  async ({ status, description }) => {
    const body = "<!DOCTYPE html><html>upstream error page</html>";
    const providerFetch = createRateLimitAwareFetch(async () => response(status, body, "30"), {
      providerId: "openbeta",
    });
    await expect(providerFetch("https://api.openbeta.io")).rejects.toMatchObject({
      message: `openbeta API ${description} (${status}). Try again later.`,
      responseBody: body,
      statusCode: status,
      retryAfterSeconds: 30,
    });
  },
);

it.each([200, 400, 429, 499, 600])("does not classify HTTP %s as a server error", (status) => {
  expect(isServiceUnavailableStatus(status)).toBe(false);
});

it("honors caller cancellation while the service-unavailable observer is pending", async () => {
  const controller = new AbortController();
  const started = new AbortController();
  const release = new AbortController();
  const fetchFn = createRateLimitAwareFetch(async () => new Response(null, { status: 503 }), {
    providerId: "example",
    onServiceUnavailable: async () => {
      started.abort();
      await once(release.signal, "abort");
    },
  });
  const ready = once(started.signal, "abort");
  const rejection = fetchFn("https://example.com/data", { signal: controller.signal }).catch(
    (error: unknown) => error,
  );
  try {
    await ready;
    const reason = new DOMException("Caller canceled", "AbortError");
    controller.abort(reason);
    await expect(
      Promise.race([rejection, new Promise((resolve) => setImmediate(resolve))]),
    ).resolves.toBe(reason);
  } finally {
    release.abort();
    await rejection;
  }
});

it("honors cancellation triggered inside the observer", async () => {
  const controller = new AbortController();
  const reason = new DOMException("Canceled by the caller", "AbortError");
  const fetchFn = createRateLimitAwareFetch(async () => new Response(null, { status: 503 }), {
    providerId: "example",
    onServiceUnavailable: async () => {
      controller.abort(reason);
    },
  });

  await expect(fetchFn("https://example.com/data", { signal: controller.signal })).rejects.toBe(
    reason,
  );
});

it("removes the cancellation listener after an async observer settles normally", async () => {
  const signal = new AbortController().signal;
  const addListener = vi.spyOn(signal, "addEventListener");
  const removeListener = vi.spyOn(signal, "removeEventListener");
  await expect(
    fetchWithRateLimitHandling(
      async () => new Response(null, { status: 503 }),
      "https://example.com/data",
      { signal },
      {
        createRateLimitError: () => new Error("Rate limited"),
        onServiceUnavailable: async () => {},
      },
    ),
  ).rejects.toBeInstanceOf(ProviderServiceUnavailableError);
  expect(addListener).toHaveBeenCalledOnce();
  expect(removeListener).toHaveBeenCalledExactlyOnceWith("abort", addListener.mock.calls[0][1]);
});

it("observes HTTP responses before classification without consuming their body", async () => {
  const onResponse = vi.fn();
  const response = new Response("limited", { status: 429 });
  const fetchFn = createRateLimitAwareFetch(vi.fn().mockResolvedValue(response), {
    providerId: "example",
    onResponse,
  });
  await expect(fetchFn("https://api.example.com/data")).rejects.toBeInstanceOf(
    ProviderRateLimitError,
  );
  expect(onResponse).toHaveBeenCalledWith(
    response,
    "https://api.example.com/data",
    expect.any(Object),
    expect.any(Number),
  );
});

it("retains the observed status only for errors from a provider HTTP response", async () => {
  const endpoint = "https://api.example.com/data";
  const server = setupServer(
    http.get(endpoint, () => HttpResponse.text("unavailable", { status: 503 })),
  );
  const onResponse = vi.fn();
  const onServiceUnavailable = vi.fn();
  server.listen({ onUnhandledFrame: "error" });
  const fetchFn = createRateLimitAwareFetch(globalThis.fetch, {
    providerId: "example",
    onResponse,
    onServiceUnavailable,
  });

  try {
    const error = await fetchFn(endpoint).catch((failure: unknown) => failure);

    expect(error).toBeInstanceOf(ProviderServiceUnavailableError);
    if (!(error instanceof ProviderServiceUnavailableError))
      throw new Error("Expected provider error");
    expect(observedServiceUnavailableStatus(error)).toBe(503);
    expect(onResponse).toHaveBeenCalledOnce();
    expect(onServiceUnavailable).toHaveBeenCalledExactlyOnceWith(
      error,
      onResponse.mock.calls[0][0],
    );
  } finally {
    server.close();
  }
  expect(
    observedServiceUnavailableStatus(
      new ProviderServiceUnavailableError({
        message: "local failure",
        providerId: "example",
        statusCode: 503,
        responseBody: "",
      }),
    ),
  ).toBeUndefined();
});

it("awaits an asynchronous response observer before returning the readable response", async () => {
  let observationCompleted = false;
  const original = Response.json({ error: "invalid_token" }, { status: 401 });
  const fetchFn = createRateLimitAwareFetch(async () => original, {
    providerId: "example",
    async onResponse(response) {
      expect(await response.clone().json()).toEqual({ error: "invalid_token" });
      observationCompleted = true;
    },
  });
  const result = await fetchFn("https://api.example.com/me");
  expect(observationCompleted).toBe(true);
  expect(await result.json()).toEqual({ error: "invalid_token" });
});

it("awaits the service-unavailable observer before delivering the HTTP failure", async () => {
  const endpoint = "https://api.example.com/data";
  const server = setupServer(
    http.get(endpoint, () => HttpResponse.text("unavailable", { status: 503 })),
  );
  const releaseObserver = new AbortController();
  const started = new AbortController();
  const rejection = vi.fn();
  server.listen({ onUnhandledFrame: "error" });
  try {
    const fetchFn = createRateLimitAwareFetch(globalThis.fetch, {
      providerId: "example",
      onServiceUnavailable: async () => {
        started.abort();
        await once(releaseObserver.signal, "abort");
      },
    });
    const observerStarted = once(started.signal, "abort");
    const result = fetchFn(endpoint).catch(rejection);
    await observerStarted;
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(rejection).not.toHaveBeenCalled();
    releaseObserver.abort();
    await result;
    expect(rejection).toHaveBeenCalledWith(expect.any(ProviderServiceUnavailableError));
  } finally {
    releaseObserver.abort();
    server.close();
  }
});

it.each([new TypeError("response body truncated"), "stream closed unexpectedly"])(
  "delivers response status to the observer when the body rejects with %s",
  async (bodyFailure) => {
    const body = new ReadableStream({ start: (controller) => controller.error(bodyFailure) });
    const response = new Response(body, { status: 503 });
    const onServiceUnavailable = vi.fn();
    const fetchFn = createRateLimitAwareFetch(async () => response, {
      providerId: "example",
      onServiceUnavailable,
    });

    await expect(fetchFn("https://api.example.com/data")).rejects.toBe(bodyFailure);
    expect(onServiceUnavailable).toHaveBeenCalledExactlyOnceWith(
      bodyFailure instanceof Error ? bodyFailure : expect.objectContaining({ cause: bodyFailure }),
      response,
      true,
    );
  },
);

function createMockAdaptiveStore(): AdaptiveRateLimitStore & {
  awaitAdmission: CallableVitestMock;
  recordSuccess: CallableVitestMock;
  recordRateLimit: CallableVitestMock;
  getLearnedCooldownSeconds: CallableVitestMock;
} {
  return {
    awaitAdmission: vi.fn().mockResolvedValue(undefined),
    recordSuccess: vi.fn().mockResolvedValue(undefined),
    recordRateLimit: vi.fn().mockResolvedValue(undefined),
    getLearnedCooldownSeconds: vi.fn().mockResolvedValue(null),
  };
}

class TestRateLimitError extends ProviderRateLimitError {
  constructor(response: Response, body: string) {
    const retryAfterHeader = response.headers.get("Retry-After");
    const retryAfterSeconds = retryAfterHeader ? Number.parseInt(retryAfterHeader, 10) : null;
    super({
      message: `limited ${response.status}: ${body}`,
      providerId: "test-provider",
      statusCode: response.status,
      responseBody: body,
      scope: "user",
      userId: "user-1",
      retryAfterSeconds,
    });
    this.name = "TestRateLimitError";
  }
}

function response(status: number, body = "body", retryAfterSeconds?: string): Response {
  return new Response(body, {
    status,
    headers: retryAfterSeconds ? { "Retry-After": retryAfterSeconds } : undefined,
  });
}

describe("fetchWithRateLimitHandling", () => {
  it("returns successful responses without retrying", async () => {
    const fetchFn = vi.fn<typeof globalThis.fetch>();
    fetchFn.mockResolvedValueOnce(response(200, "ok"));

    const result = await fetchWithRateLimitHandling(
      fetchFn,
      "https://api.example.com/data",
      undefined,
      {
        createRateLimitError: (limitedResponse, body) =>
          new TestRateLimitError(limitedResponse, body),
      },
    );

    expect(result.status).toBe(200);
    expect(await result.text()).toBe("ok");
    expect(fetchFn).toHaveBeenCalledTimes(1);
    expect(fetchFn).toHaveBeenCalledWith("https://api.example.com/data");
  });

  it("passes request init through to the underlying fetch", async () => {
    const fetchFn = vi.fn<typeof globalThis.fetch>();
    fetchFn.mockResolvedValueOnce(response(201, "created"));
    const init: RequestInit = {
      method: "POST",
      headers: { Authorization: "Bearer token" },
      body: "payload",
    };

    const result = await fetchWithRateLimitHandling(fetchFn, "https://api.example.com/data", init, {
      createRateLimitError: (limitedResponse, body) =>
        new TestRateLimitError(limitedResponse, body),
    });

    expect(result.status).toBe(201);
    expect(fetchFn).toHaveBeenCalledWith("https://api.example.com/data", init);
  });

  it("throws a provider rate-limit error immediately on 429", async () => {
    const fetchFn = vi.fn<typeof globalThis.fetch>();
    fetchFn.mockResolvedValueOnce(response(429, "limited", "5"));

    const error = await fetchWithRateLimitHandling(
      fetchFn,
      "https://api.example.com/data",
      undefined,
      {
        createRateLimitError: (limitedResponse, body) =>
          new TestRateLimitError(limitedResponse, body),
      },
    ).catch((caughtError: unknown) => caughtError);

    expect(error).toBeInstanceOf(TestRateLimitError);
    expect(error).toBeInstanceOf(ProviderRateLimitError);
    expect(error).toHaveProperty("message", "limited 429: limited");
    expect(error).toHaveProperty("providerId", "test-provider");
    expect(error).toHaveProperty("statusCode", 429);
    expect(error).toHaveProperty("responseBody", "limited");
    expect(error).toHaveProperty("scope", "user");
    expect(error).toHaveProperty("userId", "user-1");
    expect(error).toHaveProperty("retryAfterSeconds", 5);
    expect(fetchFn).toHaveBeenCalledTimes(1);
  });

  it("throws a provider service-unavailable error immediately on 503", async () => {
    const fetchFn = vi.fn<typeof globalThis.fetch>();
    fetchFn.mockResolvedValueOnce(response(503, "service down", "5"));

    const error = await fetchWithRateLimitHandling(
      fetchFn,
      "https://api.example.com/data",
      undefined,
      {
        createRateLimitError: (limitedResponse, body) =>
          new TestRateLimitError(limitedResponse, body),
      },
    ).catch((caughtError: unknown) => caughtError);

    expect(error).toBeInstanceOf(ProviderServiceUnavailableError);
    expect(error).toHaveProperty("providerId", "unknown");
    expect(error).toHaveProperty("statusCode", 503);
    expect(error).toHaveProperty("responseBody", "service down");
    expect(error).toHaveProperty("retryAfterSeconds", 5);
    expect(fetchFn).toHaveBeenCalledTimes(1);
  });

  it("stores explicit provider rate-limit error options", () => {
    const error = new ProviderRateLimitError({
      message: "limited",
      providerId: "example",
      statusCode: 429,
      responseBody: "body",
      scope: "user",
      userId: "user-1",
      retryAfterSeconds: 30,
    });

    expect(error.name).toBe("ProviderRateLimitError");
    expect(error.message).toBe("limited");
    expect(error.providerId).toBe("example");
    expect(error.statusCode).toBe(429);
    expect(error.responseBody).toBe("body");
    expect(error.scope).toBe("user");
    expect(error.userId).toBe("user-1");
    expect(error.retryAfterSeconds).toBe(30);
  });

  it("defaults missing provider rate-limit error options", () => {
    const error = new ProviderRateLimitError({
      message: "limited",
      providerId: "example",
      statusCode: 429,
      responseBody: "body",
    });

    expect(error.scope).toBe("provider");
    expect(error.userId).toBeNull();
    expect(error.retryAfterSeconds).toBeNull();
  });

  it("creates a fetch wrapper that throws the common provider rate-limit error by default", async () => {
    const fetchFn = vi.fn<typeof globalThis.fetch>().mockResolvedValue(response(429, "limited"));
    const rateLimitFetch = createRateLimitAwareFetch(fetchFn, {
      providerId: "example",
      scope: "user",
      userId: "user-2",
    });

    const error = await rateLimitFetch("https://api.example.com/data").catch(
      (caughtError: unknown) => caughtError,
    );

    expect(error).toBeInstanceOf(ProviderRateLimitError);
    expect(error).toHaveProperty("providerId", "example");
    expect(error).toHaveProperty("statusCode", 429);
    expect(error).toHaveProperty("responseBody", "limited");
    expect(error).toHaveProperty("scope", "user");
    expect(error).toHaveProperty("userId", "user-2");
    expect(fetchFn).toHaveBeenCalledTimes(1);
  });

  it("creates a fetch wrapper that throws the common provider service-unavailable error", async () => {
    const fetchFn = vi.fn<typeof globalThis.fetch>().mockResolvedValue(response(503, "down"));
    const rateLimitFetch = createRateLimitAwareFetch(fetchFn, {
      providerId: "example",
      scope: "user",
      userId: "user-2",
    });

    const error = await rateLimitFetch("https://api.example.com/data").catch(
      (caughtError: unknown) => caughtError,
    );

    expect(error).toBeInstanceOf(ProviderServiceUnavailableError);
    expect(error).toHaveProperty("providerId", "example");
    expect(error).toHaveProperty("statusCode", 503);
    expect(error).toHaveProperty("responseBody", "down");
    expect(error).toHaveProperty("scope", "user");
    expect(error).toHaveProperty("userId", "user-2");
    expect(fetchFn).toHaveBeenCalledTimes(1);
  });

  it("aborts a provider request at the canonical deadline", async () => {
    const timeoutController = new AbortController();
    const timeoutSpy = vi.spyOn(AbortSignal, "timeout").mockReturnValue(timeoutController.signal);
    const fetchFn = vi.fn<typeof globalThis.fetch>(
      (_input, init) =>
        new Promise<Response>((_resolve, reject) => {
          const signal = init?.signal;
          if (!signal) {
            reject(new Error("Expected provider request timeout signal"));
            return;
          }
          signal.addEventListener("abort", () => reject(signal.reason), { once: true });
        }),
    );
    const rateLimitFetch = createRateLimitAwareFetch(fetchFn, {
      providerId: "example",
      scope: "user",
      userId: "user-2",
    });

    const result = rateLimitFetch("https://api.example.com/data").catch(
      (caughtError: unknown) => caughtError,
    );
    const timeoutReason = new DOMException("Timed out", "TimeoutError");
    timeoutController.abort(timeoutReason);
    const error = await result;

    expect(timeoutSpy).toHaveBeenCalledWith(PROVIDER_HTTP_REQUEST_TIMEOUT_MS);
    expect(error).toBeInstanceOf(ProviderRequestTimeoutError);
    expect(error).toHaveProperty("cause", timeoutReason);
    expect(error).toMatchObject({
      code: "ETIMEDOUT",
      providerId: "example",
      scope: "user",
      timeoutMs: PROVIDER_HTTP_REQUEST_TIMEOUT_MS,
      userId: "user-2",
    });
  });

  it("preserves caller cancellation instead of reporting a provider timeout", async () => {
    const timeoutController = new AbortController();
    vi.spyOn(AbortSignal, "timeout").mockReturnValue(timeoutController.signal);
    const fetchFn = vi.fn<typeof globalThis.fetch>(
      (_input, init) =>
        new Promise<Response>((_resolve, reject) => {
          const signal = init?.signal;
          if (!signal) {
            reject(new Error("Expected combined provider request signal"));
            return;
          }
          signal.addEventListener("abort", () => reject(signal.reason), { once: true });
        }),
    );
    const rateLimitFetch = createRateLimitAwareFetch(fetchFn, {
      providerId: "example",
    });
    const callerController = new AbortController();
    const callerError = new DOMException("Caller cancelled", "AbortError");

    const result = rateLimitFetch("https://api.example.com/data", {
      signal: callerController.signal,
    }).catch((caughtError: unknown) => caughtError);
    callerController.abort(callerError);

    await expect(result).resolves.toBe(callerError);
  });
  it("treats every HTTP 5xx as a service-unavailable response", async () => {
    for (let statusCode = 500; statusCode <= 599; statusCode++) {
      const fetchFn = vi.fn<typeof globalThis.fetch>().mockResolvedValue(response(statusCode));
      const rateLimitFetch = createRateLimitAwareFetch(fetchFn, {
        providerId: "example",
      });

      const error = await rateLimitFetch("https://api.example.com/data").catch(
        (caughtError: unknown) => caughtError,
      );

      expect(error).toBeInstanceOf(ProviderServiceUnavailableError);
      expect(error).toHaveProperty("statusCode", statusCode);
    }
  });

  it("wraps undici connect timeouts as provider request timeouts (DOFEK-SERVER-4A)", async () => {
    const cause = Object.assign(new Error("connect ETIMEDOUT"), { code: "ETIMEDOUT" });
    const fetchError = new TypeError("fetch failed", { cause });
    const fetchFn = vi.fn<typeof globalThis.fetch>().mockRejectedValue(fetchError);
    const rateLimitFetch = createRateLimitAwareFetch(fetchFn, {
      providerId: "withings",
    });

    const error = await rateLimitFetch("https://wbsapi.withings.net/measure").catch(
      (caughtError: unknown) => caughtError,
    );

    expect(error).toBeInstanceOf(ProviderRequestTimeoutError);
    expect(error).toHaveProperty("providerId", "withings");
    expect(isProviderConnectFailure(error)).toBe(true);
  });

  it("returns HTTP 499 by default and classifies opted-in HTTP 499 as unavailable", async () => {
    const defaultFetchFn = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValue(response(499, "custom error"));
    const defaultFetch = createRateLimitAwareFetch(defaultFetchFn, {
      providerId: "example",
    });

    const defaultResponse = await defaultFetch("https://api.example.com/data");

    expect(defaultResponse.status).toBe(499);
    expect(await defaultResponse.text()).toBe("custom error");

    const configuredFetchFn = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValue(response(499, "custom error"));
    const configuredFetch = createRateLimitAwareFetch(configuredFetchFn, {
      providerId: "example",
      additionalServiceUnavailableStatusCodes: [499],
    });

    const error = await configuredFetch("https://api.example.com/data").catch(
      (caughtError: unknown) => caughtError,
    );

    expect(error).toBeInstanceOf(ProviderServiceUnavailableError);
    expect(error).toHaveProperty("statusCode", 499);
  });

  it("uses provider scope and null user by default in wrapper errors", async () => {
    const fetchFn = vi.fn<typeof globalThis.fetch>().mockResolvedValue(response(429, "limited"));
    const rateLimitFetch = createRateLimitAwareFetch(fetchFn, {
      providerId: "example",
    });

    const error = await rateLimitFetch("https://api.example.com/data").catch(
      (caughtError: unknown) => caughtError,
    );

    expect(error).toBeInstanceOf(ProviderRateLimitError);
    expect(error).toHaveProperty("scope", "provider");
    expect(error).toHaveProperty("userId", null);
    expect(error).toHaveProperty("retryAfterSeconds", null);
  });

  it("parses Retry-After dates in default wrapper errors", async () => {
    vi.setSystemTime(new Date("2026-06-02T12:00:00Z"));
    const fetchFn = vi.fn<typeof globalThis.fetch>().mockResolvedValue(
      new Response("limited", {
        status: 429,
        headers: { "Retry-After": "Tue, 02 Jun 2026 12:00:05 GMT" },
      }),
    );
    const rateLimitFetch = createRateLimitAwareFetch(fetchFn, {
      providerId: "example",
    });

    const error = await rateLimitFetch("https://api.example.com/data").catch(
      (caughtError: unknown) => caughtError,
    );

    expect(error).toBeInstanceOf(ProviderRateLimitError);
    expect(error).toHaveProperty("retryAfterSeconds", 5);
    vi.useRealTimers();
  });

  it("parses numeric Retry-After seconds in default wrapper errors", async () => {
    const fetchFn = vi.fn<typeof globalThis.fetch>().mockResolvedValue(
      new Response("limited", {
        status: 429,
        headers: { "Retry-After": "5" },
      }),
    );
    const rateLimitFetch = createRateLimitAwareFetch(fetchFn, {
      providerId: "example",
    });

    const error = await rateLimitFetch("https://api.example.com/data").catch(
      (caughtError: unknown) => caughtError,
    );

    expect(error).toBeInstanceOf(ProviderRateLimitError);
    expect(error).toHaveProperty("retryAfterSeconds", 5);
  });

  it("accepts a zero-second Retry-After header in default wrapper errors", async () => {
    const fetchFn = vi.fn<typeof globalThis.fetch>().mockResolvedValue(
      new Response("limited", {
        status: 429,
        headers: { "Retry-After": "0" },
      }),
    );
    const rateLimitFetch = createRateLimitAwareFetch(fetchFn, {
      providerId: "example",
    });

    const error = await rateLimitFetch("https://api.example.com/data").catch(
      (caughtError: unknown) => caughtError,
    );

    expect(error).toBeInstanceOf(ProviderRateLimitError);
    expect(error).toHaveProperty("retryAfterSeconds", 0);
  });

  it("clamps past Retry-After dates to zero seconds", async () => {
    vi.setSystemTime(new Date("2026-06-02T12:00:00Z"));
    const fetchFn = vi.fn<typeof globalThis.fetch>().mockResolvedValue(
      new Response("limited", {
        status: 429,
        headers: { "Retry-After": "Tue, 02 Jun 2026 11:59:59 GMT" },
      }),
    );
    const rateLimitFetch = createRateLimitAwareFetch(fetchFn, {
      providerId: "example",
    });

    const error = await rateLimitFetch("https://api.example.com/data").catch(
      (caughtError: unknown) => caughtError,
    );

    expect(error).toBeInstanceOf(ProviderRateLimitError);
    expect(error).toHaveProperty("retryAfterSeconds", 0);
    vi.useRealTimers();
  });

  it("ignores invalid Retry-After values in default wrapper errors", async () => {
    const fetchFn = vi.fn<typeof globalThis.fetch>().mockResolvedValue(
      new Response("limited", {
        status: 429,
        headers: { "Retry-After": "not a retry date" },
      }),
    );
    const rateLimitFetch = createRateLimitAwareFetch(fetchFn, {
      providerId: "example",
    });

    const error = await rateLimitFetch("https://api.example.com/data").catch(
      (caughtError: unknown) => caughtError,
    );

    expect(error).toBeInstanceOf(ProviderRateLimitError);
    expect(error).toHaveProperty("retryAfterSeconds", null);
  });

  it("uses a custom wrapper rate-limit error factory when provided", async () => {
    const fetchFn = vi.fn<typeof globalThis.fetch>().mockResolvedValue(response(429, "limited"));
    const createRateLimitError = vi.fn((limitedResponse: Response, body: string) => {
      return new TestRateLimitError(limitedResponse, body);
    });
    const rateLimitFetch = createRateLimitAwareFetch(fetchFn, {
      providerId: "example",
      createRateLimitError,
    });

    const error = await rateLimitFetch("https://api.example.com/data").catch(
      (caughtError: unknown) => caughtError,
    );

    expect(error).toBeInstanceOf(TestRateLimitError);
    expect(createRateLimitError).toHaveBeenCalledOnce();
    expect(createRateLimitError).toHaveBeenCalledWith(expect.any(Response), "limited");
  });

  it("does not wrap an already rate-limit-aware fetch twice", () => {
    const fetchFn = vi.fn<typeof globalThis.fetch>().mockResolvedValue(response(200, "ok"));
    const rateLimitFetch = createRateLimitAwareFetch(fetchFn, {
      providerId: "example",
    });

    const wrappedAgain = createRateLimitAwareFetch(rateLimitFetch, {
      providerId: "example",
    });

    expect(wrappedAgain).toBe(rateLimitFetch);
  });

  it("prepares the request after adaptive admission and before its single deadline", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const stages: string[] = [];
    const originalTimeout = AbortSignal.timeout;
    const timeout = vi.spyOn(AbortSignal, "timeout").mockImplementation((milliseconds) => {
      stages.push("deadline");
      return originalTimeout(milliseconds);
    });
    try {
      vi.setSystemTime(new Date("2026-10-16T13:00:00Z"));
      const expiry = Date.now() + 180_000;
      const state = {
        ...createInitialAdaptiveState("example", "user", "user-9", Date.now() - 60_000),
        inferredBudget: 10,
        requestCount: 8,
      };
      const adaptiveStore = createMockAdaptiveStore();
      adaptiveStore.awaitAdmission.mockImplementation(async () => {
        stages.push("admission");
        vi.setSystemTime(Date.now() + admissionDelayMs(state, Date.now()));
      });
      const fetchFn = createRateLimitAwareFetch(
        async (_input, init) => {
          stages.push("fetch");
          return new Response(new Headers(init?.headers).get("Authorization"), { status: 200 });
        },
        {
          providerId: "example",
          adaptiveStore,
          async prepareRequest(_input, init) {
            stages.push("prepare");
            const headers = new Headers(init?.headers);
            headers.set("Authorization", Date.now() >= expiry ? "Bearer fresh" : "Bearer stale");
            return { ...init, headers };
          },
        },
      );

      expect(await (await fetchFn("https://api.example.com/data")).text()).toBe("Bearer fresh");
      expect(stages).toEqual(["admission", "prepare", "deadline", "fetch"]);
      expect(timeout).toHaveBeenCalledTimes(1);
    } finally {
      timeout.mockRestore();
      vi.useRealTimers();
    }
  });

  it("derives isolated preparation without losing an existing wrapper's policy or observers", async () => {
    const adaptiveStore = createMockAdaptiveStore();
    const observations: Array<{ authorization: string | null; baseHeader: string | null }> = [];
    const timeout = vi.spyOn(AbortSignal, "timeout");
    try {
      const original = createRateLimitAwareFetch(async () => new Response("ok"), {
        providerId: "original",
        scope: "user",
        userId: "user-9",
        adaptiveStore,
        async prepareRequest(_input, init) {
          const headers = new Headers(init?.headers);
          headers.set("X-Base", "preserved");
          return { ...init, headers };
        },
        async onResponse(_response, _input, init) {
          const headers = new Headers(init?.headers);
          observations.push({
            authorization: headers.get("Authorization"),
            baseHeader: headers.get("X-Base"),
          });
        },
      });
      const clients = ["first", "second"].map((token) =>
        createRateLimitAwareFetch(original, {
          providerId: "ignored",
          async prepareRequest(_input, init) {
            const headers = new Headers(init?.headers);
            headers.set("Authorization", `Bearer ${token}`);
            return { ...init, headers };
          },
        }),
      );
      for (const client of [clients[0], clients[1], clients[0], original]) {
        if (!client) throw new Error("Expected a prepared client");
        await client("https://api.example.com/data");
      }

      expect(observations).toEqual([
        { authorization: "Bearer first", baseHeader: "preserved" },
        { authorization: "Bearer second", baseHeader: "preserved" },
        { authorization: "Bearer first", baseHeader: "preserved" },
        { authorization: null, baseHeader: "preserved" },
      ]);
      expect(adaptiveStore.awaitAdmission).toHaveBeenCalledTimes(4);
      expect(adaptiveStore.awaitAdmission).toHaveBeenCalledWith("original", "user", "user-9");
      expect(adaptiveStore.recordSuccess).toHaveBeenCalledTimes(4);
      expect(timeout).toHaveBeenCalledTimes(4);
    } finally {
      timeout.mockRestore();
    }
  });

  it("preserves caller cancellation through prepared request headers", async () => {
    const controller = new AbortController();
    const fetchFn = createRateLimitAwareFetch(
      async (_input, init) => {
        expect(new Headers(init?.headers).get("X-Caller")).toBe("preserved");
        expect(init?.method).toBe("POST");
        expect(init?.body).toBe("payload");
        controller.abort(new DOMException("Cancelled", "AbortError"));
        init?.signal?.throwIfAborted();
        return new Response("must not complete");
      },
      {
        providerId: "example",
        async prepareRequest(_input, init) {
          const headers = new Headers(init?.headers);
          headers.set("Authorization", "Bearer current");
          return { ...init, headers };
        },
      },
    );

    await expect(
      fetchFn("https://api.example.com/data", {
        signal: controller.signal,
        method: "POST",
        body: "payload",
        headers: { "X-Caller": "preserved" },
      }),
    ).rejects.toMatchObject({ name: "AbortError", message: "Cancelled" });
  });

  it("propagates preparation failures before starting the request deadline", async () => {
    const failure = Object.assign(new Error("Credential request failed"), { code: "ETIMEDOUT" });
    const timeout = vi.spyOn(AbortSignal, "timeout");
    try {
      const fetchFn = createRateLimitAwareFetch(async () => new Response("must not send"), {
        providerId: "example",
        async prepareRequest() {
          throw failure;
        },
      });

      await expect(fetchFn("https://api.example.com/data")).rejects.toBe(failure);
      expect(timeout).not.toHaveBeenCalled();
    } finally {
      timeout.mockRestore();
    }
  });

  it("wraps the same source fetch independently per options (no cross-provider reuse)", async () => {
    // Many providers default to the shared globalThis.fetch; each must get its
    // own wrapper so a 429 reports the correct providerId, not the first caller's.
    const fetchFn = vi.fn<typeof globalThis.fetch>().mockResolvedValue(response(429, "limited"));

    const first = createRateLimitAwareFetch(fetchFn, { providerId: "first" });
    const second = createRateLimitAwareFetch(fetchFn, { providerId: "second" });

    const secondError = await second("https://api.example.com/data").catch(
      (caughtError: unknown) => caughtError,
    );
    expect(secondError).toHaveProperty("providerId", "second");
    expect(first).not.toBe(second);
  });

  it("awaits adaptive admission before calling fetch when a store is provided", async () => {
    const fetchFn = vi.fn<typeof globalThis.fetch>().mockResolvedValue(response(200, "ok"));
    const adaptiveStore = createMockAdaptiveStore();
    const rateLimitFetch = createRateLimitAwareFetch(fetchFn, {
      providerId: "example",
      scope: "user",
      userId: "user-9",
      adaptiveStore,
    });

    await rateLimitFetch("https://api.example.com/data");

    expect(adaptiveStore.awaitAdmission).toHaveBeenCalledOnce();
    expect(adaptiveStore.awaitAdmission).toHaveBeenCalledWith("example", "user", "user-9");
    expect(fetchFn).toHaveBeenCalledOnce();
  });

  it("records adaptive success with response headers on ok responses", async () => {
    const fetchFn = vi.fn<typeof globalThis.fetch>().mockResolvedValue(
      new Response("ok", {
        status: 200,
        headers: { "X-RateLimit-Limit": "100,1000" },
      }),
    );
    const adaptiveStore = createMockAdaptiveStore();
    const rateLimitFetch = createRateLimitAwareFetch(fetchFn, {
      providerId: "example",
      scope: "provider",
      adaptiveStore,
    });

    await rateLimitFetch("https://api.example.com/data");

    expect(adaptiveStore.recordSuccess).toHaveBeenCalledOnce();
    expect(adaptiveStore.recordSuccess).toHaveBeenCalledWith(
      "example",
      "provider",
      null,
      expect.any(Headers),
    );
  });

  it("does not record adaptive success when the response is not ok", async () => {
    const fetchFn = vi.fn<typeof globalThis.fetch>().mockResolvedValue(response(404, "missing"));
    const adaptiveStore = createMockAdaptiveStore();
    const rateLimitFetch = createRateLimitAwareFetch(fetchFn, {
      providerId: "example",
      adaptiveStore,
    });

    const result = await rateLimitFetch("https://api.example.com/data");

    expect(result.status).toBe(404);
    expect(adaptiveStore.recordSuccess).not.toHaveBeenCalled();
  });

  it("preserves a successful response when the caller handles adaptive accounting failure", async () => {
    const adaptiveStore = createMockAdaptiveStore();
    const failure = new Error("Adaptive store unavailable");
    adaptiveStore.recordSuccess.mockRejectedValue(failure);
    const onAdaptiveSuccessError = vi.fn();
    const fetchFn = createRateLimitAwareFetch(async () => Response.json({ ok: true }), {
      providerId: "example",
      adaptiveStore,
      onAdaptiveSuccessError,
    });
    const response = await fetchFn("https://example.com/data");
    await expect(response.json()).resolves.toEqual({ ok: true });
    expect(onAdaptiveSuccessError).toHaveBeenCalledExactlyOnceWith(failure);

    const defaultFetch = createRateLimitAwareFetch(async () => Response.json({ ok: true }), {
      providerId: "example",
      adaptiveStore,
    });
    await expect(defaultFetch("https://example.com/data")).rejects.toBe(failure);
  });

  it("records adaptive rate limits when a provider rate-limit error is thrown", async () => {
    const fetchFn = vi.fn<typeof globalThis.fetch>().mockResolvedValue(response(429, "limited"));
    const adaptiveStore = createMockAdaptiveStore();
    const rateLimitFetch = createRateLimitAwareFetch(fetchFn, {
      providerId: "example",
      scope: "user",
      userId: "user-9",
      adaptiveStore,
    });

    const error = await rateLimitFetch("https://api.example.com/data").catch(
      (caughtError: unknown) => caughtError,
    );

    expect(error).toBeInstanceOf(ProviderRateLimitError);
    expect(adaptiveStore.recordRateLimit).toHaveBeenCalledOnce();
    expect(adaptiveStore.recordRateLimit).toHaveBeenCalledWith(error);
  });

  it("does not record adaptive rate limits for service-unavailable responses", async () => {
    const fetchFn = vi.fn<typeof globalThis.fetch>().mockResolvedValue(response(503, "down"));
    const adaptiveStore = createMockAdaptiveStore();
    const rateLimitFetch = createRateLimitAwareFetch(fetchFn, {
      providerId: "example",
      adaptiveStore,
    });

    await rateLimitFetch("https://api.example.com/data").catch(() => undefined);

    expect(adaptiveStore.recordRateLimit).not.toHaveBeenCalled();
  });

  it("does not record adaptive rate limits for custom non-provider rate-limit errors", async () => {
    const fetchFn = vi.fn<typeof globalThis.fetch>().mockResolvedValue(response(429, "limited"));
    const adaptiveStore = createMockAdaptiveStore();
    const rateLimitFetch = createRateLimitAwareFetch(fetchFn, {
      providerId: "example",
      adaptiveStore,
      createRateLimitError: (_response, body) => new Error(`custom ${body}`),
    });

    await rateLimitFetch("https://api.example.com/data").catch(() => undefined);

    expect(adaptiveStore.recordRateLimit).not.toHaveBeenCalled();
  });
});

describe("parseRetryAfterHeader", () => {
  it.each(["10seconds", "1.5", "-5", "+5", "2026-06-02", "99999999999999999999"])(
    "rejects %s as neither delay-seconds nor an HTTP date",
    (header) => expect(parseRetryAfterHeader(header)).toBeNull(),
  );

  it.each(["5", " 5 "])("parses numeric seconds from %j", (header) => {
    expect(parseRetryAfterHeader(header)).toBe(5);
  });

  it("accepts zero seconds", () => {
    expect(parseRetryAfterHeader("0")).toBe(0);
  });

  it.each([
    "Tue, 02 Jun 2026 12:00:05 GMT",
    "  Tue, 02 Jun 2026 12:00:05 GMT  ",
    "Tuesday, 02-Jun-26 12:00:05 GMT",
    "Tue Jun  2 12:00:05 2026",
    "Tue Jun 02 12:00:05 2026",
  ])("parses the HTTP-date %s as UTC", (date) => {
    vi.setSystemTime(new Date("2026-06-02T12:00:00Z"));
    expect(parseRetryAfterHeader(date)).toBe(5);
    vi.useRealTimers();
  });

  it("clamps past HTTP-dates to zero", () => {
    vi.setSystemTime(new Date("2026-06-02T12:00:00Z"));
    expect(parseRetryAfterHeader("Tue, 02 Jun 2026 11:59:59 GMT")).toBe(0);
    vi.useRealTimers();
  });

  it("returns null for absent or unparseable values", () => {
    expect(parseRetryAfterHeader(null)).toBeNull();
    expect(parseRetryAfterHeader(undefined)).toBeNull();
    expect(parseRetryAfterHeader("not a retry date")).toBeNull();
  });

  it("rejects a numeric delay whose millisecond value overflows the Date range", () => {
    vi.setSystemTime(new Date("2026-06-02T12:00:00Z"));
    const overflowSeconds = Math.ceil((8_640_000_000_000_000 - Date.now()) / 1000) + 1;
    expect(parseRetryAfterHeader(String(overflowSeconds))).toBeNull();
  });

  it.each([
    "02 Jun 2026 12:00:05 GMT",
    "garbage Tue, 02 Jun 2026 12:00:05 GMT",
    "Tue Jun  2 12:00:05 2026 UTC",
    "Tue Jun Jun  2 12:00:05 2026",
    "Tue Jun  2 12:00:05 2026 junk",
    "Tue, 02 Jun 2026 12:00:05 UTC",
    "Tue, 02 Jun 2026 12:00:05 GMT junk",
  ])("rejects the malformed HTTP-date %s", (header) => {
    vi.setSystemTime(new Date("2026-06-02T12:00:00Z"));
    expect(parseRetryAfterHeader(header)).toBeNull();
  });
});
