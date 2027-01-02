import { describe, expect, it } from "vitest";
import { parseOverviewRequest } from "./overview-request.ts";

describe("parseOverviewRequest", () => {
  const overviewCalls = ["dailyMetrics.trends", "dailyMetrics.hrvBaseline", "insights.compute"];

  it.each([
    ["overview", true, overviewCalls, "overview"],
    [
      "overview",
      true,
      [...Array.from({ length: 32 }, (_, index) => `sibling.${index}`), ...overviewCalls],
      "overview",
    ],
    ["hidden", true, overviewCalls, "hidden"],
    ["other", true, overviewCalls, "other"],
    ["overview", false, overviewCalls, undefined],
    ["overview", true, ["dailyMetrics.trends", "dailyMetrics.hrvBaseline"], undefined],
    ["overview", true, ["dailyMetrics.trends", "insights.compute"], undefined],
    [undefined, true, overviewCalls, undefined],
    ["untrusted-overview-value", true, overviewCalls, undefined],
    [["overview", "hidden"], true, overviewCalls, undefined],
    ["sleep", true, ["insights.compute", "insights.findings"], "sleep"],
  ] as const)(
    "classifies screen %s only on streamed matching batches",
    (screen, streamed, calls, expected) => {
      expect(parseOverviewRequest(screen, undefined, streamed, calls).screen).toBe(expected);
    },
  );

  it("accepts visible streamed Overview calls with independent fixed demand labels", () => {
    expect(
      parseOverviewRequest("overview", "w-rw", true, [
        "dailyMetrics.trends",
        "dailyMetrics.hrvBaseline",
        "insights.compute",
        "insights.findings",
      ]),
    ).toEqual({
      screen: "overview",
      demands: new Map([
        ["dailyMetrics.trends", "waiting"],
        ["insights.compute", "refresh"],
        ["insights.findings", "waiting"],
      ]),
    });
  });

  it("omits demand for duplicate, missing, unknown, or non-streamed calls", () => {
    expect(
      parseOverviewRequest("overview", "wrwr", true, [
        "dailyMetrics.trends",
        "dailyMetrics.trends",
        "dailyMetrics.hrvBaseline",
        "insights.compute",
        "insights.findings",
      ]),
    ).toEqual({
      screen: "overview",
      demands: new Map([
        ["dailyMetrics.hrvBaseline", "refresh"],
        ["insights.compute", "waiting"],
        ["insights.findings", "refresh"],
      ]),
    });
    expect(parseOverviewRequest("overview", "wX-w", true, overviewCalls)).toEqual({
      screen: "overview",
    });
    expect(parseOverviewRequest("overview", ["w-rw", "----"], true, overviewCalls)).toEqual({
      screen: "overview",
    });
    expect(parseOverviewRequest("overview", undefined, true, overviewCalls)).toEqual({
      screen: "overview",
    });
    expect(parseOverviewRequest("overview", "trends:waiting", true, overviewCalls)).toEqual({
      screen: "overview",
    });
  });

  it("accepts only the visible sleep insights pair and hides demand when hidden", () => {
    expect(
      parseOverviewRequest("sleep", "--ww", true, ["insights.compute", "insights.findings"]),
    ).toEqual({
      screen: "sleep",
      demands: new Map([
        ["insights.compute", "waiting"],
        ["insights.findings", "waiting"],
      ]),
    });
    expect(
      parseOverviewRequest("hidden", "wwww", true, [
        "dailyMetrics.trends",
        "dailyMetrics.hrvBaseline",
        "insights.compute",
      ]),
    ).toEqual({ screen: "hidden" });
    expect(parseOverviewRequest("overview", "wX-w", true, ["insights.compute"])).toEqual({});
  });
});
