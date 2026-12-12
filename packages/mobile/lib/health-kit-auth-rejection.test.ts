import { describe, expect, it } from "vitest";
import type { MobileSessionSnapshot } from "./auth-context";
import {
  createHealthKitAuthRejectionTracker,
  type HealthKitClientIdentity,
  type HealthKitSyncOperation,
} from "./health-kit-auth-rejection";

const REJECTION_ID = "550e8400-e29b-41d4-a716-446655440000";
const SECOND_REJECTION_ID = "550e8400-e29b-41d4-a716-446655440001";

type LogRecord = {
  event: string;
  attributes: Record<string, string | number | boolean>;
};

function snapshot(overrides: Partial<MobileSessionSnapshot> = {}): MobileSessionSnapshot {
  return {
    status: "verified",
    userId: "user-a",
    sessionToken: "token-a",
    sessionOwnerNonce: "nonce-a",
    ...overrides,
  };
}

function identityOf(sessionSnapshot: MobileSessionSnapshot): HealthKitClientIdentity {
  return {
    userId: sessionSnapshot.userId,
    sessionToken: sessionSnapshot.sessionToken,
    sessionOwnerNonce: sessionSnapshot.sessionOwnerNonce,
  };
}

const signedOutSnapshot: MobileSessionSnapshot = {
  status: "signedOut",
  userId: null,
  sessionToken: null,
  sessionOwnerNonce: null,
};

function unauthorizedError(data: Record<string, unknown>) {
  return Object.assign(new Error("Unauthorized"), { data });
}

function rejectionError(id: string = REJECTION_ID) {
  return unauthorizedError({ code: "UNAUTHORIZED", healthKitRejectionId: id });
}

function setup(initial: MobileSessionSnapshot = snapshot()) {
  let current = initial;
  let now = 1_000;
  const logs: LogRecord[] = [];
  const tracker = createHealthKitAuthRejectionTracker({
    getSessionSnapshot: () => current,
    log: (event, attributes) => logs.push({ event, attributes }),
    now: () => now,
  });
  const boundTracker = {
    wrap: <T>(
      operation: HealthKitSyncOperation,
      run: () => Promise<T>,
      clientIdentity?: HealthKitClientIdentity,
    ): Promise<T> => tracker.wrap(operation, run, clientIdentity ?? identityOf(current)),
    observeSessionSnapshot: (): void => tracker.observeSessionSnapshot(),
  };
  return {
    tracker: boundTracker,
    logs,
    setSnapshot(next: MobileSessionSnapshot) {
      current = next;
    },
    advance(ms: number) {
      now += ms;
    },
  };
}

describe("health-kit-auth-rejection tracker", () => {
  it("logs a validated rejection anonymously with sign-in states and duration, then rethrows the original error", async () => {
    const { tracker, logs, advance } = setup(snapshot({ status: "pendingVerification" }));
    const error = rejectionError();

    await expect(
      tracker.wrap("pushQuantitySamples", async () => {
        advance(42);
        throw error;
      }),
    ).rejects.toBe(error);

    expect(logs).toEqual([
      {
        event: "healthkit_auth_rejected",
        attributes: {
          event: "healthkit_auth_rejected",
          healthKitRejectionId: REJECTION_ID,
          operation: "healthKitSync.pushQuantitySamples",
          durationMs: 42,
          dispatchSignInStatus: "pendingVerification",
          settlementSignInStatus: "pendingVerification",
          anonymous: true,
        },
      },
    ]);
  });

  it.each([
    ["missing data", unauthorizedError({ code: "UNAUTHORIZED" })],
    ["missing code", unauthorizedError({ healthKitRejectionId: REJECTION_ID })],
    ["malformed id", unauthorizedError({ code: "UNAUTHORIZED", healthKitRejectionId: "nope" })],
    [
      "non-v4 id",
      unauthorizedError({
        code: "UNAUTHORIZED",
        healthKitRejectionId: "550e8400-e29b-11d4-a716-446655440000",
      }),
    ],
    [
      "non-unauthorized code",
      unauthorizedError({ code: "BAD_REQUEST", healthKitRejectionId: REJECTION_ID }),
    ],
    ["plain error", new Error("Unauthorized")],
  ])("ignores a rejection with %s and rethrows it intact", async (_label, error) => {
    const { tracker, logs } = setup();

    await expect(
      tracker.wrap("pushWorkouts", async () => {
        throw error;
      }),
    ).rejects.toBe(error);
    expect(logs).toEqual([]);
  });

  it("recovers a pending rejection on the next successful retry of the same operation", async () => {
    const { tracker, logs, advance } = setup();

    await expect(
      tracker.wrap("pushSleepSamples", async () => {
        throw rejectionError();
      }),
    ).rejects.toThrow("Unauthorized");

    advance(5_000);
    await tracker.wrap("pushSleepSamples", async () => ({ inserted: 3 }));
    // A further success must not claim recovery again.
    await tracker.wrap("pushSleepSamples", async () => ({ inserted: 1 }));

    expect(logs.map((log) => log.event)).toEqual([
      "healthkit_auth_rejected",
      "healthkit_auth_recovered",
    ]);
    expect(logs[1]?.attributes).toMatchObject({
      healthKitRejectionId: REJECTION_ID,
      operation: "healthKitSync.pushSleepSamples",
      settlementSignInStatus: "verified",
      pendingAgeMs: 5_000,
      anonymous: true,
    });
  });

  it("does not recover from a result reporting errors, but a later clean success does", async () => {
    const { tracker, logs } = setup();

    await expect(
      tracker.wrap("pushQuantitySamples", async () => {
        throw rejectionError();
      }),
    ).rejects.toThrow("Unauthorized");

    await tracker.wrap("pushQuantitySamples", async () => ({
      inserted: 0,
      errors: ["sample rejected"],
    }));
    expect(logs.map((log) => log.event)).toEqual(["healthkit_auth_rejected"]);

    await tracker.wrap("pushQuantitySamples", async () => ({ inserted: 1, errors: [] }));
    expect(logs.map((log) => log.event)).toEqual([
      "healthkit_auth_rejected",
      "healthkit_auth_recovered",
    ]);
  });

  it("correlates the next verification outcome and same-account sign-in with the pending rejection", async () => {
    const { tracker, logs, setSnapshot } = setup(snapshot({ status: "pendingVerification" }));

    await expect(
      tracker.wrap("pushQuantitySamples", async () => {
        throw rejectionError();
      }),
    ).rejects.toThrow("Unauthorized");

    setSnapshot(snapshot({ status: "verified" }));
    tracker.observeSessionSnapshot();

    await tracker.wrap("pushQuantitySamples", async () => ({ inserted: 2 }));

    expect(logs.map((log) => log.event)).toEqual([
      "healthkit_auth_rejected",
      "healthkit_auth_pending_outcome",
      "healthkit_auth_recovered",
    ]);
    expect(logs[1]?.attributes).toMatchObject({
      healthKitRejectionId: REJECTION_ID,
      operation: "healthKitSync.pushQuantitySamples",
      outcome: "verified",
      anonymous: true,
    });
  });

  it("keeps a pending rejection per operation so upload and recordSync outcomes do not cross", async () => {
    const { tracker, logs } = setup();

    await expect(
      tracker.wrap("pushWorkouts", async () => {
        throw rejectionError();
      }),
    ).rejects.toThrow("Unauthorized");
    await expect(
      tracker.wrap("recordSync", async () => {
        throw rejectionError(SECOND_REJECTION_ID);
      }),
    ).rejects.toThrow("Unauthorized");

    await tracker.wrap("pushWorkouts", async () => ({ inserted: 1 }));
    await tracker.wrap("recordSync", async () => ({ recorded: true }));

    expect(logs.map((log) => log.event)).toEqual([
      "healthkit_auth_rejected",
      "healthkit_auth_rejected",
      "healthkit_auth_recovered",
      "healthkit_auth_recovered",
    ]);
    expect(logs[2]?.attributes).toMatchObject({ healthKitRejectionId: REJECTION_ID });
    expect(logs[3]?.attributes).toMatchObject({ healthKitRejectionId: SECOND_REJECTION_ID });
  });

  it("supersedes an older pending rejection with a newer one for the same operation", async () => {
    const { tracker, logs } = setup();

    await expect(
      tracker.wrap("pushSleepSamples", async () => {
        throw rejectionError();
      }),
    ).rejects.toThrow("Unauthorized");
    await expect(
      tracker.wrap("pushSleepSamples", async () => {
        throw rejectionError(SECOND_REJECTION_ID);
      }),
    ).rejects.toThrow("Unauthorized");

    await tracker.wrap("pushSleepSamples", async () => ({ inserted: 1 }));

    expect(logs.map((log) => log.event)).toEqual([
      "healthkit_auth_rejected",
      "healthkit_auth_rejected",
      "healthkit_auth_recovered",
    ]);
    expect(logs[2]?.attributes).toMatchObject({ healthKitRejectionId: SECOND_REJECTION_ID });
  });

  it("reports a late rejection after sign-out with a signedOut settlement and never carries it to a new session", async () => {
    const { tracker, logs, setSnapshot } = setup();
    let rejectRun: ((error: Error) => void) | undefined;
    const error = rejectionError();
    const pending = tracker.wrap(
      "pushRunningStepSamples",
      () =>
        new Promise<never>((_resolve, reject) => {
          rejectRun = reject;
        }),
    );

    setSnapshot(signedOutSnapshot);
    rejectRun?.(error);
    await expect(pending).rejects.toBe(error);

    expect(logs).toEqual([
      {
        event: "healthkit_auth_rejected",
        attributes: {
          event: "healthkit_auth_rejected",
          healthKitRejectionId: REJECTION_ID,
          operation: "healthKitSync.pushRunningStepSamples",
          durationMs: 0,
          dispatchSignInStatus: "verified",
          settlementSignInStatus: "signedOut",
          anonymous: true,
        },
      },
    ]);

    // Signing back in must not resurrect the signed-out rejection.
    setSnapshot(snapshot({ sessionToken: "token-a-2", sessionOwnerNonce: "nonce-a-2" }));
    tracker.observeSessionSnapshot();
    await tracker.wrap("pushRunningStepSamples", async () => ({ inserted: 1 }));
    expect(logs).toHaveLength(1);
  });

  it("logs a signed-out rejection anonymously without creating pending recovery", async () => {
    const { tracker, logs, setSnapshot } = setup(signedOutSnapshot);

    await expect(
      tracker.wrap("pushWorkouts", async () => {
        throw rejectionError();
      }),
    ).rejects.toThrow("Unauthorized");
    expect(logs[0]?.attributes).toMatchObject({
      settlementSignInStatus: "signedOut",
      anonymous: true,
    });

    setSnapshot(snapshot());
    tracker.observeSessionSnapshot();
    await tracker.wrap("pushWorkouts", async () => ({ inserted: 1 }));
    expect(logs.map((log) => log.event)).toEqual(["healthkit_auth_rejected"]);
  });

  it("does not claim recovery from a success that was already in flight when the rejection settled", async () => {
    const { tracker, logs } = setup();
    let resolveInFlight: ((value: { inserted: number }) => void) | undefined;
    const inFlight = tracker.wrap(
      "pushQuantitySamples",
      () =>
        new Promise<{ inserted: number }>((resolve) => {
          resolveInFlight = resolve;
        }),
    );

    await expect(
      tracker.wrap("pushQuantitySamples", async () => {
        throw rejectionError();
      }),
    ).rejects.toThrow("Unauthorized");

    resolveInFlight?.({ inserted: 1 });
    await expect(inFlight).resolves.toEqual({ inserted: 1 });
    expect(logs.map((log) => log.event)).toEqual(["healthkit_auth_rejected"]);
  });

  it("retains pending recovery for the same account across re-sign-in without retaining credentials", async () => {
    const { tracker, logs, setSnapshot } = setup();

    await expect(
      tracker.wrap("pushQuantitySamples", async () => {
        throw rejectionError();
      }),
    ).rejects.toThrow("Unauthorized");

    // AuthProvider notifies signedOut while the outgoing account is still
    // the current identity, before its refs are cleared.
    setSnapshot({ ...snapshot(), status: "signedOut" });
    tracker.observeSessionSnapshot();
    setSnapshot(
      snapshot({ status: "verified", sessionToken: "token-a-2", sessionOwnerNonce: "nonce-a-2" }),
    );
    tracker.observeSessionSnapshot();

    await tracker.wrap("pushQuantitySamples", async () => ({ inserted: 1 }));

    expect(logs.map((log) => log.event)).toEqual([
      "healthkit_auth_rejected",
      "healthkit_auth_pending_outcome",
      "healthkit_auth_pending_outcome",
      "healthkit_auth_recovered",
    ]);
    expect(logs[1]?.attributes).toMatchObject({ outcome: "signedOut" });
    expect(logs[2]?.attributes).toMatchObject({ outcome: "verified" });
    for (const log of logs) {
      expect(JSON.stringify(log.attributes)).not.toContain("token-a");
      expect(JSON.stringify(log.attributes)).not.toContain("nonce-a");
    }
  });

  it("drops pending recovery when a different account signs in", async () => {
    const { tracker, logs, setSnapshot } = setup();

    await expect(
      tracker.wrap("deleteQuantitySamples", async () => {
        throw rejectionError();
      }),
    ).rejects.toThrow("Unauthorized");

    setSnapshot(
      snapshot({ userId: "user-b", sessionToken: "token-b", sessionOwnerNonce: "nonce-b" }),
    );
    tracker.observeSessionSnapshot();
    await tracker.wrap("deleteQuantitySamples", async () => ({ deleted: 1 }));

    setSnapshot(snapshot());
    await tracker.wrap("deleteQuantitySamples", async () => ({ deleted: 1 }));

    expect(logs.map((log) => log.event)).toEqual(["healthkit_auth_rejected"]);
  });

  it.each([
    [
      "replaced by another account",
      snapshot({ userId: "user-b", sessionToken: "token-b", sessionOwnerNonce: "nonce-b" }),
      "superseded",
    ],
    [
      "settled after expiry cleared the session",
      {
        status: "rejected",
        userId: null,
        sessionToken: null,
        sessionOwnerNonce: null,
      } satisfies MobileSessionSnapshot,
      "rejected",
    ],
  ])(
    "reports a late rejection %s as %s without creating pending recovery",
    async (_label, settlement, settlementStatus) => {
      const { tracker, logs, setSnapshot } = setup();
      const error = rejectionError();
      let rejectRun: ((error: Error) => void) | undefined;
      const pending = tracker.wrap(
        "pushWorkouts",
        () =>
          new Promise<never>((_resolve, reject) => {
            rejectRun = reject;
          }),
      );

      setSnapshot(settlement);
      rejectRun?.(error);
      await expect(pending).rejects.toBe(error);
      expect(logs[0]?.attributes).toMatchObject({ settlementSignInStatus: settlementStatus });

      setSnapshot(snapshot());
      await tracker.wrap("pushWorkouts", async () => ({ inserted: 1 }));
      expect(logs.map((log) => log.event)).toEqual(["healthkit_auth_rejected"]);
    },
  );

  it("does not attribute a rejected outcome with an unknown user to a prior pending account", async () => {
    const { tracker, logs, setSnapshot } = setup();

    await expect(
      tracker.wrap("pushQuantitySamples", async () => {
        throw rejectionError();
      }),
    ).rejects.toThrow("Unauthorized");

    setSnapshot({
      status: "rejected",
      userId: null,
      sessionToken: "token-unknown",
      sessionOwnerNonce: "nonce-a",
    });
    tracker.observeSessionSnapshot();

    expect(logs.map((log) => log.event)).toEqual(["healthkit_auth_rejected"]);
  });

  it("logs a stale client's rejection as superseded without pending or recovery", async () => {
    const { tracker, logs } = setup();

    await expect(
      tracker.wrap("pushSleepSamples", async () => {
        throw rejectionError();
      }),
    ).rejects.toThrow("Unauthorized");
    const staleIdentity = {
      userId: "user-b",
      sessionToken: "token-b",
      sessionOwnerNonce: "nonce-b",
    };
    const staleError = rejectionError(SECOND_REJECTION_ID);
    await expect(
      tracker.wrap(
        "pushSleepSamples",
        async () => {
          throw staleError;
        },
        staleIdentity,
      ),
    ).rejects.toBe(staleError);
    // A stale success must not recover the pending rejection either.
    await tracker.wrap("pushSleepSamples", async () => ({ inserted: 1 }), staleIdentity);

    expect(logs.map((log) => log.event)).toEqual([
      "healthkit_auth_rejected",
      "healthkit_auth_rejected",
    ]);
    expect(logs[1]?.attributes).toMatchObject({
      healthKitRejectionId: SECOND_REJECTION_ID,
      dispatchSignInStatus: "superseded",
      settlementSignInStatus: "superseded",
      anonymous: true,
    });

    // The pending rejection from the current account is still recoverable by
    // its own client, proving the stale calls created no pending of their own.
    await tracker.wrap("pushSleepSamples", async () => ({ inserted: 1 }));
    expect(logs.map((log) => log.event)).toEqual([
      "healthkit_auth_rejected",
      "healthkit_auth_rejected",
      "healthkit_auth_recovered",
    ]);
    expect(logs[2]?.attributes).toMatchObject({ healthKitRejectionId: REJECTION_ID });
  });

  it("never lets a throwing log export replace results, original errors, or observation", async () => {
    let current = snapshot();
    const tracker = createHealthKitAuthRejectionTracker({
      getSessionSnapshot: () => current,
      log: () => {
        throw new Error("export failed");
      },
    });
    const error = rejectionError();

    await expect(
      tracker.wrap(
        "pushQuantitySamples",
        async () => {
          throw error;
        },
        identityOf(current),
      ),
    ).rejects.toBe(error);

    await expect(
      tracker.wrap("pushQuantitySamples", async () => ({ inserted: 1 }), identityOf(current)),
    ).resolves.toEqual({ inserted: 1 });
    expect(() => {
      current = snapshot({ status: "verified" });
      tracker.observeSessionSnapshot();
    }).not.toThrow();
  });

  it("logs nothing for an ordinary successful mutation without a pending rejection", async () => {
    const { tracker, logs } = setup();

    await tracker.wrap("pushWorkoutRoutes", async () => ({ inserted: 2 }));

    expect(logs).toEqual([]);
  });
});
