const mockQueryAnchoredSamples = vi.hoisted(() => vi.fn());
const mockCompleteAnchoredQuery = vi.hoisted(() => vi.fn());
const mockQueryCategorySamples = vi.hoisted(() => vi.fn());
const mockCaptureException = vi.hoisted(() => vi.fn());
const mockNativeMetricsMethod = vi.hoisted((): { takeAnchorSaveMetrics?: () => unknown } => ({}));

vi.unmock("./index");

vi.mock("./src/HealthKitModule", () => ({
  default: {
    completeAnchoredQuery: mockCompleteAnchoredQuery,
    queryAnchoredSamples: mockQueryAnchoredSamples,
    queryCategorySamples: mockQueryCategorySamples,
    get takeAnchorSaveMetrics() {
      return mockNativeMetricsMethod.takeAnchorSaveMetrics;
    },
  },
}));

vi.mock("../../lib/telemetry", () => ({
  captureException: (...args: unknown[]) => mockCaptureException(...args),
}));

import {
  completeAnchoredQuery,
  queryAnchoredSamples,
  queryCategorySamples,
  takeAnchorSaveMetrics,
} from "./index";

describe("takeAnchorSaveMetrics", () => {
  beforeEach(() => mockCaptureException.mockClear());

  it("returns only finite nonnegative native metrics and supports older native modules", () => {
    mockNativeMetricsMethod.takeAnchorSaveMetrics = () => ({
      anchorSaveCount: 3,
      anchorDataBytes: 512,
      ignored: "value",
    });
    expect(takeAnchorSaveMetrics()).toEqual({ anchorSaveCount: 3, anchorDataBytes: 512 });

    mockNativeMetricsMethod.takeAnchorSaveMetrics = () => ({
      anchorSaveCount: -1,
      anchorDataBytes: 512,
    });
    expect(takeAnchorSaveMetrics()).toBeUndefined();

    mockNativeMetricsMethod.takeAnchorSaveMetrics = () => ({
      anchorSaveCount: 3,
      anchorDataBytes: Number.NaN,
    });
    expect(takeAnchorSaveMetrics()).toBeUndefined();

    const nativeError = new Error("raw native detail");
    mockNativeMetricsMethod.takeAnchorSaveMetrics = () => {
      throw nativeError;
    };
    expect(takeAnchorSaveMetrics()).toBeUndefined();
    expect(mockCaptureException).toHaveBeenCalledExactlyOnceWith(
      new Error("Optional HealthKit anchor save metrics are unavailable"),
      { anonymous: true, source: "health-kit-anchor-save-metrics" },
      { reportToErrorTracking: false },
    );
    expect(mockCaptureException).not.toHaveBeenCalledWith(
      nativeError,
      expect.anything(),
      expect.anything(),
    );

    mockNativeMetricsMethod.takeAnchorSaveMetrics = undefined;
    const captureCountBeforeMissingMethod = mockCaptureException.mock.calls.length;
    expect(takeAnchorSaveMetrics()).toBeUndefined();
    expect(mockCaptureException).toHaveBeenCalledTimes(captureCountBeforeMissingMethod);
  });
});

describe("queryCategorySamples", () => {
  it("forwards category queries to the native module", async () => {
    const samples = [{ uuid: "cycle-start-1" }];
    mockQueryCategorySamples.mockResolvedValue(samples);

    await expect(
      queryCategorySamples(
        "HKCategoryTypeIdentifierMenstrualFlow",
        "2026-07-01T00:00:00.000Z",
        "2026-08-01T00:00:00.000Z",
      ),
    ).resolves.toBe(samples);
    expect(mockQueryCategorySamples).toHaveBeenCalledExactlyOnceWith(
      "HKCategoryTypeIdentifierMenstrualFlow",
      "2026-07-01T00:00:00.000Z",
      "2026-08-01T00:00:00.000Z",
    );
  });
});

describe("queryAnchoredSamples", () => {
  it("keeps the opaque anchor inside the native module", async () => {
    const result = {
      queryId: "query-1",
      samples: [],
      deletedUUIDs: ["deleted-sample"],
    };
    mockQueryAnchoredSamples.mockResolvedValue(result);

    await expect(
      queryAnchoredSamples("HKQuantityTypeIdentifierStepCount", "2026-07-27T00:00:00.000Z"),
    ).resolves.toBe(result);
    expect(mockQueryAnchoredSamples).toHaveBeenCalledExactlyOnceWith(
      "HKQuantityTypeIdentifierStepCount",
      "2026-07-27T00:00:00.000Z",
    );
  });

  it("commits the opaque native anchor only after upload success", async () => {
    mockCompleteAnchoredQuery.mockResolvedValue(true);

    await expect(
      completeAnchoredQuery("HKQuantityTypeIdentifierHeartRate", "query-1", true),
    ).resolves.toBe(true);
    expect(mockCompleteAnchoredQuery).toHaveBeenCalledExactlyOnceWith(
      "HKQuantityTypeIdentifierHeartRate",
      "query-1",
      true,
    );
  });
});
