import { describe, expect, it, vi } from "vitest";
import { useProcessingAlerts } from "./useProcessingAlerts";

const { mockUseQuery, mockUseDisplayWait } = vi.hoisted(() => ({
  mockUseQuery: vi.fn(),
  mockUseDisplayWait: vi.fn(),
}));

vi.mock("./useDisplayWait", () => ({ useDisplayWait: mockUseDisplayWait }));
vi.mock("./trpc", () => ({
  trpc: { processing: { alerts: { useQuery: mockUseQuery } } },
}));

describe("useProcessingAlerts", () => {
  it("polls independently of display-wait tracking", () => {
    const query = { data: { generatedAt: "2026-07-25T00:00:00.000Z", alerts: [] } };
    mockUseQuery.mockReturnValue(query);

    expect(useProcessingAlerts()).toBe(query);
    expect(mockUseQuery).toHaveBeenCalledTimes(1);
    expect(mockUseQuery).toHaveBeenCalledWith(undefined, {
      refetchInterval: 15_000,
      refetchIntervalInBackground: false,
    });
    expect(mockUseDisplayWait).not.toHaveBeenCalled();
  });
});
