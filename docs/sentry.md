# Sentry Issue Triage Runbook

Use this guide to inspect Sentry issues from the terminal.

## Auth model

- `SENTRY_DSN`, `VITE_SENTRY_DSN`, and `EXPO_PUBLIC_SENTRY_DSN` are ingest DSNs only.
- Issue and event reads require a Sentry auth token with read scopes.
- Release creation, source-map upload, and deploy records use the CI token
  shared by the build and deployment workflows.

The current CI token is intentionally scoped for CI release automation rather
than issue reads. If issue triage fails with `403`, create a separate read-only
Sentry token and store it in Infisical as `SENTRY_READ_AUTH_TOKEN`. Sentry
documents `org:ci` as the scope intended for release automation:
[Sentry API permissions](https://docs.sentry.io/api/permissions/).

## Setup

```bash
export SENTRY_ORG="east-bay-software"
export SENTRY_PROJECT="dofek-server"
export SENTRY_AUTH_TOKEN="${SENTRY_READ_AUTH_TOKEN}"
```

Use `dofek-server` for API and worker issues, `dofek-web` for browser issues,
and `dofek-mobile` for mobile issues.

## Releases

Production web images carry the full source commit SHA in `SENTRY_RELEASE`.
The browser, API server, and background worker therefore report the same
release identifier. The Vite build creates the release and uploads browser
source maps; after the complete Swarm rollout converges, the deploy workflow
records a `production` deploy for both the `dofek-web` and `dofek-server`
projects. Sentry uses matching release identifiers to associate events and
source artifacts, while deploys identify when a release reached an
environment:
[release creation](https://docs.sentry.io/api/releases/create-a-new-release-for-an-organization/),
[deploy creation](https://docs.sentry.io/api/releases/create-a-deploy/).

## List unresolved issues

```bash
sentry-cli issues list \
  --org "${SENTRY_ORG}" \
  --project "${SENTRY_PROJECT}" \
  --status unresolved
```

## Inspect a specific issue

```bash
sentry-cli issues list \
  --org "${SENTRY_ORG}" \
  --project "${SENTRY_PROJECT}" \
  --id "${ISSUE_ID}"
```

For full event payloads and stack traces, use the Sentry API with the same
read token:

```bash
curl -sS \
  -H "Authorization: Bearer ${SENTRY_AUTH_TOKEN}" \
  "https://sentry.io/api/0/issues/${ISSUE_ID}/events/latest/" | jq .
```

## Using repo secrets

If the read token is stored in Infisical:

```bash
pnpm tsx scripts/with-env.ts -- sh -c '
  export SENTRY_AUTH_TOKEN="${SENTRY_READ_AUTH_TOKEN}"
  sentry-cli issues list \
    --org east-bay-software \
    --project dofek-web \
    --status unresolved
'
```

## Handled operational failures

Web and mobile count `handled_failure` events in the existing PostHog pipeline
instead of creating exception issues for handled offline requests, cancellations,
and confirmed invalid credentials. Break down event counts by `kind` in
[PostHog Trends](https://posthog.com/docs/product-analytics/insights/trends).
These are counts of reporting observations, not unique requests or guaranteed
data loss. Repeated reports of the same operation can produce multiple events.
No user ID, request URL, or error text is supplied as a custom count property.
The existing SDK identity/consent behavior still applies.

Mobile also records informational logs and breadcrumbs.

Web and mobile count raw HTTP `500`–`599` responses as `http_5xx` when the
client has the response status. A gateway error page or malformed body on one
of those responses follows the HTTP failure policy, so it produces no parsing
issue. Structured tRPC errors keep their application details and follow normal
exception reporting. Parsing and schema failures on successful responses also
remain reportable. For the production request error rate, use the Traefik
request counter by response status. [Traefik request counts](axiom-observability-runbook.md#traefik-request-counts)
· [tRPC error format](https://trpc.io/docs/server/error-formatting).

Known mobile fetch errors count across reporting sources. Expo connection loss
counts as `connection_lost`, request timeouts as `network_timeout`, and failure
to connect or find the host as `network_failure`. The same rules cover Expo's
`UnexpectedException:` prefix. The React Native fetch polyfill's network error
and timeout TypeErrors count as `network_failure` and `network_timeout`.
Offline requests and cancellations keep their existing kinds. Callers still
receive the failure. Structured tRPC server errors, unknown underlying causes,
and ambiguous browser errors such as `TypeError: Failed to fetch` remain
reportable. Verify query recovery with a subsequent successful request. For auth
restore, verify session preservation and subsequent successful authentication.
[Timeout issue](https://east-bay-software.sentry.io/issues/DOFEK-MOBILE-39)
· [Apple URL errors](https://developer.apple.com/documentation/foundation/1448136-nserror-codes)
· [Fetch polyfill](https://github.com/github/fetch/blob/v3.6.20/fetch.js#L559-L574).

Automatic WHOOP Bluetooth connection attempts at startup and on foreground
count Dofek's `TIMEOUT` deadline as `bluetooth_timeout` and the native
`WHOOP_BLE_CONNECTION_TIMEOUT` rejection as `bluetooth_link_timeout`. The
native rejection identifies [Core Bluetooth's connection timeout](https://developer.apple.com/documentation/corebluetooth/cberror-swift.struct/code/connectiontimeout)
and [Core Bluetooth's encryption timeout](https://developer.apple.com/documentation/corebluetooth/cberror-swift.struct/code/encryptiontimedout).
The native handler maps both codes in the existing classification in
[WhoopBleConnectionManager+CoreBluetooth.swift](../packages/mobile/modules/whoop-ble/ios/WhoopBleConnectionManager+CoreBluetooth.swift).
Sources `whoop-ble-init-sync` and `whoop-ble-foreground-sync` emit an
informational log for each classified timeout and a PostHog `handled_failure`
event for current sessions. A typed `DISCONNECTED` error is handled as
`bluetooth_disconnected` on WHOOP init, foreground, and manual connect through
`whoop-ble-manual-connect`. Interrupted manual actions keep visible status.
Other Bluetooth failures, unrelated sources, and
unexpected underlying causes still reach exception reporting. The PostHog
total counts rejected JavaScript connection calls. The public Swift client
reports the OS timeout as `WhoopBleError.disconnected` with the native message.

To count native link timeouts, including automatic reconnects with no pending
JavaScript call, filter `native_connection_event` by `nativeEvent=disconnected`,
`errorDomain=CBErrorDomain`, and count `errorCode=6` and `errorCode=15` separately in Axiom. Deduplicate by `eventId`
and use `nativeOccurredAt` and `connectionState` for timing and phase. Check
for a fresh `lastParsedImuAt` after the interruption to verify capture recovery.
[WHOOP native connection journal](whoop-ble-protocol.md#diagnosing-capture-upload-and-visibility)

The background sync policy also counts known failures reported in sync-specific
formats as `background_transport`. It includes WHOOP IMU/realtime uploads and
Apple Health sync-status uploads (`apple-health-sync-log`). The
[classifier](../packages/mobile/lib/health-kit-errors.ts)
keeps parsing, schema and storage failures reportable. This does not promise subsequent delivery.
Inspect retained buffers and sync progress when investigating sustained failure.
Query the existing log destination using its [map-field contract](axiom-observability-runbook.md):

```apl
['dofek-logs']
| where _time > ago(24h)
| where body == '[handled-failure] Handled operational failure'
| summarize reports = count() by kind = tostring(['attributes.custom']['kind'])
```

Provider lifecycle diagnostics emit the OpenTelemetry counter
`provider.auth.events` with only `provider` and `event` labels, including
`sign_in_started`, `sign_in_succeeded`, `sign_in_failed`, and refresh outcomes.
Successful transactional events count only after commit. Failed lifecycle
diagnostics retain their structured logs without manufacturing a second
exception; the caller still reports unexpected failures. OpenTelemetry describes
[counter aggregation](https://opentelemetry.io/docs/specs/otel/metrics/api/#counter).

The [provider HTTP wrapper](../src/lib/provider-rate-limit-fetch.ts) increments
`provider.http.timeouts` once per request classified as a typed provider timeout,
including recognized connection resets. Its only application label is `provider`.
[Shared exception reporting](../src/lib/error-reporting.ts) skips timeout-only
errors, including wrapped errors, catalogue aggregates, and failures after the
last queue attempt. Mixed aggregates still reach exception tracking. Queue and
catalogue failures remain visible through their existing status and logs.

After deploying a change to this policy, start with an observed provider timeout
in `dofek-logs`. In Axiom Builder, select `dofek-host-metrics:provider.http.timeouts`
and filter by `provider` in a window covering the request and metric export.
Confirm the counter advances and check Sentry for timeout-only events from the
same release and window. See [Axiom's metrics guide](https://axiom.co/docs/query-data/metrics).

The Kilter Board adapter classifies the exact PowerSync download error
`Connection aborted` as a provider stream abort.
The worker records the failed sync in logs, status, and `sync.errors.total`
with `provider=kilter` and `data_type=sync`. The per-error report and the
scheduled two-failure warning skip this known outcome. Unexpected errors in
the same sync can still trigger alerts. [Kilter Board adapter](../src/lib/kilter-board-directory.ts).

Classification requires a known transport shape or an explicit credential
marker from Dofek's own password-check rejection. Determining whether a generic
401/403, BAD_REQUEST, or vendor credential error means invalid credentials
requires provider-specific evidence. Kaya and Zepp credential error classes can
also represent unexpected response failures. Unexplained authorization failures,
malformed responses, storage failures, and unhandled exceptions remain
reportable. Browser console
messages do not independently create PostHog exception issues; explicit reports
and genuine unhandled errors/rejections still do. See PostHog's
[exception capture options](https://posthog.com/docs/error-tracking/installation/web).

For wrapped errors, the underlying cause establishes the outcome. A cancellation
message copied onto an outer wrapper does not make an underlying storage or
authorization failure expected. Parse/schema evidence anywhere in the chain
remains reportable; a generic wrapper around a genuine abort remains a handled
cancellation. See the [shared classifier](../packages/telemetry/src/handled-failure.ts).

## Provider sync failures

The [provider reporting predicate](../src/lib/provider-error-reporting.ts)
classifies per-attempt failures, targeted webhook fallback, and failed provider
queue attempts. Recognized access denials, credential failures, HTTP 5xx
responses, timeouts, and rate limits remain visible in sync status, logs,
and metrics such as `sync.errors.total`. Unexpected parsing, schema, and database
failures still reach Sentry. A generic HTTP 401/403 requires provider-specific
evidence before Dofek can classify it as an expected account outcome.
The [HTTP diagnostics wrapper](../src/lib/provider-diagnostics.ts) records raw
`401` and `403` responses in structured logs and in
`provider.http.authorization_rejections`, labeled by provider and HTTP status.
The provider's final outcome determines whether to capture an exception.
[Sentry capture API](https://docs.sentry.io/platforms/javascript/guides/node/usage/#capturing-errors).

At exactly two consecutive scheduled overall-sync failures, the
[sync-log policy](../src/db/sync-log.ts) raises a Sentry warning when the
current attempt has an unexpected or unclassified cause, or lacks cause data.
The shared sync API continues to show failed status and retry or reconnect
guidance in web and mobile history. The
[user notification policy](../src/db/provider-issue-notification.ts)
deduplicates authorization notifications until recovery.

Withings measurement status `2555` is a documented access denial. The
Withings adapter classifies it as `access_denied` and suggests trying again
later. A failed attempt appears in `sync.errors.total` with
`provider=withings` and `failure_kind=access_denied`.
[Withings API reference](https://developer.withings.com/api-reference/)
· [Withings adapter](../src/providers/withings.ts).

When Kaya rejects the refresh credential, the sync records
`refresh_token_revoked` and uses the existing reconnect notification policy.
A Withings measurement `401` or a Kaya data-request `401` after a successful
token refresh stays visible as a failed sync with retry guidance. Rejection
by a refresh endpoint is handled separately.
[Kaya adapter](../src/providers/kaya-sync.ts)
· [Withings adapter](../src/providers/withings.ts).

## Access failures

- `403`: the token does not have read permissions for issues/events.
- `401`: the token is missing, malformed, or expired.
- `404`: the organization, project, or issue id is wrong, or the token cannot
  access it.
