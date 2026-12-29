import { environmentManager, QueryObserver } from "@tanstack/react-query";
import { TRPCClientError } from "@trpc/client";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createAppQueryClient } from "./query-client";

const mockCaptureException = vi.hoisted(() => vi.fn());

vi.mock("./telemetry", () => ({ captureException: mockCaptureException }));

beforeEach(() => {
  mockCaptureException.mockClear();
});

const INPUT = { filter: "input-sentinel-do-not-report" };

function structuredError(code: string) {
  return TRPCClientError.from({
    error: { code: -32001, message: "synthetic", data: { code } },
  });
}

async function expectReported(
  error: unknown,
  queryKey: readonly unknown[],
  tags: Record<string, string>,
) {
  const queryClient = createAppQueryClient();
  await expect(
    queryClient.fetchQuery({
      queryKey,
      retry: false,
      queryFn: async () => {
        throw error;
      },
    }),
  ).rejects.toBe(error);
  expect(mockCaptureException).toHaveBeenCalledTimes(1);
  expect(mockCaptureException.mock.calls[0]?.[0]).toBe(error);
  expect(mockCaptureException).toHaveBeenCalledWith(
    error,
    { source: "react-query", failureCount: 1 },
    { tags },
  );
}

const sparsePath = new Array<unknown>(2);
sparsePath[1] = "summary";

describe("createAppQueryClient", () => {
  it("does not automatically retry a failed query", async () => {
    const queryClient = createAppQueryClient();
    const queryFn = vi.fn().mockRejectedValue(new Error("Server unavailable"));
    const wasServer = environmentManager.isServer();
    environmentManager.setIsServer(() => false);
    const observer = new QueryObserver(queryClient, {
      queryKey: ["offline-query"],
      queryFn,
      retryDelay: 0,
    });
    const settled = new Promise<void>((resolve) => {
      const unsubscribe = observer.subscribe((result) => {
        if (result.isError) {
          unsubscribe();
          resolve();
        }
      });
    });
    try {
      await settled;
    } finally {
      environmentManager.setIsServer(() => wasServer);
    }
    expect(queryFn).toHaveBeenCalledOnce();
  });

  it.each([
    { code: "UNAUTHORIZED", type: "query", failure: "UNAUTHORIZED" },
    { code: "FORBIDDEN", type: "infinite", failure: "FORBIDDEN" },
    { code: "INTERNAL_SERVER_ERROR", type: "query", failure: "INTERNAL_SERVER_ERROR" },
    { code: "BAD_REQUEST", type: "query", failure: "OTHER_TRPC_ERROR" },
    { code: "NOT_FOUND", type: "infinite", failure: "OTHER_TRPC_ERROR" },
    { code: "input-sentinel-do-not-report", type: "query", failure: "OTHER_TRPC_ERROR" },
  ])("structured $code with a $type key", async ({ code, type, failure }) => {
    await expectReported(
      structuredError(code),
      [["dailySummary", "summary2"], { type, input: INPUT }],
      { queryFailure: failure, trpcPath: "dailySummary.summary2" },
    );
  });

  it.each([new Error("synthetic"), TRPCClientError.from(new Error("synthetic"))])(
    "unknown or unstructured error %#",
    async (error) => {
      await expectReported(error, [["dailySummary", "summary2"], { type: "query", input: INPUT }], {
        queryFailure: "UNKNOWN",
        trpcPath: "dailySummary.summary2",
      });
    },
  );

  it("structured error without data is OTHER_TRPC_ERROR", async () => {
    const error = TRPCClientError.from({ error: { code: -32603, message: "synthetic" } });
    await expectReported(error, [["dailySummary", "summary2"], { type: "query", input: INPUT }], {
      queryFailure: "OTHER_TRPC_ERROR",
      trpcPath: "dailySummary.summary2",
    });
  });

  it("structured error with data lacking code is OTHER_TRPC_ERROR", async () => {
    const error = TRPCClientError.from({
      error: { code: -32603, message: "synthetic", data: {} },
    });
    await expectReported(error, [["dailySummary", "summary2"], { type: "query", input: INPUT }], {
      queryFailure: "OTHER_TRPC_ERROR",
      trpcPath: "dailySummary.summary2",
    });
  });

  it("non-Error thrown value is UNKNOWN", async () => {
    await expectReported(
      "synthetic thrown string",
      [["dailySummary", "summary2"], { type: "query", input: INPUT }],
      { queryFailure: "UNKNOWN", trpcPath: "dailySummary.summary2" },
    );
  });

  it("retains a boundary 64-character segment", async () => {
    const segment = "a".repeat(64);
    await expectReported(structuredError("FORBIDDEN"), [[segment, "summary"], { type: "query" }], {
      queryFailure: "FORBIDDEN",
      trpcPath: `${segment}.summary`,
    });
  });

  it.each(
    [
      ["daily.summary"],
      [["daily", "summary"]],
      [["daily", "summary"], { type: "query" }, "extra"],
      [["daily", "summary"], { type: "mutation" }],
      [["daily", "summary"], { input: INPUT }],
      [["daily"], { type: "query" }],
      [["daily", "summary", "monthly"], { type: "query" }],
      [["daily-summary", "summary"], { type: "query" }],
      [["daily.summary", "summary"], { type: "query" }],
      [["daily", "sum-mary"], { type: "query" }],
      [["daily", "sum.mary"], { type: "query" }],
      [["2daily", "summary"], { type: "query" }],
      [["daily", "2summary"], { type: "query" }],
      [[42, "summary"], { type: "query" }],
      [["daily", 42], { type: "query" }],
      [sparsePath, { type: "query" }],
      [sparsePath.slice().reverse(), { type: "query" }],
      [["", "summary"], { type: "query" }],
      [["daily", ""], { type: "query" }],
      [["a".repeat(65), "summary"], { type: "query" }],
      [["daily", "a".repeat(65)], { type: "query" }],
      [["daily$summary", "summary"], { type: "query" }],
      ["daily.summary", { type: "query" }],
      [["daily", "summary"], ["query"]],
      [["daily", "summary"], null],
      [["daily", "summary"], "query"],
      [["daily", "summary"], 42],
    ].map((queryKey) => ({ queryKey })),
  )("invalid key %# has no trpcPath tag", async ({ queryKey }) => {
    await expectReported(structuredError("FORBIDDEN"), queryKey, { queryFailure: "FORBIDDEN" });
  });

  it.each([
    "fetch failed: The network connection was lost.",
    "fetch failed: UnexpectedException: The network connection was lost.",
    "fetch failed: UnexpectedException: The request timed out.",
    "Network request failed",
    "User canceled",
    "User cancelled",
    "fetch failed: canceled",
    "fetch failed: cancelled",
  ])("transient query error %j", async (message) => {
    await expectReported(new Error(message), ["offline-query", message], {
      queryFailure: "UNKNOWN",
    });
  });
});
