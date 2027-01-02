import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const posthogOptedOut = vi.hoisted(() => vi.fn(() => false));
vi.mock("posthog-js", () => ({ default: { has_opted_out_capturing: posthogOptedOut } }));

const httpBatchStreamLinkMock = vi.fn((options: unknown) => ({
  type: "stream",
  options,
}));
const httpBatchLinkMock = vi.fn((options: unknown) => ({
  type: "batch",
  options,
}));
const httpLinkMock = vi.fn((options: unknown) => ({
  type: "http",
  options,
}));
const splitLinkMock = vi.fn((options: unknown) => ({
  type: "split",
  options,
}));
const createClientMock = vi.fn(() => ({
  __type: "mock-client",
}));

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function isFunction(value: unknown): value is (...parameters: ReadonlyArray<unknown>) => unknown {
  return typeof value === "function";
}

function readObjectProperty(parent: unknown, key: string): unknown {
  if (!isRecord(parent)) {
    throw new Error("Expected an object while reading test value");
  }
  return Reflect.get(parent, key);
}

vi.mock("@trpc/client", async (importOriginal) => {
  const original = await importOriginal<typeof import("@trpc/client")>();
  return {
    ...original,
    httpBatchStreamLink: httpBatchStreamLinkMock,
    httpBatchLink: httpBatchLinkMock,
    httpLink: httpLinkMock,
    splitLink: splitLinkMock,
  };
});

vi.mock("@trpc/react-query", async (importOriginal) => {
  const original = await importOriginal<typeof import("@trpc/react-query")>();
  return {
    ...original,
    createTRPCReact: vi.fn(() => ({ createClient: createClientMock })),
  };
});

describe("createTRPCClient", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    posthogOptedOut.mockReturnValue(false);
  });
  beforeEach(() => {
    httpBatchStreamLinkMock.mockClear();
    httpBatchLinkMock.mockClear();
    httpLinkMock.mockClear();
    splitLinkMock.mockClear();
    createClientMock.mockClear();
    vi.unstubAllGlobals();
    vi.resetModules();
  });

  it("configures split link routing and shared link options", async () => {
    const { createTRPCClient } = await import("./trpc.ts");

    createTRPCClient();

    expect(httpBatchLinkMock).toHaveBeenCalledTimes(1);
    expect(httpLinkMock).toHaveBeenCalledTimes(1);
    expect(httpBatchStreamLinkMock).toHaveBeenCalledTimes(1);
    expect(splitLinkMock).toHaveBeenCalledTimes(2);
    expect(createClientMock).toHaveBeenCalledTimes(1);

    const mutationSplitOptions = splitLinkMock.mock.calls[1]?.[0];
    const querySplitOptions = splitLinkMock.mock.calls[0]?.[0];
    expect(mutationSplitOptions).toMatchObject({
      true: { type: "batch" },
      false: { type: "split" },
    });
    expect(querySplitOptions).toMatchObject({
      true: { type: "http" },
      false: { type: "stream" },
    });

    const mutationCondition = readObjectProperty(mutationSplitOptions, "condition");
    const queryCondition = readObjectProperty(querySplitOptions, "condition");
    expect(typeof mutationCondition).toBe("function");
    expect(typeof queryCondition).toBe("function");
    if (!isFunction(mutationCondition) || !isFunction(queryCondition)) {
      throw new Error("splitLink conditions must be functions");
    }
    expect(mutationCondition({ type: "mutation" })).toBe(true);
    expect(mutationCondition({ type: "query" })).toBe(false);
    expect(queryCondition({ type: "query", path: "recovery.workloadRatio" })).toBe(true);
    expect(queryCondition({ type: "query", path: "activitySensorRotation.timelinePage" })).toBe(
      true,
    );
    expect(queryCondition({ type: "mutation", path: "recovery.workloadRatio" })).toBe(false);
    expect(queryCondition({ type: "query", path: "processing.status" })).toBe(false);
    expect(queryCondition({ type: "query", path: "insights.compute" })).toBe(false);
    expect(queryCondition({ type: "query", path: "anomalyDetection.check" })).toBe(false);
    expect(queryCondition({ type: "query", path: "sync.providerStats" })).toBe(false);

    const batchLinkOptions = httpBatchLinkMock.mock.calls[0]?.[0];
    const httpLinkOptions = httpLinkMock.mock.calls[0]?.[0];
    const streamLinkOptions = httpBatchStreamLinkMock.mock.calls[0]?.[0];
    for (const linkOptions of [batchLinkOptions, httpLinkOptions, streamLinkOptions]) {
      expect(readObjectProperty(linkOptions, "url")).toBe("/api/trpc");
      expect(readObjectProperty(linkOptions, "methodOverride")).toBe("POST");
      const headers = readObjectProperty(linkOptions, "headers");
      expect(typeof headers).toBe("function");
      if (!isFunction(headers)) {
        throw new Error("Expected headers to be a function");
      }
      const headersResult = headers({ opList: [] });
      expect(headersResult).toHaveProperty("x-timezone");
      expect(typeof readObjectProperty(headersResult, "x-timezone")).toBe("string");
      const fetchImplementation = readObjectProperty(linkOptions, "fetch");
      expect(typeof fetchImplementation).toBe("function");
    }
  });

  it("reuses one credentials fetch across links, redirects only on 401, and guards raw 5xx", async () => {
    const fetchMock = vi
      .fn<(requestUrl: RequestInfo | URL, requestOptions?: RequestInit) => Promise<Response>>()
      .mockResolvedValueOnce(new Response(null, { status: 200 }))
      .mockResolvedValueOnce(new Response(null, { status: 401 }))
      .mockResolvedValueOnce(
        new Response("<html>Bad Gateway</html>", {
          status: 502,
          headers: { "content-type": "text/html" },
        }),
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({ error: { code: -32603, message: "INTERNAL_SERVER_ERROR" } }),
          {
            status: 500,
            headers: { "content-type": "application/json" },
          },
        ),
      );

    vi.stubGlobal("fetch", fetchMock);
    vi.stubGlobal("window", { location: { href: "/dashboard" } });

    const { createTRPCClient } = await import("./trpc.ts");
    createTRPCClient();

    const batchFetch = readObjectProperty(httpBatchLinkMock.mock.calls[0]?.[0], "fetch");
    const streamFetch = readObjectProperty(httpBatchStreamLinkMock.mock.calls[0]?.[0], "fetch");
    const httpFetch = readObjectProperty(httpLinkMock.mock.calls[0]?.[0], "fetch");
    if (!isFunction(batchFetch) || !isFunction(streamFetch) || !isFunction(httpFetch)) {
      throw new Error("Expected shared link fetch handlers to be functions");
    }
    expect(batchFetch).toBe(streamFetch);
    expect(batchFetch).toBe(httpFetch);

    const okResponse = await batchFetch("/api/trpc", { method: "POST" });
    expect(okResponse).toBeInstanceOf(Response);
    expect(readObjectProperty(window.location, "href")).toBe("/dashboard");

    await batchFetch("/api/trpc", { method: "POST" });
    expect(readObjectProperty(window.location, "href")).toBe("/login");

    const { HttpResponseError, classifyHandledFailure } = await import(
      "@dofek/telemetry/handled-failure"
    );
    let htmlFailure: unknown;
    try {
      await batchFetch("/api/trpc", { method: "POST" });
    } catch (error: unknown) {
      htmlFailure = error;
    }
    expect(htmlFailure).toBeInstanceOf(HttpResponseError);
    expect(classifyHandledFailure(htmlFailure)).toBe("http_5xx");

    const structured = await batchFetch("/api/trpc", { method: "POST" });
    if (!(structured instanceof Response)) {
      throw new Error("Expected structured tRPC 5xx fetch to return a Response");
    }
    await expect(structured.json()).resolves.toEqual({
      error: { code: -32603, message: "INTERNAL_SERVER_ERROR" },
    });

    expect(fetchMock).toHaveBeenCalledWith(
      "/api/trpc",
      expect.objectContaining({ method: "POST", credentials: "include" }),
    );
  });

  it("uses the current local time zone even when it changes after client creation", async () => {
    const resolved = new Intl.DateTimeFormat().resolvedOptions();
    const timeZone = vi.spyOn(Intl.DateTimeFormat.prototype, "resolvedOptions");
    timeZone.mockReturnValue({ ...resolved, timeZone: "America/Los_Angeles" });
    try {
      const { createTRPCClient } = await import("./trpc.ts");
      createTRPCClient();
      const headers = readObjectProperty(httpBatchStreamLinkMock.mock.calls[0]?.[0], "headers");
      if (!isFunction(headers)) throw new Error("Expected headers to be a function");
      expect(headers({ opList: [] })).toHaveProperty("x-timezone", "America/Los_Angeles");
      timeZone.mockReturnValue({ ...resolved, timeZone: "America/New_York" });
      expect(headers({ opList: [] })).toHaveProperty("x-timezone", "America/New_York");
    } finally {
      timeZone.mockRestore();
    }
  });

  it("classifies Overview batches at dispatch and respects opt-out", async () => {
    vi.stubGlobal("window", { location: { pathname: "/dashboard/" } });
    vi.stubGlobal("document", { visibilityState: "visible" });
    const { createTRPCClient } = await import("./trpc.ts");
    createTRPCClient();
    const headers = readObjectProperty(httpBatchStreamLinkMock.mock.calls[0]?.[0], "headers");
    if (!isFunction(headers)) throw new Error("Expected stream headers function");
    const opList = [
      "insights.compute",
      "dailyMetrics.hrvBaseline",
      "extra",
      "dailyMetrics.trends",
    ].map((path) => ({ path }));
    expect(headers({ opList })).toHaveProperty("x-overview-screen", "overview");
    vi.stubGlobal("window", { location: { pathname: "/dashboard" } });
    expect(headers({ opList })).toHaveProperty("x-overview-screen", "overview");
    vi.stubGlobal("document", { visibilityState: "hidden" });
    expect(headers({ opList })).toHaveProperty("x-overview-screen", "hidden");
    vi.stubGlobal("document", { visibilityState: "visible" });
    vi.stubGlobal("window", { location: { pathname: "/training" } });
    expect(headers({ opList })).toHaveProperty("x-overview-screen", "other");
    vi.stubGlobal("document", { visibilityState: "prerender" });
    expect(headers({ opList })).not.toHaveProperty("x-overview-screen");
    vi.stubGlobal("document", { visibilityState: undefined });
    expect(headers({ opList })).not.toHaveProperty("x-overview-screen");
    vi.stubGlobal("document", { visibilityState: "visible" });
    vi.stubGlobal("window", { location: { pathname: "/dashboard" } });
    expect(headers({ opList: opList.slice(1) })).not.toHaveProperty("x-overview-screen");
    posthogOptedOut.mockReturnValueOnce(true);
    const optedOutHeaders = headers({ opList });
    expect(optedOutHeaders).not.toHaveProperty("x-overview-screen");
    expect(optedOutHeaders).not.toHaveProperty("x-overview-demand");
  });

  it("classifies the visible Sleep findings pair with mixed demand", async () => {
    vi.stubGlobal("window", { location: { pathname: "/sleep/" } });
    vi.stubGlobal("document", { visibilityState: "visible", hasFocus: () => true });
    const { createTRPCClient } = await import("./trpc.ts");
    createTRPCClient();
    const headers = readObjectProperty(httpBatchStreamLinkMock.mock.calls[0]?.[0], "headers");
    if (!isFunction(headers)) throw new Error("Expected headers to be a function");
    expect(
      headers({
        opList: [
          { path: "insights.compute", context: { overviewDemand: "waiting" } },
          { path: "insights.findings", context: { overviewDemand: "refresh" } },
        ],
      }),
    ).toMatchObject({ "x-overview-screen": "sleep", "x-overview-demand": "--wr" });
  });

  it("encodes only dispatched local query context when focused and opted in", async () => {
    vi.stubGlobal("window", { location: { pathname: "/dashboard" } });
    vi.stubGlobal("document", { visibilityState: "visible", hasFocus: () => true });
    const { createTRPCClient } = await import("./trpc.ts");
    createTRPCClient();
    const headers = readObjectProperty(httpBatchStreamLinkMock.mock.calls[0]?.[0], "headers");
    if (!isFunction(headers)) throw new Error("Expected headers to be a function");
    const trendsContext: Record<string, unknown> = { overviewDemand: "waiting" };
    const opList = [
      { path: "dailyMetrics.trends", context: trendsContext },
      { path: "dailyMetrics.hrvBaseline", context: {} },
      { path: "insights.compute", context: { overviewDemand: "refresh" } },
    ];
    expect(headers({ opList })).toMatchObject({
      "x-overview-screen": "overview",
      "x-overview-demand": "w-r-",
    });
    trendsContext.overviewDemand = "refresh";
    expect(headers({ opList })).toHaveProperty("x-overview-demand", "r-r-");
    vi.stubGlobal("document", { visibilityState: "visible", hasFocus: () => false });
    expect(headers({ opList })).not.toHaveProperty("x-overview-demand");
    vi.stubGlobal("document", { visibilityState: "hidden", hasFocus: () => true });
    expect(headers({ opList })).toMatchObject({ "x-overview-screen": "hidden" });
    expect(headers({ opList })).not.toHaveProperty("x-overview-demand");
    posthogOptedOut.mockReturnValueOnce(true);
    vi.stubGlobal("document", { visibilityState: "visible", hasFocus: () => true });
    const optedOutHeaders = headers({ opList });
    expect(optedOutHeaders).not.toHaveProperty("x-overview-screen");
    expect(optedOutHeaders).not.toHaveProperty("x-overview-demand");
  });

  it("sends processing demand for visible standalone requests with capture enabled", async () => {
    vi.stubGlobal("document", { visibilityState: "visible", hidden: false });
    const { createTRPCClient } = await import("./trpc.ts");
    createTRPCClient();
    const headers = readObjectProperty(httpBatchStreamLinkMock.mock.calls[0]?.[0], "headers");
    if (!isFunction(headers)) throw new Error("Expected stream headers function");
    const demand = vi.fn(() => "waiting");
    const onlyStatus = [{ path: "processing.status", context: { getProcessingDemand: demand } }];
    expect(headers({ opList: onlyStatus })).toHaveProperty("x-processing-demand", "waiting");

    demand.mockReturnValueOnce("unknown-private-sentinel");
    const invalidHeaders = headers({ opList: onlyStatus });
    expect(invalidHeaders).not.toHaveProperty("x-processing-demand");
    expect(JSON.stringify(invalidHeaders)).not.toContain("unknown-private-sentinel");
    demand.mockReturnValue("cached");
    expect(headers({ opList: onlyStatus })).toHaveProperty("x-processing-demand", "cached");
    expect(headers({ opList: [{ path: "processing.status" }] })).not.toHaveProperty(
      "x-processing-demand",
    );
    expect(
      headers({
        opList: [{ path: "processing.status", context: { getProcessingDemand: "waiting" } }],
      }),
    ).not.toHaveProperty("x-processing-demand");
    expect(
      headers({
        opList: [
          ...onlyStatus,
          { path: "sync.providers", context: { getProcessingDemand: demand } },
        ],
      }),
    ).not.toHaveProperty("x-processing-demand");
    expect(
      headers({ opList: [{ path: "sync.providers", context: { getProcessingDemand: demand } }] }),
    ).not.toHaveProperty("x-processing-demand");
    demand.mockClear();
    vi.stubGlobal("document", { visibilityState: "prerender", hidden: false });
    expect(headers({ opList: onlyStatus })).not.toHaveProperty("x-processing-demand");
    expect(demand).not.toHaveBeenCalled();
    vi.stubGlobal("document", { visibilityState: "hidden", hidden: true });
    expect(headers({ opList: onlyStatus })).not.toHaveProperty("x-processing-demand");
    expect(demand).not.toHaveBeenCalled();
    vi.stubGlobal("document", { visibilityState: "visible", hidden: false });
    posthogOptedOut.mockReturnValue(true);
    expect(headers({ opList: onlyStatus })).not.toHaveProperty("x-processing-demand");
    expect(demand).not.toHaveBeenCalled();
  });

  it("adds only a fixed training screen hint to mixed stream batches", async () => {
    const { createTRPCClient } = await import("./trpc.ts");
    createTRPCClient();
    const headers = readObjectProperty(httpBatchStreamLinkMock.mock.calls[0]?.[0], "headers");
    if (!isFunction(headers)) throw new Error("Expected headers to be a function");
    const invokeHeaders = (
      pathname: string,
      opList: Array<{ type: string; path: string }> = [
        { type: "query", path: "activity.byId" },
        { type: "query", path: "pmc.chart" },
      ],
      hidden = false,
    ) => {
      vi.stubGlobal("window", { location: { pathname } });
      vi.stubGlobal("document", { hidden });
      return headers({ opList });
    };

    expect(invokeHeaders("/training")).toMatchObject({ "x-training-screen": "training" });
    expect(invokeHeaders("/training/")).toMatchObject({ "x-training-screen": "training" });
    expect(invokeHeaders("/activity/record-id")).toMatchObject({
      "x-training-screen": "activity-detail",
    });
    expect(invokeHeaders("/training", undefined, true)).toMatchObject({
      "x-training-screen": "hidden",
    });
    expect(invokeHeaders("/dashboard")).toMatchObject({ "x-training-screen": "other" });
    expect(
      invokeHeaders("/training", [
        { type: "query", path: "activity.byId" },
        { type: "query", path: "training.weeklyVolume" },
      ]),
    ).toHaveProperty("x-training-screen", "training");
    const unrelated = headers({ opList: [{ type: "query", path: "activity.byId" }] });
    expect(unrelated).not.toHaveProperty("x-training-screen");
    const chartOnly = headers({ opList: [{ type: "query", path: "pmc.chart" }] });
    expect(chartOnly).not.toHaveProperty("x-training-screen");
  });
});
