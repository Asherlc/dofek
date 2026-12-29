import { z } from "zod";
import type { SyncTrpcClient } from "./health-kit-sync-types";
import { captureException } from "./telemetry";

export type HealthKitSyncOperation = keyof SyncTrpcClient["healthKitSync"];

export interface HealthKitClientIdentity {
  userId: string | null;
  sessionToken: string | null;
  sessionOwnerNonce: string | null;
}

export type MobileSessionVerificationStatus =
  | "pendingVerification"
  | "verified"
  | "verificationUnavailable"
  | "rejected"
  | "signedOut";

export interface MobileSessionSnapshot extends HealthKitClientIdentity {
  status: MobileSessionVerificationStatus;
}

export interface HealthKitAuthRejectionTrackerDeps {
  getSessionSnapshot: () => MobileSessionSnapshot;
  log: (event: string, attributes: Record<string, unknown>) => void;
  now?: () => number;
}

export interface HealthKitAuthRejectionTracker {
  wrap: <T>(
    operation: HealthKitSyncOperation,
    run: () => Promise<T>,
    clientIdentity: HealthKitClientIdentity,
  ) => Promise<T>;
  observeSessionSnapshot: () => void;
}

interface PendingRejection {
  id: string;
  userId: string;
  settledAt: number;
  lastOutcome: string | null;
}

const healthKitRejectionSchema = z.object({
  data: z.object({
    code: z.literal("UNAUTHORIZED"),
    healthKitRejectionId: z.uuidv4(),
  }),
});

const PENDING_OUTCOME_STATUSES = new Set([
  "verified",
  "verificationUnavailable",
  "rejected",
  "signedOut",
]);

function isSameIdentity(left: HealthKitClientIdentity, right: HealthKitClientIdentity): boolean {
  return (
    left.userId === right.userId &&
    left.sessionToken === right.sessionToken &&
    left.sessionOwnerNonce === right.sessionOwnerNonce
  );
}

function getRejectionId(error: unknown): string | undefined {
  const parsed = healthKitRejectionSchema.safeParse(error);
  return parsed.success ? parsed.data.data.healthKitRejectionId : undefined;
}

function getSettlementSignInStatus(
  dispatchSnapshot: MobileSessionSnapshot,
  settlementSnapshot: MobileSessionSnapshot,
): string {
  if (isSameIdentity(dispatchSnapshot, settlementSnapshot)) {
    return settlementSnapshot.status;
  }
  if (settlementSnapshot.userId === null && settlementSnapshot.sessionToken === null) {
    return settlementSnapshot.status;
  }
  return "superseded";
}

function hasErrors(result: unknown): boolean {
  return (
    typeof result === "object" &&
    result !== null &&
    "errors" in result &&
    Array.isArray(result.errors) &&
    result.errors.length > 0
  );
}

export function createHealthKitAuthRejectionTracker(
  deps: HealthKitAuthRejectionTrackerDeps,
): HealthKitAuthRejectionTracker {
  const now = deps.now ?? (() => Date.now());
  const pendingByOperation = new Map<HealthKitSyncOperation, PendingRejection>();

  function safeLog(event: string, attributes: Record<string, unknown>): void {
    try {
      deps.log(event, { event, anonymous: true, ...attributes });
    } catch {
      captureException(new Error("HealthKit auth rejection logging failed"), {
        retiredLifetime: true,
        anonymous: true,
        source: "health-kit-auth-logging",
      });
    }
  }

  async function wrap<T>(
    operation: HealthKitSyncOperation,
    run: () => Promise<T>,
    clientIdentity: HealthKitClientIdentity,
  ): Promise<T> {
    const dispatchSnapshot = deps.getSessionSnapshot();
    const isStaleAtDispatch = !isSameIdentity(clientIdentity, dispatchSnapshot);
    const pendingAtDispatch = isStaleAtDispatch ? undefined : pendingByOperation.get(operation);
    const startedAt = now();
    try {
      const result = await run();
      if (isStaleAtDispatch) return result;
      const settledAt = now();
      const settlementSnapshot = deps.getSessionSnapshot();
      if (
        pendingAtDispatch &&
        pendingByOperation.get(operation) === pendingAtDispatch &&
        !hasErrors(result) &&
        isSameIdentity(dispatchSnapshot, settlementSnapshot) &&
        dispatchSnapshot.userId === pendingAtDispatch.userId
      ) {
        pendingByOperation.delete(operation);
        safeLog("healthkit_auth_recovered", {
          healthKitRejectionId: pendingAtDispatch.id,
          operation: `healthKitSync.${operation}`,
          pendingAgeMs: settledAt - pendingAtDispatch.settledAt,
          settlementSignInStatus: settlementSnapshot.status,
        });
      }
      return result;
    } catch (error) {
      const settledAt = now();
      const rejectionId = getRejectionId(error);
      if (!rejectionId) throw error;
      const settlementSnapshot = isStaleAtDispatch ? dispatchSnapshot : deps.getSessionSnapshot();
      safeLog("healthkit_auth_rejected", {
        healthKitRejectionId: rejectionId,
        operation: `healthKitSync.${operation}`,
        durationMs: settledAt - startedAt,
        dispatchSignInStatus: isStaleAtDispatch ? "superseded" : dispatchSnapshot.status,
        settlementSignInStatus: isStaleAtDispatch
          ? "superseded"
          : getSettlementSignInStatus(dispatchSnapshot, settlementSnapshot),
      });
      if (
        !isStaleAtDispatch &&
        isSameIdentity(dispatchSnapshot, settlementSnapshot) &&
        settlementSnapshot.userId !== null
      ) {
        pendingByOperation.set(operation, {
          id: rejectionId,
          userId: settlementSnapshot.userId,
          settledAt,
          lastOutcome: null,
        });
      }
      throw error;
    }
  }

  function observeSessionSnapshot(): void {
    const currentSnapshot = deps.getSessionSnapshot();
    for (const [operation, pending] of pendingByOperation) {
      if (currentSnapshot.userId !== null && currentSnapshot.userId !== pending.userId) {
        pendingByOperation.delete(operation);
        continue;
      }
      if (!PENDING_OUTCOME_STATUSES.has(currentSnapshot.status)) continue;
      if (
        currentSnapshot.userId !== pending.userId ||
        pending.lastOutcome === currentSnapshot.status
      ) {
        continue;
      }
      pending.lastOutcome = currentSnapshot.status;
      safeLog("healthkit_auth_pending_outcome", {
        healthKitRejectionId: pending.id,
        operation: `healthKitSync.${operation}`,
        outcome: currentSnapshot.status,
      });
    }
  }

  return { wrap, observeSessionSnapshot };
}
