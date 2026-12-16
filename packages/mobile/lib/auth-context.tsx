import { userFacingErrorMessage } from "@dofek/format/user-facing-error";
import { onlineManager } from "@tanstack/react-query";
import { randomUUID } from "expo-crypto";
import {
  createContext,
  type ReactNode,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { Alert, AppState } from "react-native";
import { clearMobileAccountErasurePreparation } from "./account-erasure-storage";
import { type AuthUser, logout as authLogout, fetchCurrentUser } from "./auth";
import {
  clearSessionToken,
  createAccountErasureCleanupNonce,
  getOrCreateSessionOwnerNonce,
  getSavedSessionUser,
  getSessionToken,
  invalidateSessionPersistence,
  retryDurableCollectionNotificationRetirement,
  rotateSessionOwnerNonce,
  saveSessionToken,
  saveSessionUser,
} from "./auth-session";
import {
  createHealthKitAuthRejectionTracker,
  type HealthKitAuthRejectionTracker,
  type MobileSessionSnapshot,
  type MobileSessionVerificationStatus,
} from "./health-kit-auth-rejection";
import { removeMobileQueryCache } from "./mobile-query-persistence";
import { isSecureStoreAccessibilityError } from "./secure-store-access";
import { SERVER_URL } from "./server";
import {
  removeSleepWidgetSnapshot,
  restoreSleepWidgetWriter,
  retireSleepWidgetWriter,
  writeSleepWidgetSignedOutMarker,
} from "./sleep-widget";
import { finishStartupPhase, startStartupPhase } from "./startup-telemetry";
import { captureException, identifyUser, logger, resetUser } from "./telemetry";
import { logWhoopUploadAuth } from "./whoop-upload-session";

const SLEEP_WIDGET_CLEAR_ALERT_TITLE = "Unable to clear Sleep widget";
const SLEEP_WIDGET_CLEAR_ALERT_MESSAGE =
  "Dofek could not remove the previous Sleep widget cache. Stay signed in and try again.";

export interface AccountErasureCleanupLease {
  cleanupId: number;
  cleanupOwnerNonce: string;
  sessionGeneration: number;
}

interface AuthState {
  /** True while accepted account erasure is clearing account-owned device state. */
  accountErasureCleanupInProgress: boolean;
  /** Opaque local owner marker rotated whenever a server session is adopted. */
  accountSessionOwnerNonce: string | null;
  /** The authenticated user, or null if not logged in. */
  user: AuthUser | null;
  /** The server URL (always the production server). */
  serverUrl: string;
  /** True while loading auth state from secure storage. */
  isLoading: boolean;
  /** Real auth bootstrap failure, distinct from no saved session. */
  bootstrapError: string | null;
  /** Start an app-wide cleanup gate after the server accepts account erasure. */
  beginAccountErasureCleanup: (ownerUserId: string) => AccountErasureCleanupLease;
  /** Start cleanup from a persisted opaque owner marker without retaining a user ID. */
  beginAccountErasureCleanupForNonce: (cleanupOwnerNonce: string) => AccountErasureCleanupLease;
  /** Release the app-wide cleanup gate held by this lease. */
  finishAccountErasureCleanup: (lease: AccountErasureCleanupLease) => void;
  /** Verify that destructive cleanup still belongs to the same local session generation. */
  isAccountErasureCleanupLeaseCurrent: (lease: AccountErasureCleanupLease) => boolean;
  /** True when the rendered owner nonce still matches the live AuthProvider owner ref. */
  isCurrentSessionOwner: (nonce: string | null) => boolean;
  /** The session token (for passing to tRPC). */
  sessionToken: string | null;
  /** Random per-credential ID correlating WHOOP upload-auth telemetry; never sent to the server. */
  whoopUploadDiagnosticId: string | null;
  /** Called after successful OAuth — stores the session token and fetches the user. */
  onLoginSuccess: (token: string) => Promise<void>;
  /** Stable HealthKit auth-rejection tracker bound to the sync client by the root. */
  healthKitAuthRejectionTracker: HealthKitAuthRejectionTracker;
  /** Log out and clear session. */
  logout: () => Promise<void>;
  /** Retry auth bootstrap after a transient restore failure. */
  retryBootstrap: () => Promise<void>;
}

const AuthContext = createContext<AuthState | null>(null);

export function AuthProvider({ children }: { children: ReactNode }) {
  const [user, setUser] = useState<AuthUser | null>(null);
  const [sessionToken, setSessionToken] = useState<string | null>(null);
  const [isLoading, setIsLoading] = useState(true);
  const [bootstrapError, setBootstrapError] = useState<string | null>(null);
  const [accountErasureCleanupInProgress, setAccountErasureCleanupInProgress] = useState(false);
  const [accountSessionOwnerNonce, setAccountSessionOwnerNonce] = useState<string | null>(null);
  const activeCleanupLeaseRef = useRef<AccountErasureCleanupLease | null>(null);
  const bootstrapRetryPendingRef = useRef(false);
  /** Set to the in-flight interactive login generation so AppState/online retries cannot supersede it. */
  const interactiveAdoptionGenerationRef = useRef<number | null>(null);
  const nextCleanupIdRef = useRef(0);
  const sessionGenerationRef = useRef(0);
  const sessionOwnerNonceRef = useRef<string | null>(null);
  const sessionTokenRef = useRef<string | null>(null);
  const userRef = useRef<AuthUser | null>(null);
  const sessionVerificationStatusRef = useRef<MobileSessionVerificationStatus>("signedOut");
  const [whoopUploadDiagnosticId, setWhoopUploadDiagnosticId] = useState<string | null>(null);
  const whoopUploadDiagnosticIdRef = useRef<string | null>(null);

  const updateSessionToken = useCallback((token: string | null) => {
    const previousToken = sessionTokenRef.current;
    sessionTokenRef.current = token;
    setSessionToken(token);
    if (token === null) {
      whoopUploadDiagnosticIdRef.current = null;
      setWhoopUploadDiagnosticId(null);
    } else if (token !== previousToken) {
      const diagnosticId = randomUUID();
      whoopUploadDiagnosticIdRef.current = diagnosticId;
      setWhoopUploadDiagnosticId(diagnosticId);
    }
  }, []);

  const updateUser = useCallback((nextUser: AuthUser | null) => {
    userRef.current = nextUser;
    setUser(nextUser);
    if (nextUser) {
      identifyUser(nextUser);
    } else {
      resetUser();
    }
  }, []);

  const updateSessionOwnerNonce = useCallback((nonce: string | null) => {
    sessionOwnerNonceRef.current = nonce;
    setAccountSessionOwnerNonce(nonce);
  }, []);

  const getSessionSnapshot = useCallback((): MobileSessionSnapshot => {
    const token = sessionTokenRef.current;
    const currentUser = userRef.current;
    let status = sessionVerificationStatusRef.current;
    if (!token && !currentUser) {
      if (status !== "rejected" && status !== "verificationUnavailable") {
        status = "signedOut";
      }
    } else if (currentUser && !token) {
      status = "verificationUnavailable";
    } else if (status === "verified" && !currentUser) {
      status = "pendingVerification";
    }
    return {
      status,
      userId: currentUser?.id ?? null,
      sessionToken: token,
      sessionOwnerNonce: sessionOwnerNonceRef.current,
    };
  }, []);

  const healthKitAuthRejectionTracker = useMemo(
    () =>
      createHealthKitAuthRejectionTracker({
        getSessionSnapshot,
        log: (event, attributes) => logger.info("health-kit-auth", event, attributes),
      }),
    [getSessionSnapshot],
  );

  const setVerificationStatus = useCallback(
    (status: MobileSessionVerificationStatus) => {
      sessionVerificationStatusRef.current = status;
      healthKitAuthRejectionTracker.observeSessionSnapshot();
    },
    [healthKitAuthRejectionTracker],
  );

  /**
   * Confirmed missing/revoked auth: retire first so late publishes cannot land, then remove the
   * App Group file and write the signed-out marker. Interactive logout/login keep remove-before-retire
   * so a failed clear leaves the prior session/activation intact.
   */
  const clearSleepWidgetForAuthTransition = useCallback((): void => {
    retireSleepWidgetWriter();
    removeSleepWidgetSnapshot();
    writeSleepWidgetSignedOutMarker();
  }, []);

  const verifySession = useCallback(
    async (token: string, path: "sign_in" | "uncached_restore" | "cached_refresh") => {
      const generation = sessionGenerationRef.current;
      const activeAtStart = AppState.currentState === "active";
      const startedAt = performance.now();
      try {
        return await fetchCurrentUser(SERVER_URL, token);
      } finally {
        const elapsed = performance.now() - startedAt;
        if (elapsed > 100 && generation === sessionGenerationRef.current) {
          try {
            logger.info("auth", "mobile_session_validation", {
              anonymous: true,
              path,
              foreground: activeAtStart && AppState.currentState === "active",
              durationMs: Math.min(60_000, Math.round(elapsed)),
            });
          } catch {
            captureException(new Error("Session validation logging failed"), {
              anonymous: true,
              retiredLifetime: true,
              source: "session-validation-logging",
            });
          }
        }
      }
    },
    [],
  );

  const retryBootstrap = useCallback(async () => {
    if (activeCleanupLeaseRef.current) return;
    // Foreground/reconnect must not bump generation over an in-flight interactive login.
    if (interactiveAdoptionGenerationRef.current !== null) return;
    startStartupPhase("authentication");
    setIsLoading(userRef.current === null);
    bootstrapRetryPendingRef.current = false;
    let deferBootstrap = false;
    const restoreGeneration = sessionGenerationRef.current + 1;
    sessionGenerationRef.current = restoreGeneration;
    const isCurrentRestore = () =>
      !activeCleanupLeaseRef.current && sessionGenerationRef.current === restoreGeneration;
    let localSessionRestored = false;
    let startupOutcome: "authenticated" | "deferred" | "error" | "unauthenticated" = "error";
    try {
      const token = await getSessionToken();
      if (!isCurrentRestore()) return;
      if (!token) {
        if (AppState.currentState === "background") {
          // iOS can relaunch the app in the background while the device is locked.
          // SecureStore reads fail with errSecInteractionNotAllowed in that state,
          // so defer auth restore until the user brings the app to the foreground.
          deferBootstrap = true;
          bootstrapRetryPendingRef.current = true;
          // Notify signedOut while the outgoing account is still current, then clear.
          setVerificationStatus("signedOut");
          updateUser(null);
          updateSessionToken(null);
          updateSessionOwnerNonce(null);
          // Retire publishes without removing the on-disk snapshot while locked.
          retireSleepWidgetWriter();
          setBootstrapError(null);
          startupOutcome = "deferred";
          return;
        }

        // Notify signedOut while the outgoing account is still current, then clear.
        setVerificationStatus("signedOut");
        updateUser(null);
        updateSessionToken(null);
        updateSessionOwnerNonce(null);
        setBootstrapError(null);
        try {
          clearSleepWidgetForAuthTransition();
        } catch (error: unknown) {
          bootstrapRetryPendingRef.current = true;
          captureException(error, { source: "auth-bootstrap-sleep-widget" });
          setBootstrapError(
            userFacingErrorMessage(
              error,
              "Dofek could not clear the Sleep widget cache. Try again when you are ready.",
            ),
          );
          startupOutcome = "error";
          return;
        }
        // Confirmed foreground signed-out only: retry durable retirement without blocking bootstrap.
        if (AppState.currentState === "active") {
          void retryDurableCollectionNotificationRetirement();
        }
        startupOutcome = "unauthenticated";
        return;
      }

      // Re-save to migrate existing tokens to AFTER_FIRST_UNLOCK accessibility
      // so they remain readable when the app runs in the background while locked.
      await saveSessionToken(token);
      if (!isCurrentRestore()) return;
      updateSessionToken(token);
      setVerificationStatus("pendingVerification");

      const savedUser = await getSavedSessionUser(token);
      if (!isCurrentRestore()) return;
      if (savedUser) {
        const sessionOwnerNonce = await getOrCreateSessionOwnerNonce();
        if (!isCurrentRestore()) return;
        updateSessionOwnerNonce(sessionOwnerNonce);
        restoreSleepWidgetWriter(sessionOwnerNonce);
        updateUser(savedUser);
        logWhoopUploadAuth("restored_cached", whoopUploadDiagnosticIdRef.current);
        setBootstrapError(null);
        setIsLoading(false);
        // Local collection and navigation must not wait for the network request below.
        finishStartupPhase("authentication", "authenticated");
        localSessionRestored = true;
      }

      const currentUser = await verifySession(
        token,
        userRef.current ? "cached_refresh" : "uncached_restore",
      );
      if (!isCurrentRestore()) return;
      if (currentUser) {
        await saveSessionUser(token, currentUser);
        if (!isCurrentRestore()) return;
        const sessionOwnerNonce = await getOrCreateSessionOwnerNonce();
        if (!isCurrentRestore()) return;
        updateSessionOwnerNonce(sessionOwnerNonce);
        restoreSleepWidgetWriter(sessionOwnerNonce);
        updateUser(currentUser);
        setVerificationStatus("verified");
        logWhoopUploadAuth("verified", whoopUploadDiagnosticIdRef.current);
        setBootstrapError(null);
        startupOutcome = "authenticated";
      } else {
        setVerificationStatus("rejected");
        logWhoopUploadAuth("rejected", whoopUploadDiagnosticIdRef.current);
        updateUser(null);
        updateSessionToken(null);
        updateSessionOwnerNonce(null);
        setBootstrapError(null);
        try {
          try {
            clearSleepWidgetForAuthTransition();
          } catch (error: unknown) {
            bootstrapRetryPendingRef.current = true;
            captureException(error, { source: "auth-bootstrap-sleep-widget" });
            setBootstrapError(
              userFacingErrorMessage(
                error,
                "Dofek could not clear the Sleep widget cache. Try again when you are ready.",
              ),
            );
            startupOutcome = "error";
            return;
          }
          startupOutcome = "unauthenticated";
        } finally {
          await clearSessionToken();
        }
        if (!isCurrentRestore()) return;
      }
    } catch (error: unknown) {
      if (!isCurrentRestore()) {
        captureException(error, { source: "auth-state-restore" });
        return;
      }
      if (
        !userRef.current &&
        isSecureStoreAccessibilityError(error) &&
        AppState.currentState === "background"
      ) {
        // iOS can relaunch the app in the background while the device is locked.
        // SecureStore reads fail with errSecInteractionNotAllowed in that state,
        // so defer auth restore until the user brings the app to the foreground.
        deferBootstrap = true;
        bootstrapRetryPendingRef.current = true;
        // Notify signedOut while the outgoing account is still current, then clear.
        setVerificationStatus("signedOut");
        updateUser(null);
        updateSessionToken(null);
        updateSessionOwnerNonce(null);
        retireSleepWidgetWriter();
        setBootstrapError(null);
        startupOutcome = "deferred";
        return;
      }

      captureException(error, { source: "auth-state-restore" });
      if (sessionTokenRef.current || userRef.current) {
        setVerificationStatus("verificationUnavailable");
      }
      if (!userRef.current) {
        bootstrapRetryPendingRef.current = true;
        updateUser(null);
        setBootstrapError(
          userFacingErrorMessage(
            error,
            "Your session could not be restored. Please sign in again.",
          ),
        );
      }
      startupOutcome = "error";
    } finally {
      if (!localSessionRestored && isCurrentRestore()) {
        finishStartupPhase("authentication", startupOutcome);
      }
      if (isCurrentRestore() && !deferBootstrap) {
        setIsLoading(false);
      }
    }
  }, [
    clearSleepWidgetForAuthTransition,
    setVerificationStatus,
    updateSessionOwnerNonce,
    updateSessionToken,
    updateUser,
    verifySession,
  ]);

  // On mount, restore auth state from secure storage.
  useEffect(() => {
    void retryBootstrap();
    return () => {
      sessionGenerationRef.current += 1;
      finishStartupPhase("authentication", "skipped");
    };
  }, [retryBootstrap]);

  useEffect(() => {
    const subscription = AppState.addEventListener("change", (nextState) => {
      if (
        nextState === "active" &&
        (bootstrapRetryPendingRef.current || (sessionTokenRef.current && userRef.current))
      ) {
        void retryBootstrap();
      }
    });
    const unsubscribeOnline = onlineManager.subscribe((online) => {
      if (
        online &&
        sessionTokenRef.current &&
        (userRef.current || bootstrapRetryPendingRef.current)
      ) {
        void retryBootstrap();
      }
    });

    return () => {
      subscription.remove();
      unsubscribeOnline();
    };
  }, [retryBootstrap]);

  const onLoginSuccess = useCallback(
    async (token: string) => {
      if (activeCleanupLeaseRef.current) {
        throw new Error(
          "Account deletion cleanup is still in progress. Try signing in again after cleanup finishes.",
        );
      }
      // Remove the prior App Group file before retiring the writer or bumping generation so an
      // interactive failure keeps the previous session/activation intact. Login itself is the gate.
      removeSleepWidgetSnapshot();
      retireSleepWidgetWriter();

      const loginGeneration = sessionGenerationRef.current + 1;
      sessionGenerationRef.current = loginGeneration;
      interactiveAdoptionGenerationRef.current = loginGeneration;
      bootstrapRetryPendingRef.current = false;
      finishStartupPhase("authentication", "skipped");
      setBootstrapError(null);
      try {
        await saveSessionToken(token);
        if (activeCleanupLeaseRef.current || sessionGenerationRef.current !== loginGeneration) {
          throw new Error(
            "Account deletion cleanup is still in progress. Try signing in again after cleanup finishes.",
          );
        }
        updateSessionToken(token);
        setVerificationStatus("pendingVerification");

        const currentUser = await verifySession(token, "sign_in");
        if (activeCleanupLeaseRef.current || sessionGenerationRef.current !== loginGeneration) {
          throw new Error(
            "Account deletion cleanup is still in progress. Try signing in again after cleanup finishes.",
          );
        }
        if (currentUser) {
          await saveSessionUser(token, currentUser);
          if (activeCleanupLeaseRef.current || sessionGenerationRef.current !== loginGeneration) {
            throw new Error(
              "Account deletion cleanup is still in progress. Try signing in again after cleanup finishes.",
            );
          }
        }
        const sessionOwnerNonce = await rotateSessionOwnerNonce();
        if (activeCleanupLeaseRef.current || sessionGenerationRef.current !== loginGeneration) {
          throw new Error(
            "Account deletion cleanup is still in progress. Try signing in again after cleanup finishes.",
          );
        }
        updateSessionOwnerNonce(sessionOwnerNonce);
        if (currentUser) {
          restoreSleepWidgetWriter(sessionOwnerNonce);
        } else {
          // File already removed above; keep the writer retired and publish the generic signed-out marker.
          writeSleepWidgetSignedOutMarker();
        }
        logWhoopUploadAuth(
          currentUser ? "verified" : "rejected",
          whoopUploadDiagnosticIdRef.current,
        );
        updateUser(currentUser);
        setVerificationStatus(currentUser ? "verified" : "rejected");
        setBootstrapError(null);
      } finally {
        if (interactiveAdoptionGenerationRef.current === loginGeneration) {
          interactiveAdoptionGenerationRef.current = null;
        }
      }
    },
    [setVerificationStatus, updateSessionOwnerNonce, updateSessionToken, updateUser, verifySession],
  );

  const startAccountErasureCleanup = useCallback(
    (cleanupOwnerNonce: string, clearCurrentAuth: boolean): AccountErasureCleanupLease => {
      if (activeCleanupLeaseRef.current) {
        throw new Error("Local account deletion cleanup is already in progress.");
      }
      const sessionGeneration = sessionGenerationRef.current + 1;
      sessionGenerationRef.current = sessionGeneration;
      bootstrapRetryPendingRef.current = false;
      finishStartupPhase("authentication", "skipped");
      const cleanupLease = {
        cleanupId: nextCleanupIdRef.current + 1,
        cleanupOwnerNonce,
        sessionGeneration,
      };
      nextCleanupIdRef.current = cleanupLease.cleanupId;
      if (clearCurrentAuth || (userRef.current === null && sessionTokenRef.current === null)) {
        invalidateSessionPersistence();
      }
      activeCleanupLeaseRef.current = cleanupLease;
      setAccountErasureCleanupInProgress(true);

      if (clearCurrentAuth) {
        // Stop widget publishes; owned purge removes the App Group file early in cleanup.
        retireSleepWidgetWriter();
        // Notify signedOut while the outgoing account is still current, then clear.
        setVerificationStatus("signedOut");
        updateSessionToken(null);
        updateUser(null);
      }
      setBootstrapError(null);
      return cleanupLease;
    },
    [setVerificationStatus, updateSessionToken, updateUser],
  );

  const beginAccountErasureCleanup = useCallback(
    (ownerUserId: string): AccountErasureCleanupLease => {
      const currentUser = userRef.current;
      const currentSessionBelongsToOwner = currentUser?.id === ownerUserId;
      const cleanupOwnerNonce =
        currentUser === null || currentSessionBelongsToOwner
          ? (sessionOwnerNonceRef.current ?? createAccountErasureCleanupNonce())
          : createAccountErasureCleanupNonce();
      return startAccountErasureCleanup(cleanupOwnerNonce, currentSessionBelongsToOwner);
    },
    [startAccountErasureCleanup],
  );

  const beginAccountErasureCleanupForNonce = useCallback(
    (cleanupOwnerNonce: string): AccountErasureCleanupLease =>
      startAccountErasureCleanup(
        cleanupOwnerNonce,
        sessionOwnerNonceRef.current === cleanupOwnerNonce,
      ),
    [startAccountErasureCleanup],
  );

  const finishAccountErasureCleanup = useCallback((lease: AccountErasureCleanupLease) => {
    if (activeCleanupLeaseRef.current !== lease) return;
    activeCleanupLeaseRef.current = null;
    setAccountErasureCleanupInProgress(false);
  }, []);

  const isAccountErasureCleanupLeaseCurrent = useCallback(
    (lease: AccountErasureCleanupLease): boolean => {
      if (
        activeCleanupLeaseRef.current !== lease ||
        sessionGenerationRef.current !== lease.sessionGeneration
      ) {
        return false;
      }
      const currentUser = userRef.current;
      return (
        sessionOwnerNonceRef.current === lease.cleanupOwnerNonce ||
        (currentUser === null &&
          sessionTokenRef.current === null &&
          sessionOwnerNonceRef.current === null)
      );
    },
    [],
  );

  const isCurrentSessionOwner = useCallback((nonce: string | null): boolean => {
    return nonce !== null && userRef.current !== null && sessionOwnerNonceRef.current === nonce;
  }, []);

  const clearLocalAuthState = useCallback(() => {
    sessionGenerationRef.current += 1;
    bootstrapRetryPendingRef.current = false;
    finishStartupPhase("authentication", "skipped");
    // Notify signedOut while the outgoing account is still current, then clear.
    setVerificationStatus("signedOut");
    updateSessionToken(null);
    updateSessionOwnerNonce(null);
    retireSleepWidgetWriter();
    updateUser(null);
    setBootstrapError(null);
  }, [setVerificationStatus, updateSessionOwnerNonce, updateSessionToken, updateUser]);

  const logout = useCallback(async () => {
    const currentUserId = user?.id;
    const token = sessionToken;

    // Successful App Group removal must complete before retiring the writer or revoking auth.
    try {
      removeSleepWidgetSnapshot();
    } catch (error: unknown) {
      captureException(error, { source: "logout-sleep-widget" });
      Alert.alert(SLEEP_WIDGET_CLEAR_ALERT_TITLE, SLEEP_WIDGET_CLEAR_ALERT_MESSAGE, [
        { text: "OK" },
      ]);
      return;
    }
    writeSleepWidgetSignedOutMarker();

    // Start token/network cleanup before awaiting local storage work so a later rejection
    // cannot skip secure session removal. Attach telemetry immediately so preparation or
    // cache delays cannot leave a retirement rejection unhandled.
    logWhoopUploadAuth("logout", whoopUploadDiagnosticIdRef.current);
    const logoutOperation = (token ? authLogout(SERVER_URL, token) : clearSessionToken()).catch(
      (error: unknown) => {
        captureException(error, { source: "logout", retiredLifetime: true });
      },
    );

    // Clear React state immediately so the UI shows the login screen
    clearLocalAuthState();
    await clearMobileAccountErasurePreparation();

    if (currentUserId) {
      await removeMobileQueryCache(currentUserId);
    }

    await logoutOperation;
  }, [clearLocalAuthState, sessionToken, user?.id]);

  const value = useMemo(
    () => ({
      user,
      serverUrl: SERVER_URL,
      isLoading,
      bootstrapError,
      accountErasureCleanupInProgress,
      accountSessionOwnerNonce,
      beginAccountErasureCleanup,
      beginAccountErasureCleanupForNonce,
      finishAccountErasureCleanup,
      isAccountErasureCleanupLeaseCurrent,
      isCurrentSessionOwner,
      sessionToken,
      whoopUploadDiagnosticId,
      onLoginSuccess,
      healthKitAuthRejectionTracker,
      logout,
      retryBootstrap,
    }),
    [
      user,
      isLoading,
      bootstrapError,
      accountErasureCleanupInProgress,
      accountSessionOwnerNonce,
      sessionToken,
      whoopUploadDiagnosticId,
      onLoginSuccess,
      beginAccountErasureCleanup,
      beginAccountErasureCleanupForNonce,
      finishAccountErasureCleanup,
      isAccountErasureCleanupLeaseCurrent,
      isCurrentSessionOwner,
      healthKitAuthRejectionTracker,
      logout,
      retryBootstrap,
    ],
  );

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}

export function useAuth(): AuthState {
  const ctx = useContext(AuthContext);
  if (!ctx) throw new Error("useAuth must be used within AuthProvider");
  return ctx;
}
