// @vitest-environment jsdom
import { cleanup, fireEvent, render } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { captureDisplayWait } from "../lib/posthog";
import { captureException } from "../lib/telemetry";
import { ProviderLogo, providerLabel } from "./ProviderLogo";

vi.mock("../lib/telemetry", () => ({ captureException: vi.fn() }));
vi.mock("../lib/posthog", () => ({ captureDisplayWait: vi.fn() }));

afterEach(cleanup);

function queryImg(container: HTMLElement): HTMLImageElement {
  const el = container.querySelector("img");
  if (el === null) throw new Error("Expected an <img> element");
  return el;
}

function querySpan(container: HTMLElement): HTMLSpanElement {
  const el = container.querySelector("span");
  if (el === null) throw new Error("Expected a <span> element");
  return el;
}

describe("providerLabel", () => {
  it("returns the display name for a known provider", () => {
    expect(providerLabel("strava")).toBe("Strava");
    expect(providerLabel("ride-with-gps")).toBe("Ride with GPS");
    expect(providerLabel("whoop")).toBe("WHOOP (Cloud)");
    expect(providerLabel("whoop_ble")).toBe("WHOOP (Bluetooth)");
  });

  it("returns the raw id for an unknown provider", () => {
    expect(providerLabel("unknown-provider")).toBe("unknown-provider");
  });
});

describe("ProviderLogo", () => {
  describe("Garmin recording devices", () => {
    it("shows a contained model thumbnail at the requested size", () => {
      const { container } = render(
        <ProviderLogo provider="garmin" sourceName="Forerunner 965" size={32} />,
      );
      const img = queryImg(container);
      expect(img.src).toContain("010-02809-00");
      expect(img.width).toBe(32);
      expect(img.height).toBe(32);
      expect(img.style.objectFit).toBe("contain");
    });

    it.each([undefined, "Unrecognized watch", "Forerunner 965 Ultra"])(
      "keeps the provider logo for %s",
      (sourceName) => {
        const { container } = render(<ProviderLogo provider="garmin" sourceName={sourceName} />);
        expect(queryImg(container).getAttribute("src")).toBe("/logos/garmin.svg");
      },
    );

    it("keeps another provider's logo when its source names a Garmin model", () => {
      const { container } = render(<ProviderLogo provider="strava" sourceName="Edge 1050" />);
      expect(queryImg(container).getAttribute("src")).toBe("/logos/strava.svg");
    });

    it("reports a failed thumbnail and falls back to Garmin until the image URL changes", () => {
      const { container, rerender } = render(
        <ProviderLogo provider="garmin" sourceName="Forerunner 965" />,
      );
      fireEvent.error(queryImg(container));
      expect(queryImg(container).getAttribute("src")).toBe("/logos/garmin.svg");
      expect(captureException).toHaveBeenCalledWith(
        expect.any(Error),
        expect.objectContaining({ provider: "garmin", sourceName: "Forerunner 965" }),
      );
      rerender(<ProviderLogo provider="garmin" sourceName="Garmin Forerunner® 965" />);
      expect(queryImg(container).getAttribute("src")).toBe("/logos/garmin.svg");
      rerender(<ProviderLogo provider="garmin" sourceName="Edge 1050" />);
      expect(queryImg(container).src).toContain("010-02890-00");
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
      ["intervals.icu", "intervals.icu.svg"],
      ["cycling-analytics", "cycling_analytics.png"],
      ["apple-health", "apple_health.png"],
    ])("renders the bundled brand icon for %s", (provider, asset) => {
      const { container } = render(<ProviderLogo provider={provider} />);
      expect(queryImg(container).getAttribute("src")).toBe(`/logos/${asset}`);
    });

    it("renders an SVG img for providers with SVG logos", () => {
      const { container } = render(<ProviderLogo provider="strava" />);
      const img = queryImg(container);
      expect(img.getAttribute("src")).toBe("/logos/strava.svg");
      expect(img.getAttribute("width")).toBe("20");
      expect(img.getAttribute("height")).toBe("20");
    });

    it("renders a PNG img for providers with PNG logos", () => {
      const { container } = render(<ProviderLogo provider="wahoo" />);
      const img = queryImg(container);
      expect(img.getAttribute("src")).toBe("/logos/wahoo.png");
    });

    it("renders WHOOP Bluetooth with the shared WHOOP logo asset", () => {
      const { container } = render(<ProviderLogo provider="whoop_ble" />);
      const img = queryImg(container);
      expect(img.getAttribute("src")).toBe("/logos/whoop.png");
    });

    it("respects the size prop", () => {
      const { container } = render(<ProviderLogo provider="garmin" size={32} />);
      const img = queryImg(container);
      expect(img.getAttribute("width")).toBe("32");
      expect(img.getAttribute("height")).toBe("32");
    });

    it("applies the className prop", () => {
      const { container } = render(<ProviderLogo provider="strava" className="ml-2" />);
      const img = queryImg(container);
      expect(img.className).toContain("ml-2");
    });
  });

  describe("letter fallback", () => {
    it("renders a styled letter for providers without a logo", () => {
      const { container } = render(<ProviderLogo provider="dofek" />);
      const span = querySpan(container);
      expect(span.textContent).toBe("D");
    });

    it("uses the brand color when available", () => {
      const { container } = render(<ProviderLogo provider="dofek" />);
      const span = querySpan(container);
      expect(span.style.backgroundColor).toBe("rgb(74, 157, 142)");
    });

    it("uses the default gray for unknown providers", () => {
      const { container } = render(<ProviderLogo provider="some-new-provider" />);
      const span = querySpan(container);
      expect(span.style.backgroundColor).toBe("rgb(107, 138, 107)");
    });

    it("shows '?' for an empty string provider", () => {
      const { container } = render(<ProviderLogo provider="" />);
      const span = querySpan(container);
      expect(span.textContent).toBe("?");
    });

    it("scales font size to 55% of size", () => {
      const { container } = render(<ProviderLogo provider="dofek" size={40} />);
      const span = querySpan(container);
      expect(span.style.fontSize).toBe("22px");
    });
  });
});

describe("Apple Health source icons", () => {
  it("renders the personalized Apple Watch source with its Apple Health badge", () => {
    const { container } = render(
      <ProviderLogo provider="apple_health" sourceName={"Asher’s Apple\u00a0Watch"} size={32} />,
    );
    const images = container.querySelectorAll("img");
    expect(images).toHaveLength(2);
    expect(images[0]?.getAttribute("src")).toBe("/logos/apple-watch.svg");
    expect(images[0]?.getAttribute("width")).toBe("32");
    expect(images[1]?.getAttribute("src")).toBe("/logos/apple_health.png");
    expect(images[1]?.getAttribute("style")).toContain("width: 14px");
  });

  it.each([
    ["Strong", "strong-csv"],
    ["Hang Ten", "hang-ten"],
  ])("shows %s with an Apple Health badge", (sourceName, asset) => {
    const { container } = render(
      <ProviderLogo provider="apple_health" sourceName={sourceName} size={32} />,
    );
    const images = container.querySelectorAll("img");
    expect(images).toHaveLength(2);
    expect(images[0]?.getAttribute("src")).toContain(`${asset}.png`);
    expect(images[1]?.getAttribute("src")).toContain("apple_health.png");
    expect(images[1]?.getAttribute("style")).toContain("bottom: 0");
    expect(images[1]?.getAttribute("style")).toContain("right: 0");
  });
  it("uses the unknown source initial with the Apple Health badge", () => {
    const { container, getByText } = render(
      <ProviderLogo provider="apple_health" sourceName="New App" />,
    );
    expect(getByText("N")).toBeTruthy();
    expect(container.querySelectorAll("img")).toHaveLength(1);
  });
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
  });

  afterEach(() => {
    restoreNow();
    Object.defineProperty(document, "visibilityState", {
      configurable: true,
      value: "visible",
    });
  });

  function advance(ms: number) {
    now += ms;
  }

  function stubRect(image: HTMLImageElement, rect: Partial<DOMRect>) {
    image.getBoundingClientRect = () => ({
      x: rect.x ?? 0,
      y: rect.y ?? 0,
      width: rect.width ?? 20,
      height: rect.height ?? 20,
      top: rect.top ?? rect.y ?? 0,
      left: rect.left ?? rect.x ?? 0,
      bottom: rect.bottom ?? (rect.y ?? 0) + (rect.height ?? 20),
      right: rect.right ?? (rect.x ?? 0) + (rect.width ?? 20),
      toJSON: () => ({}),
    });
  }

  function visibleImage(container: HTMLElement): HTMLImageElement {
    const image = queryImg(container);
    stubRect(image, {});
    return image;
  }

  it("reports a slow first-party logo load with only fixed labels", () => {
    const { container } = render(<ProviderLogo provider="strava" />);
    advance(150);
    fireEvent.load(visibleImage(container));
    expect(captureDisplayWait).toHaveBeenCalledWith({
      surface: "provider-logo",
      state: "waiting",
      outcome: "ready",
      duration: "0.1-1s",
    });
  });

  it("does not report a load at the 100ms boundary", () => {
    const { container } = render(<ProviderLogo provider="strava" />);
    advance(100);
    fireEvent.load(visibleImage(container));
    expect(captureDisplayWait).not.toHaveBeenCalled();
  });

  it("reports inactive when the document is hidden at completion", () => {
    Object.defineProperty(document, "visibilityState", { configurable: true, value: "hidden" });
    const { container } = render(<ProviderLogo provider="strava" />);
    advance(150);
    fireEvent.load(visibleImage(container));
    expect(captureDisplayWait).toHaveBeenCalledWith({
      surface: "provider-logo",
      state: "inactive",
      outcome: "ready",
      duration: "0.1-1s",
    });
  });

  it("reports inactive when the image is outside the viewport at completion", () => {
    const { container } = render(<ProviderLogo provider="strava" />);
    const image = queryImg(container);
    stubRect(image, { top: 5000, bottom: 5020 });
    advance(150);
    fireEvent.load(image);
    expect(captureDisplayWait).toHaveBeenCalledWith({
      surface: "provider-logo",
      state: "inactive",
      outcome: "ready",
      duration: "0.1-1s",
    });
  });

  it("keeps the original start time across rerenders of the same source", () => {
    const { container, rerender } = render(<ProviderLogo provider="strava" />);
    rerender(<ProviderLogo provider="strava" size={32} />);
    advance(150);
    fireEvent.load(visibleImage(container));
    expect(captureDisplayWait).toHaveBeenCalledTimes(1);
  });

  it("ignores a late load from a source replaced by a rerender", () => {
    const { container, rerender } = render(<ProviderLogo provider="strava" />);
    const staleImage = queryImg(container);
    rerender(<ProviderLogo provider="wahoo" />);
    stubRect(staleImage, {});
    advance(150);
    fireEvent.load(staleImage);
    expect(captureDisplayWait).not.toHaveBeenCalled();
    fireEvent.load(visibleImage(container));
    expect(captureDisplayWait).toHaveBeenCalledTimes(1);
  });

  it("does not report letter fallbacks or third-party thumbnails", () => {
    const letter = render(<ProviderLogo provider="dofek" />);
    advance(150);
    expect(captureDisplayWait).not.toHaveBeenCalled();
    letter.unmount();
    const thumbnail = render(<ProviderLogo provider="garmin" sourceName="Forerunner 965" />);
    advance(150);
    fireEvent.load(queryImg(thumbnail.container));
    expect(captureDisplayWait).not.toHaveBeenCalled();
  });

  it("reports a slow first-party badge with the same fixed surface", () => {
    const { container } = render(
      <ProviderLogo provider="apple_health" sourceName="Strong" size={32} />,
    );
    const badge = container.querySelectorAll("img")[1];
    if (!(badge instanceof HTMLImageElement)) throw new Error("Expected a badge <img>");
    stubRect(badge, {});
    advance(150);
    fireEvent.load(badge);
    expect(captureDisplayWait).toHaveBeenCalledWith({
      surface: "provider-logo",
      state: "waiting",
      outcome: "ready",
      duration: "0.1-1s",
    });
  });
});
