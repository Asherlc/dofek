// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { normalizeSettingsCategory } from "./settingsCategories.ts";

type SettingsSearch = {
  tab?:
    | "account"
    | "data-sources"
    | "models-units"
    | "privacy-export"
    | "medications"
    | "billing"
    | "advanced";
  section?: "cycling-ftp";
  date?: string;
};

type SettingsNavigation = {
  search: SettingsSearch | ((previous: SettingsSearch) => SettingsSearch);
  replace?: boolean;
};

const mockNavigate = vi.fn<(options: SettingsNavigation) => void>();
const mockBillingStatusQuery = vi.fn();
const mockInvalidate = vi.fn();
type MockZeppPairingData = { connectionType: "zepp-main" | "zepp-workout" } | undefined;
const mockMutation: {
  data: MockZeppPairingData;
  error: Error | null;
  isPending: boolean;
  isSuccess: boolean;
  mutate: ReturnType<typeof vi.fn>;
} = {
  data: undefined,
  error: null,
  isPending: false,
  isSuccess: false,
  mutate: vi.fn(),
};
let mockSearch: SettingsSearch = {};
let mockZeppConnections: Array<{
  connectionType: "zepp-main" | "zepp-workout";
}> = [];

function applySearch(
  navigation: SettingsNavigation | undefined,
  previous: SettingsSearch,
): SettingsSearch {
  if (!navigation) throw new Error("Expected navigation options");
  return typeof navigation.search === "function" ? navigation.search(previous) : navigation.search;
}

vi.mock("@tanstack/react-router", () => ({
  Link: ({ children, to }: { children: ReactNode; to?: string }) => (
    <a href={to ?? "/support"}>{children}</a>
  ),
  useNavigate: () => mockNavigate,
  useSearch: () => mockSearch,
}));

vi.mock("../components/PageLayout.tsx", () => ({
  PageLayout: ({ children, title }: { children: ReactNode; title?: string }) => (
    <main>
      <h1>{title}</h1>
      {children}
    </main>
  ),
}));

vi.mock("../components/PageSection.tsx", () => ({
  PageSection: ({ children, title }: { children: ReactNode; title: string }) => (
    <section aria-label={title}>
      <h2>{title}</h2>
      {children}
    </section>
  ),
}));

vi.mock("../components/DataSourcesPanel.tsx", () => ({
  DataSourcesPanel: () => <div>DataSourcesPanel</div>,
}));
vi.mock("../components/CyclingFtpSettings.tsx", () => ({
  CyclingFtpSettings: ({
    sectionDate,
    focusSection,
  }: {
    sectionDate?: string;
    focusSection?: boolean;
  }) => (
    <div data-testid="cycling-ftp" data-date={sectionDate} data-focused={String(focusSection)} />
  ),
}));
vi.mock("../components/ExportPanel.tsx", () => ({
  ExportPanel: () => <div>ExportPanel</div>,
}));
vi.mock("../components/GhostMapLabelsSetting.tsx", () => ({
  GhostMapLabelsSetting: () => <div>GhostMapLabelsSetting</div>,
}));
vi.mock("../components/LinkedAccountsPanel.tsx", () => ({
  LinkedAccountsPanel: () => <div>LinkedAccountsPanel</div>,
}));
vi.mock("../components/MedicationDoseEventsPanel.tsx", () => ({
  MedicationDoseEventsPanel: () => <div>MedicationDoseEventsPanel</div>,
}));
vi.mock("../components/PasswordSettingsPanel.tsx", () => ({
  PasswordSettingsPanel: () => <div>PasswordSettingsPanel</div>,
}));
vi.mock("../components/PersonalizationPanel.tsx", () => ({
  PersonalizationPanel: () => <div>PersonalizationPanel</div>,
}));
vi.mock("../components/AccountErasurePanel.tsx", () => ({
  AccountErasurePanel: () => <div>AccountErasurePanel</div>,
}));
vi.mock("../components/UnitSystemToggle.tsx", () => ({
  UnitSystemToggle: () => <div>UnitSystemToggle</div>,
}));
vi.mock("../components/ClimbingGradeSystemToggle.tsx", () => ({
  ClimbingGradeSystemToggle: () => <div>ClimbingGradeSystemToggle</div>,
}));

vi.mock("../lib/dashboardLayoutContext.ts", () => ({
  SECTION_LABELS: {},
  useDashboardLayout: () => ({
    layout: { hidden: [] },
    resetLayout: vi.fn(),
    toggleHidden: vi.fn(),
  }),
}));

vi.mock("../lib/trpc.ts", () => ({
  trpc: {
    useUtils: () => ({ invalidate: mockInvalidate }),
    settings: {
      deleteAllUserData: {
        useMutation: () => mockMutation,
      },
    },
    billing: {
      status: { useQuery: mockBillingStatusQuery },
      createCheckoutSession: {
        useMutation: () => mockMutation,
      },
      createPortalSession: {
        useMutation: () => mockMutation,
      },
    },
    mcp: {
      listTokens: {
        useQuery: () => ({ data: [], error: null, isLoading: false }),
      },
      listPersonalTokens: {
        useQuery: () => ({ data: [], error: null, isLoading: false }),
      },
      listConnectedApps: {
        useQuery: () => ({ data: { items: [], nextCursor: null }, error: null, isLoading: false }),
      },
      createToken: {
        useMutation: () => mockMutation,
      },
      revokeToken: {
        useMutation: () => mockMutation,
      },
      revokeConnectedApp: {
        useMutation: () => mockMutation,
      },
      updateScopes: {
        useMutation: () => mockMutation,
      },
      updateConnectedAppScopes: {
        useMutation: () => mockMutation,
      },
    },
    companionPairing: {
      claim: {
        useMutation: () => mockMutation,
      },
    },
    companionToken: {
      list: {
        useQuery: () => ({
          data: mockZeppConnections,
          error: null,
          isLoading: false,
          refetch: vi.fn().mockResolvedValue(undefined),
        }),
      },
      revoke: {
        useMutation: () => mockMutation,
      },
    },
  },
}));

beforeEach(() => {
  mockSearch = {};
  mockZeppConnections = [];
  mockMutation.data = undefined;
  mockMutation.error = null;
  mockMutation.isPending = false;
  mockMutation.isSuccess = false;
  mockBillingStatusQuery.mockReturnValue({
    data: undefined,
    isLoading: false,
    error: null,
  });
  vi.clearAllMocks();
});

afterEach(cleanup);

describe("SettingsPage categories", () => {
  it("places route-label consent in Privacy/Export", async () => {
    const { SettingsPage } = await import("./SettingsPage.tsx");
    mockSearch = { tab: "privacy-export" };
    render(<SettingsPage />);
    expect(
      within(screen.getByRole("region", { name: "Ghost Sessions map labels" })).getByText(
        "GhostMapLabelsSetting",
      ),
    ).toBeVisible();
  });
  it("renders the complete settings category contract in order", async () => {
    const { SettingsPage } = await import("./SettingsPage.tsx");

    render(<SettingsPage />);

    expect(
      screen.getAllByRole("tab").map((tab) => ({
        id: tab.id,
        label: tab.textContent,
      })),
    ).toEqual([
      { id: "settings-tab-account", label: "Account" },
      { id: "settings-tab-data-sources", label: "Data Sources" },
      { id: "settings-tab-models-units", label: "Models & Units" },
      { id: "settings-tab-privacy-export", label: "Privacy/Export" },
      { id: "settings-tab-medications", label: "Medications" },
      { id: "settings-tab-billing", label: "Billing" },
      { id: "settings-tab-advanced", label: "Advanced" },
    ]);
  });

  it("opens the FTP section and passes its activity date to the form", async () => {
    mockSearch = { tab: "models-units", section: "cycling-ftp", date: "2026-03-18" };
    const { SettingsPage } = await import("./SettingsPage.tsx");

    render(<SettingsPage />);

    expect(screen.getByTestId("cycling-ftp")).toHaveAttribute("data-date", "2026-03-18");
    expect(screen.getByTestId("cycling-ftp")).toHaveAttribute("data-focused", "true");
  });

  it("shows searchable categories with Account selected by default", async () => {
    const { SettingsPage } = await import("./SettingsPage.tsx");

    render(<SettingsPage />);

    expect(screen.getByRole("searchbox", { name: "Search settings" })).toBeTruthy();
    for (const category of [
      "Account",
      "Data Sources",
      "Models & Units",
      "Privacy/Export",
      "Medications",
      "Billing",
      "Advanced",
    ]) {
      expect(screen.getByRole("tab", { name: category })).toBeTruthy();
    }
    expect(screen.getByRole("tab", { name: "Account" }).getAttribute("aria-selected")).toBe("true");
    expect(screen.getByText("Password")).toBeTruthy();
    expect(screen.queryByText("DataSourcesPanel")).toBeNull();
  });

  it("filters categories and opens the matching section from a search term", async () => {
    const { SettingsPage } = await import("./SettingsPage.tsx");

    render(<SettingsPage />);

    fireEvent.change(screen.getByRole("searchbox", { name: "Search settings" }), {
      target: { value: "medication" },
    });

    expect(screen.getByRole("tab", { name: "Medications" })).toBeTruthy();
    expect(screen.queryByRole("tab", { name: "Account" })).toBeNull();
    expect(screen.getByText("Medication Doses")).toBeTruthy();
  });

  it("finds the unit controls in Models & Units from a settings search", async () => {
    const { SettingsPage } = await import("./SettingsPage.tsx");
    render(<SettingsPage />);

    fireEvent.change(screen.getByRole("searchbox", { name: "Search settings" }), {
      target: { value: "units" },
    });

    expect(screen.getByRole("tab", { name: "Models & Units" })).toHaveAttribute(
      "aria-selected",
      "true",
    );
    expect(
      within(screen.getByRole("region", { name: "Units" })).getByText("UnitSystemToggle"),
    ).toBeTruthy();
    expect(screen.queryByRole("region", { name: "Password" })).toBeNull();
  });

  it("finds Data Export from Privacy/Export search terms", async () => {
    const { SettingsPage } = await import("./SettingsPage.tsx");

    render(<SettingsPage />);

    fireEvent.change(screen.getByRole("searchbox", { name: "Search settings" }), {
      target: { value: "data export" },
    });

    expect(screen.getByRole("tab", { name: "Privacy/Export" })).toBeTruthy();
    expect(screen.getByText("Data Export")).toBeTruthy();
  });

  it("finds Model Context Protocol from MCP search terms", async () => {
    const { SettingsPage } = await import("./SettingsPage.tsx");

    render(<SettingsPage />);

    fireEvent.change(screen.getByRole("searchbox", { name: "Search settings" }), {
      target: { value: "MCP" },
    });

    expect(screen.getByRole("tab", { name: "Advanced" })).toBeTruthy();
    expect(screen.getByRole("heading", { name: "Model Context Protocol (MCP)" })).toBeTruthy();
  });

  it("shows an empty state when no category matches the search", async () => {
    const { SettingsPage } = await import("./SettingsPage.tsx");

    render(<SettingsPage />);

    fireEvent.change(screen.getByRole("searchbox", { name: "Search settings" }), {
      target: { value: "xyz" },
    });

    expect(screen.getByText("No settings categories match “xyz”.")).toBeTruthy();
    expect(screen.queryAllByRole("tab")).toHaveLength(0);
    expect(screen.queryByText("Password")).toBeNull();
  });

  it("clears the category search when a category is selected", async () => {
    const { SettingsPage } = await import("./SettingsPage.tsx");

    render(<SettingsPage />);

    const searchbox = screen.getByRole("searchbox", { name: "Search settings" });
    fireEvent.change(searchbox, { target: { value: "medication" } });
    fireEvent.click(screen.getByRole("tab", { name: "Medications" }));

    if (!(searchbox instanceof HTMLInputElement)) {
      throw new Error("Expected the settings search control to be an input.");
    }
    expect(searchbox.value).toBe("");
    expect(screen.getAllByRole("tab")).toHaveLength(7);
    expect(mockNavigate).toHaveBeenCalledWith({
      search: expect.any(Function),
    });
  });

  it.each([
    ["connections", "data-sources"],
    ["general", "models-units"],
    ["health", "models-units"],
    ["account", "account"],
  ] as const)("normalizes the legacy %s deep link to %s", async (legacyTab, currentCategory) => {
    expect(normalizeSettingsCategory(legacyTab)).toBe(currentCategory);
  });

  it("renders only data-source settings for a deep link", async () => {
    mockSearch = { tab: "data-sources" };
    const { SettingsPage } = await import("./SettingsPage.tsx");

    render(<SettingsPage />);

    expect(screen.getByText("DataSourcesPanel")).toBeTruthy();
    expect(screen.getByRole("link", { name: "Device Diagnostics" }).getAttribute("href")).toBe(
      "/settings/device-diagnostics",
    );
    expect(screen.getByText("Pair your Zepp app")).toBeTruthy();
    expect(screen.queryByRole("heading", { name: "Billing" })).toBeNull();
  });

  it("keeps advanced settings separate from data sources", async () => {
    mockSearch = { tab: "advanced" };
    const { SettingsPage } = await import("./SettingsPage.tsx");

    render(<SettingsPage />);

    expect(screen.getByRole("heading", { name: "Model Context Protocol (MCP)" })).toBeTruthy();
    expect(screen.getByText("Dashboard Layout")).toBeTruthy();
    expect(screen.queryByRole("heading", { name: "Data Sources" })).toBeNull();
  });

  it("shows and disconnects each active Zepp app independently", async () => {
    mockSearch = { tab: "data-sources" };
    mockZeppConnections = [{ connectionType: "zepp-main" }, { connectionType: "zepp-workout" }];
    const { SettingsPage } = await import("./SettingsPage.tsx");

    render(<SettingsPage />);

    expect(screen.getByText("Zepp app: Connected")).toBeTruthy();
    expect(screen.getByText("Workout extension: Connected")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Disconnect Zepp app" })).toBeTruthy();
    const workoutDisconnectButton = screen.getByRole("button", {
      name: "Disconnect Workout extension",
    });
    fireEvent.click(workoutDisconnectButton);
    expect(mockMutation.mutate).toHaveBeenCalledWith({
      connectionType: "zepp-workout",
    });
  });

  it("preserves other search state when changing tabs", async () => {
    mockSearch = { tab: "data-sources" };
    const { SettingsPage } = await import("./SettingsPage.tsx");

    render(<SettingsPage />);

    fireEvent.click(screen.getByRole("tab", { name: "Account" }));
    const tabNavigation = mockNavigate.mock.calls[0]?.[0];
    expect(applySearch(tabNavigation, { tab: "data-sources" })).toEqual({ tab: "account" });
  });

  it("associates every tab with the rendered tab panel", async () => {
    const { SettingsPage } = await import("./SettingsPage.tsx");

    render(<SettingsPage />);

    const panel = screen.getByRole("tabpanel");
    for (const tab of screen.getAllByRole("tab")) {
      expect(tab.getAttribute("aria-controls")).toBe(panel.id);
    }
  });

  it("reserves the resolved billing height across subscription states", async () => {
    mockSearch = { tab: "billing" };
    mockBillingStatusQuery.mockReturnValue({
      data: undefined,
      error: null,
      isLoading: true,
    });
    const { SettingsPage } = await import("./SettingsPage.tsx");

    const { rerender } = render(<SettingsPage />);
    const loadingContainer = screen.getByText("Loading subscription status...");

    expect(loadingContainer.className).toContain("min-h-44");
    expect(loadingContainer.className).toContain("sm:min-h-32");
    expect(loadingContainer.className).toContain("lg:min-h-28");

    mockBillingStatusQuery.mockReturnValue({
      data: {
        access: { kind: "full", reason: "paid_grant" },
        canManageBilling: false,
        hasFullAccess: true,
      },
      error: null,
      isLoading: false,
    });
    rerender(<SettingsPage />);

    const resolvedContainer = screen.getByText(
      "You currently have full access to your data.",
    ).parentElement;
    expect(resolvedContainer?.className).toContain("min-h-44");
    expect(resolvedContainer?.className).toContain("sm:min-h-32");
    expect(resolvedContainer?.className).toContain("lg:min-h-28");
  });

  it("explains a limited access window and offers checkout", async () => {
    mockSearch = { tab: "billing" };
    mockBillingStatusQuery.mockReturnValue({
      data: {
        access: {
          kind: "limited",
          reason: "signup_window",
          startDate: "2026-08-01",
          endDateExclusive: "2026-08-08",
        },
        canManageBilling: false,
        hasFullAccess: false,
      },
      error: null,
      isLoading: false,
    });
    const { SettingsPage } = await import("./SettingsPage.tsx");

    render(<SettingsPage />);

    expect(screen.getByText(/Your access is limited to your most recent 7 days/)).toBeTruthy();
    expect(
      screen.getByText(
        "Unlock your full health and fitness history, including long-term trends for workouts, sleep, and nutrition.",
      ),
    ).toBeTruthy();
    expect(screen.getByRole("button", { name: "Subscribe to Full Access" })).toBeTruthy();
    expect(screen.getByRole("link", { name: "Terms of Service" }).getAttribute("href")).toBe(
      "/terms",
    );
    expect(screen.getByRole("link", { name: "Privacy Policy" }).getAttribute("href")).toBe(
      "/privacy",
    );
    expect(screen.queryByRole("button", { name: "Manage Billing" })).toBeNull();
  });

  it("shows Stripe status and billing controls for a paid subscription", async () => {
    mockSearch = { tab: "billing" };
    mockBillingStatusQuery.mockReturnValue({
      data: {
        access: { kind: "full", reason: "stripe_subscription" },
        stripeSubscriptionStatus: "past_due",
        canManageBilling: true,
        hasFullAccess: true,
      },
      error: null,
      isLoading: false,
    });
    const { SettingsPage } = await import("./SettingsPage.tsx");

    render(<SettingsPage />);

    expect(screen.getByText("Stripe subscription status: past_due")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Manage Billing" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Subscribe to Full Access" })).toBeNull();
    expect(screen.getByRole("link", { name: "Terms of Service" }).getAttribute("href")).toBe(
      "/terms",
    );
    expect(screen.getByRole("link", { name: "Privacy Policy" }).getAttribute("href")).toBe(
      "/privacy",
    );
  });

  it("shows generic full-access copy without Stripe controls for an App Store subscription", async () => {
    mockSearch = { tab: "billing" };
    mockBillingStatusQuery.mockReturnValue({
      data: {
        access: { kind: "full", reason: "app_store_subscription" },
        appStoreSubscriptionStatus: "active",
        canManageAppStoreSubscription: true,
        canManageBilling: false,
        hasFullAccess: true,
        stripeSubscriptionStatus: null,
      },
      error: null,
      isLoading: false,
    });
    const { SettingsPage } = await import("./SettingsPage.tsx");

    render(<SettingsPage />);

    expect(screen.getByText("Full access is enabled.")).toBeTruthy();
    expect(screen.queryByText(/Stripe subscription status:/)).toBeNull();
    expect(screen.queryByRole("button", { name: "Manage Billing" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Subscribe to Full Access" })).toBeNull();
  });

  it("shows the pending checkout label while starting a subscription", async () => {
    mockSearch = { tab: "billing" };
    mockMutation.isPending = true;
    mockBillingStatusQuery.mockReturnValue({
      data: {
        access: {
          kind: "limited",
          reason: "signup_window",
          startDate: "2026-08-01",
          endDateExclusive: "2026-08-08",
        },
        canManageBilling: false,
        hasFullAccess: false,
      },
      error: null,
      isLoading: false,
    });
    const { SettingsPage } = await import("./SettingsPage.tsx");

    render(<SettingsPage />);

    expect(screen.getByRole("button", { name: "Opening checkout..." })).toHaveProperty(
      "disabled",
      true,
    );
  });

  it("shows the pending billing-portal label while opening account management", async () => {
    mockSearch = { tab: "billing" };
    mockMutation.isPending = true;
    mockBillingStatusQuery.mockReturnValue({
      data: {
        access: { kind: "full", reason: "stripe_subscription" },
        stripeSubscriptionStatus: "active",
        canManageBilling: true,
        hasFullAccess: true,
      },
      error: null,
      isLoading: false,
    });
    const { SettingsPage } = await import("./SettingsPage.tsx");

    render(<SettingsPage />);

    expect(screen.getByRole("button", { name: "Opening billing portal..." })).toHaveProperty(
      "disabled",
      true,
    );
  });

  it("shows the pending pairing label while claiming a Zepp connection", async () => {
    mockSearch = { tab: "data-sources" };
    mockMutation.isPending = true;
    const { SettingsPage } = await import("./SettingsPage.tsx");

    render(<SettingsPage />);

    expect(screen.getByRole("button", { name: "Connecting..." })).toHaveProperty("disabled", true);
  });

  it.each([
    ["zepp-main", "Zepp app"],
    ["zepp-workout", "Workout extension"],
  ] as const)(
    "identifies a successful %s Zepp pairing",
    async (connectionType, connectionLabel) => {
      mockSearch = { tab: "data-sources" };
      mockMutation.data = { connectionType };
      mockMutation.isSuccess = true;
      const { SettingsPage } = await import("./SettingsPage.tsx");

      render(<SettingsPage />);

      expect(
        screen.getByText(`${connectionLabel} connected. Return to Zepp to sync.`),
      ).toBeTruthy();
    },
  );

  it("preserves server billing errors and an absent billing response", async () => {
    mockSearch = { tab: "billing" };
    mockBillingStatusQuery.mockReturnValue({
      data: undefined,
      error: new Error("Billing status is unavailable"),
      isLoading: false,
    });
    const { SettingsPage } = await import("./SettingsPage.tsx");
    const { rerender } = render(<SettingsPage />);

    expect(screen.getByText("Billing status is unavailable")).toBeTruthy();

    mockBillingStatusQuery.mockReturnValue({ data: undefined, error: null, isLoading: false });
    rerender(<SettingsPage />);

    expect(screen.queryByText("Billing status is unavailable")).toBeNull();
    expect(screen.getByRole("region", { name: "Billing" }).textContent).not.toContain(
      "subscription",
    );
  });
});
