import { TheCragAccessError, TheCragLogbookClient } from "@dofek/climbing-catalogue/thecrag";
import { ProviderRateLimitError } from "@dofek/provider-http/rate-limit";
import { theCragLogbookAccessErrorMessage } from "@dofek/providers/sync-log-presentation";
import { captureException } from "../../lib/error-reporting.ts";
import { findProviderTransportError } from "../../lib/provider-transport-error.ts";
import { ProviderAccessDeniedError, ProviderTokenRejectedError } from "../auth-errors.ts";

function providerError(error: unknown) {
  if (!(error instanceof TheCragAccessError)) return error;
  if (error.status === 400 || error.status === 403)
    return new ProviderAccessDeniedError(theCragLogbookAccessErrorMessage(error.status));
  return new ProviderTokenRejectedError("theCrag", error.message);
}

export class TheCragClient {
  readonly #client: TheCragLogbookClient;
  constructor(fetchFn: typeof fetch, key: string) {
    try {
      this.#client = new TheCragLogbookClient(fetchFn, key, {
        onDiagnostic: (error, phase) =>
          captureException(error, { tags: { provider: "thecrag", phase } }),
        transportError: (error) =>
          error instanceof ProviderRateLimitError ? error : findProviderTransportError(error),
      });
    } catch (error) {
      throw providerError(error);
    }
  }

  async fetchPage(page: number, options: { since?: number; signal?: AbortSignal } = {}) {
    try {
      return await this.#client.fetchPrivatePage(page, options);
    } catch (error) {
      throw providerError(error);
    }
  }
}
