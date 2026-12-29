# @dofek/provider-http

Fetch-compatible HTTP helpers for provider integrations that need typed
rate-limit, service-unavailable, and request-timeout errors; `Retry-After`
parsing; and optional adaptive request admission.

## Install

```sh
npm install @dofek/provider-http
```

Requires Node.js 22.14 or newer and its built-in
[`fetch`](https://nodejs.org/api/globals.html#fetch) implementation.

## Usage

```ts
import {
  createRateLimitAwareFetch,
  ProviderRateLimitError,
  ProviderRequestTimeoutError,
} from "@dofek/provider-http";

const providerFetch = createRateLimitAwareFetch(fetch, {
  providerId: "example",
});

try {
  const response = await providerFetch("https://api.example.com/data");
  if (!response.ok) {
    throw new Error(`Provider returned HTTP ${response.status}`);
  }
  console.log(await response.json());
} catch (error) {
  if (error instanceof ProviderRateLimitError) {
    console.log(`Retry after ${error.retryAfterSeconds ?? "an unknown number of"} seconds`);
  } else if (error instanceof ProviderRequestTimeoutError) {
    console.log(`Request exceeded ${error.timeoutMs}ms`);
  } else {
    throw error;
  }
}
```

## Public API

| Import | Main exports |
| --- | --- |
| `@dofek/provider-http` | `createRateLimitAwareFetch`, `fetchWithRateLimitHandling`, `parseRetryAfterHeader`, `isServiceUnavailableStatus`, `observedServiceUnavailableStatus`, `PROVIDER_HTTP_REQUEST_TIMEOUT_MS`, `ProviderRateLimitError`, `ProviderRequestTimeoutError`, `ProviderServiceUnavailableError`, and their option/store types |
| `@dofek/provider-http/rate-limit` | Alias of the root rate-limit API |
| `@dofek/provider-http/adaptive-rate-limit` | Adaptive budget state, serialization, admission-delay calculations, Strava quota parsing, defaults, constants, and `AdaptiveRateLimitStore` |

`AdaptiveRateLimitStore` is an interface: applications provide persistence and
coordination appropriate to their runtime.

## Error and request behavior

- HTTP `429` throws `ProviderRateLimitError`.
- Every HTTP `500`–`599` response throws `ProviderServiceUnavailableError`,
  including nonstandard upstream codes such as Cloudflare's `525`. The server
  error class is defined by [HTTP Semantics](https://www.rfc-editor.org/rfc/rfc9110.html#section-15.6).
- Every request made through `createRateLimitAwareFetch` has a shared two-minute
  deadline. The wrapper composes its timeout signal with a caller-provided
  signal and throws
  `ProviderRequestTimeoutError` with code `ETIMEDOUT` when that deadline
  wins or Fetch reports a recognized connection failure. Caller cancellation
  retains the caller's error.
- HTTP errors expose the provider, status, response body, scope, optional user,
  and parsed `retryAfterSeconds`. Timeout errors expose the provider, scope,
  optional user, `timeoutMs`, and original cause.
- Default HTTP error messages contain the provider, status and retry guidance;
  upstream bodies remain in `responseBody` for diagnostics rather than appearing
  in display messages. See the [error factories](src/rate-limit.ts).
- Other HTTP error responses are returned unchanged, so callers must check
  `response.ok`.
- These helpers do not retry automatically. The caller decides whether and when
  to retry; an adaptive store can delay admission before a request.
- `prepareRequest(input, init)` is an optional asynchronous callback awaited
  after adaptive admission and before the request deadline starts. Applications
  can use it to prepare current headers at dispatch; returning `undefined`
  retains the existing request options. Deriving preparation from an already
  wrapped fetch preserves its original admission, response observer and error
  policy, with one deadline per request. The original wrapper remains unchanged,
  and its preparation runs before the new callback. See the
  [implementation](./src/rate-limit.ts).
- `onResponse(response, input, init, requestStartedAtMs)` is an optional observer
  awaited before HTTP status classification. The timestamp is recorded immediately
  before Fetch runs, after adaptive admission. Applications can attach their existing
  telemetry without another fetch wrapper. Observers can read a response clone,
  leaving the original body unread for classification and the caller. See the
  [implementation](./src/rate-limit.ts) and Fetch's
  [`bodyUsed` contract](https://fetch.spec.whatwg.org/#dom-body-bodyused).
- `onRequestTimeout(error)` is an optional synchronous observer called once
  when the wrapper classifies a request as a `ProviderRequestTimeoutError`.
  The caller still receives the typed error and controls retry behavior.
- `onServiceUnavailable(error, response, bodyReadFailed?)` is an optional observer
  that may return a promise. The wrapper awaits it until it settles or the
  request signal aborts. The third
  argument is `true` when reading the response body failed. In that case the
  wrapper rethrows the original body rejection.
  [Response handling](src/rate-limit.ts).
- `onAdaptiveSuccessError(error)` lets a caller report failed adaptive
  accounting while keeping the successful response available. Use it when the
  upstream response contains credentials that the caller must retain.
- `observedServiceUnavailableStatus(error)` returns the response status for
  an error produced by the HTTP handling helper. Manually constructed errors
  have no observed status. [Response status tracking](src/rate-limit.ts).

The deadline uses Node's
[`AbortSignal.timeout()` and `AbortSignal.any()`](https://nodejs.org/api/globals.html#class-abortsignal)
APIs.

No authentication or environment variables are required by this package.

## License and contributing

[MIT](./LICENSE). Source is in the
[Dofek repository](https://github.com/Asherlc/dofek/tree/main/packages/provider-http).
Please [open an issue](https://github.com/Asherlc/dofek/issues) for bugs or API
proposals, or [submit a pull request](https://github.com/Asherlc/dofek/pulls).
