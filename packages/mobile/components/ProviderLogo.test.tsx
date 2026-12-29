import { cleanup, fireEvent, render } from "@testing-library/react";
import { AppState } from "react-native";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { captureDisplayWait, captureException } from "../lib/telemetry";

vi.mock("../lib/telemetry", () => ({
  captureDisplayWait: vi.fn(),
  captureException: vi.fn(),
}));

// Records SvgUri onLoad callbacks by URI while rendering the same host
// element shape as the shared react-native-svg mock in test-setup.ts.
const svgOnLoads = vi.hoisted(() => new Map<string, Array<() => void>>());
vi.mock("react-native-svg", () => {
  const React = require("react");
  function isVoidCallback(value: unknown): value is () => void {
    return typeof value === "function";
  }
  function SvgUri({ uri, onLoad, ...props }: Record<string, unknown>) {
    if (typeof uri === "string" && isVoidCallback(onLoad)) {
      const callbacks = svgOnLoads.get(uri) ?? [];
      callbacks.push(onLoad);
      svgOnLoads.set(uri, callbacks);
    }
    return React.createElement("SvgUri", { ...props, uri });
  }
  return { SvgUri };
});

const { ProviderLogo } = await import("./ProviderLogo");

describe("ProviderLogo", () => {
  describe("Garmin recording devices", () => {
    it("shows a contained model thumbnail at the requested size", () => {
      const { container } = render(
        <ProviderLogo
          provider="garmin"
          sourceName="Forerunner 965"
          size={32}
          serverUrl="https://example.com"
        />,
      );
      const img = container.querySelector("Image");
      expect(img).toBeTruthy();
      expect(img?.getAttribute("resizeMode")).toBe("contain");
      expect(img?.getAttribute("style")).toContain("width: 32px");
      expect(img?.getAttribute("style")).toContain("height: 32px");
    });

    it.each([undefined, "Unrecognized watch", "Forerunner 965 Ultra"])(
      "keeps the provider logo for %s",
      (sourceName) => {
        const { container } = render(
          <ProviderLogo
            provider="garmin"
            sourceName={sourceName}
            serverUrl="https://example.com"
          />,
        );
        expect(container.querySelector("SvgUri")?.getAttribute("uri")).toBe(
          "https://example.com/logos/garmin.svg",
        );
      },
    );

    it("keeps another provider's logo when its source names a Garmin model", () => {
      const { container } = render(
        <ProviderLogo provider="strava" sourceName="Edge 1050" serverUrl="https://example.com" />,
      );
      expect(container.querySelector("SvgUri")?.getAttribute("uri")).toBe(
        "https://example.com/logos/strava.svg",
      );
    });

    it("reports a failed thumbnail and falls back to Garmin until the image URL changes", () => {
      const { container, rerender } = render(
        <ProviderLogo
          provider="garmin"
          sourceName="Forerunner 965"
          serverUrl="https://example.com"
        />,
      );
      const image = container.querySelector("Image");
      if (!image) throw new Error("Expected a model thumbnail");
      fireEvent.error(image);
      expect(container.querySelector("SvgUri")?.getAttribute("uri")).toBe(
        "https://example.com/logos/garmin.svg",
      );
      expect(captureException).toHaveBeenCalledWith(
        expect.any(Error),
        expect.objectContaining({ provider: "garmin", sourceName: "Forerunner 965" }),
      );
      rerender(
        <ProviderLogo
          provider="garmin"
          sourceName="Garmin Forerunner® 965"
          serverUrl="https://example.com"
        />,
      );
      expect(container.querySelector("SvgUri")?.getAttribute("uri")).toBe(
        "https://example.com/logos/garmin.svg",
      );
      rerender(
        <ProviderLogo provider="garmin" sourceName="Edge 1050" serverUrl="https://example.com" />,
      );
      expect(container.querySelector("Image")).toBeTruthy();
    });
  });

  describe("image logos", () => {
    it.each([
      ["kilter", "kilter.png"],
      ["tension", "tension.png"],
      ["grasshopper", "grasshopper.png"],
      ["decoy", "decoy.png"],
      ["soill", "soill.png"],
      ["touchstone", "touchstone.png"],
      ["aurora-board", "aurora-board.png"],
      ["crimpd", "crimpd.png"],
      ["eight-a", "eight-a.png"],
      ["moonboard", "moonboard.png"],
      ["thecrag", "thecrag.png"],
      ["ziva", "ziva.png"],
      ["github", "github.png"],
      ["slack", "slack.png"],
      ["cycling-analytics", "cycling_analytics.png"],
      ["apple-health", "apple_health.png"],
    ])("renders the bundled PNG brand icon for %s", (provider, asset) => {
      const { container } = render(
        <ProviderLogo provider={provider} serverUrl="https://example.com" />,
      );
      expect(container.querySelector("Image")?.getAttribute("data-source-uri")).toBe(
        `https://example.com/logos/${asset}`,
      );
    });

    it.each(["intervals.icu"])("renders the bundled SVG brand icon for %s", (provider) => {
      const { container } = render(
        <ProviderLogo provider={provider} serverUrl="https://example.com" />,
      );
      expect(container.querySelector("SvgUri")?.getAttribute("uri")).toBe(
        `https://example.com/logos/${provider}.svg`,
      );
    });

    it("renders an Image for providers with PNG logos", () => {
      const { container } = render(
        <ProviderLogo provider="wahoo" serverUrl="https://example.com" />,
      );
      const img = container.querySelector("Image");
      expect(img).toBeTruthy();
      expect(img?.getAttribute("source")).toBeTruthy();
    });

    it("renders the SVG asset for providers with SVG logos", () => {
      const { container } = render(
        <ProviderLogo provider="strava" serverUrl="https://example.com" />,
      );
      const img = container.querySelector("Image");
      expect(img).toBeNull();
      expect(container.querySelector("SvgUri")?.getAttribute("uri")).toBe(
        "https://example.com/logos/strava.svg",
      );
    });

    it("does not render a letter fallback for PNG providers", () => {
      const { queryByText } = render(
        <ProviderLogo provider="wahoo" serverUrl="https://example.com" />,
      );
      // "W" would be the fallback letter — should NOT appear since we have a logo
      expect(queryByText("W")).toBeNull();
    });

    it("respects the size prop", () => {
      const { container } = render(
        <ProviderLogo provider="wahoo" serverUrl="https://example.com" size={32} />,
      );
      const img = container.querySelector("Image");
      expect(img?.getAttribute("style")).toContain("32");
    });
  });

  describe("letter fallback", () => {
    it("renders a styled letter for providers without a logo", () => {
      const { getByText } = render(
        <ProviderLogo provider="dofek" serverUrl="https://example.com" />,
      );
      expect(getByText("D")).toBeTruthy();
    });

    it("uses the brand color when available", () => {
      const { getByText } = render(
        <ProviderLogo provider="dofek" serverUrl="https://example.com" />,
      );
      const letter = getByText("D");
      expect(letter.parentElement?.getAttribute("style")).toContain("rgb(74, 157, 142)");
    });

    it("shows '?' for an empty string provider", () => {
      const { getByText } = render(<ProviderLogo provider="" serverUrl="https://example.com" />);
      expect(getByText("?")).toBeTruthy();
    });
  });
});

describe("Apple Health source icons", () => {
  it("renders the personalized Apple Watch source with its Apple Health badge", () => {
    const { container } = render(
      <ProviderLogo
        provider="apple_health"
        sourceName={"Asher’s Apple\u00a0Watch"}
        size={32}
        serverUrl="https://example.com"
      />,
    );
    const watch = container.querySelector("SvgUri");
    expect(watch?.getAttribute("uri")).toBe("https://example.com/logos/apple-watch.svg");
    expect(watch?.getAttribute("width")).toBe("32");
    const images = container.querySelectorAll("Image");
    expect(images).toHaveLength(1);
    expect(images[0]?.getAttribute("style")).toContain("width: 14px");
  });

  it.each(["Strong", "Hang Ten"])("shows %s with an Apple Health badge", (sourceName) => {
    const { container } = render(
      <ProviderLogo
        provider="apple_health"
        sourceName={sourceName}
        size={32}
        serverUrl="https://example.com"
      />,
    );
    const images = container.querySelectorAll("Image");
    expect(images).toHaveLength(2);
    expect(images[0]?.getAttribute("style")).toContain("width: 32px");
    expect(images[1]?.getAttribute("style")).toContain("width: 14px");
    expect(images[1]?.getAttribute("style")).toContain("bottom: 0");
    expect(images[1]?.getAttribute("style")).toContain("right: 0");
  });
  it("uses the unknown source initial with the Apple Health badge", () => {
    const { container, getByText } = render(
      <ProviderLogo provider="apple_health" sourceName="New App" serverUrl="https://example.com" />,
    );
    expect(getByText("N")).toBeTruthy();
    expect(container.querySelectorAll("Image")).toHaveLength(1);
  });
});

it("renders a known SVG source with an Apple Health badge", () => {
  const { container } = render(
    <ProviderLogo provider="apple_health" sourceName="Strava" serverUrl="https://example.com" />,
  );
  expect(container.querySelector("SvgUri")?.getAttribute("uri")).toBe(
    "https://example.com/logos/strava.svg",
  );
  expect(container.querySelectorAll("Image")).toHaveLength(1);
});

describe("ProviderLogo load telemetry", () => {
  // The one-per-minute rate limit is shared per client runtime, so each test
  // starts beyond the previous one's window.
  let timeBase = 0;
  let now = 0;
  let restoreNow: () => void = () => {};

  beforeEach(() => {
    timeBase += 120_000;
    now = timeBase;
    const spy = vi.spyOn(performance, "now").mockImplementation(() => now);
    restoreNow = () => spy.mockRestore();
    vi.mocked(captureDisplayWait).mockClear();
    AppState.currentState = "active";
    svgOnLoads.clear();
  });

  afterEach(() => {
    restoreNow();
    AppState.currentState = "active";
    cleanup();
  });

  function advance(ms: number) {
    now += ms;
  }

  function latestSvgOnLoad(uri: string): (() => void) | undefined {
    return (svgOnLoads.get(uri) ?? []).at(-1);
  }

  function imageWithUri(container: HTMLElement, uriSuffix: string): Element {
    const image = [...container.querySelectorAll("image")].find((node) =>
      (node.getAttribute("data-source-uri") ?? "").endsWith(uriSuffix),
    );
    if (!image) throw new Error(`Expected an image ending in ${uriSuffix}`);
    return image;
  }

  it("reports a slow first-party SVG load with only fixed labels", () => {
    render(<ProviderLogo provider="strava" serverUrl="/synthetic" />);
    advance(150);
    latestSvgOnLoad("/synthetic/logos/strava.svg")?.();
    expect(captureDisplayWait).toHaveBeenCalledWith({
      surface: "provider-logo",
      state: "waiting",
      outcome: "ready",
      duration: "0.1-1s",
    });
  });

  it("does not report a fast PNG load at the 100ms boundary", () => {
    const { container } = render(<ProviderLogo provider="wahoo" serverUrl="/synthetic" />);
    advance(100);
    fireEvent.load(imageWithUri(container, "wahoo.png"));
    expect(captureDisplayWait).not.toHaveBeenCalled();
  });

  it("reports inactive when the app is not in the foreground at completion", () => {
    render(<ProviderLogo provider="strava" serverUrl="/synthetic" />);
    AppState.currentState = "background";
    advance(150);
    latestSvgOnLoad("/synthetic/logos/strava.svg")?.();
    expect(captureDisplayWait).toHaveBeenCalledWith({
      surface: "provider-logo",
      state: "inactive",
      outcome: "ready",
      duration: "0.1-1s",
    });
  });

  it("keeps the SVG onLoad callback stable across rerenders of the same source", () => {
    const { rerender } = render(<ProviderLogo provider="strava" serverUrl="/synthetic" />);
    const uri = "/synthetic/logos/strava.svg";
    const first = latestSvgOnLoad(uri);
    rerender(<ProviderLogo provider="strava" serverUrl="/synthetic" size={32} />);
    expect(latestSvgOnLoad(uri)).toBe(first);
    advance(150);
    latestSvgOnLoad(uri)?.();
    expect(captureDisplayWait).toHaveBeenCalledTimes(1);
  });

  it("ignores a stale load from a source replaced by a rerender", () => {
    const { container, rerender } = render(
      <ProviderLogo provider="strava" serverUrl="/synthetic" />,
    );
    const stale = latestSvgOnLoad("/synthetic/logos/strava.svg");
    rerender(<ProviderLogo provider="wahoo" serverUrl="/synthetic" />);
    advance(150);
    stale?.();
    expect(captureDisplayWait).not.toHaveBeenCalled();
    fireEvent.load(imageWithUri(container, "wahoo.png"));
    expect(captureDisplayWait).toHaveBeenCalledTimes(1);
  });

  it("ignores a load that completes after unmount", () => {
    const { unmount } = render(<ProviderLogo provider="strava" serverUrl="/synthetic" />);
    const onLoad = latestSvgOnLoad("/synthetic/logos/strava.svg");
    unmount();
    advance(150);
    onLoad?.();
    expect(captureDisplayWait).not.toHaveBeenCalled();
  });

  it("does not report letter fallbacks or third-party thumbnails", () => {
    const letter = render(<ProviderLogo provider="dofek" serverUrl="/synthetic" />);
    advance(150);
    expect(captureDisplayWait).not.toHaveBeenCalled();
    letter.unmount();
    const thumbnail = render(
      <ProviderLogo provider="garmin" sourceName="Forerunner 965" serverUrl="/synthetic" />,
    );
    advance(150);
    fireEvent.load(imageWithUri(thumbnail.container, "010-02809-00/v/c1_01_md.png"));
    expect(captureDisplayWait).not.toHaveBeenCalled();
  });

  it("reports a slow first-party badge with the same fixed surface", () => {
    const { container } = render(
      <ProviderLogo provider="apple_health" sourceName="Strong" serverUrl="/synthetic" size={32} />,
    );
    advance(150);
    fireEvent.load(imageWithUri(container, "apple_health.png"));
    expect(captureDisplayWait).toHaveBeenCalledWith({
      surface: "provider-logo",
      state: "waiting",
      outcome: "ready",
      duration: "0.1-1s",
    });
  });
});
