// @vitest-environment jsdom

import { ROUTINE_SYNC_DAYS, SYNC_ALL_ACTIONS } from "@dofek/providers/sync-actions";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

type MockQueryResult<TData> = {
  data: TData | undefined;
  isLoading: boolean;
  error: Error | null;
};

const mockDataHealthQuery = vi.hoisted(() =>
  vi.fn<() => MockQueryResult<unknown>>(() => ({ data: undefined, isLoading: false, error: null })),
);

const mockProvidersQuery = vi.hoisted(() =>
  vi.fn<() => MockQueryResult<Array<Record<string, unknown>>>>(() => ({
    data: [
      {
        id: "garmin",
        name: "Garmin",
        authorized: true,
        authType: "oauth",
        importOnly: false,
        pushOnly: false,
        needsReauth: false,
      },
      {
        id: "wahoo",
        name: "Wahoo",
        authorized: true,
        authType: "oauth",
        importOnly: false,
        pushOnly: false,
        needsReauth: false,
      },
    ],
    isLoading: false,
    error: null,
  })),
);

const mockSyncMutateAsync = vi.hoisted(() => vi.fn());
const mockTriggerSyncUseMutation = vi.hoisted(() => vi.fn());
const mockPollSyncJob = vi.hoisted(() => vi.fn());
const mockInvalidate = vi.hoisted(() => vi.fn());
const mockProvidersInvalidate = vi.hoisted(() => vi.fn());
const mockSyncStatusFetch = vi.hoisted(() => vi.fn());
const mockFileImportProviderCard = vi.hoisted(() => vi.fn());
const mockSyncProviderCard = vi.hoisted(() => vi.fn());
const mockActiveImportsQuery = vi.hoisted(() =>
  vi.fn<() => MockQueryResult<Array<Record<string, unknown>>>>(() => ({
    data: [],
    isLoading: false,
    error: null,
  })),
);
const mockActiveSyncsQuery = vi.hoisted(() =>
  vi.fn<() => MockQueryResult<Array<Record<string, unknown>>>>(() => ({
    data: [],
    isLoading: false,
    error: null,
  })),
);
const mockProviderStatsQuery = vi.hoisted(() =>
  vi.fn<() => MockQueryResult<Array<Record<string, unknown>>>>(() => ({
    data: [],
    isLoading: false,
    error: null,
  })),
);
const mockLogsQuery = vi.hoisted(() =>
  vi.fn<() => MockQueryResult<Array<Record<string, unknown>>>>(() => ({
    data: [],
    isLoading: false,
    error: null,
  })),
);
const mockCaptureException = vi.hoisted(() => vi.fn());
const mockUseDisplayWait = vi.hoisted(() => vi.fn());

vi.mock("../hooks/useDisplayWait.ts", () => ({ useDisplayWait: mockUseDisplayWait }));

vi.mock("../lib/trpc.ts", () => ({
  trpc: {
    processing: {
      status: { useQuery: mockDataHealthQuery },
      dismiss: { useMutation: () => ({ mutate: vi.fn(), isPending: false, error: null }) },
    },
    sync: {
      providers: {
        useQuery: mockProvidersQuery,
      },
      providerStats: { useQuery: mockProviderStatsQuery },
      logs: { useQuery: mockLogsQuery },
      activeSyncs: { useQuery: mockActiveSyncsQuery },
      activeImports: { useQuery: mockActiveImportsQuery },
      triggerSync: { useMutation: mockTriggerSyncUseMutation },
      syncStatus: { fetch: vi.fn() },
    },
    useUtils: () => ({
      invalidate: mockInvalidate,
      sync: {
        providers: { invalidate: mockProvidersInvalidate },
        syncStatus: { fetch: mockSyncStatusFetch },
      },
      processing: { status: { invalidate: vi.fn() } },
    }),
  },
}));

vi.mock("../lib/telemetry.ts", () => ({
  captureException: mockCaptureException,
}));

vi.mock("./DataSourcesAuthModals.tsx", () => ({
  CredentialAuthModal: ({
    onClose,
    onSuccess,
    providerName,
  }: {
    onClose: () => void;
    onSuccess: () => void;
    providerName: string;
  }) => (
    <div>
      {providerName} credentials
      <button type="button" onClick={onClose}>
        Close credentials
      </button>
      <button type="button" onClick={onSuccess}>
        Save credentials
      </button>
    </div>
  ),
  TokenAuthModal: ({
    onClose,
    onSuccess,
    providerName,
    tokenLabel,
    instructionsUrl,
  }: {
    onClose: () => void;
    onSuccess: () => void;
    providerName: string;
    tokenLabel: string;
    instructionsUrl: string;
  }) => (
    <div>
      {providerName} {tokenLabel} {instructionsUrl}
      <button type="button" onClick={onClose}>
        Close token
      </button>
      <button type="button" onClick={onSuccess}>
        Save token
      </button>
    </div>
  ),
  WhoopAuthModal: ({ onClose, onSuccess }: { onClose: () => void; onSuccess: () => void }) => (
    <>
      <button type="button" onClick={onClose}>
        WHOOP auth
      </button>
      <button type="button" onClick={onSuccess}>
        Save WHOOP auth
      </button>
    </>
  ),
}));

vi.mock("./FileImportProviderCard.tsx", () => ({
  FileImportProviderCard: (props: {
    providerId?: string;
    title: string;
    description: string;
    accept: string;
    importType: string;
    stats?: Record<string, unknown>;
    activeImport?: Record<string, unknown>;
  }) => {
    mockFileImportProviderCard(props);
    return (
      <section data-testid={`file-import-${props.providerId ?? props.title}`}>
        <h4>{props.title}</h4>
        <p>{props.description}</p>
        <button type="button">Import file</button>
      </section>
    );
  },
}));

vi.mock("./SyncProviderCard.tsx", () => ({
  SyncProviderCard: ({
    provider,
    state,
    recentLogs,
    needsAuth,
    needsReauth,
    pushOnly,
    onSync,
  }: {
    provider: { id: string; name: string };
    state: { status: string; message?: string };
    recentLogs: Array<{ status: string }>;
    needsAuth: boolean;
    needsReauth: boolean;
    pushOnly: boolean;
    onSync: () => void;
  }) => {
    mockSyncProviderCard({ provider, state, recentLogs, needsAuth, needsReauth, pushOnly });
    return (
      <section data-testid={`provider-card-${provider.id}`}>
        <h4>{provider.name}</h4>
        <p>{state.status}</p>
        {recentLogs[0] ? <p>Latest sync: {recentLogs[0].status}</p> : null}
        {state.message ? <p>{state.message}</p> : null}
        <button type="button" onClick={onSync}>
          Sync
        </button>
      </section>
    );
  },
}));

vi.mock("../lib/poll-sync-job.ts", () => ({
  pollSyncJob: mockPollSyncJob,
}));

vi.mock("@tanstack/react-router", () => ({
  Link: ({ children }: { children: ReactNode }) => <a href="/providers/garmin">{children}</a>,
}));

import { DataSourcesPanel } from "./DataSourcesPanel.tsx";
import { PageSection } from "./PageSection.tsx";

afterEach(cleanup);

describe("DataSourcesPanel", () => {
  beforeEach(() => {
    mockUseDisplayWait.mockClear();
    mockProvidersQuery.mockReturnValue({
      data: [
        {
          id: "garmin",
          name: "Garmin",
          authorized: true,
          authType: "oauth",
          importOnly: false,
          pushOnly: false,
          needsReauth: false,
        },
        {
          id: "wahoo",
          name: "Wahoo",
          authorized: true,
          authType: "oauth",
          importOnly: false,
          pushOnly: false,
          needsReauth: false,
        },
      ],
      isLoading: false,
      error: null,
    });
    mockDataHealthQuery.mockReturnValue({ data: undefined, isLoading: false, error: null });
    mockSyncMutateAsync.mockReset();
    mockTriggerSyncUseMutation.mockReset();
    mockTriggerSyncUseMutation.mockReturnValue({
      mutateAsync: mockSyncMutateAsync,
      isPending: false,
    });
    mockSyncMutateAsync.mockResolvedValue({
      jobId: undefined,
      jobIds: [],
      providerJobs: [],
      providerResults: [],
    });
    mockPollSyncJob.mockReset();
    mockPollSyncJob.mockResolvedValue(undefined);
    mockInvalidate.mockReset();
    mockProvidersInvalidate.mockReset();
    mockSyncStatusFetch.mockReset();
    mockFileImportProviderCard.mockClear();
    mockSyncProviderCard.mockClear();
    mockActiveImportsQuery.mockReset();
    mockActiveImportsQuery.mockReturnValue({ data: [], isLoading: false, error: null });
    mockActiveSyncsQuery.mockReset();
    mockActiveSyncsQuery.mockReturnValue({ data: [], isLoading: false, error: null });
    mockProviderStatsQuery.mockReset();
    mockProviderStatsQuery.mockReturnValue({ data: [], isLoading: false, error: null });
    mockLogsQuery.mockReset();
    mockLogsQuery.mockReturnValue({ data: [], isLoading: false, error: null });
    mockCaptureException.mockReset();
  });

  it("measures visible sync history, provider stats, and processing status waits", () => {
    mockLogsQuery.mockReturnValue({ data: undefined, isLoading: true, error: null });
    render(<DataSourcesPanel />);

    expect(mockUseDisplayWait).toHaveBeenCalledWith(
      "data-sources-history",
      expect.objectContaining({ data: undefined, isLoading: true }),
      false,
    );
    expect(mockUseDisplayWait).toHaveBeenCalledWith(
      "data-sources-stats",
      expect.objectContaining({ data: [], isLoading: false }),
      true,
    );
    expect(mockUseDisplayWait).toHaveBeenCalledWith(
      "data-sources-processing",
      expect.objectContaining({ data: undefined, isLoading: false }),
      false,
    );
  });

  it("does not measure history or stats while provider cards are hidden loading", () => {
    mockProvidersQuery.mockReturnValue({ data: undefined, isLoading: true, error: null });

    render(<DataSourcesPanel />);

    expect(mockUseDisplayWait).toHaveBeenCalledWith("data-sources-history", undefined, false);
    expect(mockUseDisplayWait).toHaveBeenCalledWith("data-sources-stats", undefined, false);
    expect(mockUseDisplayWait).toHaveBeenCalledWith(
      "data-sources-processing",
      expect.objectContaining({ data: undefined, isLoading: false }),
      false,
    );
  });

  it("uses the Settings section as its single Data Sources heading", () => {
    render(
      <PageSection title="Data Sources" subtitle="Connect and manage health data providers">
        <DataSourcesPanel />
      </PageSection>,
    );

    expect(screen.getAllByRole("heading", { name: "Data Sources" })).toHaveLength(1);
    expect(screen.getByRole("region", { name: "Available data sources" })).toBeTruthy();
  });

  it("groups Garmin connection methods behind a single provider card", () => {
    mockProvidersQuery.mockReturnValue({
      data: [
        {
          id: "garmin",
          name: "Garmin",
          authorized: true,
          authType: "oauth",
          importOnly: false,
          pushOnly: false,
          needsReauth: false,
        },
        {
          id: "garmin-dump",
          name: "Garmin Dump",
          authorized: false,
          authType: "file-import",
          importOnly: true,
          pushOnly: false,
          needsReauth: false,
        },
      ],
      isLoading: false,
      error: null,
    });

    render(<DataSourcesPanel />);

    expect(screen.getByRole("region", { name: "Garmin connection methods" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Garmin Connect" })).toHaveAttribute(
      "aria-pressed",
      "true",
    );
    fireEvent.click(screen.getByRole("button", { name: "Data export" }));
    expect(screen.getByTestId("file-import-garmin-dump")).toBeTruthy();
    expect(screen.queryByTestId("provider-card-garmin")).toBeNull();
  });

  it("reserves a stable provider region while inventory loads", () => {
    mockProvidersQuery.mockReturnValue({
      data: undefined,
      isLoading: true,
      error: null,
    });
    mockDataHealthQuery.mockReturnValue({
      data: undefined,
      isLoading: true,
      error: null,
    });

    const { rerender } = render(<DataSourcesPanel />);
    const loadingRegion = screen.getByRole("region", { name: "Available data sources" });

    expect(screen.queryByRole("region", { name: "Sync all providers" })).toBeNull();
    expect(loadingRegion.getAttribute("aria-busy")).toBe("true");
    expect(loadingRegion.className).toContain("min-h-80");
    expect(loadingRegion.className).toContain("sm:min-h-96");
    expect(loadingRegion.className).toContain("lg:min-h-[28rem]");
    expect(within(loadingRegion).getByText("Loading processing status…")).toBeTruthy();

    mockProvidersQuery.mockReturnValue({
      data: [
        {
          id: "garmin",
          name: "Garmin",
          authorized: true,
          authType: "oauth",
          importOnly: false,
          pushOnly: false,
          needsReauth: false,
        },
        {
          id: "whoop",
          name: "WHOOP",
          authorized: true,
          authType: "oauth2",
          importOnly: false,
          pushOnly: false,
          needsReauth: false,
        },
      ],
      isLoading: false,
      error: null,
    });
    rerender(<DataSourcesPanel />);

    const processingRegion = screen.getByRole("region", { name: "Available data sources" });
    expect(
      within(processingRegion).getByRole("region", { name: "Sync all providers" }),
    ).toBeTruthy();
    expect(processingRegion).toBe(loadingRegion);
    expect(processingRegion.getAttribute("aria-busy")).toBe("true");
    expect(within(processingRegion).getByText("Loading processing status…")).toBeTruthy();
    expect(screen.getByTestId("provider-card-garmin")).toBeTruthy();

    mockDataHealthQuery.mockReturnValue({
      data: undefined,
      isLoading: false,
      error: null,
    });
    rerender(<DataSourcesPanel />);

    const resolvedRegion = screen.getByRole("region", { name: "Available data sources" });
    expect(resolvedRegion).toBe(loadingRegion);
    expect(resolvedRegion.getAttribute("aria-busy")).toBe("false");
    expect(screen.getByTestId("provider-card-garmin")).toBeTruthy();
  });

  it("renders Ziva through the generic sync provider card", () => {
    mockProvidersQuery.mockReturnValue({
      data: [
        {
          id: "ziva",
          name: "Ziva",
          authorized: false,
          authType: "oauth",
          importOnly: false,
          pushOnly: false,
          needsReauth: false,
        },
      ],
      isLoading: false,
      error: null,
    });

    render(<DataSourcesPanel />);

    expect(screen.getByTestId("provider-card-ziva")).toBeTruthy();
    expect(mockSyncProviderCard).toHaveBeenCalledWith(
      expect.objectContaining({
        provider: expect.objectContaining({ id: "ziva", name: "Ziva" }),
      }),
    );
  });

  it("shows active processing progress above provider cards", () => {
    mockDataHealthQuery.mockReturnValue({
      data: {
        overallStatus: "active",
        generatedAt: "2026-06-30T08:00:00.000Z",
        scope: { providerId: null, datasets: ["providers"] },
        operations: [],
        datasets: [
          {
            key: "activity",
            label: "Activities",
            rawRows: 120,
            latestRawAt: "2026-06-30T07:00:00.000Z",
            latestReadModelAt: "2026-06-29T07:00:00.000Z",
            cdcLagSeconds: 60,
            readModelLagSeconds: 86400,
            status: "active",
            progressPercentage: 60,
            message: "Activities are updating.",
          },
        ],
      },
      isLoading: false,
      error: null,
    });

    render(<DataSourcesPanel />);

    expect(mockDataHealthQuery).toHaveBeenCalledWith(
      { datasets: ["providers"] },
      expect.any(Object),
    );
    const readiness = screen.getByText("Recomputing activities", { selector: "span" });
    const provider = screen.getByText("Garmin");

    expect(
      readiness.compareDocumentPosition(provider) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
  });

  it("keeps cached providers visible when a background refresh fails", () => {
    const refreshError = new Error(
      "Analytics data is temporarily unavailable. Please retry in a minute.",
    );
    mockProvidersQuery.mockReturnValue({
      data: [
        {
          id: "garmin",
          name: "Garmin",
          authorized: true,
          authType: "oauth",
          importOnly: false,
          pushOnly: false,
          needsReauth: false,
        },
      ],
      isLoading: false,
      error: refreshError,
    });

    render(<DataSourcesPanel />);

    expect(screen.getByTestId("provider-card-garmin")).toBeTruthy();
    expect(screen.getByText(refreshError.message)).toBeTruthy();
  });

  it("groups WHOOP Cloud and Bluetooth in one provider section", () => {
    mockProvidersQuery.mockReturnValue({
      data: [
        {
          id: "whoop",
          name: "WHOOP (Cloud)",
          authorized: true,
          authType: "custom:whoop",
          importOnly: false,
          pushOnly: false,
          needsReauth: false,
        },
        {
          id: "whoop_ble",
          name: "WHOOP (Bluetooth)",
          authorized: true,
          authType: "none",
          importOnly: false,
          pushOnly: true,
          needsReauth: false,
        },
      ],
      isLoading: false,
      error: null,
    });

    render(<DataSourcesPanel />);

    expect(screen.getByRole("region", { name: "WHOOP connection methods" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Cloud" })).toHaveAttribute("aria-pressed", "true");
    fireEvent.click(screen.getByRole("button", { name: "Bluetooth" }));
    expect(screen.getByTestId("provider-card-whoop_ble")).toBeTruthy();
    expect(screen.queryByTestId("provider-card-whoop")).toBeNull();
  });

  it.each(["token", "public-profile"])(
    "opens the %s connection form with server instructions",
    (authType) => {
      mockProvidersQuery.mockReturnValue({
        data: [
          {
            id: "wger",
            name: "Wger",
            authorized: false,
            authType,
            tokenAuth: {
              kind: authType === "public-profile" ? "public-profile" : "access-token",
              label: "JWT refresh token",
              instructionsUrl: "https://wger.readthedocs.io/en/latest/api/api.html#jwt-tokens",
            },
            importOnly: false,
            pushOnly: false,
            needsReauth: false,
          },
        ],
        isLoading: false,
        error: null,
      });

      render(<DataSourcesPanel />);
      fireEvent.click(
        within(screen.getByTestId("provider-card-wger")).getByRole("button", { name: "Sync" }),
      );

      expect(
        screen.getByText(
          "Wger JWT refresh token https://wger.readthedocs.io/en/latest/api/api.html#jwt-tokens",
        ),
      ).toBeTruthy();
    },
  );

  it("surfaces and reports missing personal-token metadata", () => {
    mockProvidersQuery.mockReturnValue({
      data: [
        {
          id: "wger",
          name: "Wger",
          authorized: false,
          authType: "token",
          tokenAuth: null,
          importOnly: false,
          pushOnly: false,
          needsReauth: false,
        },
      ],
      isLoading: false,
      error: null,
    });

    render(<DataSourcesPanel />);
    fireEvent.click(
      within(screen.getByTestId("provider-card-wger")).getByRole("button", { name: "Sync" }),
    );

    expect(
      screen.getByText("Wger personal-token authentication is unavailable. Refresh and try again."),
    ).toBeTruthy();
    expect(mockCaptureException).toHaveBeenCalledWith(expect.any(Error), {
      operation: "connect-provider",
      providerId: "wger",
    });
    expect(mockCaptureException.mock.calls[0]?.[0]).toMatchObject({
      message: "Wger personal-token authentication is unavailable. Refresh and try again.",
    });
  });

  it("shows provider stats failures without hiding known provider cards", () => {
    const statsError = new Error("Provider statistics are temporarily unavailable");
    mockProviderStatsQuery.mockReturnValue({
      data: undefined,
      isLoading: false,
      error: statsError,
    });

    render(<DataSourcesPanel />);

    expect(screen.getByTestId("provider-card-garmin")).toBeTruthy();
    expect(screen.getByText(statsError.message)).toBeTruthy();
  });

  it("keeps cached sync history on cards when its background refresh fails", () => {
    const cachedLog = {
      id: "log-1",
      providerId: "garmin",
      dataType: "activities",
      status: "success",
      recordCount: 12,
      errorMessage: null,
      authFailureReason: null,
      durationMs: 100,
      syncedAt: "2026-07-24T12:00:00.000Z",
    };
    const logsError = new Error("Sync history refresh failed");
    mockLogsQuery.mockReturnValue({
      data: [cachedLog],
      isLoading: false,
      error: logsError,
    });

    render(<DataSourcesPanel />);

    expect(screen.getByTestId("provider-card-garmin")).toBeTruthy();
    expect(screen.getByText(logsError.message)).toBeTruthy();
  });

  it("uses provider-scoped history when the global history request is empty", () => {
    mockProvidersQuery.mockReturnValue({
      data: [
        {
          id: "garmin",
          name: "Garmin",
          authorized: true,
          authType: "oauth",
          importOnly: false,
          pushOnly: false,
          needsReauth: false,
          recentLogs: [
            {
              id: "garmin-log-1",
              status: "success",
              syncedAt: "2026-07-24T12:00:00.000Z",
              durationMs: 100,
              recordCount: 12,
              dataType: "activities",
              errorMessage: null,
              authFailureReason: null,
            },
          ],
        },
      ],
      isLoading: false,
      error: null,
    });
    mockLogsQuery.mockReturnValue({ data: [], isLoading: false, error: null });

    render(<DataSourcesPanel />);

    expect(
      within(screen.getByTestId("provider-card-garmin")).getByText("Latest sync: success"),
    ).toBeTruthy();
  });

  it("starts an unbounded sync for all connected providers only after confirmation", async () => {
    mockSyncMutateAsync.mockResolvedValue({ providerResults: [] });
    render(<DataSourcesPanel />);

    fireEvent.click(screen.getByRole("button", { name: SYNC_ALL_ACTIONS.full.accessibilityLabel }));
    const dialog = screen.getByRole("dialog");
    expect(within(dialog).getByText(SYNC_ALL_ACTIONS.full.confirmationDescription)).toBeTruthy();
    expect(mockSyncMutateAsync).not.toHaveBeenCalled();

    fireEvent.click(
      within(dialog).getByRole("button", { name: SYNC_ALL_ACTIONS.full.confirmLabel }),
    );
    await waitFor(() => {
      expect(mockSyncMutateAsync).toHaveBeenCalledExactlyOnceWith({ sinceDays: undefined });
    });
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("shows sync-all skipped and failed provider outcomes only on matching cards", async () => {
    mockSyncMutateAsync.mockResolvedValue({
      jobId: "garmin:job-garmin",
      jobIds: ["garmin:job-garmin"],
      providerJobs: [
        { providerId: "garmin", jobId: "garmin:job-garmin", queueName: "sync-garmin" },
      ],
      providerResults: [
        {
          providerId: "garmin",
          status: "skippedCooldown",
          message: "Provider sync skipped: rate-limit cooldown active",
        },
        {
          providerId: "wahoo",
          status: "failed",
          message: "provider queue unavailable",
        },
      ],
    });

    render(<DataSourcesPanel />);
    fireEvent.click(screen.getByText("Sync recent data"));

    const garminCard = within(screen.getByTestId("provider-card-garmin"));
    const wahooCard = within(screen.getByTestId("provider-card-wahoo"));

    await waitFor(() => {
      expect(
        garminCard.getByText("Provider sync skipped: rate-limit cooldown active"),
      ).toBeTruthy();
      expect(wahooCard.getByText("provider queue unavailable")).toBeTruthy();
    });
    expect(garminCard.queryByText("provider queue unavailable")).toBeNull();
    expect(wahooCard.queryByText("Provider sync skipped: rate-limit cooldown active")).toBeNull();
    expect(mockPollSyncJob).not.toHaveBeenCalled();
  });

  it("polls provider-scoped job ids for sync-all started and already queued outcomes", async () => {
    mockSyncMutateAsync.mockResolvedValue({
      jobId: "garmin:job-garmin",
      jobIds: ["garmin:job-garmin", "wahoo:job-wahoo"],
      providerJobs: [
        { providerId: "garmin", jobId: "garmin:job-garmin", queueName: "sync-garmin" },
        { providerId: "wahoo", jobId: "wahoo:job-wahoo", queueName: "sync-wahoo" },
      ],
      providerResults: [
        {
          providerId: "garmin",
          status: "started",
          jobId: "garmin:job-garmin",
          queueName: "sync-garmin",
        },
        {
          providerId: "wahoo",
          status: "alreadyQueued",
          jobId: "wahoo:job-wahoo",
          queueName: "sync-wahoo",
        },
      ],
    });

    render(<DataSourcesPanel />);
    fireEvent.click(screen.getByText("Sync recent data"));

    await waitFor(() => {
      expect(mockPollSyncJob).toHaveBeenCalledWith(
        expect.objectContaining({
          jobId: "garmin:job-garmin",
          providerIds: ["garmin"],
        }),
      );
      expect(mockPollSyncJob).toHaveBeenCalledWith(
        expect.objectContaining({
          jobId: "wahoo:job-wahoo",
          providerIds: ["wahoo"],
        }),
      );
    });
    expect(mockPollSyncJob).toHaveBeenCalledTimes(2);
  });

  it("reports provider sync startup failures with sanitized context", async () => {
    const error = new Error("Provider queue unavailable");
    mockSyncMutateAsync.mockRejectedValue(error);

    render(<DataSourcesPanel />);
    fireEvent.click(within(screen.getByTestId("provider-card-garmin")).getByText("Sync"));

    await waitFor(() =>
      expect(
        within(screen.getByTestId("provider-card-garmin")).getByText(error.message),
      ).toBeTruthy(),
    );
    expect(mockTriggerSyncUseMutation).toHaveBeenCalledWith({
      meta: { errorReportedLocally: true },
    });
    expect(mockCaptureException).toHaveBeenCalledWith(error, {
      operation: "sync.triggerSync",
      providerId: "garmin",
    });
  });

  it("reports bulk sync startup failures once without provider inputs", async () => {
    const error = new Error("Provider queues unavailable");
    mockSyncMutateAsync.mockRejectedValue(error);

    render(<DataSourcesPanel />);
    fireEvent.click(screen.getByText("Sync recent data"));

    await waitFor(() =>
      expect(
        within(screen.getByTestId("provider-card-garmin")).getByText(error.message),
      ).toBeTruthy(),
    );
    expect(screen.getByRole("alert")).toHaveTextContent(error.message);
    expect(mockCaptureException).toHaveBeenCalledTimes(1);
    expect(mockCaptureException).toHaveBeenCalledWith(error, {
      operation: "sync.triggerSync",
    });
  });

  it("keeps both bulk actions disabled while provider jobs are still polling", async () => {
    mockSyncMutateAsync.mockResolvedValue({
      jobId: "garmin:job-garmin",
      jobIds: ["garmin:job-garmin"],
      providerJobs: [
        { providerId: "garmin", jobId: "garmin:job-garmin", queueName: "sync-garmin" },
      ],
      providerResults: [
        {
          providerId: "garmin",
          status: "started",
          jobId: "garmin:job-garmin",
          queueName: "sync-garmin",
        },
      ],
    });
    mockPollSyncJob.mockImplementation(() => new Promise(() => {}));

    render(<DataSourcesPanel />);
    fireEvent.click(screen.getByText("Sync recent data"));

    await waitFor(() => {
      expect(
        screen.getByRole("button", { name: "Sync all providers for the last 7 days" }),
      ).toBeDisabled();
      expect(
        screen.getByRole("button", { name: "Sync full history for all providers" }),
      ).toBeDisabled();
    });
    expect(screen.getByRole("status")).toHaveTextContent("Follow each provider below");
  });

  it("reports polling failures without the job id and skips the global duplicate", async () => {
    const pollError = new Error("Sync status unavailable");
    const jobId = "secret-job-id";
    mockSyncMutateAsync.mockResolvedValue({
      jobId,
      jobIds: [jobId],
      providerJobs: [{ providerId: "garmin", jobId, queueName: "sync-garmin" }],
      providerResults: [
        { providerId: "garmin", status: "started", jobId, queueName: "sync-garmin" },
      ],
    });
    mockPollSyncJob.mockImplementation(async (options) => {
      await options.fetchStatus(jobId);
      options.onError?.(pollError);
    });

    render(<DataSourcesPanel />);
    fireEvent.click(within(screen.getByTestId("provider-card-garmin")).getByText("Sync"));

    await waitFor(() => expect(mockCaptureException).toHaveBeenCalled());
    expect(mockSyncStatusFetch).toHaveBeenCalledWith(
      { jobId },
      {
        staleTime: 0,
        meta: { errorReportedLocally: true },
      },
    );
    expect(mockCaptureException).toHaveBeenCalledWith(pollError, {
      operation: "sync.syncStatus",
      providerId: "garmin",
    });
    expect(JSON.stringify(mockCaptureException.mock.calls)).not.toContain(jobId);
  });

  it("shows the active sync server error message", () => {
    mockActiveSyncsQuery.mockReturnValue({
      data: [],
      isLoading: false,
      error: new Error("Active syncs are temporarily unavailable. Please try again."),
    });

    render(<DataSourcesPanel />);

    expect(
      screen.getByText("Active syncs are temporarily unavailable. Please try again."),
    ).toBeTruthy();
  });

  it("reflects completed and failed active provider jobs before polling resumes", async () => {
    mockActiveSyncsQuery.mockReturnValue({
      data: [
        {
          jobId: "sync-active",
          status: "queued",
          providers: {
            garmin: { status: "done", message: "Garmin is up to date" },
            wahoo: { status: "error", message: "Wahoo authorization expired" },
          },
        },
      ],
      isLoading: false,
      error: null,
    });

    const { rerender } = render(<DataSourcesPanel />);

    await waitFor(() => {
      expect(screen.getByText("Garmin is up to date")).toBeTruthy();
      expect(screen.getByText("Wahoo authorization expired")).toBeTruthy();
    });
    expect(mockPollSyncJob).toHaveBeenCalledWith(
      expect.objectContaining({ jobId: "sync-active", providerIds: ["garmin", "wahoo"] }),
    );

    mockActiveSyncsQuery.mockReturnValue({
      data: [
        {
          jobId: "sync-active",
          status: "queued",
          providers: {
            garmin: { status: "done", message: "Garmin is up to date" },
            wahoo: { status: "error", message: "Wahoo authorization expired" },
          },
        },
      ],
      isLoading: false,
      error: null,
    });
    rerender(<DataSourcesPanel />);

    expect(mockPollSyncJob).toHaveBeenCalledTimes(1);
  });

  it("cancels active sync polling when the panel unmounts", async () => {
    mockActiveSyncsQuery.mockReturnValue({
      data: [
        {
          jobId: "wahoo:job-active",
          status: "running",
          providers: { wahoo: { status: "running", message: "Syncing activities" } },
        },
      ],
      isLoading: false,
      error: null,
    });
    let pollingSignal: AbortSignal | undefined;
    mockPollSyncJob.mockImplementationOnce((options: { signal?: AbortSignal }) => {
      pollingSignal = options.signal;
      return new Promise<void>((resolve) => {
        options.signal?.addEventListener("abort", () => resolve(), { once: true });
      });
    });

    const { unmount } = render(<DataSourcesPanel />);
    await waitFor(() => {
      expect(mockPollSyncJob).toHaveBeenCalledOnce();
    });

    expect(pollingSignal?.aborted).toBe(false);
    unmount();
    expect(pollingSignal?.aborted).toBe(true);
  });

  it.each([
    ["crimpd", "Crimpd"],
    ["eight-a", "8a.nu / Vertical-Life"],
  ])("starts account sync for connected %s", async (id, name) => {
    mockProvidersQuery.mockReturnValue({
      data: [
        {
          id,
          name,
          authorized: true,
          authType: "credential",
          importOnly: false,
          pushOnly: false,
          needsReauth: false,
        },
      ],
      isLoading: false,
      error: null,
    });
    mockSyncMutateAsync.mockResolvedValue({ providerResults: [] });
    render(<DataSourcesPanel />);
    fireEvent.click(screen.getByRole("button", { name: "Sync" }));
    await waitFor(() => {
      expect(mockSyncMutateAsync).toHaveBeenCalledWith({
        providerId: id,
        sinceDays: ROUTINE_SYNC_DAYS,
      });
    });
  });

  it.each([
    ["crimpd", "Crimpd", ".zip logbook export from Crimpd", ".zip"],
    ["eight-a", "8a.nu / Vertical-Life", ".csv logbook export from 8a.nu", ".csv"],
    ["moonboard", "MoonBoard", ".csv logbook export from BoardLib", ".csv"],
  ])("offers the correct file import for %s", async (id, name, description, accept) => {
    vi.resetModules();
    const { DataSourcesPanel: FreshDataSourcesPanel } = await import("./DataSourcesPanel.tsx");
    mockProvidersQuery.mockReturnValue({
      data: [
        {
          id,
          name,
          authorized: true,
          authType: "file-import",
          importOnly: true,
          pushOnly: false,
          needsReauth: false,
        },
      ],
      isLoading: false,
      error: null,
    });
    render(<FreshDataSourcesPanel />);
    expect(screen.getByTestId(`file-import-${id}`)).toBeTruthy();
    expect(mockFileImportProviderCard).toHaveBeenCalledWith(
      expect.objectContaining({ providerId: id, title: name, description, accept, importType: id }),
    );
  });

  it("shows Kaya as a file import source with export upload routes", () => {
    mockProvidersQuery.mockReturnValue({
      data: [
        {
          id: "kaya-export",
          name: "Kaya",
          authorized: true,
          authType: "file-import",
          importOnly: true,
          pushOnly: false,
          needsReauth: false,
        },
      ],
      isLoading: false,
      error: null,
    });

    render(<DataSourcesPanel />);

    expect(screen.getByTestId("file-import-kaya-export")).toBeTruthy();
    expect(screen.getByText("Kaya")).toBeTruthy();
    expect(screen.getByText(".csv export from Kaya")).toBeTruthy();
    expect(mockFileImportProviderCard).toHaveBeenCalledWith(
      expect.objectContaining({
        providerId: "kaya-export",
        title: "Kaya",
        description: ".csv export from Kaya",
        accept: ".csv",
        importType: "kaya-export",
      }),
    );
  });

  it("passes provider summaries to file import cards", () => {
    const appleHealthStats = {
      providerId: "apple_health",
      activities: 0,
      metricStream: 205_367,
      dailyMetrics: 229,
      sleepSessions: 155,
      bodyMeasurements: 43,
      healthEvents: 392,
      foodEntries: 0,
      nutritionDaily: 0,
      clinicalRecords: 0,
      climbingLogEntries: 0,
    };
    const kayaStats = {
      providerId: "kaya-export",
      activities: 352,
      metricStream: 205_367,
      dailyMetrics: 229,
      sleepSessions: 155,
      bodyMeasurements: 43,
      healthEvents: 392,
      foodEntries: 0,
      nutritionDaily: 0,
      clinicalRecords: 0,
      climbingLogEntries: 0,
    };
    mockProvidersQuery.mockReturnValue({
      data: [
        {
          id: "kaya-export",
          name: "Kaya",
          authorized: true,
          authType: "file-import",
          importOnly: true,
          pushOnly: false,
          needsReauth: false,
        },
      ],
      isLoading: false,
      error: null,
    });
    mockProviderStatsQuery.mockReturnValue({
      data: [appleHealthStats, kayaStats],
      isLoading: false,
      error: null,
    });

    render(<DataSourcesPanel />);

    expect(mockFileImportProviderCard).toHaveBeenCalledWith(
      expect.objectContaining({
        providerId: "kaya-export",
        stats: kayaStats,
      }),
    );
    expect(mockFileImportProviderCard).toHaveBeenCalledWith(
      expect.objectContaining({
        providerId: "apple_health",
        stats: appleHealthStats,
      }),
    );
  });

  it("passes active imports to the matching settings card after refresh", () => {
    const activeImport = {
      jobId: "job-kaya",
      providerId: "kaya-export",
      status: "running",
      percentage: 42,
      message: "Importing climbs",
    };
    mockProvidersQuery.mockReturnValue({
      data: [
        {
          id: "kaya-export",
          name: "Kaya",
          authorized: true,
          authType: "file-import",
          importOnly: true,
          pushOnly: false,
          needsReauth: false,
        },
      ],
      isLoading: false,
      error: null,
    });
    mockActiveImportsQuery.mockReturnValue({
      data: [activeImport],
      isLoading: false,
      error: null,
    });

    render(<DataSourcesPanel />);

    expect(mockFileImportProviderCard).toHaveBeenCalledWith(
      expect.objectContaining({ providerId: "kaya-export", activeImport }),
    );
  });

  it("renders Apple Health through the shared file import provider card", () => {
    render(<DataSourcesPanel />);

    expect(screen.getByTestId("file-import-apple_health")).toBeTruthy();
    expect(screen.getByText("Import file")).toBeTruthy();
    expect(mockFileImportProviderCard).toHaveBeenCalledWith(
      expect.objectContaining({
        providerId: "apple_health",
        title: "Apple Health",
        description: ".zip or .xml from Health app export",
        importType: "apple-health",
      }),
    );
  });

  it("passes each provider's connection state to its card", () => {
    mockProvidersQuery.mockReturnValue({
      data: [
        {
          id: "credentials",
          name: "Credentials",
          authorized: false,
          authType: "credential",
          importOnly: false,
          pushOnly: false,
          needsReauth: false,
        },
        {
          id: "reauth",
          name: "Reauthentication",
          authorized: true,
          authType: "oauth",
          importOnly: false,
          pushOnly: false,
          needsReauth: true,
        },
        {
          id: "push",
          name: "Push only",
          authorized: false,
          authType: "none",
          importOnly: false,
          pushOnly: true,
          needsReauth: false,
        },
      ],
      isLoading: false,
      error: null,
    });

    render(<DataSourcesPanel />);

    expect(mockSyncProviderCard).toHaveBeenCalledWith(
      expect.objectContaining({
        provider: expect.objectContaining({ id: "credentials" }),
        needsAuth: true,
        needsReauth: false,
        pushOnly: false,
      }),
    );
    expect(mockSyncProviderCard).toHaveBeenCalledWith(
      expect.objectContaining({
        provider: expect.objectContaining({ id: "reauth" }),
        needsAuth: false,
        needsReauth: true,
        pushOnly: false,
      }),
    );
    expect(mockSyncProviderCard).toHaveBeenCalledWith(
      expect.objectContaining({
        provider: expect.objectContaining({ id: "push" }),
        needsAuth: false,
        needsReauth: false,
        pushOnly: true,
      }),
    );
  });

  it("opens and completes every supported authentication modal", () => {
    mockProvidersQuery.mockReturnValue({
      data: [
        {
          id: "eight-sleep",
          name: "Eight Sleep",
          authorized: false,
          authType: "credential",
          importOnly: false,
          pushOnly: false,
          needsReauth: false,
        },
        {
          id: "whoop",
          name: "WHOOP",
          authorized: false,
          authType: "custom:whoop",
          importOnly: false,
          pushOnly: false,
          needsReauth: false,
        },
      ],
      isLoading: false,
      error: null,
    });

    render(<DataSourcesPanel />);

    fireEvent.click(within(screen.getByTestId("provider-card-eight-sleep")).getByText("Sync"));
    expect(screen.getByText("Eight Sleep credentials")).toBeTruthy();
    fireEvent.click(screen.getByText("Save credentials"));
    expect(mockProvidersInvalidate).toHaveBeenCalled();

    fireEvent.click(within(screen.getByTestId("provider-card-whoop")).getByText("Sync"));
    expect(screen.getByText("WHOOP auth")).toBeTruthy();
    fireEvent.click(screen.getByText("Save WHOOP auth"));

    expect(mockProvidersInvalidate).toHaveBeenCalledTimes(2);
  });

  it("opens an OAuth connection and leaves push-only providers inactive", () => {
    const open = vi.spyOn(window, "open").mockImplementation(() => null);
    mockProvidersQuery.mockReturnValue({
      data: [
        {
          id: "oauth",
          name: "OAuth",
          authorized: false,
          authType: "oauth",
          importOnly: false,
          pushOnly: false,
          needsReauth: false,
        },
        {
          id: "push",
          name: "Push",
          authorized: false,
          authType: "none",
          importOnly: false,
          pushOnly: true,
          needsReauth: false,
        },
      ],
      isLoading: false,
      error: null,
    });

    render(<DataSourcesPanel />);

    fireEvent.click(within(screen.getByTestId("provider-card-oauth")).getByText("Sync"));
    fireEvent.click(within(screen.getByTestId("provider-card-push")).getByText("Sync"));

    expect(open).toHaveBeenCalledWith("/auth/provider/oauth", "_blank");
    expect(mockSyncMutateAsync).not.toHaveBeenCalled();
    open.mockRestore();
  });

  it("opens OAuth1 provider authorization in a new tab", () => {
    const open = vi.spyOn(window, "open").mockImplementation(() => null);
    mockProvidersQuery.mockReturnValue({
      data: [
        {
          id: "strava",
          name: "Strava",
          authorized: false,
          authType: "oauth1",
          importOnly: false,
          pushOnly: false,
          needsReauth: false,
        },
      ],
      isLoading: false,
      error: null,
    });

    render(<DataSourcesPanel />);
    fireEvent.click(within(screen.getByTestId("provider-card-strava")).getByText("Sync"));

    expect(open).toHaveBeenCalledWith("/auth/provider/strava", "_blank");
    open.mockRestore();
  });

  it("shows single-provider cooldown and startup failures without polling", async () => {
    mockProvidersQuery.mockReturnValue({
      data: [
        {
          id: "syncable",
          name: "Syncable",
          authorized: true,
          authType: "none",
          importOnly: false,
          pushOnly: false,
          needsReauth: false,
        },
      ],
      isLoading: false,
      error: null,
    });
    mockSyncMutateAsync.mockResolvedValue({
      jobId: undefined,
      jobIds: [],
      providerJobs: [],
      providerResults: [
        {
          providerId: "syncable",
          status: "skippedCooldown",
          message: "Syncable is cooling down",
        },
      ],
    });

    const { rerender } = render(<DataSourcesPanel />);
    fireEvent.click(within(screen.getByTestId("provider-card-syncable")).getByText("Sync"));
    await waitFor(() => expect(screen.getByText("Syncable is cooling down")).toBeTruthy());
    expect(mockPollSyncJob).not.toHaveBeenCalled();

    mockSyncMutateAsync.mockResolvedValue({
      jobId: undefined,
      jobIds: [],
      providerJobs: [],
      providerResults: [
        { providerId: "syncable", status: "failed", message: "Syncable queue is unavailable" },
      ],
    });
    rerender(<DataSourcesPanel />);
    fireEvent.click(within(screen.getByTestId("provider-card-syncable")).getByText("Sync"));

    await waitFor(() => expect(screen.getByText("Syncable queue is unavailable")).toBeTruthy());
    expect(mockPollSyncJob).not.toHaveBeenCalled();
  });

  it("polls the fallback job id for a provider whose result has no status", async () => {
    mockProvidersQuery.mockReturnValue({
      data: [
        {
          id: "syncable",
          name: "Syncable",
          authorized: true,
          authType: "none",
          importOnly: false,
          pushOnly: false,
          needsReauth: false,
        },
      ],
      isLoading: false,
      error: null,
    });
    mockSyncMutateAsync.mockResolvedValue({
      jobId: "syncable:job-1",
      jobIds: ["syncable:job-1"],
      providerJobs: [],
      providerResults: [],
    });

    render(<DataSourcesPanel />);
    fireEvent.click(within(screen.getByTestId("provider-card-syncable")).getByText("Sync"));

    await waitFor(() => {
      expect(mockPollSyncJob).toHaveBeenCalledWith(
        expect.objectContaining({ jobId: "syncable:job-1", providerIds: ["syncable"] }),
      );
    });
  });

  it("keeps mobile push source authorization in the iOS app", () => {
    mockProvidersQuery.mockReturnValue({
      data: [
        {
          id: "whoop_ble",
          name: "WHOOP (Bluetooth)",
          authType: "push:mobile",
          authorized: false,
          importOnly: false,
          pushOnly: true,
          needsReauth: false,
        },
      ],
      isLoading: false,
      error: null,
    });
    render(<DataSourcesPanel />);
    expect(mockSyncProviderCard).toHaveBeenCalledWith(
      expect.objectContaining({
        provider: expect.objectContaining({ id: "whoop_ble" }),
        needsAuth: false,
      }),
    );
  });

  it("keeps Garmin authorization available and waits for delivered data after OAuth", () => {
    const open = vi.spyOn(window, "open").mockReturnValue(null);
    mockProvidersQuery.mockReturnValue({
      data: [
        {
          id: "garmin",
          name: "Garmin",
          authorized: false,
          authType: "oauth",
          importOnly: false,
          pushOnly: true,
          needsReauth: false,
        },
      ],
      isLoading: false,
      error: null,
    });
    render(<DataSourcesPanel />);
    fireEvent.click(within(screen.getByTestId("provider-card-garmin")).getByText("Sync"));
    expect(open).toHaveBeenCalledWith("/auth/provider/garmin", "_blank");
    window.dispatchEvent(
      new MessageEvent("message", {
        origin: window.location.origin,
        data: { type: "oauth-complete", providerId: "garmin" },
      }),
    );
    expect(mockProvidersInvalidate).toHaveBeenCalled();
    expect(mockSyncMutateAsync).not.toHaveBeenCalled();
    open.mockRestore();
  });

  it("starts a full sync after a valid OAuth completion message", async () => {
    mockProvidersQuery.mockReturnValue({
      data: [
        {
          id: "syncable",
          name: "Syncable",
          authorized: true,
          authType: "none",
          importOnly: false,
          pushOnly: false,
          needsReauth: false,
        },
      ],
      isLoading: false,
      error: null,
    });

    render(<DataSourcesPanel />);
    window.dispatchEvent(
      new MessageEvent("message", {
        origin: window.location.origin,
        data: { type: "oauth-complete", providerId: "syncable" },
      }),
    );

    await waitFor(() => {
      expect(mockProvidersInvalidate).toHaveBeenCalled();
      expect(mockSyncMutateAsync).toHaveBeenCalledWith({
        providerId: "syncable",
        sinceDays: undefined,
      });
    });
  });

  it("deduplicates repeated OAuth completion messages", async () => {
    mockProvidersQuery.mockReturnValue({
      data: [
        {
          id: "syncable",
          name: "Syncable",
          authorized: true,
          authType: "none",
          importOnly: false,
          pushOnly: false,
          needsReauth: false,
        },
      ],
      isLoading: false,
      error: null,
    });

    render(<DataSourcesPanel />);
    const message = new MessageEvent("message", {
      origin: window.location.origin,
      data: { type: "oauth-complete", providerId: "syncable" },
    });
    window.dispatchEvent(message);
    window.dispatchEvent(message);

    await waitFor(() => expect(mockSyncMutateAsync).toHaveBeenCalledTimes(1));
    expect(mockProvidersInvalidate).toHaveBeenCalledOnce();
  });

  it("ignores OAuth completion messages from another origin", () => {
    render(<DataSourcesPanel />);
    window.dispatchEvent(
      new MessageEvent("message", {
        origin: "https://untrusted.example",
        data: { type: "oauth-complete", providerId: "garmin" },
      }),
    );

    expect(mockProvidersInvalidate).not.toHaveBeenCalled();
    expect(mockSyncMutateAsync).not.toHaveBeenCalled();
  });

  it("does not start a bulk sync when no provider is connected", async () => {
    mockProvidersQuery.mockReturnValue({
      data: [
        {
          id: "oauth-one",
          name: "OAuth one",
          authorized: false,
          authType: "oauth",
          importOnly: false,
          pushOnly: false,
          needsReauth: false,
        },
        {
          id: "oauth-two",
          name: "OAuth two",
          authorized: false,
          authType: "oauth",
          importOnly: false,
          pushOnly: false,
          needsReauth: false,
        },
      ],
      isLoading: false,
      error: null,
    });

    render(<DataSourcesPanel />);
    fireEvent.click(screen.getByRole("button", { name: "Sync all providers for the last 7 days" }));

    await Promise.resolve();
    expect(mockSyncMutateAsync).not.toHaveBeenCalled();
  });

  it("starts a sync for an unconnected provider that needs no authentication", async () => {
    mockProvidersQuery.mockReturnValue({
      data: [
        {
          id: "manual-import",
          name: "Manual import",
          authorized: false,
          authType: "none",
          importOnly: false,
          pushOnly: false,
          needsReauth: false,
        },
      ],
      isLoading: false,
      error: null,
    });

    render(<DataSourcesPanel />);
    fireEvent.click(within(screen.getByTestId("provider-card-manual-import")).getByText("Sync"));

    await waitFor(() => {
      expect(mockSyncMutateAsync).toHaveBeenCalledWith({
        providerId: "manual-import",
        sinceDays: ROUTINE_SYNC_DAYS,
      });
    });
  });

  it("reports resumed multi-provider polling failures without assigning one provider", async () => {
    const error = new Error("Sync status service is unavailable");
    mockActiveSyncsQuery.mockReturnValue({
      data: [
        {
          jobId: "resume-all",
          status: "running",
          providers: {
            garmin: { status: "pending", message: "Waiting to sync Garmin" },
            wahoo: { status: "running", message: "Syncing Wahoo" },
          },
        },
      ],
      isLoading: false,
      error: null,
    });
    mockPollSyncJob.mockImplementation(async (options) => {
      options.onError?.(error);
    });

    render(<DataSourcesPanel />);

    await waitFor(() => {
      expect(mockPollSyncJob).toHaveBeenCalledWith(
        expect.objectContaining({ jobId: "resume-all", providerIds: ["garmin", "wahoo"] }),
      );
    });
    expect(screen.getByText("Waiting to sync Garmin")).toBeTruthy();
    expect(screen.getByText("Syncing Wahoo")).toBeTruthy();
    expect(mockCaptureException).toHaveBeenCalledWith(error, { operation: "sync.syncStatus" });
  });

  it("rejects malformed OAuth completion messages from the current origin", () => {
    render(<DataSourcesPanel />);
    window.dispatchEvent(
      new MessageEvent("message", {
        origin: window.location.origin,
        data: { type: "oauth-complete", providerId: 42 },
      }),
    );

    expect(mockProvidersInvalidate).not.toHaveBeenCalled();
    expect(mockSyncMutateAsync).not.toHaveBeenCalled();
  });

  describe("activity type tabs", () => {
    function mockMixedProviders() {
      mockProvidersQuery.mockReturnValue({
        data: [
          {
            id: "concept2",
            name: "Concept2",
            authorized: true,
            authType: "oauth",
            importOnly: false,
            pushOnly: false,
            needsReauth: false,
          },
          {
            id: "strava",
            name: "Strava",
            authorized: true,
            authType: "oauth",
            importOnly: false,
            pushOnly: false,
            needsReauth: false,
          },
          {
            id: "garmin",
            name: "Garmin",
            authorized: true,
            authType: "oauth",
            importOnly: false,
            pushOnly: false,
            needsReauth: false,
          },
          {
            id: "garmin-dump",
            name: "Garmin Dump",
            authorized: false,
            authType: "file-import",
            importOnly: true,
            pushOnly: false,
            needsReauth: false,
          },
          {
            id: "brand-new-source",
            name: "Brand New Source",
            authorized: false,
            authType: "oauth",
            importOnly: false,
            pushOnly: false,
            needsReauth: false,
          },
          {
            id: "ziva",
            name: "Ziva",
            authorized: true,
            authType: "oauth",
            importOnly: false,
            pushOnly: false,
            needsReauth: false,
          },
        ],
        isLoading: false,
        error: null,
      });
    }

    it("defaults to All and resets to All after filtering", () => {
      mockMixedProviders();
      render(<DataSourcesPanel />);

      const tablist = screen.getByRole("tablist", { name: "Activity types" });
      expect(within(tablist).getByRole("tab", { name: "All" })).toHaveAttribute(
        "aria-selected",
        "true",
      );
      expect(screen.getByTestId("provider-card-concept2")).toBeVisible();
      expect(screen.getByTestId("provider-card-ziva")).toBeVisible();
      expect(screen.getByTestId("file-import-apple_health")).toBeVisible();

      fireEvent.click(within(tablist).getByRole("tab", { name: "Rowing" }));
      expect(screen.getByTestId("provider-card-concept2")).toBeVisible();
      expect(screen.getByTestId("provider-card-ziva")).not.toBeVisible();

      fireEvent.click(within(tablist).getByRole("tab", { name: "All" }));
      expect(screen.getByTestId("provider-card-ziva")).toBeVisible();
      expect(screen.getByTestId("provider-card-brand-new-source")).toBeVisible();
    });

    it("shows a specialist in its category and a multi-category source in each match", () => {
      mockMixedProviders();
      render(<DataSourcesPanel />);
      const tablist = screen.getByRole("tablist", { name: "Activity types" });

      fireEvent.click(within(tablist).getByRole("tab", { name: "Rowing" }));
      expect(screen.getByTestId("provider-card-concept2")).toBeVisible();
      expect(screen.getByTestId("provider-card-ziva")).not.toBeVisible();

      fireEvent.click(within(tablist).getByRole("tab", { name: "Cycling" }));
      expect(screen.getByTestId("provider-card-strava")).toBeVisible();
      expect(screen.getByRole("region", { name: "Garmin connection methods" })).toBeVisible();
      // Concept2 remains: bike erg imports as cycling alongside rowing.
      expect(screen.getByTestId("provider-card-concept2")).toBeVisible();
      expect(screen.getByTestId("provider-card-ziva")).not.toBeVisible();

      fireEvent.click(within(tablist).getByRole("tab", { name: "Running" }));
      expect(screen.getByTestId("provider-card-strava")).toBeVisible();
      expect(screen.getByTestId("provider-card-concept2")).not.toBeVisible();
    });

    it("keeps every available Garmin method under a matching category", () => {
      mockMixedProviders();
      render(<DataSourcesPanel />);
      fireEvent.click(screen.getByRole("tab", { name: "Cycling" }));

      expect(screen.getByRole("region", { name: "Garmin connection methods" })).toBeVisible();
      expect(screen.getByRole("button", { name: "Garmin Connect" })).toBeVisible();
      expect(screen.getByRole("button", { name: "Data export" })).toBeVisible();
      fireEvent.click(screen.getByRole("button", { name: "Data export" }));
      expect(screen.getByTestId("file-import-garmin-dump")).toBeVisible();
    });

    it("keeps an unknown ID only under All", () => {
      mockMixedProviders();
      render(<DataSourcesPanel />);
      expect(screen.getByTestId("provider-card-brand-new-source")).toBeVisible();

      fireEvent.click(screen.getByRole("tab", { name: "Nutrition" }));
      expect(screen.getByTestId("provider-card-brand-new-source")).not.toBeVisible();
      expect(screen.getByTestId("provider-card-ziva")).toBeVisible();
    });

    it("keeps Apple Health in a specialty tab when no server providers match", () => {
      mockProvidersQuery.mockReturnValue({
        data: [
          {
            id: "ziva",
            name: "Ziva",
            authorized: true,
            authType: "oauth",
            importOnly: false,
            pushOnly: false,
            needsReauth: false,
          },
        ],
        isLoading: false,
        error: null,
      });
      render(<DataSourcesPanel />);
      fireEvent.click(screen.getByRole("tab", { name: "Rowing" }));
      expect(screen.getByTestId("provider-card-ziva")).not.toBeVisible();
      expect(screen.getByTestId("file-import-apple_health")).toBeVisible();
      expect(screen.getByRole("tablist", { name: "Activity types" })).toBeVisible();
    });

    it("operates the tabs with keyboard traversal", () => {
      mockMixedProviders();
      render(<DataSourcesPanel />);
      const allTab = screen.getByRole("tab", { name: "All" });
      allTab.focus();
      expect(allTab).toHaveFocus();

      fireEvent.keyDown(allTab, { key: "ArrowRight" });
      const cyclingTab = screen.getByRole("tab", { name: "Cycling" });
      expect(cyclingTab).toHaveAttribute("aria-selected", "true");
      expect(cyclingTab).toHaveFocus();
      expect(screen.getByTestId("provider-card-strava")).toBeVisible();

      fireEvent.keyDown(cyclingTab, { key: "Home" });
      expect(screen.getByRole("tab", { name: "All" })).toHaveAttribute("aria-selected", "true");
      expect(screen.getByRole("tab", { name: "All" })).toHaveFocus();

      fireEvent.keyDown(screen.getByRole("tab", { name: "All" }), { key: "End" });
      expect(screen.getByRole("tab", { name: "Body Composition" })).toHaveAttribute(
        "aria-selected",
        "true",
      );
    });

    it("keeps the same import card DOM node when hiding and restoring a category", () => {
      mockProvidersQuery.mockReturnValue({
        data: [
          {
            id: "kaya-export",
            name: "Kaya",
            authorized: true,
            authType: "file-import",
            importOnly: true,
            pushOnly: false,
            needsReauth: false,
          },
          {
            id: "ziva",
            name: "Ziva",
            authorized: true,
            authType: "oauth",
            importOnly: false,
            pushOnly: false,
            needsReauth: false,
          },
        ],
        isLoading: false,
        error: null,
      });
      render(<DataSourcesPanel />);
      const importCard = screen.getByTestId("file-import-kaya-export");
      expect(importCard).toBeVisible();

      fireEvent.click(screen.getByRole("tab", { name: "Nutrition" }));
      expect(importCard).not.toBeVisible();
      expect(screen.getByTestId("file-import-kaya-export")).toBe(importCard);

      fireEvent.click(screen.getByRole("tab", { name: "Climbing" }));
      expect(screen.getByTestId("file-import-kaya-export")).toBe(importCard);
      expect(importCard).toBeVisible();
    });
  });
});
