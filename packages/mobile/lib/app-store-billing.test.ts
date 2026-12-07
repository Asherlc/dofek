import { QueryClient } from "@tanstack/react-query";
import { renderHook } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type {
  AppStoreProduct,
  AppStorePurchaseResult,
  AppStoreTransaction,
} from "../modules/app-store-billing";

const mockCaptureException = vi.fn();
const mockLoggerInfo = vi.fn();
const mockRandomUUID = vi.fn(() => attemptId);
const mockCaptureTelemetrySessionGuard = vi.fn(() => () => true);

vi.mock("./telemetry", () => ({
  captureException: (...args: unknown[]) => mockCaptureException(...args),
  captureTelemetrySessionGuard: () => mockCaptureTelemetrySessionGuard(),
  logger: {
    info: (...args: unknown[]) => mockLoggerInfo(...args),
  },
}));

vi.mock("expo-crypto", () => ({
  randomUUID: () => mockRandomUUID(),
}));

const attemptId = "11111111-1111-4111-8111-111111111111";

type PurchaseEventData = {
  event: string;
  outcome: string;
  durationMs?: number;
  purchaseAttemptId?: string;
};

function isPurchaseEventData(value: unknown): value is PurchaseEventData {
  return (
    typeof value === "object" &&
    value !== null &&
    "event" in value &&
    typeof value.event === "string" &&
    value.event.startsWith("purchase_")
  );
}

function purchaseEvents() {
  return mockLoggerInfo.mock.calls.map((call) => call[2]).filter(isPurchaseEventData);
}

function eventData(event: string) {
  return purchaseEvents().find((data) => data.event === event);
}

import {
  type AppStoreBillingNative,
  AppStoreBillingService,
  type AppStoreBillingTrpcClient,
  useAppStoreBillingTransactionUpdates,
} from "./app-store-billing";

const purchaseTransaction: AppStoreTransaction = {
  transactionID: "transaction-1",
  productID: "com.dofek.premium.monthly",
  signedTransaction: "verified-jws",
};

function createDeferred<T>() {
  let resolve: ((value: T) => void) | undefined;
  let reject: ((reason?: unknown) => void) | undefined;
  const promise = new Promise<T>((promiseResolve, promiseReject) => {
    resolve = promiseResolve;
    reject = promiseReject;
  });
  if (!resolve || !reject) throw new Error("Deferred promise was not initialized.");
  return { promise, reject, resolve };
}

function createFixture(options?: {
  product?: AppStoreProduct | null;
  purchaseResult?: AppStorePurchaseResult;
  restoredTransactions?: AppStoreTransaction[];
}) {
  let transactionUpdateListener: ((transaction: AppStoreTransaction) => void) | null = null;
  const updateSubscription = { remove: vi.fn() };
  const native: AppStoreBillingNative = {
    loadProduct: vi.fn().mockResolvedValue(options?.product ?? null),
    purchase: vi.fn().mockResolvedValue(
      options?.purchaseResult ?? {
        outcome: "verified",
        ...purchaseTransaction,
      },
    ),
    restoreCurrentEntitlements: vi.fn().mockResolvedValue(options?.restoredTransactions ?? []),
    startTransactionUpdates: vi.fn((listener) => {
      transactionUpdateListener = listener;
      return updateSubscription;
    }),
    stopTransactionUpdates: vi.fn(),
    finishTransaction: vi.fn().mockResolvedValue(undefined),
    showManageSubscriptions: vi.fn().mockResolvedValue(undefined),
  };
  const trpcClient: AppStoreBillingTrpcClient = {
    billing: {
      appStorePurchaseContext: {
        query: vi.fn().mockResolvedValue({
          productId: "com.dofek.premium.monthly",
          appAccountToken: "00000000-0000-4000-8000-000000000001",
        }),
      },
      verifyAppStoreTransaction: {
        mutate: vi.fn().mockResolvedValue({ hasFullAccess: true }),
      },
    },
  };
  const queryClient = new QueryClient();
  const billingStatusQueryKey = [["billing", "status"], { type: "query" }] as const;
  queryClient.setQueryData(billingStatusQueryKey, { hasFullAccess: false });
  const service = new AppStoreBillingService({ native, queryClient, trpcClient });

  return {
    billingStatusQueryKey,
    native,
    queryClient,
    service,
    trpcClient,
    updateSubscription,
    emitTransactionUpdate: (transaction: AppStoreTransaction) => {
      if (!transactionUpdateListener) throw new Error("Transaction updates were not started.");
      transactionUpdateListener(transaction);
    },
  };
}

describe("AppStoreBillingService", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("loads the localized StoreKit product price", async () => {
    const product = {
      productID: "com.dofek.premium.monthly",
      displayName: "Dofek Premium",
      description: "Full access",
      displayPrice: "€4.99",
    };
    const fixture = createFixture({ product });

    await expect(fixture.service.loadProduct()).resolves.toEqual(product);
    expect(fixture.native.loadProduct).toHaveBeenCalledWith("com.dofek.premium.monthly");
  });

  it("finishes a purchase only after server verification succeeds", async () => {
    const fixture = createFixture();
    const verification = createDeferred<unknown>();
    vi.mocked(fixture.trpcClient.billing.verifyAppStoreTransaction.mutate).mockReturnValueOnce(
      verification.promise,
    );

    const subscription = fixture.service.subscribe();

    await vi.waitFor(() => {
      expect(fixture.trpcClient.billing.verifyAppStoreTransaction.mutate).toHaveBeenCalledWith({
        signedTransaction: "verified-jws",
        purchaseAttemptId: attemptId,
      });
    });
    expect(fixture.native.finishTransaction).not.toHaveBeenCalled();

    verification.resolve({ hasFullAccess: true });
    await expect(subscription).resolves.toEqual({
      outcome: "verified",
      ...purchaseTransaction,
    });
    expect(fixture.native.finishTransaction).toHaveBeenCalledWith("transaction-1");
  });

  it("uses the server purchase context for the native purchase", async () => {
    const fixture = createFixture();

    await fixture.service.subscribe();

    expect(fixture.native.purchase).toHaveBeenCalledWith(
      "com.dofek.premium.monthly",
      "00000000-0000-4000-8000-000000000001",
      attemptId,
    );
  });

  it("does not finish or invalidate when the server rejects a purchase", async () => {
    const fixture = createFixture();
    const rejection = new Error("Transaction belongs to another Dofek account.");
    vi.mocked(fixture.trpcClient.billing.verifyAppStoreTransaction.mutate).mockRejectedValueOnce(
      rejection,
    );

    await expect(fixture.service.subscribe()).rejects.toBe(rejection);

    expect(fixture.native.finishTransaction).not.toHaveBeenCalled();
    expect(fixture.queryClient.getQueryState(fixture.billingStatusQueryKey)?.isInvalidated).toBe(
      false,
    );
    expect(mockCaptureException).toHaveBeenCalledWith(
      rejection,
      { source: "app-store-billing-subscribe", purchaseAttemptId: attemptId },
      { sentryAlreadyReported: false },
    );
  });

  it("keeps JS reporting for a native-reported StoreKit failure without reporting to Sentry twice", async () => {
    const fixture = createFixture();
    const nativeError = Object.assign(new Error("Unable to Complete Request"), {
      code: "APP_STORE_BILLING_ERROR",
    });
    vi.mocked(fixture.native.purchase).mockRejectedValueOnce(nativeError);

    await expect(fixture.service.subscribe()).rejects.toBe(nativeError);

    expect(mockCaptureException).toHaveBeenCalledWith(
      nativeError,
      { source: "app-store-billing-subscribe", purchaseAttemptId: attemptId },
      { sentryAlreadyReported: true },
    );
  });

  it("still marks other App Store bridge failures as unreported to Sentry", async () => {
    const fixture = createFixture();
    const nativeError = Object.assign(new Error("The App Store account token must be a UUID."), {
      code: "APP_STORE_INVALID_ACCOUNT_TOKEN",
    });
    vi.mocked(fixture.native.purchase).mockRejectedValueOnce(nativeError);

    await expect(fixture.service.subscribe()).rejects.toBe(nativeError);

    expect(mockCaptureException).toHaveBeenCalledWith(
      nativeError,
      { source: "app-store-billing-subscribe", purchaseAttemptId: attemptId },
      { sentryAlreadyReported: false },
    );
  });

  it("treats purchase cancellation as a successful user outcome", async () => {
    const fixture = createFixture({ purchaseResult: { outcome: "cancelled" } });

    await expect(fixture.service.subscribe()).resolves.toEqual({ outcome: "cancelled" });

    expect(fixture.trpcClient.billing.verifyAppStoreTransaction.mutate).not.toHaveBeenCalled();
    expect(fixture.native.finishTransaction).not.toHaveBeenCalled();
    expect(mockCaptureException).not.toHaveBeenCalled();
  });

  it("invalidates billing status after an accepted purchase is finished", async () => {
    const fixture = createFixture();

    await fixture.service.subscribe();

    expect(fixture.queryClient.getQueryState(fixture.billingStatusQueryKey)?.isInvalidated).toBe(
      true,
    );
  });

  it("verifies and finishes every restored current entitlement", async () => {
    const restoredTransactions = [
      purchaseTransaction,
      {
        ...purchaseTransaction,
        transactionID: "transaction-2",
        signedTransaction: "restored-jws",
      },
    ];
    const fixture = createFixture({ restoredTransactions });

    await expect(fixture.service.restore()).resolves.toBe(2);

    expect(fixture.native.restoreCurrentEntitlements).toHaveBeenCalledWith(
      "com.dofek.premium.monthly",
    );
    expect(fixture.trpcClient.billing.verifyAppStoreTransaction.mutate).toHaveBeenNthCalledWith(1, {
      signedTransaction: "verified-jws",
    });
    expect(fixture.trpcClient.billing.verifyAppStoreTransaction.mutate).toHaveBeenNthCalledWith(2, {
      signedTransaction: "restored-jws",
    });
    expect(fixture.native.finishTransaction).toHaveBeenNthCalledWith(1, "transaction-1");
    expect(fixture.native.finishTransaction).toHaveBeenNthCalledWith(2, "transaction-2");
  });

  it("marks a native-reported restore failure as already reported to Sentry", async () => {
    const fixture = createFixture();
    const nativeError = Object.assign(new Error("Unable to Complete Request"), {
      code: "APP_STORE_BILLING_ERROR",
    });
    vi.mocked(fixture.native.restoreCurrentEntitlements).mockRejectedValueOnce(nativeError);

    await expect(fixture.service.restore()).rejects.toBe(nativeError);

    expect(mockCaptureException).toHaveBeenCalledWith(
      nativeError,
      { source: "app-store-billing-restore" },
      { sentryAlreadyReported: true },
    );
  });

  const noArgBridgeMethods = [
    ["loadProduct", "app-store-billing-load-product"],
    ["showManageSubscriptions", "app-store-billing-manage-subscriptions"],
  ] as const;

  it.each(noArgBridgeMethods)(
    "marks the native-reported %s failure as already reported to Sentry",
    async (methodName, source) => {
      const fixture = createFixture();
      const nativeError = Object.assign(new Error("Unable to Complete Request"), {
        code: "APP_STORE_BILLING_ERROR",
      });
      vi.mocked(fixture.native[methodName]).mockRejectedValueOnce(nativeError);

      await expect(fixture.service[methodName]()).rejects.toBe(nativeError);

      expect(mockCaptureException).toHaveBeenCalledWith(
        nativeError,
        { source },
        { sentryAlreadyReported: true },
      );
    },
  );

  it("marks a native-reported finishTransaction failure as already reported to Sentry", async () => {
    const fixture = createFixture();
    const nativeError = Object.assign(new Error("Unable to Complete Request"), {
      code: "APP_STORE_BILLING_ERROR",
    });
    vi.mocked(fixture.native.finishTransaction).mockRejectedValueOnce(nativeError);

    fixture.service.startTransactionUpdates();
    fixture.emitTransactionUpdate(purchaseTransaction);

    await vi.waitFor(() => {
      expect(mockCaptureException).toHaveBeenCalledWith(
        nativeError,
        { source: "app-store-billing-transaction-update" },
        { sentryAlreadyReported: true },
      );
    });
  });

  it("verifies transaction updates and stops observing on cleanup", async () => {
    const fixture = createFixture();

    fixture.service.startTransactionUpdates();
    fixture.emitTransactionUpdate(purchaseTransaction);

    await vi.waitFor(() => {
      expect(fixture.native.finishTransaction).toHaveBeenCalledWith("transaction-1");
    });
    expect(fixture.queryClient.getQueryState(fixture.billingStatusQueryKey)?.isInvalidated).toBe(
      true,
    );

    fixture.service.stopTransactionUpdates();
    expect(fixture.native.stopTransactionUpdates).toHaveBeenCalledWith(fixture.updateSubscription);
  });

  it("reports a rejected transaction update without finishing it", async () => {
    const fixture = createFixture();
    const rejection = new Error("Transaction environment is invalid.");
    vi.mocked(fixture.trpcClient.billing.verifyAppStoreTransaction.mutate).mockRejectedValueOnce(
      rejection,
    );

    fixture.service.startTransactionUpdates();
    fixture.emitTransactionUpdate(purchaseTransaction);

    await vi.waitFor(() => {
      expect(mockCaptureException).toHaveBeenCalledWith(
        rejection,
        { source: "app-store-billing-transaction-update" },
        { sentryAlreadyReported: false },
      );
    });
    expect(fixture.native.finishTransaction).not.toHaveBeenCalled();
  });

  it("observes transactions only while authenticated", () => {
    const fixture = createFixture();
    const { rerender } = renderHook(
      ({ authenticated }) => useAppStoreBillingTransactionUpdates(fixture.service, authenticated),
      { initialProps: { authenticated: false } },
    );

    expect(fixture.native.startTransactionUpdates).not.toHaveBeenCalled();

    rerender({ authenticated: true });
    expect(fixture.native.startTransactionUpdates).toHaveBeenCalledTimes(1);

    rerender({ authenticated: false });
    expect(fixture.native.stopTransactionUpdates).toHaveBeenCalledWith(fixture.updateSubscription);
  });

  it("preserves management errors after reporting them", async () => {
    const fixture = createFixture();
    const error = new Error("Apple subscription management is unavailable.");
    vi.mocked(fixture.native.showManageSubscriptions).mockRejectedValueOnce(error);

    await expect(fixture.service.showManageSubscriptions()).rejects.toBe(error);

    expect(mockCaptureException).toHaveBeenCalledWith(
      error,
      { source: "app-store-billing-manage-subscriptions" },
      { sentryAlreadyReported: false },
    );
  });

  describe("purchase attempt telemetry", () => {
    it("keeps a retired attempt correlated without attributing it to the next account", async () => {
      const fixture = createFixture();
      let current = true;
      mockCaptureTelemetrySessionGuard.mockReturnValueOnce(() => current);
      const verification = createDeferred<unknown>();
      const mutate = vi.mocked(fixture.trpcClient.billing.verifyAppStoreTransaction.mutate);
      mutate.mockReturnValueOnce(verification.promise);

      const purchase = fixture.service.subscribe();
      await vi.waitFor(() => expect(mutate).toHaveBeenCalled());
      expect(eventData("purchase_native")).not.toHaveProperty("retiredLifetime");

      current = false;
      const error = new Error("Verification failed");
      const rejection = expect(purchase).rejects.toBe(error);
      verification.reject(error);
      await rejection;

      for (const event of ["purchase_verify", "purchase_attempt"]) {
        expect(eventData(event)).toMatchObject({
          purchaseAttemptId: attemptId,
          retiredLifetime: true,
        });
      }
      expect(mockCaptureException).toHaveBeenCalledWith(
        error,
        {
          source: "app-store-billing-subscribe",
          purchaseAttemptId: attemptId,
          retiredLifetime: true,
        },
        { sentryAlreadyReported: false },
      );
    });

    it("uses one attempt ID for context, native purchase, verification, and one terminal result", async () => {
      const fixture = createFixture();
      const retryId = "22222222-2222-4222-8222-222222222222";
      mockRandomUUID.mockReturnValueOnce(attemptId).mockReturnValueOnce(retryId);

      await expect(fixture.service.subscribe()).resolves.toEqual({
        outcome: "verified",
        ...purchaseTransaction,
      });

      await fixture.service.subscribe();

      for (const [index, purchaseAttemptId] of [attemptId, retryId].entries()) {
        expect(fixture.trpcClient.billing.appStorePurchaseContext.query).toHaveBeenNthCalledWith(
          index + 1,
          { purchaseAttemptId },
        );
        expect(fixture.native.purchase).toHaveBeenNthCalledWith(
          index + 1,
          "com.dofek.premium.monthly",
          "00000000-0000-4000-8000-000000000001",
          purchaseAttemptId,
        );
        expect(fixture.trpcClient.billing.verifyAppStoreTransaction.mutate).toHaveBeenNthCalledWith(
          index + 1,
          { signedTransaction: "verified-jws", purchaseAttemptId },
        );
      }
      for (const [event, outcome] of [
        ["purchase_context", "ok"],
        ["purchase_native", "verified"],
        ["purchase_verify", "ok"],
        ["purchase_finish", "ok"],
        ["purchase_attempt", "verified"],
      ] as const) {
        expect(purchaseEvents().filter((data) => data.event === event)).toMatchObject(
          [attemptId, retryId].map((purchaseAttemptId) => ({
            event,
            outcome,
            purchaseAttemptId,
            durationMs: expect.any(Number),
          })),
        );
      }
    });

    it("records cancelled and pending attempts without verification", async () => {
      const cancelled = createFixture({ purchaseResult: { outcome: "cancelled" } });
      await cancelled.service.subscribe();
      expect(eventData("purchase_native")).toMatchObject({ outcome: "cancelled" });
      expect(eventData("purchase_attempt")).toMatchObject({ outcome: "cancelled" });
      expect(eventData("purchase_verify")).toBeUndefined();

      mockLoggerInfo.mockClear();
      const pending = createFixture({ purchaseResult: { outcome: "pending" } });
      await pending.service.subscribe();
      expect(eventData("purchase_native")).toMatchObject({ outcome: "pending" });
      expect(eventData("purchase_attempt")).toMatchObject({ outcome: "pending" });
      expect(eventData("purchase_verify")).toBeUndefined();
    });

    it("distinguishes a native purchase failure from a verification failure", async () => {
      const nativeError = new Error("StoreKit is unavailable");
      const failedPurchase = createFixture();
      vi.mocked(failedPurchase.native.purchase).mockRejectedValueOnce(nativeError);
      await expect(failedPurchase.service.subscribe()).rejects.toBe(nativeError);
      expect(eventData("purchase_native")).toMatchObject({ outcome: "failed" });
      expect(eventData("purchase_verify")).toBeUndefined();
      expect(eventData("purchase_attempt")).toMatchObject({ outcome: "failed" });

      mockLoggerInfo.mockClear();
      const verificationError = new Error("Verification rejected");
      const failedVerification = createFixture();
      vi.mocked(
        failedVerification.trpcClient.billing.verifyAppStoreTransaction.mutate,
      ).mockRejectedValueOnce(verificationError);
      await expect(failedVerification.service.subscribe()).rejects.toBe(verificationError);
      expect(eventData("purchase_native")).toMatchObject({ outcome: "verified" });
      expect(eventData("purchase_verify")).toMatchObject({ outcome: "failed" });
      expect(eventData("purchase_attempt")).toMatchObject({ outcome: "verification_failed" });
    });

    it("emits a lookup result and elapsed time when no Subscribe tap is possible", async () => {
      const now = vi.spyOn(performance, "now");
      try {
        const notFound = createFixture({ product: null });
        now.mockReturnValueOnce(100).mockReturnValueOnce(140);
        await expect(notFound.service.loadProduct()).resolves.toBeNull();
        expect(eventData("purchase_lookup")).toMatchObject({
          event: "purchase_lookup",
          outcome: "not_found",
          durationMs: 40,
        });
        expect(eventData("purchase_lookup")?.purchaseAttemptId).toBeUndefined();

        mockLoggerInfo.mockClear();
        const error = new Error("StoreKit product query failed");
        const failed = createFixture();
        vi.mocked(failed.native.loadProduct).mockRejectedValueOnce(error);
        now.mockReturnValueOnce(200).mockReturnValueOnce(235);
        await expect(failed.service.loadProduct()).rejects.toBe(error);
        expect(eventData("purchase_lookup")).toMatchObject({
          event: "purchase_lookup",
          outcome: "error",
          durationMs: 35,
        });
        expect(mockCaptureException).toHaveBeenCalledWith(
          error,
          { source: "app-store-billing-load-product" },
          { sentryAlreadyReported: false },
        );
      } finally {
        now.mockRestore();
      }
    });

    it("attaches a product lookup observation only to the next attempt", async () => {
      const now = vi.spyOn(performance, "now").mockReturnValueOnce(100).mockReturnValueOnce(140);
      try {
        const fixture = createFixture({
          product: {
            productID: "com.dofek.premium.monthly",
            displayName: "Dofek Premium",
            description: "Full access",
            displayPrice: "€4.99",
          },
        });
        await fixture.service.loadProduct();
        now.mockReturnValue(200);
        await fixture.service.subscribe();
        mockRandomUUID.mockReturnValueOnce("22222222-2222-4222-8222-222222222222");
        await fixture.service.subscribe();
        expect(purchaseEvents().filter((data) => data.event === "purchase_lookup")).toEqual([
          {
            event: "purchase_lookup",
            outcome: "found",
            durationMs: 40,
            purchaseAttemptId: attemptId,
          },
        ]);
      } finally {
        now.mockRestore();
      }
    });

    it("does not label an optional finish or cache failure as a verification failure", async () => {
      const fixture = createFixture();
      const finishError = new Error("Finish failed");
      vi.mocked(fixture.native.finishTransaction).mockRejectedValueOnce(finishError);

      await expect(fixture.service.subscribe()).rejects.toBe(finishError);

      expect(eventData("purchase_verify")).toMatchObject({ outcome: "ok" });
      expect(eventData("purchase_finish")).toMatchObject({ outcome: "failed" });
      expect(eventData("purchase_attempt")).toMatchObject({
        outcome: "post_verification_failed",
      });
    });

    it("keeps restore and transaction updates working without an attempt ID", async () => {
      const fixture = createFixture({
        restoredTransactions: [purchaseTransaction],
      });

      await expect(fixture.service.restore()).resolves.toBe(1);
      expect(fixture.trpcClient.billing.appStorePurchaseContext.query).toHaveBeenCalledWith();
      expect(fixture.trpcClient.billing.verifyAppStoreTransaction.mutate).toHaveBeenCalledWith({
        signedTransaction: "verified-jws",
      });

      fixture.service.startTransactionUpdates();
      fixture.emitTransactionUpdate({
        ...purchaseTransaction,
        transactionID: "updated-transaction",
        signedTransaction: "updated-jws",
      });
      await vi.waitFor(() => {
        expect(fixture.native.finishTransaction).toHaveBeenCalledWith("updated-transaction");
      });
      expect(fixture.trpcClient.billing.verifyAppStoreTransaction.mutate).toHaveBeenNthCalledWith(
        2,
        { signedTransaction: "updated-jws" },
      );
      expect(purchaseEvents()).toEqual([]);
    });
  });
});
