/** @vitest-environment jsdom */
import { act, renderHook } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

type QueryData = { overallStatus: "active" | "delayed" | "ready" };
type QueryResult = { data: QueryData | undefined; isLoading: boolean };
type QueryOptions = {
  refetchInterval(query: { state: { data?: QueryData } }): number | false;
  trpc?: { context?: { getProcessingDemand?: () => "waiting" | "cached" | undefined } };
};

const { useQuery } = vi.hoisted(() => ({
  useQuery: vi.fn(
    (_input: unknown, _options: QueryOptions): QueryResult => ({
      isLoading: true,
      data: undefined,
    }),
  ),
}));

vi.mock("../lib/trpc.ts", () => ({
  trpc: { processing: { status: { useQuery } } },
}));

import { useProcessingStatus } from "./useProcessingStatus.ts";

describe("useProcessingStatus", () => {
  afterEach(() => {
    useQuery.mockReset();
    useQuery.mockReturnValue({ isLoading: true, data: undefined });
  });

  it("uses the processing state to select an adaptive polling interval", () => {
    renderHook(() => useProcessingStatus({ providerId: "garmin", datasets: ["activity"] }));

    expect(useQuery).toHaveBeenCalledWith(
      { providerId: "garmin", datasets: ["activity"] },
      expect.objectContaining({ refetchInterval: expect.any(Function) }),
    );
    const options = useQuery.mock.calls[0]?.[1];
    expect(options).toBeDefined();
    if (!options) throw new Error("Expected the processing status query options");
    expect(options.refetchInterval({ state: { data: { overallStatus: "active" } } })).toBe(3_000);
    expect(options.refetchInterval({ state: { data: { overallStatus: "delayed" } } })).toBe(15_000);
    expect(options.refetchInterval({ state: { data: { overallStatus: "ready" } } })).toBe(15_000);
    expect(options.refetchInterval({ state: {} })).toBe(15_000);
  });

  it("keeps demand waiting initially and cached for active and ready status, then clears it on unmount", () => {
    const hook = renderHook(() => useProcessingStatus({ providerId: "garmin" }));
    const options = useQuery.mock.calls.at(-1)?.[1];
    const getDemand = options?.trpc?.context?.getProcessingDemand;
    expect(getDemand).toBeTypeOf("function");
    expect(getDemand?.()).toBe("waiting");

    useQuery.mockReturnValue({ data: { overallStatus: "active" }, isLoading: false });
    act(() => hook.rerender());
    expect(getDemand?.()).toBe("cached");

    useQuery.mockReturnValue({ data: { overallStatus: "ready" }, isLoading: false });
    act(() => hook.rerender());
    expect(getDemand?.()).toBe("cached");

    hook.unmount();
    expect(getDemand?.()).toBeUndefined();
  });

  it("does not report demand when provider details are gated off", () => {
    const hook = renderHook(() => useProcessingStatus({ providerId: "garmin" }, false));
    const options = useQuery.mock.calls.at(-1)?.[1];
    expect(options?.trpc?.context?.getProcessingDemand?.()).toBeUndefined();
    hook.unmount();
  });

  it("omits demand when no status is available and the query is no longer loading", () => {
    useQuery.mockReturnValue({ isLoading: false, data: undefined });
    const hook = renderHook(() => useProcessingStatus({ providerId: "garmin" }));
    const options = useQuery.mock.calls.at(-1)?.[1];
    expect(options?.trpc?.context?.getProcessingDemand?.()).toBeUndefined();
    hook.unmount();
  });
});
