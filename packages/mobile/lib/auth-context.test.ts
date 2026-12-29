import { onlineManager } from "@tanstack/react-query";
import { act, renderHook, waitFor } from "@testing-library/react";
import { AppState } from "react-native";
import { beforeEach, describe, expect, it, type Mock, vi } from "vitest";
import { useAuth } from "./auth-context";
import { defaultUser, importAuthApis, waitForAuthLoaded, wrapper } from "./auth-context.test-setup";

const mockRemoveMobileQueryCache = vi.hoisted(() => vi.fn(() => Promise.resolve()));
const mockClearAccountErasurePreparation = vi.hoisted(() => vi.fn(() => Promise.resolve()));
const mockAuthSession = vi.hoisted(() => ({
  clearSessionToken: vi.fn(() => Promise.resolve()),
  createAccountErasureCleanupNonce: vi.fn(() => "22222222-2222-4222-8222-222222222222"),
  getOrCreateSessionOwnerNonce: vi.fn(() =>
    Promise.resolve("11111111-1111-4111-8111-111111111111"),
  ),
  getSavedSessionUser: vi.fn(),
  getSessionToken: vi.fn(() => Promise.resolve(null)),
  invalidateSessionPersistence: vi.fn(),
  retryDurableCollectionNotificationRetirement: vi.fn(() => Promise.resolve()),
  rotateSessionOwnerNonce: vi.fn(() => Promise.resolve("11111111-1111-4111-8111-111111111111")),
  saveSessionToken: vi.fn(() => Promise.resolve()),
  saveSessionUser: vi.fn(() => Promise.resolve()),
}));
const mockGetSavedSessionUser = mockAuthSession.getSavedSessionUser;
const mockSaveSessionUser = mockAuthSession.saveSessionUser;

vi.mock("./mobile-query-persistence", () => ({
  removeMobileQueryCache: mockRemoveMobileQueryCache,
}));
vi.mock("./account-erasure-storage", () => ({
  clearMobileAccountErasurePreparation: mockClearAccountErasurePreparation,
}));

const mockSleepWidget = vi.hoisted(() => ({
  removeSleepWidgetSnapshot: vi.fn(),
  restoreSleepWidgetWriter: vi.fn(),
  retireSleepWidgetWriter: vi.fn(),
  writeSleepWidgetSignedOutMarker: vi.fn(),
}));
vi.mock("./sleep-widget", () => mockSleepWidget);

const mockCaptureException = vi.hoisted(() => vi.fn());
const mockIdentifyUser = vi.hoisted(() => vi.fn());
const mockResetUser = vi.hoisted(() => vi.fn());
const mockLogInfo = vi.hoisted(() => vi.fn());
const { mockStartStartupPhase, mockFinishStartupPhase } = vi.hoisted(() => ({
  mockStartStartupPhase: vi.fn(),
  mockFinishStartupPhase: vi.fn(),
}));

vi.mock("./telemetry", () => ({
  captureException: mockCaptureException,
  identifyUser: mockIdentifyUser,
  resetUser: mockResetUser,
  logger: { info: mockLogInfo, warn: vi.fn(), error: vi.fn() },
}));
vi.mock("./startup-telemetry", () => ({
  startStartupPhase: mockStartStartupPhase,
  finishStartupPhase: mockFinishStartupPhase,
}));
vi.mock("./auth-session", () => mockAuthSession);
vi.mock("./auth", async (importOriginal) => {
  const original = await importOriginal<typeof import("./auth")>();
  return {
    ...original,
    logout: vi.fn(() => Promise.resolve()),
    fetchCurrentUser: vi.fn(() => Promise.resolve(null)),
  };
});

describe("auth-context", () => {
  beforeEach(async () => {
    mockGetSavedSessionUser.mockResolvedValue(null);
    const { fetchCurrentUser } = await importAuthApis();
    vi.mocked(fetchCurrentUser).mockReset().mockResolvedValue(null);
  });

  describe("session token migration", () => {
    beforeEach(() => {
      vi.clearAllMocks();
      AppState.currentState = "active";
    });

    it("re-saves the token on mount to migrate keychain accessibility", async () => {
      const { getSessionToken, fetchCurrentUser, saveSessionToken } = await importAuthApis();

      vi.mocked(getSessionToken).mockResolvedValue("existing-token");
      vi.mocked(fetchCurrentUser).mockResolvedValue({
        id: "user-1",
        name: "Test User",
        email: "test@example.com",
      });

      const { result } = renderHook(() => useAuth(), { wrapper });

      await waitFor(() => {
        expect(result.current.user).not.toBeNull();
      });

      expect(saveSessionToken).toHaveBeenCalledWith("existing-token");
      expect(mockStartStartupPhase).toHaveBeenCalledWith("authentication");
      expect(mockFinishStartupPhase).toHaveBeenCalledWith("authentication", "authenticated");
    });

    it.each(["native session cleanup", "interrupted WHOOP cleanup recovery"] as const)(
      "completes login while %s is pending",
      async (mode) => {
        const [actualSession, apis, native, store] = await Promise.all([
          vi.importActual<typeof import("./auth-session")>("./auth-session"),
          importAuthApis(),
          import("../modules/whoop-ble"),
          import("expo-secure-store"),
        ]);
        const user = { id: "replacement-user", name: "Replacement", email: null };
        let finishCleanup!: () => void;
        mockAuthSession.saveSessionToken.mockImplementation(actualSession.saveSessionToken);
        mockAuthSession.saveSessionUser.mockImplementation(actualSession.saveSessionUser);
        vi.mocked(apis.fetchCurrentUser).mockResolvedValue(user);
        vi.mocked(native.disableUploads)
          .mockReset()
          .mockImplementationOnce(() => new Promise<void>((resolve) => (finishCleanup = resolve)));
        vi.mocked(native.configureUpload).mockClear();
        const hook = renderHook(() => useAuth(), { wrapper });
        try {
          await waitForAuthLoaded(hook.result);
          const recovering = mode === "interrupted WHOOP cleanup recovery";
          if (recovering)
            await store.setItemAsync("dofek_whoop_cleanup_intent_v1", "interrupted-cleanup");
          const uploadSession = await import("./whoop-upload-session");
          let cleanupSettled = false;
          const cleanup = (
            recovering
              ? uploadSession.configureWhoopUploads({
                  userId: user.id,
                  token: "replacement-session",
                  serverURL: "https://dofek.test",
                  headers: {},
                })
              : actualSession.clearSessionToken()
          ).finally(() => {
            cleanupSettled = true;
          });
          const outcome = Promise.allSettled([cleanup]);
          try {
            await waitFor(() => expect(native.disableUploads).toHaveBeenCalledOnce());
            await act(async () => hook.result.current.onLoginSuccess("replacement-session"));
            expect(hook.result.current).toMatchObject({
              sessionToken: "replacement-session",
              user,
            });
            expect(await store.getItemAsync("dofek_session_token")).toBe("replacement-session");
            expect(cleanupSettled).toBe(false);
            expect(native.configureUpload).not.toHaveBeenCalled();
            if (recovering) {
              expect(await store.getItemAsync("dofek_whoop_cleanup_intent_v1")).toBe(
                "interrupted-cleanup",
              );
            }
          } finally {
            finishCleanup?.();
            await outcome;
          }
          await cleanup;
        } finally {
          finishCleanup?.();
          mockAuthSession.saveSessionToken.mockReset().mockResolvedValue();
          mockAuthSession.saveSessionUser.mockReset().mockResolvedValue();
          vi.mocked(apis.fetchCurrentUser).mockReset().mockResolvedValue(null);
          vi.mocked(native.disableUploads).mockReset().mockResolvedValue(undefined);
          hook.unmount();
        }
      },
    );

    it("does not re-save when no token exists", async () => {
      const { getSessionToken, saveSessionToken } = await importAuthApis();

      vi.mocked(getSessionToken).mockResolvedValue(null);

      const { result } = renderHook(() => useAuth(), { wrapper });

      await waitForAuthLoaded(result);

      expect(saveSessionToken).not.toHaveBeenCalled();
      expect(mockFinishStartupPhase).toHaveBeenCalledWith("authentication", "unauthenticated");
      expect(mockResetUser).toHaveBeenCalledOnce();
    });

    it("finishes bootstrap on a fresh inactive launch with no token", async () => {
      const { getSessionToken, saveSessionToken } = await importAuthApis();

      AppState.currentState = "inactive";
      vi.mocked(getSessionToken).mockResolvedValue(null);

      const { result } = renderHook(() => useAuth(), { wrapper });

      await waitForAuthLoaded(result);

      expect(result.current.user).toBeNull();
      expect(result.current.bootstrapError).toBeNull();
      expect(saveSessionToken).not.toHaveBeenCalled();
      expect(mockAuthSession.retryDurableCollectionNotificationRetirement).not.toHaveBeenCalled();
    });

    it("retries durable alert retirement on confirmed foreground signed-out bootstrap", async () => {
      const { getSessionToken } = await importAuthApis();
      AppState.currentState = "active";
      vi.mocked(getSessionToken).mockResolvedValue(null);

      const { result } = renderHook(() => useAuth(), { wrapper });
      await waitForAuthLoaded(result);

      expect(result.current.user).toBeNull();
      expect(mockAuthSession.retryDurableCollectionNotificationRetirement).toHaveBeenCalledOnce();
    });

    it("does not retry retirement while bootstrap is deferred in the background", async () => {
      const { getSessionToken } = await importAuthApis();
      AppState.currentState = "background";
      vi.mocked(getSessionToken).mockResolvedValue(null);

      renderHook(() => useAuth(), { wrapper });
      await waitFor(() => expect(getSessionToken).toHaveBeenCalled());
      await act(async () => {
        await Promise.resolve();
      });

      expect(mockAuthSession.retryDurableCollectionNotificationRetirement).not.toHaveBeenCalled();
    });

    it("defers bootstrap when SecureStore is inaccessible in the background", async () => {
      const auth = await importAuthApis();
      const { getSessionToken, saveSessionToken, fetchCurrentUser } = auth;
      const appStateListeners: Array<(state: string) => void> = [];

      AppState.currentState = "background";
      vi.mocked(AppState.addEventListener).mockImplementation((_event, listener) => {
        appStateListeners.push(listener);
        return { remove: vi.fn() };
      });
      vi.mocked(getSessionToken).mockRejectedValue(new Error("User interaction is not allowed"));

      const { result } = renderHook(() => useAuth(), { wrapper });

      await waitFor(() => expect(getSessionToken).toHaveBeenCalledTimes(1));
      await act(async () => {
        await Promise.resolve();
      });

      expect(result.current.isLoading).toBe(true);
      expect(saveSessionToken).not.toHaveBeenCalled();
      expect(result.current.user).toBeNull();
      expect(mockCaptureException).not.toHaveBeenCalled();
      expect(mockFinishStartupPhase).toHaveBeenCalledWith("authentication", "deferred");
      expect(mockSleepWidget.retireSleepWidgetWriter).toHaveBeenCalled();
      expect(mockSleepWidget.removeSleepWidgetSnapshot).not.toHaveBeenCalled();
      expect(mockSleepWidget.writeSleepWidgetSignedOutMarker).not.toHaveBeenCalled();

      AppState.currentState = "active";
      vi.mocked(getSessionToken).mockResolvedValue("existing-token");
      vi.mocked(fetchCurrentUser).mockResolvedValue({
        id: "user-1",
        name: "Test User",
        email: "test@example.com",
      });

      await act(async () => {
        const latestListener = appStateListeners.at(-1);
        expect(latestListener).toBeDefined();
        latestListener?.("active");
      });

      await waitFor(() => {
        expect(result.current.user).not.toBeNull();
      });

      expect(saveSessionToken).toHaveBeenCalledWith("existing-token");
    });

    it("reports SecureStore restore failures to Sentry in the foreground", async () => {
      const { getSessionToken } = await importAuthApis();
      const error = new Error("Calling the getValueWithKeyAsync function has failed");

      AppState.currentState = "active";
      vi.mocked(getSessionToken).mockRejectedValue(error);

      const { result } = renderHook(() => useAuth(), { wrapper });

      await waitFor(() => expect(result.current.bootstrapError).toBe(error.message));

      expect(mockCaptureException).toHaveBeenCalledWith(error, { source: "auth-state-restore" });
      expect(mockFinishStartupPhase).toHaveBeenCalledWith("authentication", "error");
    });

    it("keeps bootstrap failure separate from unauthenticated state", async () => {
      const { getSessionToken, fetchCurrentUser, clearSessionToken } = await importAuthApis();

      vi.mocked(getSessionToken).mockResolvedValue("existing-token");
      vi.mocked(fetchCurrentUser).mockRejectedValue(new Error("Database unavailable"));

      const { result } = renderHook(() => useAuth(), { wrapper });

      await waitForAuthLoaded(result);

      expect(result.current.bootstrapError).toBe("Database unavailable");
      expect(result.current.user).toBeNull();
      expect(result.current.sessionToken).toBe("existing-token");
      expect(clearSessionToken).not.toHaveBeenCalled();
    });

    it("retries bootstrap from the saved token after a transient failure", async () => {
      const { getSessionToken, fetchCurrentUser } = await importAuthApis();

      vi.mocked(getSessionToken).mockResolvedValue("existing-token");
      vi.mocked(fetchCurrentUser)
        .mockRejectedValueOnce(new Error("Database unavailable"))
        .mockResolvedValueOnce({
          id: "user-1",
          name: "Test User",
          email: "test@example.com",
        });

      const { result } = renderHook(() => useAuth(), { wrapper });

      await waitFor(() => expect(result.current.bootstrapError).toBe("Database unavailable"));

      await act(async () => {
        await result.current.retryBootstrap();
      });

      expect(result.current.bootstrapError).toBeNull();
      expect(result.current.user).toEqual({
        id: "user-1",
        name: "Test User",
        email: "test@example.com",
      });
      expect(fetchCurrentUser).toHaveBeenCalledTimes(2);
    });

    it("revokes restored token when signing out after bootstrap failure", async () => {
      const { getSessionToken, fetchCurrentUser, logout: authLogout } = await importAuthApis();

      vi.mocked(getSessionToken).mockResolvedValue("existing-token");
      vi.mocked(fetchCurrentUser).mockRejectedValue(new Error("Database unavailable"));

      const { result } = renderHook(() => useAuth(), { wrapper });

      await waitFor(() => expect(result.current.bootstrapError).toBe("Database unavailable"));

      await act(async () => {
        await result.current.logout();
      });

      expect(authLogout).toHaveBeenCalledWith(expect.any(String), "existing-token");
    });
  });

  describe("offline session restoration", () => {
    const savedUser = { id: "user-1", name: "Test User", email: "test@example.com" };

    beforeEach(async () => {
      vi.clearAllMocks();
      AppState.currentState = "active";
      const { getSessionToken } = await importAuthApis();
      vi.mocked(getSessionToken).mockResolvedValue("existing-token");
      mockGetSavedSessionUser.mockResolvedValue(savedUser);
    });

    it("opens the saved session before server verification completes", async () => {
      const { fetchCurrentUser } = await importAuthApis();
      let finishVerification: ((user: typeof savedUser) => void) | undefined;
      vi.mocked(fetchCurrentUser).mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            finishVerification = resolve;
          }),
      );
      const { result } = renderHook(() => useAuth(), { wrapper });

      try {
        await waitFor(() => expect(result.current.isLoading).toBe(false));
        expect(result.current.user).toEqual(savedUser);
        expect(result.current.sessionToken).toBe("existing-token");
        expect(result.current.accountSessionOwnerNonce).not.toBeNull();
        expect(result.current.bootstrapError).toBeNull();
      } finally {
        await act(async () => finishVerification?.(savedUser));
      }
    });

    it.each([100, 101, 65_000])(
      "limits anonymous timing for an inactive failed check at %i ms",
      async (elapsed) => {
        const { fetchCurrentUser } = await importAuthApis();
        let now = 0;
        const clock = vi.spyOn(performance, "now").mockImplementation(() => now);
        vi.mocked(fetchCurrentUser).mockImplementationOnce(async () => {
          AppState.currentState = "background";
          now += elapsed;
          throw new TypeError("Network request failed");
        });
        try {
          const { result } = renderHook(() => useAuth(), { wrapper });
          await waitFor(() => expect(fetchCurrentUser).toHaveBeenCalledOnce());
          expect(result.current.user).toEqual(savedUser);
          expect(
            mockLogInfo.mock.calls.filter((call) => call[1] === "mobile_session_validation"),
          ).toEqual(
            elapsed === 100
              ? []
              : [
                  [
                    "auth",
                    "mobile_session_validation",
                    {
                      anonymous: true,
                      path: "cached_refresh",
                      foreground: false,
                      durationMs: elapsed === 101 ? 101 : 60_000,
                    },
                  ],
                ],
          );
        } finally {
          AppState.currentState = "active";
          clock.mockRestore();
        }
      },
    );

    it("keeps the verified session if timing export fails", async () => {
      const { fetchCurrentUser } = await importAuthApis();
      let now = 0;
      const clock = vi.spyOn(performance, "now").mockImplementation(() => now);
      vi.mocked(fetchCurrentUser).mockImplementationOnce(async () => {
        now += 250;
        mockLogInfo.mockImplementationOnce(() => {
          throw new Error("export failed");
        });
        return savedUser;
      });
      try {
        const { result } = renderHook(() => useAuth(), { wrapper });
        await waitFor(() => expect(mockSaveSessionUser).toHaveBeenCalledOnce());
        expect(result.current.user).toEqual(savedUser);
        expect(mockCaptureException).toHaveBeenCalledWith(
          new Error("Session validation logging failed"),
          { anonymous: true, retiredLifetime: true, source: "session-validation-logging" },
        );
      } finally {
        clock.mockRestore();
      }
    });

    it.each(["sign_in", "uncached_restore", "cached_refresh"] as const)(
      "measures %s while preserving access to an already restored session",
      async (path) => {
        const { fetchCurrentUser, getSessionToken } = await importAuthApis();
        if (path === "sign_in") {
          vi.mocked(getSessionToken).mockResolvedValueOnce(null);
        }
        if (path === "uncached_restore") {
          mockGetSavedSessionUser.mockResolvedValueOnce(null);
        }
        let finish: ((user: typeof savedUser) => void) | undefined;
        vi.mocked(fetchCurrentUser).mockImplementationOnce(
          () =>
            new Promise((resolve) => {
              finish = resolve;
            }),
        );
        let now = 10;
        const clock = vi.spyOn(performance, "now").mockImplementation(() => now);
        try {
          const { result } = renderHook(() => useAuth(), { wrapper });
          let login: Promise<void> | undefined;
          if (path === "sign_in") {
            await waitForAuthLoaded(result);
            act(() => {
              login = result.current.onLoginSuccess("fixture");
            });
          }
          await waitFor(() => expect(fetchCurrentUser).toHaveBeenCalledOnce());
          expect(result.current.isLoading).toBe(path === "uncached_restore");
          expect(result.current.user).toEqual(path === "cached_refresh" ? savedUser : null);
          now += 268;
          await act(async () => {
            finish?.(savedUser);
            await login;
          });
          expect(result.current.user).toEqual(savedUser);
          expect(
            mockLogInfo.mock.calls.filter((call) => call[1] === "mobile_session_validation"),
          ).toEqual([
            [
              "auth",
              "mobile_session_validation",
              { anonymous: true, path, foreground: true, durationMs: 268 },
            ],
          ]);
        } finally {
          clock.mockRestore();
        }
      },
    );

    it.each(["Network request failed", "fetch failed: The network connection was lost."])(
      "keeps the saved session usable after %s",
      async (message) => {
        const { fetchCurrentUser, clearSessionToken } = await importAuthApis();
        const error = new TypeError(message);
        vi.mocked(fetchCurrentUser).mockRejectedValueOnce(error);
        const { result } = renderHook(() => useAuth(), { wrapper });

        await waitFor(() => expect(result.current.isLoading).toBe(false));
        expect(result.current.user).toEqual(savedUser);
        expect(result.current.sessionToken).toBe("existing-token");
        expect(result.current.bootstrapError).toBeNull();
        expect(clearSessionToken).not.toHaveBeenCalled();
        expect(mockCaptureException).toHaveBeenCalledWith(error, { source: "auth-state-restore" });
      },
    );

    it("clears the saved session when the server rejects the token", async () => {
      const { fetchCurrentUser, clearSessionToken } = await importAuthApis();
      vi.mocked(fetchCurrentUser).mockResolvedValueOnce(null);
      const { result } = renderHook(() => useAuth(), { wrapper });

      await waitFor(() => expect(clearSessionToken).toHaveBeenCalledOnce());
      expect(result.current.user).toBeNull();
      expect(result.current.sessionToken).toBeNull();
      expect(result.current.bootstrapError).toBeNull();
    });

    it("ends a rejected session even when persisted identity cleanup fails", async () => {
      const { fetchCurrentUser, clearSessionToken } = await importAuthApis();
      vi.mocked(fetchCurrentUser).mockResolvedValueOnce(null);
      vi.mocked(clearSessionToken).mockRejectedValueOnce(new Error("Keychain unavailable"));
      const { result } = renderHook(() => useAuth(), { wrapper });

      await waitFor(() => expect(mockCaptureException).toHaveBeenCalled());
      expect(result.current.user).toBeNull();
      expect(result.current.sessionToken).toBeNull();
      expect(result.current.accountSessionOwnerNonce).toBeNull();
      expect(result.current.bootstrapError).toBe("Keychain unavailable");
    });

    it("persists the verified user for the next offline launch", async () => {
      const { fetchCurrentUser } = await importAuthApis();
      mockGetSavedSessionUser.mockResolvedValue(null);
      vi.mocked(fetchCurrentUser).mockResolvedValueOnce(savedUser);
      renderHook(() => useAuth(), { wrapper });

      await waitFor(() =>
        expect(mockSaveSessionUser).toHaveBeenCalledWith("existing-token", savedUser),
      );
    });

    it.each(["Network request failed", "fetch failed: The network connection was lost."])(
      "rechecks the saved session after %s when connectivity returns",
      async (message) => {
        const { fetchCurrentUser } = await importAuthApis();
        onlineManager.setOnline(false);
        vi.mocked(fetchCurrentUser)
          .mockRejectedValueOnce(new TypeError(message))
          .mockResolvedValueOnce({ ...savedUser, name: "Updated User" });
        const { result } = renderHook(() => useAuth(), { wrapper });

        try {
          await waitFor(() => expect(mockCaptureException).toHaveBeenCalled());
          await act(async () => onlineManager.setOnline(true));
          await waitFor(() => expect(result.current.user?.name).toBe("Updated User"));
          expect(result.current.isLoading).toBe(false);
          expect(result.current.bootstrapError).toBeNull();
        } finally {
          await act(async () => onlineManager.setOnline(true));
        }
      },
    );

    it.each(["reconnection", "foreground"])(
      "retries a token-only bootstrap failure on %s",
      async (event) => {
        const { fetchCurrentUser } = await importAuthApis();
        const appStateListeners: Array<(state: string) => void> = [];
        vi.mocked(AppState.addEventListener).mockImplementation((_event, listener) => {
          appStateListeners.push(listener);
          return { remove: vi.fn() };
        });
        mockGetSavedSessionUser.mockResolvedValue(null);
        onlineManager.setOnline(false);
        vi.mocked(fetchCurrentUser)
          .mockRejectedValueOnce(new Error("fetch failed: The network connection was lost."))
          .mockResolvedValueOnce(savedUser);
        const { result } = renderHook(() => useAuth(), { wrapper });

        try {
          await waitFor(() => expect(result.current.bootstrapError).not.toBeNull());
          await act(async () => {
            if (event === "reconnection") onlineManager.setOnline(true);
            else appStateListeners.at(-1)?.("active");
          });
          await waitFor(() => expect(result.current.user).toEqual(savedUser));
          expect(result.current.bootstrapError).toBeNull();
        } finally {
          await act(async () => onlineManager.setOnline(true));
        }
      },
    );

    it("does not restart a failed bootstrap when a new login is being verified", async () => {
      const { fetchCurrentUser } = await importAuthApis();
      mockGetSavedSessionUser.mockResolvedValue(null);
      onlineManager.setOnline(false);
      let finishLogin: ((user: typeof savedUser) => void) | undefined;
      vi.mocked(fetchCurrentUser)
        .mockRejectedValueOnce(new TypeError("Network request failed"))
        .mockImplementationOnce(
          () =>
            new Promise((resolve) => {
              finishLogin = resolve;
            }),
        );
      const { result } = renderHook(() => useAuth(), { wrapper });
      await waitFor(() => expect(result.current.bootstrapError).not.toBeNull());
      let login: Promise<unknown> | undefined;
      act(() => {
        login = result.current.onLoginSuccess("new-token").then(
          () => null,
          (error: unknown) => error,
        );
        onlineManager.setOnline(true);
      });
      await waitFor(() => expect(fetchCurrentUser).toHaveBeenCalledTimes(2));

      try {
        expect(fetchCurrentUser).toHaveBeenCalledTimes(2);
        expect(result.current.bootstrapError).toBeNull();
      } finally {
        await act(async () => {
          finishLogin?.(savedUser);
          await login;
        });
        onlineManager.setOnline(true);
      }
      await expect(login).resolves.toBeNull();
      expect(result.current.user).toEqual(savedUser);
      expect(result.current.sessionToken).toBe("new-token");
    });

    it("lets the current restore finish authentication telemetry after an older restore settles", async () => {
      const { fetchCurrentUser } = await importAuthApis();
      mockGetSavedSessionUser.mockResolvedValue(null);
      let now = 0;
      const clock = vi.spyOn(performance, "now").mockImplementation(() => now);
      let finishOlder: ((user: typeof savedUser) => void) | undefined;
      let finishCurrent: ((user: typeof savedUser) => void) | undefined;
      vi.mocked(fetchCurrentUser)
        .mockImplementationOnce(
          () =>
            new Promise((resolve) => {
              finishOlder = resolve;
            }),
        )
        .mockImplementationOnce(
          () =>
            new Promise((resolve) => {
              finishCurrent = resolve;
            }),
        );
      const { result } = renderHook(() => useAuth(), { wrapper });
      await waitFor(() => expect(fetchCurrentUser).toHaveBeenCalledOnce());
      let retry: Promise<void> | undefined;
      act(() => {
        retry = result.current.retryBootstrap();
      });
      await waitFor(() => expect(fetchCurrentUser).toHaveBeenCalledTimes(2));

      try {
        now += 250;
        await act(async () => finishOlder?.(savedUser));
        expect(
          mockLogInfo.mock.calls.filter((call) => call[1] === "mobile_session_validation"),
        ).toEqual([]);
        expect(mockFinishStartupPhase).not.toHaveBeenCalled();
      } finally {
        await act(async () => {
          finishCurrent?.(savedUser);
          await retry;
        });
        clock.mockRestore();
      }
      expect(
        mockLogInfo.mock.calls.filter((call) => call[1] === "mobile_session_validation"),
      ).toEqual([
        [
          "auth",
          "mobile_session_validation",
          { anonymous: true, path: "uncached_restore", foreground: true, durationMs: 250 },
        ],
      ]);
      expect(mockFinishStartupPhase).toHaveBeenCalledExactlyOnceWith(
        "authentication",
        "authenticated",
      );
    });

    it("finishes authentication telemetry when account cleanup supersedes a pending restore", async () => {
      const { fetchCurrentUser } = await importAuthApis();
      mockGetSavedSessionUser.mockResolvedValue(null);
      let finishVerification: ((user: typeof savedUser) => void) | undefined;
      vi.mocked(fetchCurrentUser).mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            finishVerification = resolve;
          }),
      );
      const { result } = renderHook(() => useAuth(), { wrapper });
      await waitFor(() => expect(fetchCurrentUser).toHaveBeenCalledOnce());

      try {
        act(() => {
          result.current.beginAccountErasureCleanup("user-1");
        });
        expect(mockFinishStartupPhase).toHaveBeenCalledExactlyOnceWith("authentication", "skipped");
      } finally {
        await act(async () => finishVerification?.(savedUser));
      }
    });

    it("does not replace a newer login when old verification fails", async () => {
      const { fetchCurrentUser, logout: authLogout } = await importAuthApis();
      vi.mocked(authLogout).mockResolvedValue();
      let failVerification: ((error: Error) => void) | undefined;
      vi.mocked(fetchCurrentUser).mockImplementationOnce(
        () =>
          new Promise((_resolve, reject) => {
            failVerification = reject;
          }),
      );
      const { result } = renderHook(() => useAuth(), { wrapper });

      try {
        await waitFor(() => expect(result.current.isLoading).toBe(false));
        await act(async () => result.current.logout());
        vi.mocked(fetchCurrentUser).mockResolvedValueOnce({
          id: "second-account",
          name: "Second User",
          email: null,
        });
        await act(async () => result.current.onLoginSuccess("second-token"));
        await act(async () => failVerification?.(new TypeError("Network request failed")));

        expect(result.current.user?.id).toBe("second-account");
        expect(result.current.sessionToken).toBe("second-token");
        expect(result.current.bootstrapError).toBeNull();
        expect(mockSaveSessionUser).toHaveBeenCalledWith("second-token", {
          id: "second-account",
          name: "Second User",
          email: null,
        });
      } finally {
        await act(async () => failVerification?.(new TypeError("Network request failed")));
      }
    });
  });

  describe("health kit auth rejection tracking", () => {
    const savedUser = { id: "user-1", name: "Test User", email: "test@example.com" };
    const rejectionId = "123e4567-e89b-42d3-a456-426614174000";
    const rejectionError = () =>
      Object.assign(new Error("Unauthorized"), {
        data: { code: "UNAUTHORIZED", healthKitRejectionId: rejectionId },
      });
    const clientIdentity = (auth: ReturnType<typeof useAuth>) => ({
      userId: auth.user?.id ?? null,
      sessionToken: auth.sessionToken,
      sessionOwnerNonce: auth.accountSessionOwnerNonce,
    });

    beforeEach(async () => {
      vi.clearAllMocks();
      AppState.currentState = "active";
      const { getSessionToken } = await importAuthApis();
      vi.mocked(getSessionToken).mockResolvedValue("existing-token");
      mockGetSavedSessionUser.mockResolvedValue(savedUser);
    });

    it("reports the pending outcome and recovery for the same account after verification", async () => {
      const { fetchCurrentUser } = await importAuthApis();
      let finishVerification: ((user: typeof savedUser) => void) | undefined;
      vi.mocked(fetchCurrentUser).mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            finishVerification = resolve;
          }),
      );
      const { result } = renderHook(() => useAuth(), { wrapper });
      await waitFor(() => expect(result.current.isLoading).toBe(false));

      const tracker = result.current.healthKitAuthRejectionTracker;
      await expect(
        tracker.wrap(
          "pushQuantitySamples",
          () => Promise.reject(rejectionError()),
          clientIdentity(result.current),
        ),
      ).rejects.toThrow("Unauthorized");
      expect(mockLogInfo).toHaveBeenCalledWith(
        "health-kit-auth",
        "healthkit_auth_rejected",
        expect.objectContaining({
          event: "healthkit_auth_rejected",
          healthKitRejectionId: rejectionId,
          operation: "healthKitSync.pushQuantitySamples",
          anonymous: true,
        }),
      );

      await act(async () => finishVerification?.(savedUser));
      await waitFor(() =>
        expect(mockLogInfo).toHaveBeenCalledWith(
          "health-kit-auth",
          "healthkit_auth_pending_outcome",
          expect.objectContaining({
            event: "healthkit_auth_pending_outcome",
            healthKitRejectionId: rejectionId,
            outcome: "verified",
            anonymous: true,
          }),
        ),
      );

      await tracker.wrap(
        "pushQuantitySamples",
        () => Promise.resolve({ inserted: 1 }),
        clientIdentity(result.current),
      );
      expect(mockLogInfo).toHaveBeenCalledWith(
        "health-kit-auth",
        "healthkit_auth_recovered",
        expect.objectContaining({
          event: "healthkit_auth_recovered",
          healthKitRejectionId: rejectionId,
          operation: "healthKitSync.pushQuantitySamples",
          anonymous: true,
        }),
      );
      expect(JSON.stringify(mockLogInfo.mock.calls)).not.toContain("existing-token");
      expect(JSON.stringify(mockLogInfo.mock.calls)).not.toContain(
        "11111111-1111-4111-8111-111111111111",
      );
    });

    it("drops the pending rejection when a different account signs in", async () => {
      const { fetchCurrentUser } = await importAuthApis();
      vi.mocked(fetchCurrentUser).mockResolvedValueOnce(savedUser);
      const { result } = renderHook(() => useAuth(), { wrapper });
      await waitFor(() => expect(result.current.user).toEqual(savedUser));

      const tracker = result.current.healthKitAuthRejectionTracker;
      await expect(
        tracker.wrap(
          "pushQuantitySamples",
          () => Promise.reject(rejectionError()),
          clientIdentity(result.current),
        ),
      ).rejects.toThrow("Unauthorized");

      await act(async () => result.current.logout());
      expect(mockLogInfo).toHaveBeenCalledWith(
        "health-kit-auth",
        "healthkit_auth_pending_outcome",
        expect.objectContaining({
          healthKitRejectionId: rejectionId,
          outcome: "signedOut",
        }),
      );
      vi.mocked(fetchCurrentUser).mockResolvedValueOnce({
        id: "user-2",
        name: "Second User",
        email: null,
      });
      await act(async () => result.current.onLoginSuccess("second-token"));
      expect(result.current.user?.id).toBe("user-2");

      await tracker.wrap(
        "pushQuantitySamples",
        () => Promise.resolve({ inserted: 1 }),
        clientIdentity(result.current),
      );
      expect(mockLogInfo).not.toHaveBeenCalledWith(
        "health-kit-auth",
        "healthkit_auth_pending_outcome",
        expect.objectContaining({ healthKitRejectionId: rejectionId, outcome: "verified" }),
      );
      expect(mockLogInfo).not.toHaveBeenCalledWith(
        "health-kit-auth",
        "healthkit_auth_recovered",
        expect.objectContaining({ healthKitRejectionId: rejectionId }),
      );
    });

    it("does not attribute a failed sign-in with an unknown user to the prior pending account", async () => {
      const { fetchCurrentUser } = await importAuthApis();
      vi.mocked(fetchCurrentUser).mockResolvedValueOnce(savedUser);
      const { result } = renderHook(() => useAuth(), { wrapper });
      await waitFor(() => expect(result.current.user).toEqual(savedUser));

      const tracker = result.current.healthKitAuthRejectionTracker;
      await expect(
        tracker.wrap(
          "pushQuantitySamples",
          () => Promise.reject(rejectionError()),
          clientIdentity(result.current),
        ),
      ).rejects.toThrow("Unauthorized");

      vi.mocked(fetchCurrentUser).mockResolvedValueOnce(null);
      await act(async () => result.current.onLoginSuccess("unknown-token"));

      expect(result.current.user).toBeNull();
      expect(mockLogInfo).not.toHaveBeenCalledWith(
        "health-kit-auth",
        "healthkit_auth_pending_outcome",
        expect.objectContaining({ healthKitRejectionId: rejectionId, outcome: "rejected" }),
      );
    });

    it("completes logout when the telemetry log export throws during the signed-out outcome", async () => {
      const { fetchCurrentUser } = await importAuthApis();
      vi.mocked(fetchCurrentUser).mockResolvedValueOnce(savedUser);
      const { result } = renderHook(() => useAuth(), { wrapper });
      await waitFor(() => expect(result.current.user).toEqual(savedUser));

      const tracker = result.current.healthKitAuthRejectionTracker;
      await expect(
        tracker.wrap(
          "pushQuantitySamples",
          () => Promise.reject(rejectionError()),
          clientIdentity(result.current),
        ),
      ).rejects.toThrow("Unauthorized");

      mockLogInfo.mockImplementation(() => {
        throw new Error("export failed");
      });
      await act(async () => result.current.logout());
      mockLogInfo.mockReset();

      expect(result.current.user).toBeNull();
      expect(result.current.sessionToken).toBeNull();
    });
  });

  describe("logout", () => {
    beforeEach(() => {
      vi.clearAllMocks();
      mockRemoveMobileQueryCache.mockClear();
    });

    it("clears user state immediately even when server call is slow", async () => {
      const { getSessionToken, fetchCurrentUser, logout: authLogout } = await importAuthApis();

      // Simulate a logged-in user
      vi.mocked(getSessionToken).mockResolvedValue("test-token");
      vi.mocked(fetchCurrentUser).mockResolvedValue(defaultUser);

      // Make authLogout hang (never resolve) to simulate slow server
      let resolveLogout: (() => void) | undefined;
      vi.mocked(authLogout).mockImplementation(
        () =>
          new Promise<void>((resolve) => {
            resolveLogout = resolve;
          }),
      );

      const { result } = renderHook(() => useAuth(), { wrapper });

      // Wait for initial auth restore to complete
      await waitFor(() => expect(result.current.user).toEqual(defaultUser));

      // Call logout — should clear user state immediately
      act(() => {
        void result.current.logout();
      });

      // User should be null immediately, even though authLogout hasn't resolved
      expect(result.current.user).toBeNull();
      expect(result.current.sessionToken).toBeNull();
      expect(mockResetUser).toHaveBeenCalledOnce();
      expect(mockSleepWidget.removeSleepWidgetSnapshot).toHaveBeenCalled();
      expect(mockSleepWidget.writeSleepWidgetSignedOutMarker).toHaveBeenCalled();

      // Clean up: resolve the pending logout
      if (resolveLogout) resolveLogout();
    });

    it("clears user state even when server call throws", async () => {
      const { getSessionToken, fetchCurrentUser, logout: authLogout } = await importAuthApis();

      // Simulate a logged-in user
      vi.mocked(getSessionToken).mockResolvedValue("test-token");
      vi.mocked(fetchCurrentUser).mockResolvedValue({
        id: "user-1",
        name: "Test User",
        email: null,
      });

      // Make authLogout throw
      vi.mocked(authLogout).mockRejectedValue(new Error("server error"));

      const { result } = renderHook(() => useAuth(), { wrapper });

      // Wait for initial auth restore to complete
      await waitFor(() => {
        expect(result.current.user).not.toBeNull();
      });

      // Call logout — should clear user state despite the error
      await act(async () => {
        await result.current.logout();
      });

      expect(result.current.user).toBeNull();
      expect(result.current.sessionToken).toBeNull();
      expect(mockResetUser).toHaveBeenCalledOnce();
    });

    it("clears persisted query cache for the active user", async () => {
      const { getSessionToken, fetchCurrentUser, logout: authLogout } = await importAuthApis();

      vi.mocked(getSessionToken).mockResolvedValue("test-token");
      vi.mocked(fetchCurrentUser).mockResolvedValue(defaultUser);
      vi.mocked(authLogout).mockResolvedValue();

      const { result } = renderHook(() => useAuth(), { wrapper });

      await waitFor(() => {
        expect(result.current.user).not.toBeNull();
      });

      await act(async () => {
        await result.current.logout();
      });

      expect(mockRemoveMobileQueryCache).toHaveBeenCalledWith("user-1");
    });

    it("reports logout cleanup rejection while preparation is still pending", async () => {
      const { getSessionToken, fetchCurrentUser, logout: authLogout } = await importAuthApis();
      vi.mocked(getSessionToken).mockResolvedValue("test-token");
      vi.mocked(fetchCurrentUser).mockResolvedValue(defaultUser);
      const logoutFailure = new Error("Collection notification generation could not be written");
      let rejectLogout!: (error: Error) => void;
      vi.mocked(authLogout).mockImplementationOnce(
        () =>
          new Promise<void>((_resolve, reject) => {
            rejectLogout = reject;
          }),
      );
      let resolvePreparation!: () => void;
      mockClearAccountErasurePreparation.mockImplementationOnce(
        () =>
          new Promise<void>((resolve) => {
            resolvePreparation = resolve;
          }),
      );

      const { result } = renderHook(() => useAuth(), { wrapper });
      await waitFor(() => expect(result.current.user).not.toBeNull());

      let logoutPromise!: Promise<void>;
      act(() => {
        logoutPromise = result.current.logout();
      });
      await waitFor(() => expect(mockClearAccountErasurePreparation).toHaveBeenCalledOnce());

      await act(async () => {
        rejectLogout(logoutFailure);
        await Promise.resolve();
      });
      expect(mockCaptureException).toHaveBeenCalledWith(logoutFailure, {
        source: "logout",
        retiredLifetime: true,
      });

      await act(async () => {
        resolvePreparation();
        await logoutPromise;
      });
    });

    it.each(["resolves", "rejects"] as const)(
      "keeps the new account's telemetry identity when an older logout %s",
      async (settlement) => {
        const { getSessionToken, fetchCurrentUser, logout: authLogout } = await importAuthApis();
        const firstUser = { id: "first-account", name: "First User", email: null };
        const secondUser = { id: "second-account", name: "Second User", email: null };
        vi.mocked(getSessionToken).mockResolvedValue("first-token");
        vi.mocked(fetchCurrentUser).mockResolvedValueOnce(firstUser);
        let finishLogout: (() => void) | undefined;
        const logoutFailure = new Error("Old logout request failed");
        vi.mocked(authLogout).mockImplementationOnce(
          () =>
            new Promise<void>((resolve, reject) => {
              finishLogout = () => (settlement === "resolves" ? resolve() : reject(logoutFailure));
            }),
        );
        const { result } = renderHook(() => useAuth(), { wrapper });
        await waitFor(() => expect(result.current.user?.id).toBe("first-account"));

        let logout: Promise<void> | undefined;
        act(() => {
          logout = result.current.logout();
        });
        try {
          vi.mocked(fetchCurrentUser).mockResolvedValueOnce(secondUser);
          await act(async () => result.current.onLoginSuccess("second-token"));
          expect(result.current.user?.id).toBe("second-account");
          expect(mockIdentifyUser).toHaveBeenLastCalledWith(secondUser);
          mockResetUser.mockClear();
          mockIdentifyUser.mockClear();

          await act(async () => {
            if (!finishLogout || !logout) throw new Error("Logout did not start.");
            finishLogout();
            await logout;
          });

          expect(result.current.user?.id).toBe("second-account");
          expect(result.current.sessionToken).toBe("second-token");
          expect(mockResetUser).not.toHaveBeenCalled();
          expect(mockIdentifyUser).not.toHaveBeenCalled();
          if (settlement === "rejects") {
            expect(mockCaptureException).toHaveBeenCalledWith(logoutFailure, {
              source: "logout",
              retiredLifetime: true,
            });
          } else {
            expect(mockCaptureException).not.toHaveBeenCalled();
          }
        } finally {
          finishLogout?.();
          if (logout) await act(async () => logout);
        }
      },
    );

    it("clears an unused deletion preparation during normal logout", async () => {
      const { getSessionToken, fetchCurrentUser, logout: authLogout } = await importAuthApis();
      vi.mocked(getSessionToken).mockResolvedValue("test-token");
      vi.mocked(fetchCurrentUser).mockResolvedValue(defaultUser);
      vi.mocked(authLogout).mockResolvedValue();
      const { result } = renderHook(() => useAuth(), { wrapper });
      await waitFor(() => expect(result.current.user).not.toBeNull());

      await act(async () => result.current.logout());

      expect(mockClearAccountErasurePreparation).toHaveBeenCalledOnce();
    });
  });

  describe("account erasure", () => {
    it("holds a global cleanup gate and rejects a new login until cleanup finishes", async () => {
      vi.clearAllMocks();
      const {
        getSessionToken,
        fetchCurrentUser,
        logout: authLogout,
        saveSessionToken,
      } = await importAuthApis();
      vi.mocked(getSessionToken).mockResolvedValue("test-token");
      vi.mocked(fetchCurrentUser).mockResolvedValue(defaultUser);
      const { result } = renderHook(() => useAuth(), { wrapper });
      await waitFor(() => expect(result.current.user).not.toBeNull());

      let cleanupLease: ReturnType<typeof result.current.beginAccountErasureCleanup> | undefined;
      act(() => {
        cleanupLease = result.current.beginAccountErasureCleanup("user-1");
      });

      expect(result.current.user).toBeNull();
      expect(result.current.sessionToken).toBeNull();
      expect(result.current.accountErasureCleanupInProgress).toBe(true);
      expect(authLogout).not.toHaveBeenCalled();
      expect(mockResetUser).toHaveBeenCalledOnce();

      await expect(result.current.onLoginSuccess("user-2-token")).rejects.toThrow(
        /account deletion cleanup is still in progress/i,
      );
      expect(saveSessionToken).not.toHaveBeenCalledWith("user-2-token");

      act(() => {
        if (!cleanupLease) throw new Error("Cleanup lease was not created.");
        result.current.finishAccountErasureCleanup(cleanupLease);
      });
      expect(result.current.accountErasureCleanupInProgress).toBe(false);
    });

    it("invalidates an in-flight new-token write before cleanup can purge persistence", async () => {
      vi.clearAllMocks();
      const { fetchCurrentUser, getSessionToken, invalidateSessionPersistence, saveSessionToken } =
        await importAuthApis();
      vi.mocked(getSessionToken).mockResolvedValue("user-1-token");
      vi.mocked(fetchCurrentUser).mockResolvedValue({
        id: "user-1",
        name: "First User",
        email: "first@example.com",
      });
      const { result } = renderHook(() => useAuth(), { wrapper });
      await waitFor(() => expect(result.current.user?.id).toBe("user-1"));
      vi.clearAllMocks();

      let resolveWrite: (() => void) | undefined;
      vi.mocked(saveSessionToken).mockImplementationOnce(
        () =>
          new Promise<void>((resolve) => {
            resolveWrite = resolve;
          }),
      );
      let login: Promise<void> | undefined;
      act(() => {
        login = result.current.onLoginSuccess("user-2-token");
      });
      await waitFor(() => expect(saveSessionToken).toHaveBeenCalledWith("user-2-token"));

      let cleanupLease: ReturnType<typeof result.current.beginAccountErasureCleanup> | undefined;
      act(() => {
        cleanupLease = result.current.beginAccountErasureCleanup("user-1");
      });
      expect(invalidateSessionPersistence).toHaveBeenCalledOnce();

      resolveWrite?.();
      if (!login) throw new Error("Login did not start.");
      await expect(login).rejects.toThrow(/account deletion cleanup is still in progress/i);
      expect(result.current.user).toBeNull();
      if (!cleanupLease) throw new Error("Cleanup lease was not created.");
      act(() => result.current.finishAccountErasureCleanup(cleanupLease));
    });

    it("does not re-save a restored token when cleanup starts during the SecureStore read", async () => {
      vi.clearAllMocks();
      const { getSessionToken, invalidateSessionPersistence, saveSessionToken } =
        await importAuthApis();
      vi.mocked(getSessionToken).mockResolvedValueOnce(null);
      const { result } = renderHook(() => useAuth(), { wrapper });
      await waitFor(() => expect(result.current.isLoading).toBe(false));
      vi.clearAllMocks();

      let resolveRead: ((token: string) => void) | undefined;
      vi.mocked(getSessionToken).mockImplementationOnce(
        () =>
          new Promise<string>((resolve) => {
            resolveRead = resolve;
          }),
      );
      let retry: Promise<void> | undefined;
      act(() => {
        retry = result.current.retryBootstrap();
      });
      await waitFor(() => expect(getSessionToken).toHaveBeenCalledOnce());

      let cleanupLease: ReturnType<typeof result.current.beginAccountErasureCleanup> | undefined;
      act(() => {
        cleanupLease = result.current.beginAccountErasureCleanup("user-1");
      });
      expect(invalidateSessionPersistence).toHaveBeenCalledOnce();
      resolveRead?.("stale-restored-token");
      if (!retry) throw new Error("Bootstrap retry did not start.");
      await act(async () => retry);

      expect(saveSessionToken).not.toHaveBeenCalled();
      if (!cleanupLease) throw new Error("Cleanup lease was not created.");
      act(() => result.current.finishAccountErasureCleanup(cleanupLease));
    });

    it("does not invalidate a different active account's session persistence", async () => {
      vi.clearAllMocks();
      const { fetchCurrentUser, getSessionToken, invalidateSessionPersistence } =
        await importAuthApis();
      vi.mocked(getSessionToken).mockResolvedValue("user-2-token");
      vi.mocked(fetchCurrentUser).mockResolvedValue({
        id: "user-2",
        name: "Second User",
        email: "second@example.com",
      });
      const { result } = renderHook(() => useAuth(), { wrapper });
      await waitFor(() => expect(result.current.user?.id).toBe("user-2"));
      vi.clearAllMocks();

      let cleanupLease: ReturnType<typeof result.current.beginAccountErasureCleanup> | undefined;
      act(() => {
        cleanupLease = result.current.beginAccountErasureCleanup("user-1");
      });

      expect(invalidateSessionPersistence).not.toHaveBeenCalled();
      expect(result.current.user?.id).toBe("user-2");
      expect(result.current.sessionToken).toBe("user-2-token");
      if (!cleanupLease) throw new Error("Cleanup lease was not created.");
      expect(result.current.isAccountErasureCleanupLeaseCurrent(cleanupLease)).toBe(false);
      act(() => result.current.finishAccountErasureCleanup(cleanupLease));
    });

    it("makes an old cleanup lease stale when a later account becomes active", async () => {
      vi.clearAllMocks();
      const { getSessionToken, fetchCurrentUser } = await importAuthApis();
      vi.mocked(getSessionToken).mockResolvedValue("user-1-token");
      vi.mocked(fetchCurrentUser)
        .mockResolvedValueOnce({
          id: "user-1",
          name: "First User",
          email: "first@example.com",
        })
        .mockResolvedValueOnce({
          id: "user-2",
          name: "Second User",
          email: "second@example.com",
        });
      const { result } = renderHook(() => useAuth(), { wrapper });
      await waitFor(() => expect(result.current.user?.id).toBe("user-1"));

      let cleanupLease: ReturnType<typeof result.current.beginAccountErasureCleanup> | undefined;
      act(() => {
        cleanupLease = result.current.beginAccountErasureCleanup("user-1");
      });
      act(() => {
        if (!cleanupLease) throw new Error("Cleanup lease was not created.");
        result.current.finishAccountErasureCleanup(cleanupLease);
      });
      await act(async () => {
        await result.current.onLoginSuccess("user-2-token");
      });

      if (!cleanupLease) throw new Error("Cleanup lease was not created.");
      expect(result.current.user?.id).toBe("user-2");
      expect(result.current.isAccountErasureCleanupLeaseCurrent(cleanupLease)).toBe(false);
    });
  });
  it("restores a signed-in user after a cold offline launch using persisted keychain state", async () => {
    const auth = await importAuthApis();
    const bindActualSession = (session: typeof import("./auth-session")) => {
      mockAuthSession.getSessionToken.mockImplementation(session.getSessionToken);
      mockAuthSession.saveSessionToken.mockImplementation(session.saveSessionToken);
      mockAuthSession.getOrCreateSessionOwnerNonce.mockImplementation(
        session.getOrCreateSessionOwnerNonce,
      );
      mockAuthSession.rotateSessionOwnerNonce.mockImplementation(session.rotateSessionOwnerNonce);
      mockGetSavedSessionUser.mockImplementation(session.getSavedSessionUser);
      mockSaveSessionUser.mockImplementation(session.saveSessionUser);
    };
    vi.resetModules();
    const actual = await vi.importActual<typeof import("./auth-session")>("./auth-session");
    bindActualSession(actual);
    const user = { id: "cold-launch-user", name: "Saved User", email: null };
    vi.mocked(auth.fetchCurrentUser).mockResolvedValueOnce(user);
    const initialLaunch = renderHook(() => useAuth(), { wrapper });

    try {
      await waitFor(() => expect(initialLaunch.result.current.isLoading).toBe(false));
      await act(async () => initialLaunch.result.current.onLoginSuccess("persisted-token"));
      const savedOwner = initialLaunch.result.current.accountSessionOwnerNonce;
      initialLaunch.unmount();
      // A new process has no token or React state in memory; only keychain survives.
      vi.resetModules();
      const freshSession = await vi.importActual<typeof import("./auth-session")>("./auth-session");
      bindActualSession(freshSession);
      const offlineError = new TypeError("Network request failed");
      vi.mocked(auth.fetchCurrentUser).mockRejectedValueOnce(offlineError);
      const offlineLaunch = renderHook(() => useAuth(), { wrapper });

      try {
        await waitFor(() => expect(offlineLaunch.result.current.isLoading).toBe(false));
        expect(offlineLaunch.result.current.user).toEqual(user);
        expect(offlineLaunch.result.current.sessionToken).toBe("persisted-token");
        expect(offlineLaunch.result.current.accountSessionOwnerNonce).toBe(savedOwner);
        expect(offlineLaunch.result.current.bootstrapError).toBeNull();
      } finally {
        offlineLaunch.unmount();
      }
    } finally {
      initialLaunch.unmount();
      vi.mocked(auth.getSessionToken).mockReset().mockResolvedValue(null);
      vi.mocked(auth.saveSessionToken).mockReset().mockResolvedValue();
      vi.mocked(auth.rotateSessionOwnerNonce)
        .mockReset()
        .mockResolvedValue("11111111-1111-4111-8111-111111111111");
      mockGetSavedSessionUser.mockReset().mockResolvedValue(null);
      mockSaveSessionUser.mockReset().mockResolvedValue();
    }
  });

  describe("whoop upload auth telemetry", () => {
    const uuidPattern =
      /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
    let mockLogWhoopUploadAuth: Mock<typeof import("../modules/whoop-ble")["logWhoopUploadAuth"]>;

    beforeEach(async () => {
      vi.clearAllMocks();
      AppState.currentState = "active";
      mockGetSavedSessionUser.mockResolvedValue(null);
      const whoopBle = await import("../modules/whoop-ble");
      mockLogWhoopUploadAuth = vi.mocked(whoopBle.logWhoopUploadAuth);
      mockLogWhoopUploadAuth.mockClear();
    });

    it("emits restored_cached then verified with the same per-credential diagnostic ID", async () => {
      const { getSessionToken, fetchCurrentUser } = await importAuthApis();
      vi.mocked(getSessionToken).mockResolvedValue("token-1");
      mockGetSavedSessionUser.mockResolvedValue(defaultUser);
      vi.mocked(fetchCurrentUser).mockResolvedValue(defaultUser);

      const { result } = renderHook(() => useAuth(), { wrapper });

      await waitFor(() => {
        expect(mockLogWhoopUploadAuth).toHaveBeenCalledWith("verified", expect.any(String));
      });
      const diagnosticId = result.current.whoopUploadDiagnosticId;
      expect(diagnosticId).toMatch(uuidPattern);
      expect(mockLogWhoopUploadAuth.mock.calls).toEqual([
        ["restored_cached", diagnosticId],
        ["verified", diagnosticId],
      ]);
    });

    it("emits rejected and clears the diagnostic ID when the server rejects the restored token", async () => {
      const { getSessionToken, fetchCurrentUser } = await importAuthApis();
      vi.mocked(getSessionToken).mockResolvedValue("token-1");
      vi.mocked(fetchCurrentUser).mockResolvedValue(null);

      const { result } = renderHook(() => useAuth(), { wrapper });

      await waitFor(() => {
        expect(result.current.isLoading).toBe(false);
      });
      expect(mockLogWhoopUploadAuth).toHaveBeenCalledWith(
        "rejected",
        expect.stringMatching(uuidPattern),
      );
      expect(mockLogWhoopUploadAuth).not.toHaveBeenCalledWith("verified", expect.anything());
      expect(result.current.whoopUploadDiagnosticId).toBeNull();
    });

    it("keeps the diagnostic ID for the same token and rotates it only on token change", async () => {
      const { getSessionToken, fetchCurrentUser } = await importAuthApis();
      vi.mocked(getSessionToken).mockResolvedValue("token-1");
      vi.mocked(fetchCurrentUser).mockResolvedValue(defaultUser);

      const { result } = renderHook(() => useAuth(), { wrapper });
      await waitFor(() => {
        expect(mockLogWhoopUploadAuth).toHaveBeenCalledWith("verified", expect.any(String));
      });
      const firstDiagnosticId = result.current.whoopUploadDiagnosticId;
      expect(firstDiagnosticId).toMatch(uuidPattern);

      await act(async () => result.current.onLoginSuccess("token-1"));
      expect(result.current.whoopUploadDiagnosticId).toBe(firstDiagnosticId);

      await act(async () => result.current.onLoginSuccess("token-2"));
      const rotatedDiagnosticId = result.current.whoopUploadDiagnosticId;
      expect(rotatedDiagnosticId).toMatch(uuidPattern);
      expect(rotatedDiagnosticId).not.toBe(firstDiagnosticId);
      expect(mockLogWhoopUploadAuth).toHaveBeenLastCalledWith("verified", rotatedDiagnosticId);
    });

    it("emits logout with the current diagnostic ID before clearing it", async () => {
      const { getSessionToken, fetchCurrentUser, logout: authLogout } = await importAuthApis();
      vi.mocked(getSessionToken).mockResolvedValue("token-1");
      vi.mocked(fetchCurrentUser).mockResolvedValue(defaultUser);

      const { result } = renderHook(() => useAuth(), { wrapper });
      await waitFor(() => {
        expect(mockLogWhoopUploadAuth).toHaveBeenCalledWith("verified", expect.any(String));
      });
      const diagnosticId = result.current.whoopUploadDiagnosticId;
      mockLogWhoopUploadAuth.mockClear();
      vi.mocked(authLogout).mockClear();

      await act(async () => result.current.logout());

      expect(mockLogWhoopUploadAuth).toHaveBeenCalledWith("logout", diagnosticId);
      expect(vi.mocked(authLogout).mock.invocationCallOrder[0]).toBeGreaterThan(
        mockLogWhoopUploadAuth.mock.invocationCallOrder[0] ?? 0,
      );
      expect(result.current.whoopUploadDiagnosticId).toBeNull();
      expect(result.current.sessionToken).toBeNull();
    });

    it("emits logout before clearing the session token when no token is active", async () => {
      const { clearSessionToken } = await importAuthApis();

      const { result } = renderHook(() => useAuth(), { wrapper });
      await waitFor(() => {
        expect(result.current.isLoading).toBe(false);
      });
      mockLogWhoopUploadAuth.mockClear();
      vi.mocked(clearSessionToken).mockClear();

      await act(async () => result.current.logout());

      expect(mockLogWhoopUploadAuth).toHaveBeenCalledWith("logout", null);
      expect(vi.mocked(clearSessionToken).mock.invocationCallOrder[0]).toBeGreaterThan(
        mockLogWhoopUploadAuth.mock.invocationCallOrder[0] ?? 0,
      );
    });

    it("does not emit verified for a stale restore superseded by a fresh login", async () => {
      const { getSessionToken, fetchCurrentUser } = await importAuthApis();
      vi.mocked(getSessionToken).mockResolvedValue("stale-token");
      let resolveStaleFetch: ((user: typeof defaultUser) => void) | undefined;
      vi.mocked(fetchCurrentUser).mockImplementationOnce(
        () =>
          new Promise<typeof defaultUser>((resolve) => {
            resolveStaleFetch = resolve;
          }),
      );

      const { result } = renderHook(() => useAuth(), { wrapper });
      await waitFor(() => {
        expect(fetchCurrentUser).toHaveBeenCalled();
      });

      vi.mocked(fetchCurrentUser).mockResolvedValue(defaultUser);
      await act(async () => result.current.onLoginSuccess("fresh-token"));
      const freshDiagnosticId = result.current.whoopUploadDiagnosticId;
      expect(freshDiagnosticId).toMatch(uuidPattern);

      resolveStaleFetch?.(defaultUser);
      await act(async () => undefined);

      const verifiedCalls = mockLogWhoopUploadAuth.mock.calls.filter(
        ([event]) => event === "verified",
      );
      expect(verifiedCalls).toEqual([["verified", freshDiagnosticId]]);
    });
  });
});
