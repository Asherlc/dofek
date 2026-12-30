// @vitest-environment jsdom

import type { DisplayWaitQuery } from "@dofek/telemetry/display-wait";
import { QueryClient, QueryClientProvider, useQuery } from "@tanstack/react-query";
import { cleanup, render, screen } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { LandingPage, LandingPageView } from "./LandingPage.tsx";

interface MockUsableProvidersQuery extends DisplayWaitQuery {
  data?: Array<{ id: string; name: string; authType: string; importOnly: boolean }>;
  error: Error | null;
}

const mockUsableProvidersQuery = vi.hoisted(() =>
  vi.fn<() => MockUsableProvidersQuery>(() => ({
    data: [
      { id: "apple_health", name: "Apple Health", authType: "file-import", importOnly: true },
      { id: "strava", name: "Strava", authType: "oauth", importOnly: false },
      { id: "peloton", name: "Peloton", authType: "credential", importOnly: false },
      { id: "strong-csv", name: "Strong CSV", authType: "file-import", importOnly: true },
    ],
    error: null,
    status: "success",
    fetchStatus: "idle",
    isPlaceholderData: false,
  })),
);
const mockCaptureDisplayWait = vi.hoisted(() => vi.fn());

vi.mock("../lib/posthog.ts", () => ({ captureDisplayWait: mockCaptureDisplayWait }));

vi.mock("@tanstack/react-router", () => ({
  Link: ({
    children,
    search,
    to,
    ...props
  }: {
    children: ReactNode;
    search?: Record<string, string>;
    to: string;
  }) => (
    <a
      href={search ? `${to}?${new URLSearchParams(Object.entries(search)).toString()}` : to}
      {...props}
    >
      {children}
    </a>
  ),
}));

vi.mock("../lib/trpc.ts", () => ({
  trpc: {
    sync: {
      usableProviders: { useQuery: mockUsableProvidersQuery },
    },
  },
}));

afterEach(cleanup);

let now = 0;

beforeEach(() => {
  now = 0;
  vi.stubGlobal("performance", { now: () => now });
  mockCaptureDisplayWait.mockClear();
  mockUsableProvidersQuery.mockReset();
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("LandingPage", () => {
  it("keeps supported sources loading until the delayed first query resolves", async () => {
    const queryFn = vi.fn(async () => [
      { id: "strava", name: "Strava", authType: "oauth", importOnly: false },
    ]);
    function useLandingSourcesQuery() {
      return useQuery({ queryKey: ["landing-sources-test"], queryFn });
    }
    mockUsableProvidersQuery.mockImplementation(useLandingSourcesQuery);
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });

    render(
      <QueryClientProvider client={queryClient}>
        <LandingPage />
      </QueryClientProvider>,
    );

    expect(screen.getByRole("status", { name: "Loading supported sources." })).toBeTruthy();
    expect(screen.queryByText(/No supported sources are currently available/i)).toBeNull();

    now = 250;
    await screen.findByAltText("Strava");
    expect(queryFn).toHaveBeenCalledTimes(1);
    expect(screen.getByAltText("Strava")).toBeTruthy();
    expect(screen.queryByRole("status", { name: "Loading supported sources." })).toBeNull();
    expect(mockCaptureDisplayWait).toHaveBeenCalledTimes(1);
    expect(mockCaptureDisplayWait).toHaveBeenCalledWith({
      surface: "landing-sources",
      state: "waiting",
      outcome: "ready",
      duration: "0.1-1s",
    });
  });

  it("shows a cached empty state during a background refresh", () => {
    mockUsableProvidersQuery.mockReturnValue({
      data: [],
      error: null,
      status: "success",
      fetchStatus: "fetching",
      isPlaceholderData: false,
    });
    const view = render(<LandingPage />);
    expect(screen.getByText(/No supported sources are currently available/i)).toBeTruthy();
    expect(screen.queryByRole("status", { name: "Loading supported sources." })).toBeNull();
    now = 250;
    view.unmount();

    expect(mockCaptureDisplayWait).not.toHaveBeenCalled();
  });

  it("shows a provider availability error instead of an empty supported-source state", () => {
    mockUsableProvidersQuery.mockReturnValueOnce({
      data: undefined,
      error: new Error("Supported sources are temporarily unavailable"),
      status: "error",
      fetchStatus: "idle",
      isPlaceholderData: false,
    });

    render(<LandingPage />);

    expect(screen.getByText("Supported sources are temporarily unavailable")).toBeTruthy();
    expect(screen.queryByText(/No supported sources are currently available/i)).toBeNull();
  });

  it("keeps cached supported sources visible when their background refresh fails", () => {
    mockUsableProvidersQuery.mockReturnValueOnce({
      data: [{ id: "strava", name: "Strava", authType: "oauth", importOnly: false }],
      error: new Error("Supported sources refresh failed"),
      status: "error",
      fetchStatus: "idle",
      isPlaceholderData: false,
    });

    render(<LandingPage />);

    expect(screen.getByAltText("Strava")).toBeTruthy();
    expect(screen.getByText("Supported sources refresh failed")).toBeTruthy();
  });

  it("does not render the self-hosted privacy section", () => {
    render(<LandingPage />);
    expect(screen.queryByText("Your data. Your server. Period.")).toBeNull();
  });

  it("does not market the hosted product as self-hosted or free", () => {
    render(<LandingPage />);

    expect(screen.queryByText(/self-hosted/i)).toBeNull();
    expect(screen.queryByText(/open source health data platform/i)).toBeNull();
    expect(screen.queryByText(/free and open source/i)).toBeNull();
    expect(screen.queryByText(/\bhosted\b/i)).toBeNull();
  });

  it("does not make broad or technical integration claims", () => {
    render(<LandingPage />);

    expect(screen.queryAllByText(/30\+/i)).toHaveLength(0);
    expect(screen.queryAllByText(/7 reverse-engineered/i)).toHaveLength(0);
    expect(screen.queryAllByText(/file import/i)).toHaveLength(0);
    expect(screen.queryAllByText(/oauth/i)).toHaveLength(0);
    expect(screen.queryAllByText(/credential sync/i)).toHaveLength(0);
    expect(screen.queryAllByText(/guided auth/i)).toHaveLength(0);
    expect(screen.queryAllByText(/every metric/i)).toHaveLength(0);
    expect(screen.queryAllByText(/every device/i)).toHaveLength(0);
    expect(screen.queryAllByText(/all your health data/i)).toHaveLength(0);
    expect(screen.queryAllByText(/everything you already use/i)).toHaveLength(0);
    expect(screen.queryAllByText(/probably supports/i)).toHaveLength(0);
    expect(screen.queryAllByText(/24\/7/i)).toHaveLength(0);
  });

  it("only shows provider icons returned as usable by the server", () => {
    render(<LandingPage />);

    expect(screen.getByAltText("Strava")).toBeTruthy();
    expect(screen.getByAltText("Strong")).toBeTruthy();
    expect(screen.getByAltText("Apple Health")).toBeTruthy();
    expect(screen.queryByAltText("WHOOP")).toBeNull();
    expect(screen.getByAltText("Peloton")).toBeTruthy();
    expect(screen.getAllByText("Supported sources").length).toBeGreaterThan(0);
  });

  it("leads with plain product copy and no demo call to action", () => {
    render(<LandingPage />);

    expect(screen.getByRole("heading", { name: /your health data, in one place/i })).toBeTruthy();
    expect(screen.getByText(/connect the apps and devices you use/i)).toBeTruthy();
    expect(screen.queryByRole("link", { name: /view demo/i })).toBeNull();
    expect(screen.queryByRole("link", { name: /view on github/i })).toBeNull();
  });

  it("sends get started links to login with the onboarding return path", () => {
    render(<LandingPage />);

    const getStartedLinks = screen.getAllByRole("link", { name: /get started/i });

    expect(getStartedLinks.length).toBeGreaterThan(0);
    expect(
      getStartedLinks.every(
        (link) => link.getAttribute("href") === "/login?returnTo=%2Fonboarding",
      ),
    ).toBe(true);
  });

  it("links to the public account deletion status and disclosure page", () => {
    render(<LandingPage />);

    expect(screen.getByRole("link", { name: "Account deletion" })).toHaveAttribute(
      "href",
      "/account-deletion",
    );
  });

  it("keeps the sign-in path visible in the mobile header", () => {
    render(<LandingPage />);

    const signInLink = screen.getByRole("link", { name: "Sign in" });

    expect(signInLink).toHaveAttribute("href", "/login");
    expect(signInLink).not.toHaveClass("hidden");
  });

  it("shows a neural data-flow hero with brand-first copy", () => {
    render(<LandingPage />);

    expect(screen.getByRole("heading", { name: /your health data, in one place/i })).toBeTruthy();
    expect(screen.getAllByText("Dofek").length).toBeGreaterThan(0);
    expect(screen.getByText("Sleep")).toBeTruthy();
    expect(screen.getByText("Trends")).toBeTruthy();
    expect(screen.getByText("Connect sources")).toBeTruthy();
  });

  it("shows concrete analysis examples in the inspection section", () => {
    render(<LandingPage />);

    expect(screen.getByText(/late dinners show up next to less consistent sleep/i)).toBeTruthy();
    expect(screen.getAllByText(/training load vs sleep/i).length).toBeGreaterThan(0);
    expect(screen.getByText(/resting heart rate is up/i)).toBeTruthy();
    expect(screen.getAllByText(/web and iPhone/i).length).toBeGreaterThan(0);
    expect(screen.queryByText(/export confidence/i)).toBeNull();
    expect(screen.queryByText("No data")).toBeNull();
  });

  it("shows the iPhone app with direct WHOOP strap capture", () => {
    render(<LandingPage />);

    expect(screen.getByText("iPhone app included")).toBeTruthy();
    expect(
      screen.getByRole("heading", { name: /capture WHOOP strap data from iPhone/i }),
    ).toBeTruthy();
    expect(screen.getByText(/Pair a WHOOP strap over Bluetooth/i)).toBeTruthy();
    expect(screen.getByText(/does not require routing through a WHOOP membership/i)).toBeTruthy();
    expect(screen.getByText("WHOOP direct")).toBeTruthy();
    expect(screen.getByText("Motion")).toBeTruthy();
    expect(screen.getByText("Background")).toBeTruthy();
  });

  it("shows supported providers without connection method badges", () => {
    render(<LandingPage />);

    expect(screen.getAllByText("Supported").length).toBeGreaterThan(0);
    expect(screen.queryByText("OAuth")).toBeNull();
    expect(screen.queryByText("File import")).toBeNull();
    expect(screen.queryByText("Credential sync")).toBeNull();
  });

  it("includes inspection, mobile, and trust sections", () => {
    render(<LandingPage />);

    expect(screen.getByText("What you can check")).toBeTruthy();
    expect(screen.getByText("iPhone app included")).toBeTruthy();
    expect(screen.getByText("Your data stays yours")).toBeTruthy();
  });

  it("renders the empty usable provider state without claiming integrations are available", () => {
    render(<LandingPageView usableProviders={[]} />);

    expect(screen.getByText(/No supported sources are currently available/i)).toBeTruthy();
  });

  it("shows public fatsecret attribution without requiring login", () => {
    render(<LandingPageView usableProviders={[]} />);

    expect(screen.getByText("Powered by fatsecret Platform API")).toBeTruthy();
  });
});
