import {
  createRateLimitAwareFetch,
  type RateLimitAwareFetchOptions,
} from "@dofek/provider-http/rate-limit";
import { providerAdaptiveRateLimitStore } from "./provider-adaptive-rate-limit.ts";
import { recordProviderHttpTimeout, reportProviderHttpDiagnostic } from "./provider-diagnostics.ts";
import { preserveUpstreamHttpFailure, recordUpstreamHttpFailure } from "./upstream-http-metrics.ts";

export function createProviderRateLimitFetch(
  providerId: string,
  fetchFn: typeof globalThis.fetch = globalThis.fetch,
  options?: Omit<
    RateLimitAwareFetchOptions,
    "providerId" | "adaptiveStore" | "onRequestTimeout"
  > & {
    /** The caller retries HTTP failures and records confirmed failures at its terminal boundary. */
    deferUpstreamHttpFailure?: boolean;
  },
): typeof globalThis.fetch {
  return createRateLimitAwareFetch(fetchFn, {
    providerId,
    adaptiveStore: providerAdaptiveRateLimitStore,
    ...options,
    onRequestTimeout: (error) => recordProviderHttpTimeout(error.providerId),
    onServiceUnavailable: async (error, response, bodyReadFailed) => {
      if (bodyReadFailed) {
        // A broken body terminates the typed 5xx retry path and remains reportable.
        if (options?.deferUpstreamHttpFailure) {
          recordUpstreamHttpFailure(response, providerId, "request", response.status);
        }
      } else {
        preserveUpstreamHttpFailure(response, error);
      }
      await options?.onServiceUnavailable?.(error, response, bodyReadFailed);
    },
    onResponse: async (response, input, init, requestStartedAtMs) => {
      if (!options?.deferUpstreamHttpFailure) {
        recordUpstreamHttpFailure(response, providerId, "request", response.status);
      }
      await reportProviderHttpDiagnostic(
        providerId,
        response,
        input,
        init,
        options?.userId,
        requestStartedAtMs,
      );
      await options?.onResponse?.(response, input, init, requestStartedAtMs);
    },
  });
}
