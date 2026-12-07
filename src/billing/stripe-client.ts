import { isHttpServerErrorStatus } from "@dofek/telemetry/handled-failure";
import Stripe from "stripe";
import { recordUpstreamHttpFailure } from "../lib/upstream-http-metrics.ts";

export function createStripeClient(secretKey: string): Stripe {
  const httpClient = Stripe.createFetchHttpClient();
  const makeRequest = httpClient.makeRequest.bind(httpClient);
  httpClient.makeRequest = async (...args) => {
    const response = await makeRequest(...args);
    const status = response.getStatusCode();
    if (!isHttpServerErrorStatus(status)) return response;

    // Stripe calls toJSON after deciding whether to retry. The SDK retains
    // the parsed error or the parsing exception when it wraps the failure.
    const toJSON = response.toJSON.bind(response);
    response.toJSON = async () => {
      try {
        const result: unknown = await toJSON();
        const rawError =
          typeof result === "object" &&
          result !== null &&
          "error" in result &&
          typeof result.error === "object" &&
          result.error !== null
            ? result.error
            : response;
        recordUpstreamHttpFailure(rawError, "stripe", "request", status);
        return result;
      } catch (error: unknown) {
        recordUpstreamHttpFailure(
          error instanceof Error ? error : response,
          "stripe",
          "request",
          status,
        );
        throw error;
      }
    };
    return response;
  };
  return new Stripe(secretKey, { httpClient });
}
