import type { QueryClient } from "@tanstack/react-query";
import { randomUUID } from "expo-crypto";
import { useEffect } from "react";
import type {
  AppStoreProduct,
  AppStorePurchaseResult,
  AppStoreTransaction,
} from "../modules/app-store-billing";
import * as defaultNative from "../modules/app-store-billing";
import { APP_STORE_PREMIUM_MONTHLY_PRODUCT_ID } from "../modules/app-store-billing";
import { captureException, captureTelemetrySessionGuard, logger } from "./telemetry";

type PurchaseEvent =
  | "purchase_lookup"
  | "purchase_context"
  | "purchase_native"
  | "purchase_verify"
  | "purchase_finish"
  | "purchase_attempt";

type PurchaseAttemptOutcome =
  | "verified"
  | "cancelled"
  | "pending"
  | "failed"
  | "verification_failed"
  | "post_verification_failed";

const purchaseTelemetryCategory = "app-store-billing";

function telemetryLifetime(isCurrent: () => boolean): { retiredLifetime?: true } {
  return isCurrent() ? {} : { retiredLifetime: true };
}

function logPurchaseEvent(
  event: PurchaseEvent,
  outcome: string,
  durationMs: number,
  context: { purchaseAttemptId?: string; retiredLifetime?: true },
): void {
  logger.info(purchaseTelemetryCategory, "Purchase telemetry", {
    event,
    outcome,
    durationMs,
    ...context,
  });
}

interface AppStoreTransactionSubscription {
  remove(): void;
}

export interface AppStoreBillingNative {
  loadProduct(productID?: string): Promise<AppStoreProduct | null>;
  purchase(
    productID: string,
    appAccountToken: string,
    purchaseAttemptId?: string,
  ): Promise<AppStorePurchaseResult>;
  restoreCurrentEntitlements(productID?: string): Promise<AppStoreTransaction[]>;
  startTransactionUpdates(
    onTransaction: (transaction: AppStoreTransaction) => void,
    productID?: string,
  ): AppStoreTransactionSubscription;
  stopTransactionUpdates(subscription?: AppStoreTransactionSubscription): void;
  finishTransaction(transactionID: string): Promise<void>;
  showManageSubscriptions(): Promise<void>;
}

export interface AppStoreBillingTrpcClient {
  billing: {
    appStorePurchaseContext: {
      query(input?: { purchaseAttemptId?: string }): Promise<{
        productId: string;
        appAccountToken: string;
      }>;
    };
    verifyAppStoreTransaction: {
      mutate(input: { signedTransaction: string; purchaseAttemptId?: string }): Promise<unknown>;
    };
  };
}

const billingStatusQueryKey = [["billing", "status"]] as const;
const NATIVE_REPORTED_BILLING_ERROR_CODE = "APP_STORE_BILLING_ERROR";

function isNativeReportedBillingError(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    error.code === NATIVE_REPORTED_BILLING_ERROR_CODE
  );
}

export class AppStoreBillingService {
  readonly #native: AppStoreBillingNative;
  readonly #queryClient: Pick<QueryClient, "invalidateQueries">;
  readonly #trpcClient: AppStoreBillingTrpcClient;
  #transactionUpdatesSubscription: AppStoreTransactionSubscription | null = null;
  #lastProductLookup:
    | { outcome: "found" | "not_found" | "error"; durationMs: number; isCurrent: () => boolean }
    | undefined;

  constructor(input: {
    native?: AppStoreBillingNative;
    queryClient: Pick<QueryClient, "invalidateQueries">;
    trpcClient: AppStoreBillingTrpcClient;
  }) {
    this.#native = input.native ?? defaultNative;
    this.#queryClient = input.queryClient;
    this.#trpcClient = input.trpcClient;
  }

  async loadProduct(): Promise<AppStoreProduct | null> {
    const isCurrent = captureTelemetrySessionGuard();
    const startedAt = performance.now();
    let product: AppStoreProduct | null = null;
    let outcome: "found" | "not_found" | "error" = "error";
    try {
      product = await this.#native.loadProduct(APP_STORE_PREMIUM_MONTHLY_PRODUCT_ID);
      outcome = product ? "found" : "not_found";
      return product;
    } catch (error: unknown) {
      captureException(
        error,
        { source: "app-store-billing-load-product", ...telemetryLifetime(isCurrent) },
        { sentryAlreadyReported: isNativeReportedBillingError(error) },
      );
      throw error;
    } finally {
      const durationMs = performance.now() - startedAt;
      if (isCurrent()) {
        this.#lastProductLookup = { outcome, durationMs, isCurrent };
      }
      // Without a product there is no Subscribe tap and therefore no attempt
      // ID to correlate, so emit the lookup observation on its own.
      if (outcome !== "found") {
        logPurchaseEvent("purchase_lookup", outcome, durationMs, telemetryLifetime(isCurrent));
      }
    }
  }

  async subscribe(): Promise<AppStorePurchaseResult> {
    const purchaseAttemptId = randomUUID();
    const isCurrent = captureTelemetrySessionGuard();
    const attemptContext = () => ({ purchaseAttemptId, ...telemetryLifetime(isCurrent) });
    const attemptStartedAt = performance.now();
    const preflightLookup = this.#lastProductLookup;
    this.#lastProductLookup = undefined;
    if (preflightLookup?.isCurrent()) {
      logPurchaseEvent(
        "purchase_lookup",
        preflightLookup.outcome,
        preflightLookup.durationMs,
        attemptContext(),
      );
    }
    let outcome: PurchaseAttemptOutcome = "failed";
    let stage: PurchaseEvent = "purchase_context";
    let stageStartedAt = performance.now();
    try {
      const context = await this.#trpcClient.billing.appStorePurchaseContext.query({
        purchaseAttemptId,
      });
      logPurchaseEvent(
        "purchase_context",
        "ok",
        performance.now() - stageStartedAt,
        attemptContext(),
      );

      stage = "purchase_native";
      stageStartedAt = performance.now();
      const result = await this.#native.purchase(
        context.productId,
        context.appAccountToken,
        purchaseAttemptId,
      );
      outcome = result.outcome;
      logPurchaseEvent(
        "purchase_native",
        result.outcome,
        performance.now() - stageStartedAt,
        attemptContext(),
      );

      if (result.outcome === "verified") {
        stage = "purchase_verify";
        stageStartedAt = performance.now();
        await this.#verify(result, purchaseAttemptId);
        logPurchaseEvent(
          "purchase_verify",
          "ok",
          performance.now() - stageStartedAt,
          attemptContext(),
        );

        stage = "purchase_finish";
        stageStartedAt = performance.now();
        await this.#finish(result);
        logPurchaseEvent(stage, "ok", performance.now() - stageStartedAt, attemptContext());
      }
      return result;
    } catch (error: unknown) {
      logPurchaseEvent(
        stage,
        stage === "purchase_context" ? "error" : "failed",
        performance.now() - stageStartedAt,
        attemptContext(),
      );
      if (stage === "purchase_verify") {
        outcome = "verification_failed";
      } else if (stage === "purchase_finish") {
        outcome = "post_verification_failed";
      }
      captureException(
        error,
        { source: "app-store-billing-subscribe", ...attemptContext() },
        { sentryAlreadyReported: isNativeReportedBillingError(error) },
      );
      throw error;
    } finally {
      logPurchaseEvent(
        "purchase_attempt",
        outcome,
        performance.now() - attemptStartedAt,
        attemptContext(),
      );
    }
  }

  async restore(): Promise<number> {
    try {
      const context = await this.#trpcClient.billing.appStorePurchaseContext.query();
      const transactions = await this.#native.restoreCurrentEntitlements(context.productId);
      for (const transaction of transactions) {
        await this.#verifyAndFinish(transaction);
      }
      return transactions.length;
    } catch (error: unknown) {
      captureException(
        error,
        { source: "app-store-billing-restore" },
        { sentryAlreadyReported: isNativeReportedBillingError(error) },
      );
      throw error;
    }
  }

  startTransactionUpdates(): void {
    if (this.#transactionUpdatesSubscription) return;
    try {
      this.#transactionUpdatesSubscription = this.#native.startTransactionUpdates((transaction) => {
        void this.#verifyAndFinish(transaction).catch((error: unknown) => {
          captureException(
            error,
            { source: "app-store-billing-transaction-update" },
            { sentryAlreadyReported: isNativeReportedBillingError(error) },
          );
        });
      }, APP_STORE_PREMIUM_MONTHLY_PRODUCT_ID);
    } catch (error: unknown) {
      captureException(error, { source: "app-store-billing-transaction-updates-start" });
    }
  }

  stopTransactionUpdates(): void {
    const subscription = this.#transactionUpdatesSubscription;
    if (!subscription) return;
    this.#transactionUpdatesSubscription = null;
    try {
      this.#native.stopTransactionUpdates(subscription);
    } catch (error: unknown) {
      captureException(error, { source: "app-store-billing-transaction-updates-stop" });
    }
  }

  async showManageSubscriptions(): Promise<void> {
    try {
      await this.#native.showManageSubscriptions();
    } catch (error: unknown) {
      captureException(
        error,
        { source: "app-store-billing-manage-subscriptions" },
        { sentryAlreadyReported: isNativeReportedBillingError(error) },
      );
      throw error;
    }
  }

  async #verify(transaction: AppStoreTransaction, purchaseAttemptId?: string): Promise<void> {
    await this.#trpcClient.billing.verifyAppStoreTransaction.mutate({
      signedTransaction: transaction.signedTransaction,
      ...(purchaseAttemptId ? { purchaseAttemptId } : {}),
    });
  }

  async #finish(transaction: AppStoreTransaction): Promise<void> {
    await this.#native.finishTransaction(transaction.transactionID);
    await this.#queryClient.invalidateQueries({ queryKey: billingStatusQueryKey });
  }

  async #verifyAndFinish(transaction: AppStoreTransaction): Promise<void> {
    await this.#verify(transaction);
    await this.#finish(transaction);
  }
}

export function useAppStoreBillingTransactionUpdates(
  service: AppStoreBillingService,
  isAuthenticated: boolean,
): void {
  useEffect(() => {
    if (!isAuthenticated) return;
    service.startTransactionUpdates();
    return () => service.stopTransactionUpdates();
  }, [isAuthenticated, service]);
}
