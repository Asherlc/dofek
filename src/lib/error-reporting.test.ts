import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const posthogMocks = vi.hoisted(() => ({
  captureException: vi.fn(),
  register: vi.fn(),
  shutdown: vi.fn().mockResolvedValue(undefined),
}));

vi.mock("posthog-node", () => ({
  PostHog: vi.fn(function vitestConstructor() {
    return posthogMocks;
  }),
}));

vi.mock("@sentry/node", () => ({
  captureException: vi.fn().mockReturnValue("sentry-event-id"),
}));

describe("captureException dual reporting", () => {
  beforeEach(() => {
    vi.resetModules();
    vi.clearAllMocks();
    vi.unstubAllEnvs();
    delete process.env.DEPLOY_ENVIRONMENT;
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("reports to Sentry and PostHog in production", async () => {
    vi.stubEnv("DEPLOY_ENVIRONMENT", "production");
    const { initProductionPostHog } = await import("./posthog.ts");
    const { captureException } = await import("./error-reporting.ts");
    const { captureException: sentryCaptureException } = await import("@sentry/node");

    initProductionPostHog();
    const error = new Error("dual report");
    const eventId = captureException(error, { tags: { source: "test" } });

    expect(eventId).toBe("sentry-event-id");
    expect(sentryCaptureException).toHaveBeenCalledWith(error, { tags: { source: "test" } });
    expect(posthogMocks.captureException).toHaveBeenCalledWith(
      error,
      "dofek-server",
      expect.objectContaining({ tag_source: "test" }),
    );
  });

  it("only reports to Sentry when PostHog is not initialized", async () => {
    const { captureException } = await import("./error-reporting.ts");
    const { captureException: sentryCaptureException } = await import("@sentry/node");

    const error = new Error("sentry only");
    captureException(error);

    expect(sentryCaptureException).toHaveBeenCalledWith(error);
    expect(posthogMocks.captureException).not.toHaveBeenCalled();
  });

  it("keeps direct, wrapped, and aggregate provider timeouts out of exception tracking", async () => {
    vi.stubEnv("DEPLOY_ENVIRONMENT", "production");
    const { initProductionPostHog } = await import("./posthog.ts");
    const { captureException } = await import("./error-reporting.ts");
    const { captureException: sentryCaptureException } = await import("@sentry/node");
    const { ProviderRequestTimeoutError } = await import("@dofek/provider-http/rate-limit");
    const { CatalogueSearchError } = await import("@dofek/climbing-catalogue");
    initProductionPostHog();
    const timeout = new ProviderRequestTimeoutError({ providerId: "kaya", timeoutMs: 120_000 });
    const wrapped = new Error("request failed", { cause: timeout });
    const catalogue = new CatalogueSearchError([{ providerId: "kaya", error: wrapped }], []);

    captureException(timeout);
    captureException(wrapped);
    captureException(catalogue, { tags: { phase: "climbing-catalogue-refresh" } });
    captureException(new AggregateError([catalogue, timeout]));

    expect(sentryCaptureException).not.toHaveBeenCalled();
    expect(posthogMocks.captureException).not.toHaveBeenCalled();
  });

  it("reports mixed aggregates and preserves unclassified errors", async () => {
    const { captureException } = await import("./error-reporting.ts");
    const { captureException: sentryCaptureException } = await import("@sentry/node");
    const { ProviderRequestTimeoutError } = await import("@dofek/provider-http/rate-limit");
    const timeout = new ProviderRequestTimeoutError({ providerId: "kaya", timeoutMs: 120_000 });
    const invalidResponse = new SyntaxError("Invalid catalogue response");
    const cycle = new Error("Cyclic cause");
    cycle.cause = cycle;
    const cyclicTimeout = new ProviderRequestTimeoutError({
      providerId: "kaya",
      timeoutMs: 120_000,
    });
    const cyclicAggregate = new AggregateError([cyclicTimeout]);
    cyclicTimeout.cause = cyclicAggregate;
    const failures = [
      new AggregateError([timeout, invalidResponse]),
      new AggregateError([timeout], "another failure", { cause: invalidResponse }),
      new AggregateError([]),
      new Error("provider request timed out"),
      cycle,
      cyclicAggregate,
    ];

    for (const failure of failures) captureException(failure);

    expect(vi.mocked(sentryCaptureException).mock.calls).toEqual(failures.map((error) => [error]));
  });

  it("flattens capture context fields for PostHog", async () => {
    vi.stubEnv("DEPLOY_ENVIRONMENT", "production");
    const { initProductionPostHog } = await import("./posthog.ts");
    const { captureException } = await import("./error-reporting.ts");

    initProductionPostHog();
    const error = new Error("rich context");
    captureException(error, {
      tags: { source: "test", ignored: 42 },
      extra: { userId: "user-1" },
      contexts: { runtime: { name: "node", version: "20" } },
      fingerprint: ["sync", "failure"],
      level: "warning",
    });

    expect(posthogMocks.captureException).toHaveBeenCalledWith(
      error,
      "dofek-server",
      expect.objectContaining({
        tag_source: "test",
        userId: "user-1",
        contexts: { runtime: { name: "node", version: "20" } },
        fingerprint: ["sync", "failure"],
        level: "warning",
      }),
    );
    expect(posthogMocks.captureException).not.toHaveBeenCalledWith(
      error,
      "dofek-server",
      expect.objectContaining({ tag_ignored: 42 }),
    );
  });
});

describe("flattenCaptureContext", () => {
  beforeEach(() => {
    vi.resetModules();
    vi.clearAllMocks();
  });

  it("flattens string and function contexts", async () => {
    const { flattenCaptureContext } = await import("./error-reporting.ts");

    expect(flattenCaptureContext("hint")).toEqual({ captureContext: "string" });
    expect(flattenCaptureContext(() => undefined)).toEqual({ captureContext: "function" });
  });

  it("ignores null and other non-record contexts", async () => {
    const { flattenCaptureContext } = await import("./error-reporting.ts");

    expect(flattenCaptureContext(null)).toEqual({});
    expect(flattenCaptureContext(undefined)).toEqual({});
  });

  it("skips invalid nested context sections", async () => {
    const { flattenCaptureContext } = await import("./error-reporting.ts");

    expect(
      flattenCaptureContext({
        tags: ["ignored"],
        extra: "ignored",
        contexts: "ignored",
        fingerprint: "ignored",
        level: 1,
      }),
    ).toEqual({});
  });
});

describe("initProductionPostHog", () => {
  beforeEach(() => {
    vi.resetModules();
    vi.clearAllMocks();
    vi.unstubAllEnvs();
    delete process.env.DEPLOY_ENVIRONMENT;
  });

  it("does not initialize outside production deployments", async () => {
    vi.stubEnv("DEPLOY_ENVIRONMENT", "local");
    const { PostHog } = await import("posthog-node");
    const { initProductionPostHog } = await import("./posthog.ts");

    initProductionPostHog();
    expect(PostHog).not.toHaveBeenCalled();
  });

  it("initializes once in production with exception autocapture", async () => {
    vi.stubEnv("DEPLOY_ENVIRONMENT", "production");
    const { PostHog } = await import("posthog-node");
    const { initProductionPostHog } = await import("./posthog.ts");

    initProductionPostHog("dofek-test");
    initProductionPostHog("dofek-test");

    expect(PostHog).toHaveBeenCalledOnce();
    expect(PostHog).toHaveBeenCalledWith(
      "phc_GsvyihTLSXrWGKYYGz84m44nuT59kYEwEXNnI0JICtg",
      expect.objectContaining({
        host: "https://us.i.posthog.com",
        enableExceptionAutocapture: true,
      }),
    );
    expect(posthogMocks.register).toHaveBeenCalledWith({ service: "dofek-test" });
  });
});
