# Remote MCP

Dofek exposes a remote Model Context Protocol endpoint at:

```text
https://dofek.fit/api/mcp
```

Production deployments must keep `PUBLIC_URL=https://dofek.fit`; OAuth resource and token audiences are exact canonical URLs, so an alternate production origin is invalid.

## Public-origin cutover precondition

Before retiring a previous production origin, an operator must migrate every active app-level provider webhook callback to `https://dofek.fit/api/webhooks/{provider}` and verify it with that provider. Callback registration is provider-owned external state: some providers expose an API while others require their provider portal, so Dofek intentionally does not attempt a generic automatic re-registration. Retire the previous origin only after each active callback has been verified at the canonical endpoint.

The endpoint uses Streamable HTTP and supports two authentication paths:

- OAuth 2.1 authorization code with PKCE for remote MCP clients (Claude, ChatGPT, and any other client that supports OAuth auto-discovery).
- Manually created MCP bearer tokens for clients or deployments configured with a static `Authorization` header.

Remote MCP authorization uses an [oidc-provider](https://github.com/panva/node-oidc-provider)-backed OAuth 2.1 authorization server with OAuth discovery, protected-resource metadata ([RFC 9728](https://www.rfc-editor.org/rfc/rfc9728)), exact redirect URI matching, short-lived opaque access tokens, rotating refresh tokens, and per-tool scopes as required by the [MCP authorization specification](https://modelcontextprotocol.io/specification/2026-07-28/basic/authorization). The authorization server emits RFC 8414 discovery (including the authorization-server `iss` and `client_id_metadata_document_supported` for [CIMD](https://modelcontextprotocol.io/specification/2026-07-28/basic/authorization/client-registration)), echoes the issuer into authorization responses ([RFC 9207](https://www.rfc-editor.org/rfc/rfc9207)), and honours [RFC 8707](https://www.rfc-editor.org/rfc/rfc8707) resource indicators. Access tokens use [oidc-provider’s opaque format](https://github.com/panva/node-oidc-provider/blob/v9.12.2/lib/models/formats/opaque.js) and its built-in token lookup. The canonical OAuth adapter owns expiry and revocation state; the MCP resource server checks the token’s audience, scopes, and active grant. Personal (manually created) bearer tokens use their separate token store.

Consent interaction paths use the fixed `/interaction/:uid` label in the general web completion log and HTTP-duration metric without an `mcp.oidc.timing` line. After release, compare aggregate durations and counts for that label by method and status.

For the fixed authorization (`/authorize`), resume (`/authorize/:uid`), and token (`/token`) callbacks, the server emits one privacy-safe `mcp.oidc.timing` line per targeted issuer callback that finishes after passing the rate limiter. Fields include `oidc_route`, `oidc_outcome`, `oidc_duration_ms` for the issuer callback, and `oidc_persistence_ms` for local adapter and account time inside that callback.

Authorize callbacks also include `oidc_navigation` (`navigation`, `automation`, or `unknown`) and `oidc_cimd_fetch_ms` when a CIMD metadata fetch is observed. Token callbacks include `oidc_grant_type`, `oidc_pre_consume_non_storage_ms`, and `oidc_after_grant_ms` only when a grant-consumed event and `grant.success` both occur. The event `authorization_code.consumed` maps to `authorization_code` in the [pinned v9.12.2 authorization code model](https://github.com/panva/node-oidc-provider/blob/v9.12.2/lib/models/authorization_code.js). The event `refresh_token.consumed` maps to `refresh_token` in the [pinned v9.12.2 refresh token model](https://github.com/panva/node-oidc-provider/blob/v9.12.2/lib/models/refresh_token.js). Event arguments are ignored.

The pre-consume interval is elapsed callback time through token consumption minus measured persistence. The after-grant interval measures from `grant.success` to response finish. Subtracting persistence, pre-consume time, and after-grant time from total duration estimates the middle interval's non-storage time only. CIMD fetch can overlap pre-consume time, and concurrent metadata lookups can be coalesced. Neither grant kind nor these server timings establish that anyone was waiting. Callback timing excludes waits between callbacks and excludes rate-limited responses, which never reach the issuer callback. Outcomes come only from pinned oidc-provider v9.12.2 events (`interaction.started`, `authorization.success`, and `grant.success` in the [event documentation](https://github.com/panva/node-oidc-provider/blob/v9.12.2/docs/events.md)). Other outcomes are `other`, and success is never inferred from a redirect.

Navigation is classified from [W3C Fetch Metadata](https://www.w3.org/TR/fetch-metadata/) headers (`Sec-Fetch-Mode`, `Sec-Fetch-Dest`, `Sec-Fetch-User`) with automation signals (bot/crawler/spider/Node/program user agents, prefetch indicators) excluded first. It does not establish human presence or influence security decisions. CIMD fetch timing measures the outbound GET with `redirect: "manual"` used for client metadata documents ([upstream CIMD fetch](https://github.com/panva/node-oidc-provider/blob/v9.12.2/lib/helpers/client_id_metadata_document.js)). It can occur during token processing as well as authorize. Other fetches (JWKS, sector identifiers) lack manual redirect, and other manual-redirect calls are POSTs. The timing covers the shared `fetch` call through response headers or rejection. Body consumption time is not included. A missing `oidc_cimd_fetch_ms` can mean the provider coalesced onto an in-flight fetch started by a concurrent request, not that a fetch was rejected. Rejections are measured. No URLs, query values, identifiers, raw headers, or payloads are logged. The general web completion log and HTTP-duration metric use the same fixed paths for these routes. Malformed paths under the `/authorize/` or `/token/` families get no timing line. The general web completion log and HTTP-duration metric use fixed `/authorize/:uid` and `/token` labels for them instead of the raw path or query.

To check the next slow occurrence, query Axiom in `dofek-logs` for `body == "mcp.oidc.timing"`. The log metadata is under `attributes.custom`. See the [Axiom observability runbook](axiom-observability-runbook.md#queries) and compare durations by route and outcome.

```apl
['dofek-logs']
| where _time > ago(1d)
| where body == 'mcp.oidc.timing'
| project _time,
    route = tostring(['attributes.custom']['oidc_route']),
    outcome = tostring(['attributes.custom']['oidc_outcome']),
    navigation = tostring(['attributes.custom']['oidc_navigation']),
    duration_ms = todouble(['attributes.custom']['oidc_duration_ms']),
    persistence_ms = todouble(['attributes.custom']['oidc_persistence_ms']),
    cimd_fetch_ms = todouble(['attributes.custom']['oidc_cimd_fetch_ms']),
    grant_type = tostring(['attributes.custom']['oidc_grant_type']),
    pre_consume_non_storage_ms = todouble(['attributes.custom']['oidc_pre_consume_non_storage_ms']),
    after_grant_ms = todouble(['attributes.custom']['oidc_after_grant_ms'])
| sort by _time desc
| limit 50
```

A large remainder (`duration_ms` minus `persistence_ms`) is issuer, metadata, or other work inside the callback. A large persistence share points at local storage calls. For successful token callbacks, compare pre-consume time, persistence, the estimated middle non-storage time, and success-to-finish time by grant type. These fields are absent unless both grant consumption and success were observed.

On authorize, a large `cimd_fetch_ms` isolates time spent fetching the client's metadata document from the remote client host. When it is absent, no CIMD fetch was initiated in that callback: the client may be cached or pre-registered, or the provider coalesced onto an in-flight fetch started by a concurrent request. Rejected fetches still record timing, so absence does not indicate rejection.

Filter by `navigation == 'navigation'` to focus on browser-initiated authorize requests versus `automation` (programmatic clients) or `unknown` (missing/incomplete fetch metadata).

## Connect With OAuth

Dofek supports [OAuth Client ID Metadata Documents (CIMD)](https://modelcontextprotocol.io/specification/2026-07-28/basic/authorization/client-registration). Configure the client with only:

```text
MCP URL: https://dofek.fit/api/mcp
```

In Claude, select **Use Anthropic’s hosted client metadata**. Claude then uses its HTTPS metadata URL as the OAuth client ID rather than registering a client. CIMD resolution and client metadata validation are handled by oidc-provider; Dofek does not add a separate metadata-fetch cache or custom redirect/response-size policy. Client authorization still requires an exact match against a redirect URI registered in the client metadata. [oidc-provider CIMD implementation](https://github.com/panva/node-oidc-provider/blob/v9.12.2/lib/helpers/client_id_metadata_document.js)

### CIMD token authentication negotiation

CIMD client metadata is resolved by oidc-provider's `clientIdMetadataDocument` feature, which advertises `client_id_metadata_document_supported` in discovery metadata and fetches the URL-hosted document at the client ID. Clients must publish only public HTTPS metadata hosts and support public-client token exchange with PKCE. [MCP client registration](https://modelcontextprotocol.io/specification/2026-07-28/basic/authorization/client-registration)

ChatGPT’s CIMD transition publishes the plural method list as capabilities and retains the singular field as a legacy preference. Dofek enables oidc-provider's RP Metadata Choices feature and advertises only `none`, so ChatGPT and other clients with that public method use it with PKCE. [OpenAI client registration guidance](https://developers.openai.com/plugins/build/auth/#client-registration); [oidc-provider metadata negotiation](https://github.com/panva/node-oidc-provider/blob/v9.12.2/lib/helpers/client_schema.js)

The client redirects each user to Dofek to sign in and approve the requested scopes. Access tokens expire after one hour. Clients whose metadata supports the `refresh_token` grant receive a refresh token automatically, without requiring the OIDC `offline_access` scope, through the library's [refresh-token issuance policy](https://oidc-provider.dev/configuration/tokens/#issuerefreshtoken). Refresh tokens expire after 30 days and rotate on every use; reusing an older refresh token revokes its token family ([OAuth 2.0 Security BCP refresh token rotation](https://www.rfc-editor.org/rfc/rfc9700#name-refresh-tokens); [RFC 6819 §5.2.2.3](https://www.rfc-editor.org/rfc/rfc6819#section-5.2.2.3)). The `/revoke` endpoint invalidates the complete access-and-refresh token pair ([RFC 7009](https://www.rfc-editor.org/rfc/rfc7009)).

Examples that use this path include [Claude remote connectors](https://support.claude.com/en/articles/11503834-building-custom-connectors-via-remote-mcp-servers) and [ChatGPT apps / connectors](https://developers.openai.com/apps-sdk/build/auth).

### Client-specific setup

Open Dofek **Settings → Advanced → MCP** on the web, or **Settings → Advanced**
in the mobile app. Both surfaces show the remote URL and provide these setup
actions:

- **Claude:** **Connect Claude** opens Anthropic's custom-connector form with
  the Dofek name and URL prefilled. Review the connection and authorize Dofek
  when prompted. Anthropic documents custom remote connectors and their OAuth
  flow in the [Claude connector guide](https://claude.com/docs/connectors/building/directory-vs-custom).
- **ChatGPT:** **Copy for ChatGPT** copies the endpoint. For a developer-mode
  connection, add the public MCP URL in ChatGPT's Apps/Plugins interface and
  complete OAuth when prompted. Review the discovered tools, then test the
  connection in a new conversation. Availability depends on account and
  workspace policy. See [OpenAI's connection guide](https://developers.openai.com/plugins/deploy/connect-chatgpt)
  and [developer-mode app configuration](https://help.openai.com/en/articles/12584461-developer-mode-and-mcp-apps-in-chatgpt).
- **Cursor:** **Add to Cursor** opens Cursor's documented MCP install deeplink
  containing `{ "url": "https://dofek.fit/api/mcp" }`; Cursor shows the
  configuration for review before installation and OAuth
  ([Cursor MCP install links](https://cursor.com/docs/mcp/install-links)).
- **VS Code:** **Add to VS Code** opens VS Code's documented
  `vscode:mcp/install` handler with a Streamable HTTP server definition. VS Code
  supports remote MCP OAuth and MCP Apps
  ([VS Code MCP developer guide](https://code.visualstudio.com/api/extension-guides/ai/mcp)).

The **Other MCP clients** section provides copyable setup for clients without a
website install link:

```bash
claude mcp add --transport http --scope user dofek https://dofek.fit/api/mcp
```

Claude Code recommends remote HTTP for cloud services and starts OAuth from its
`/mcp` interface when the server requires authentication
([Claude Code MCP documentation](https://code.claude.com/docs/en/mcp)).

```bash
codex mcp add dofek --url https://dofek.fit/api/mcp
codex mcp login dofek
```

Codex supports Streamable HTTP servers and OAuth through its shared MCP
configuration ([OpenAI MCP documentation](https://learn.chatgpt.com/docs/extend/mcp.md)).

```bash
gemini mcp add dofek https://dofek.fit/api/mcp --transport http --scope user
```

Gemini CLI documents the HTTP transport and user-scoped MCP configuration in
its [CLI reference](https://geminicli.com/docs/cli/cli-reference/).

For Windsurf, paste this into its MCP raw configuration and refresh the MCP
list:

```json
{
  "mcpServers": {
    "dofek": {
      "serverUrl": "https://dofek.fit/api/mcp"
    }
  }
}
```

Windsurf supports Streamable HTTP and OAuth, and documents `serverUrl` for
remote HTTP servers in its [Cascade MCP guide](https://docs.windsurf.com/windsurf/cascade/mcp).

### Redirect URI policy

Registrations may use any absolute `https://` callback URL. `http://` is allowed only for loopback hosts (`localhost`, `127.0.0.1`, `::1`) so local MCP clients can complete OAuth during development ([OAuth 2.1](https://datatracker.ietf.org/doc/html/draft-ietf-oauth-v2-1-13#section-9.7); [RFC 8252 §7.3](https://datatracker.ietf.org/doc/html/rfc8252#section-7.3)). Fragments, embedded credentials, and non-HTTPS remote URLs are rejected. Authorization and token exchange still require exact redirect URI matching against the registered value ([OAuth 2.0 Security BCP §4.1.3](https://www.rfc-editor.org/rfc/rfc9700#section-4.1.3)).

OAuth discovery and protocol endpoints ([MCP authorization specification](https://modelcontextprotocol.io/specification/2026-07-28/basic/authorization); [RFC 9728](https://www.rfc-editor.org/rfc/rfc9728); [RFC 8414](https://www.rfc-editor.org/rfc/rfc8414); [RFC 7009](https://www.rfc-editor.org/rfc/rfc7009)):

```text
/.well-known/oauth-protected-resource/api/mcp
/.well-known/oauth-authorization-server
/authorize
/token
/revoke
```

## Create A Token

Tokens are only needed when a client is configured to use manual bearer-token authentication. OAuth-based clients authenticate automatically.

Open Dofek web Settings, select **Advanced**, and use the **MCP** section to create, copy, list, and revoke tokens.

The UI calls the authenticated tRPC `mcp.createToken` procedure from the logged-in Dofek client session.

Input:

```json
{
  "name": "Codex",
  "scopes": ["health:read", "activity:read", "nutrition:read", "nutrition:write", "providers:read", "sync:write"],
  "expiresAt": null
}
```

The response includes `token` once. Store it in the MCP client. Dofek stores only a hash.

List existing token metadata with `mcp.listPersonalTokens`. Revoke a token with `mcp.revokeToken`.

New personal tokens select all supported tool scopes by default, including
`nutrition:write`; users can deselect permissions before
creating the token. Existing tokens and OAuth grants keep their stored scopes.
Personal tokens can also explicitly opt in to `activity:write` to upload FIT
files through [the binary activity upload endpoint](../packages/server/README.md#upload-a-fit-activity-with-a-personal-bearer-token).
Select only **Upload FIT activities** for a dedicated upload token. This
permission is unchecked by default and grants access to the FIT upload endpoint.
Create a new personal token to grant this permission. MCP OAuth grants continue
to use the existing tool scopes.
Every MCP tool declares its OAuth requirements in `_meta.securitySchemes`,
preserving UI metadata, so clients can request the permissions for their selected
tools through normal consent. A missing scope produces a tool-level
`_meta["mcp/www_authenticate"]` challenge with the required scopes and protected
resource metadata URL, following [OpenAI's tool authentication guidance](https://developers.openai.com/plugins/build/auth/#triggering-authentication-ui)
and [tool metadata reference](https://developers.openai.com/plugins/reference/#meta-fields-on-tool-descriptor).
Reauthorization is required before an existing read-only grant can write;
refreshing a token does not expand its permissions.

## Scopes

| Scope | Allows |
|-------|--------|
| `health:read` | Read daily health summaries. |
| `activity:read` | Search activity summaries. |
| `nutrition:read` | Read daily nutrition summaries and effective food records. |
| `nutrition:write` | Create, update, delete, and restore food records; also requires `nutrition:read`. |
| `providers:read` | List configured providers and connection status. |
| `sync:write` | Enqueue provider sync jobs. |

## Tools

The canonical tool names, schemas, and scope checks are defined in the [MCP tool implementation](../packages/server/src/mcp/tools.ts).

| Tool | Scope | Purpose |
|------|-------|---------|
| `get_daily_health_summary` | `health:read` | Returns server-computed metrics for one date. |
| `get_health_trends` | `health:read` | Returns a structured daily or weekly metric envelope with explicit no-data diagnostics, per-series coverage, and baseline-relative recovery context. |
| `get_data_coverage` | `health:read` | Returns first/last observed dates, observed-day counts, and providers for every supported health metric. |
| `render_health_explorer` | `health:read` | Returns a server-computed analytics snapshot and renders the Dofek Analytics Explorer in MCP clients that support Apps UI resources. |
| `get_sleep_summary` | `health:read` | Returns reconciled sleep episodes, their UTC and local timing, stages, and source IDs. |
| `search_activities` | `activity:read` | Pages through canonical activities inside exact date boundaries. |
| `get_activity_details` | `activity:read` | Returns one activity with its strength, climbing, and finger-loading details. |
| `get_activity_streams` | `activity:read` | Returns a capped, downsampled activity sensor stream with caller-selected channels. |
| `get_activity_summary` | `activity:read` | Aggregates activity volume and effort by type, ISO week, modality, or purpose, including unclassified and power coverage. |
| `get_running_race_forecast` | `activity:read` | Estimates a 10K or half-marathon finish from a shorter imported race and returns the source evidence. |
| `get_cycling_performance` | `activity:read` | Returns exact-range per-ride normalized power, intensity factor, standard best efforts, rolling-90-day bests, FTP estimates, elevation, and coverage. |
| `get_cycling_training_metrics` | `activity:read` | Returns per-ride cycling metrics or compares recorded Lamberts tests when given a test protocol. |
| `get_training_load` | `activity:read`; also `nutrition:read` when requested | Returns daily load and rolling windows; analytical detail preserves modality channels and can include aligned nutrition. |
| `get_recovery_training_series` | Scope depends on selected fields and grain: `health:read`, `activity:read`, and/or `nutrition:read` | Aligns selected observations by local day or main sleep, with workout timing and coverage evidence. |
| `compare_performances` | `activity:read` | Compares only explicitly or strongly evidenced equivalent workouts, routes, climbs, strength exercises, or standardized tests with contextual deltas and provenance. |
| `find_repeated_efforts` | `activity:read` | Discovers repeated exact or strongly inferred identities, with opt-in weak name/duration candidates and canonical/source evidence. |
| `get_effort_trend` | `activity:read` | Returns chronological repetitions and descriptive deltas for a discovered effort or explicit equivalence, preserving quality and false-fitness caveats. |
| `get_climbing_sessions` | `activity:read` | Returns exact-range climbing/hiking sessions with full attached log graphs and scoped rock aggregates. |
| `get_climbing_catalogue_context` | `activity:read` | Reads disposable, attributed catalogue context for one owned active climbing log, without external fetching or changes to recorded facts. |
| `get_climbing_progression` | `activity:read` | Returns longitudinal climbing grade, attempt, send-rate, frequency, rolling-exposure, duplicate, and provenance analysis. |
| `get_finger_loading` | `activity:read` | Returns structured finger-loading protocols, effective load, and total time under tension inside exact date boundaries. |
| `get_finger_loading_progression` | `activity:read` | Returns longitudinal finger-load detail, explicit-threshold high-intensity days, consecutive exposure, and provenance as a separate load channel. |
| `get_strength_sessions` | `activity:read` | Returns high-level exact-range strength sessions and aggregates. |
| `get_strength_progression` | `activity:read` | Returns normalized set history, original provider values, anomaly exclusions, Epley e1RM/PR evidence, volume trends, and frequency. |
| `get_nutrition_summary` | `nutrition:read` | Returns a daily date spine of calorie, macronutrient, fiber, and meal totals with source resolution and logging-completeness status. |
| `search_food_entries` | `nutrition:read` | Searches effective food records by inclusive date range, optional text, and visibility. |
| `get_food_entry` | `nutrition:read` | Returns one effective food record with its version, modifiability, normalized nutrients, source provider, and provenance. |
| `create_food_entry` | `nutrition:read` + `nutrition:write` | Creates one itemized Dofek food record and returns that day's calorie/macro preview. |
| `update_food_entry` | `nutrition:read` + `nutrition:write` | Appends scalar and normalized nutrient decisions to a food record and returns that day's calorie/macro preview. |
| `delete_food_entry` | `nutrition:read` + `nutrition:write` | Appends a deletion tombstone; this is the only food tool advertised as destructive. Returns that day's calorie/macro preview. |
| `restore_food_entry` | `nutrition:read` + `nutrition:write` | Restores a deleted record while retaining its field and nutrient decisions. Returns that day's calorie/macro preview. |
| `get_food_entry_history` | `nutrition:read` | Returns the paginated command and decision history for a food record. |
| `get_body_metrics` | `health:read` | Returns reconciled body metrics, value kinds, source values, and 7/28-day rolling weight statistics. |
| `get_overview_insights` | `health:read` + `activity:read` + `nutrition:read` | Returns the Overview's 90-day association and correlation candidates in computation order with confidence, effect, p-value, and evidence. |
| `list_providers` | `providers:read` | Lists configured providers and status. |
| `start_provider_sync` | `sync:write` | Enqueues a provider sync job. |

### Running race forecast

Call `get_running_race_forecast` with inclusive `start_date` and `end_date` in
`YYYY-MM-DD` format and `target` set to `10k` or `half_marathon`. The tool uses
the recorded local date of each race and excludes dates after today in the
account time zone. It selects the longest eligible race shorter than the
target. At equal distances, it prefers the newest race date and then sorts by
provider and source activity ID. Eligible official distances are 5 km, 5 miles,
10 km, and 10 miles.

An estimated result contains the source provider, source activity ID, race
name, date and original date-time, distance in meters, and official elapsed
seconds. The estimate uses `finish_seconds × (target_meters / source_meters)^1.07`.
The result preserves full precision and clients can round to whole seconds for
display. If the date range contains no eligible finish, the result has
`status: "unavailable"`. [Vickers and Vertosick](https://doi.org/10.1186/s13102-016-0052-y)

### Food record lifecycle

The seven food-record tools use the exact schemas in
[`food-record-tools.ts`](../packages/server/src/mcp/food-record-tools.ts). Read
tools require `nutrition:read`. Every mutation requires both `nutrition:read`
and the `nutrition:write` scope approved by the user.

Create and update descriptions encourage sourced nutrition for the consumed
portion, clarification when brand/label/portion information is missing, and
explicit approval for estimates. Unknown nutrients must not be filled with
zero. Create requires known calories, protein, carbohydrate, and fat for the
entire consumed portion; the service rejects incomplete new entries. Updates
preserve explicit-null unknown nutrient decisions, but validate the resulting
effective nutrition, including unchanged values and source-clears. See the
[tool descriptors](../packages/server/src/mcp/food-record-tools.ts) and
[service validation](../packages/server/src/services/food-record-service.ts), plus
[OpenAI's tool metadata guidance](https://developers.openai.com/plugins/guides/optimize-metadata).
The [manual nutrition eval](mcp-nutrition-manual-eval.md) measures conversational
behavior separately from schema and mutation tests.

New create/update operations with zero effective calories require nonempty
`zero_calorie_evidence`: identify the label, manufacturer, reliable database
(with a URL when available), or user confirmation of a genuinely zero-calorie
item. The service appends this evidence to `food_description`, retaining existing
text unless the caller replaces or clears it. A description clear uses the
source description before appending the evidence. Supply evidence on every new
zero-calorie operation; an older description is not an implicit attestation.
Evidence cannot override contradictory macros
([mutation boundary](../packages/server/src/services/food-record-service.ts)).

Validation preserves source calories instead of requiring 4/4/9 equality. It
rejects calories below a deliberately conservative protein/fat floor:
`max(0, 1.8 × max(0, protein − 1) + 8 × max(0, fat − 1) − 10)` kcal, using
known gram amounts only. The chosen factors sit below the lowest protein/fat
factors in [USDA Handbook 74, table 13](https://www.ars.usda.gov/ARSUserFiles/80400525/Data/Classics/ah74.pdf).
The 1 g macro allowances and 10 kcal slack are an intentionally generous
application policy accommodating [nutrition-label rounding and specific energy factors](https://www.ecfr.gov/current/title-21/section-101.9#p-101.9(c)).
Carbohydrate is excluded because fiber and sugar alcohols have varying energy
factors under that regulation. This check detects clear contradictions; it does
not verify that the supplied nutrition or evidence is true.

Validation failures return `INVALID_ARGUMENT` with an actionable message and a
stable `details.reason`: `MISSING_REQUIRED_NUTRITION`,
`CALORIES_BELOW_MACRO_MINIMUM`, `ZERO_CALORIE_EVIDENCE_REQUIRED`, or
`INVALID_NUTRIENT_AMOUNT`. Rejected writes roll back the source/ledger operation
and do not invalidate nutrition caches. Historical raw facts, delete/restore,
and identical request replays retain their existing behavior
([service](../packages/server/src/services/food-record-service.ts),
[Postgres regressions](../packages/server/src/services/food-record-service.integration.test.ts)).

`search_food_entries` requires `start_date` and `end_date`. Its optional
case-insensitive text query matches the effective food name, description,
category, and meal. `visibility` accepts `visible`, `deleted`, or `all` and
defaults to `visible`; use `deleted` or `all` to find a tombstoned record before
restoring it. Results sort by immutable `record_id` descending and use a
`{ record_id }` cursor, default to 50 items, and accept limits from 1 through
100. The date range filters current effective dates; a provider replacement
that moves a date within the range cannot move an identity across the cursor.
The query is defined in the [food record repository](../packages/server/src/repositories/food-record-repository.ts).
`get_food_entry` returns `null` when the authenticated user does not own the
requested record.

Each returned food record distinguishes its stable `record_id` from its current
raw `source_entry_id`. Stable identity is scoped by the authenticated user, the
`nutrition.food` domain, and the provider namespace. A provider record with a
non-empty external ID uses `external:<external_id>` and is modifiable even when
the provider later replaces its raw row. A record without an external ID uses
`row:<food_entry.id>`: it remains readable but returns `modifiable: false` and
cannot be updated, deleted, or restored safely. The source-key encoding is an
internal identity rule; callers use the returned UUID `record_id`.

Reads return effective scalar values, canonical nutrient IDs mapped to numeric
amounts or explicit `null`, the source provider, and provenance for every
scalar, visibility, and nutrient value. Provenance identifies `source` or
`human` origin and the human `change_id` where applicable. Scalar provenance
keys use the same snake-case names as the wire fields, such as `food_name`
and `serving_weight_grams`; nutrient keys use `nutrients.<nutrient_id>`
([transport mapping](../packages/server/src/mcp/food-record-tools.ts)). Provider raw rows
remain unchanged when a human updates, deletes, or restores a record. Create is
the exception only in the ordinary sense that it writes a new Dofek itemized
source row and its normalized nutrient facts once, then records the initial
ledger operation.

`update_food_entry` separates decisions that override source data from
decisions that resume following it. Values in `set` override scalar fields;
fields in `clear` follow the source value again. `nutrient_set` accepts a
non-negative amount or explicit `null`; `nutrient_clear` resumes following the
raw nutrient. A field or nutrient cannot appear in both forms, and an update
must contain at least one decision; supplied zero-calorie evidence counts as a
description decision ([service schema](../packages/server/src/services/food-record-service.ts)).

`consumed_at` is an optional intake time for itemized Dofek food records. When
the user reports when they ate or drank an item, pass that time to
`create_food_entry` or in `update_food_entry` `set`. Supply an ISO 8601
timestamp with an explicit UTC offset, such as `2026-11-21T00:15:00+02:00`.
The server returns the validated string unchanged with its field provenance.
The diary `date` is independent of this instant. A date-only create has unknown
intake time. An update that omits the time preserves the current value. To
return it to unknown, list `consumed_at` in `clear`. Effective responses omit
unknown times, and history preserves each reported value and clear decision.
Setting or clearing the field on an imported or non-itemized food record
returns `PRECONDITION_FAILED`. Retrying an identical create replays it. Reusing
the request ID with a different time returns `CONFLICT`.

`delete_food_entry` hides the effective
record and removes its contribution from canonical nutrition without deleting
the raw provider row. `restore_food_entry` makes the same effective record
visible again. `get_food_entry_history` returns ledger operations and recorded
field/nutrient decisions, newest first, with opaque pagination cursors. Each
cursor contains only an immutable change ID, which the query resolves within
the authenticated account and requested record. PostgreSQL compares the exact
stored `(recorded_at, change_id)` pair, preserving its
[microsecond timestamp precision](https://www.postgresql.org/docs/current/datatype-datetime.html)
and [row comparison ordering](https://www.postgresql.org/docs/current/functions-comparisons.html#ROW-WISE-COMPARISON).
It does not snapshot historical provider facts.

Human nutrient clears and explicit-null decisions retain provenance, but only
non-NULL effective amounts count toward legacy nutrition-grain classification
([effective nutrition views](../drizzle/0113_effective_food_records.sql)).
HealthKit write-back reads the canonical raw Dofek food rows and normalized
nutrient facts, so human corrections and tombstones affect effective nutrition
without changing export values ([export query](../packages/server/src/repositories/food-repository.ts)).

Create requires a UUID `request_id`; update, delete, and restore require UUID
`record_id` and `request_id` plus nullable UUID `expected_version`. Generate a
fresh request UUID for each new operation (for example, with
[`crypto.randomUUID()`](https://nodejs.org/api/crypto.html#cryptorandomuuidoptions)),
including a separate UUID for each food entry. Reuse that UUID only when retrying
the identical request; descriptive text IDs are invalid. The
[tool schemas](../packages/server/src/mcp/food-record-tools.ts) advertise this
guidance and reject invalid IDs with instructions to generate a UUID. Zod
[schema descriptions](https://zod.dev/metadata#describe) are included in the
advertised JSON Schema. A source
record with no human changes has `version: null`, so its first mutation must use
`expected_version: null`. Afterward, callers pass the version returned by the
latest read or mutation. A stale version produces `CONFLICT` with the current
version so the caller can read, reconcile, and retry.

Mutation idempotency combines the user-scoped request UUID with a SHA-256
fingerprint of the validated canonical payload and authenticated MCP client.
Replaying the identical request performs no second source/ledger write and no
second nutrition-cache invalidation. Create checks the durable receipt before
provider setup and performs no provider or connection writes on replay
([command repository](../packages/server/src/repositories/food-record-repository.ts)).
It returns the immutable
`{ change_id, resulting_version, replayed }` operation receipt, with
`replayed: true`, plus the current effective record. Reusing the UUID for a
different payload, operation, record, or client produces `CONFLICT`. The MCP
result intentionally omits the service's internal affected-date bookkeeping.

Successful create, update, delete, and restore responses also include a compact
`day_summary` for the record's effective date: total calories, protein/carbs/fat
grams, energy-share percentages, and the user's calorie target with
remaining/over/progress. `day_summary` is `null` when that date has a nutrition
source conflict. MCP Apps clients that support UI resources render the Day
Nutrition widget at `ui://dofek/day-nutrition.html`; other clients still receive
the same JSON preview in the tool result.

Food command errors use this stable JSON error contract:

| Code | Meaning and safe details |
|------|--------------------------|
| `NOT_FOUND` | The user-owned record does not exist; includes `record_id`. |
| `PRECONDITION_FAILED` | The source has no stable provider external ID and cannot be modified safely; includes `source_entry_id`. |
| `CONFLICT` | `expected_version` is stale, a concurrent successor won, or a request UUID was reused; includes `record_id` and nullable `current_version`. Read the record again before retrying. |
| `INVALID_ARGUMENT` | The command failed schema or decision validation; includes actionable `issues` with field paths and messages. |
| `ACCOUNT_ERASURE_ACTIVE` | Account deletion is active; wait for it to finish before changing food records. |

Unexpected failures are reported internally as new exceptions with fixed
operation labels, excluding original messages, causes, SQL, and parameters
([service](../packages/server/src/services/food-record-service.ts),
[MCP handler](../packages/server/src/mcp/food-record-tools.ts)). They return the safe
`INTERNAL_ERROR` code without database or stack details. Missing scopes remain
tool-level `insufficient_scope` authorization failures.

All food mutations advertise `idempotentHint: true`, `readOnlyHint: false`, and
`openWorldHint: false`. Create, update, and restore advertise
`destructiveHint: false`; delete alone advertises `destructiveHint: true`.
Search, get, and history advertise `readOnlyHint: true`,
`openWorldHint: false`, and `destructiveHint: false`. OpenAI requires these
three annotations to be explicit booleans and specifies `destructiveHint: false`
for read-only tools ([OpenAI plugin guidelines](https://developers.openai.com/plugins/plugin-guidelines#correct-annotation)).
These hints follow the official [MCP tool annotation
contract](https://modelcontextprotocol.io/specification/2025-11-25/server/tools#toolannotations).

### ChatGPT permission prompts

Capture the exact prompt and inspect the saved Dofek-specific permission before
diagnosing repeated approvals. ChatGPT's tool-approval policy and Dofek's OAuth
account authorization are separate controls; a saved tool permission does not
grant additional OAuth scopes ([OpenAI plugin permissions](https://learn.chatgpt.com/docs/plugins#how-permissions-and-data-sharing-work)).
After deploying annotation changes, refresh the app's discovered tools in
ChatGPT's app settings before retesting ([OpenAI custom MCP setup](https://developers.openai.com/api/docs/guides/custom-mcp-server)).
Explicit annotations establish the tool metadata contract; they do not prove
that a client is applying its saved approval policy correctly. See the
[2026-10-22 investigation](production-incident-baseline.md#2026-10-22--chatgpt-repeated-dofek-tool-approvals-despite-allow-all-actions)
for the unresolved client behavior and the food-read annotation correction.

## Widget appearance

The Day Nutrition and Analytics Explorer widgets follow the MCP host's light
or dark theme, including changes while a widget is open. They apply host color
variables through the SDK's
[`useHostStyleVariables`](https://apps.extensions.modelcontextprotocol.io/api/functions/_modelcontextprotocol_ext-apps_react.useHostStyleVariables.html)
hook, with light/dark defaults when host colors are absent. Analytics charts
use [ECharts' dark theme](https://echarts.apache.org/handbook/en/concepts/style/)
and a transparent background to match the widget.

## Output contract

Every Dofek MCP tool advertises an `outputSchema` and, on success, returns
matching `structuredContent`. MCP requires structured results to conform to an
advertised output schema, and recommends also returning serialized JSON in a
text content block for backwards compatibility ([MCP Tools specification,
2025-11-25](https://modelcontextprotocol.io/specification/2025-11-25/server/tools#structured-content)).
OpenAI likewise treats schemas as user-facing tool metadata and recommends an
output schema for structured results ([OpenAI: Build an MCP
server](https://developers.openai.com/plugins/build/mcp-server#define-tools-from-user-goals)).

For ordinary tools, the declared schema and `structuredContent` use the
object-root envelope `{ "result": ... }`. This makes scalar, array, `null`,
and object natural results valid object-root tool outputs without changing the
existing pretty-printed JSON text in `content`. For example, an ordinary tool
that naturally returns an array exposes it as `structuredContent.result`, while
its text content remains the unwrapped formatted array.

`render_health_explorer` is the intentional exception: it advertises and
returns the direct shared health-explorer snapshot schema, rather than wrapping
that snapshot in `result`. Its Apps UI consumer parses that same snapshot
directly. `structuredContent` is the machine-readable result data, `content`
remains transcript-visible compatibility text, and component-only metadata is
kept in `_meta`, consistent with [OpenAI's MCP result
guidance](https://developers.openai.com/plugins/build/mcp-server#return-useful-results-without-ui).

The ChatGPT submission portal can continue to display its output-schema warning
until this source change is merged and deployed and the submission form refreshes
the live MCP tool metadata. Do not interpret the stale portal result as evidence
that the checked-in tool catalog lacks the contract above.

For Heart Rate Variability (HRV), resting heart rate, respiratory rate, and sleep
efficiency, `get_health_trends` includes `baseline_relative` on the matching
aggregate. The context contains the preceding 30-day mean, standard deviation,
z-score, sample count and coverage, plus the latest 7-day mean compared with the
preceding 28-day mean. The current day is excluded from its own 30-day baseline;
standard deviation and z-score remain `null` until at least two varied baseline
samples exist. See the canonical
[baseline-relative metric contract](../packages/server/src/contracts/baseline-relative-metrics.ts).

Requested health metrics are never silently omitted. A metric without samples in
the requested range is returned with `points: []`, `note: "no_data_in_range"`,
nullable summary values, and zero observed-day coverage. Missing daily points use
`null`; per-metric missing-date lists are capped at 30 with a separate truncated
count. The canonical behavior is implemented by the
[health-series builder](../packages/server/src/mcp/health-series-service.ts).

`get_body_metrics` reconciles weight, body-fat percentage, and BMI independently.
It first keeps the latest provider-attributed value for each metric and local
date, then selects the first non-null value by configured `body_priority`
(falling back to the general provider priority and then `100`). Its
`source_provider_by_metric` identifies each winner, while `sources` retains the
provider-level values and timestamps from provider-attributed raw samples. Weight is labeled
`direct` only when it is finite and positive. Because the canonical body sample does not retain a
composition measurement method, body-fat percentage is labeled `unknown`; lean mass derived from
weight and body-fat percentage is labeled `calculated_from_unknown_composition`. DEXA and consumer
BIA values therefore are not conflated or promoted by provider-name assumptions. Invalid weight
values remain in `sources` for provenance but cannot win reconciliation or enter a rolling mean. No
composition value is substituted for body weight. Each returned measurement day includes the arithmetic mean of observed
daily direct weights in its trailing 7- and 28-calendar-day windows plus the number of observed days
in each window; gaps are omitted from the mean rather than filled or changed to zero. See the
[body repository](../packages/server/src/repositories/body-repository.ts).

`get_nutrition_summary` returns every date in the requested range. A date with no records has null
energy/macros, zero meal count, and `logging_completeness: "no_logging"`. A date with food or nutrition records is
`unknown_completeness`; no connected nutrition source currently supplies an explicit daily complete
or partial observation. Low energy intake is never used as a completeness heuristic.
`resolution_status` remains a separate
description of which overlapping nutrition source was selected, so completeness and source conflict
are not conflated. `food_entry_count` and `recorded_meal_labels` describe the selected canonical
contributions. `timed_food_entry_count`, `first_consumed_at`, and `last_consumed_at` use stored
consumption starts from itemized entries.
`missing_nutrient_inputs` lists totals for which a contributing entry lacks that nutrient, even
when a partial numeric total is present. Date-only entries retain their recorded date. See the
[food read repository](../packages/server/src/repositories/food-read-repository.ts).
Dense nutrition responses are bounded to 366 inclusive days; callers split longer histories into
date chunks. For one aligned response, call `get_training_load` with `detail: "analytical"` and
`include_nutrition: true`. That path requires both `activity:read` and `nutrition:read` and preserves
the independent modality load channels alongside the canonical nutrition resolution and completeness
fields.

`get_training_load` reads the canonical incremental `daily_strain` model. ACWR is
`null` until the 28-day chronic window is complete; each row reports the current
7-day and 28-day window coverage explicitly. See the
[daily-strain model](../analytics/models/read_models/daily_strain.sql) and
[training-load repository](../packages/server/src/repositories/training-load-repository.ts).
Analytical `get_training_load` preserves its existing analysis-timezone calendar contract and
labels that choice as `date_policy: "analysis_timezone"`.

`get_sleep_summary` reconciles episodes before assigning a wake date. It uses the existing
provider and device priorities and consolidates cross-source overlaps with a matching wake instant,
including shorter imports. Separate episodes retain separate IDs. The selected session ID identifies
the stored record used for the metrics, and `source_session_ids` lists the contributing stored records.
Supply `include_naps: true` to include naps. `sleep_kind_recorded` distinguishes stored main/nap
evidence from classification based on the available duration. An explicit IANA `timezone` controls
both local timestamps across daylight-saving transitions. Otherwise the summary uses the recorded
zone or offsets where available, then the profile zone. An open episode has a null local wake date
and uses the local start date for range selection. See the [sleep episode reader](../packages/server/src/repositories/sleep-episode-analysis.ts).

`search_activities` orders results by start time descending, then canonical activity ID descending.
An optional IANA `timezone` sets the search date boundaries. `provider` matches contributing
providers and `canonical_type` matches the canonical activity type.
Pass `next_cursor` as `cursor` with the same date range and filters to continue past the 25-row
page limit. If the cursor falls outside the current results, restart from the first page.
`detail: "compact"` returns canonical IDs and types, UTC endpoints, and contributing
providers without reading sensor or map summaries. See the [activity list repository](../packages/server/src/repositories/activity-list-repository.ts).

`get_recovery_training_series` supports up to 366 inclusive calendar days. Use `fields` for
`health`, `sleep`, `body_weight`, `training_load`, `previous_day_training_load`,
`activity_exposure`, or `nutrition`. The existing `streams` input selects complete streams.
Only selected streams and streams needed for a requested filter or cohort are read. Use `limit`
and the returned `next_cursor` to page. `eligible_count` and `observed_counts` describe the
full filtered range on every page. Numeric counts include recorded partial totals, which carry
their missing-input evidence separately. The sleep source-change list compares consecutive selected
observations. Dates are the drilldown key for daily observations and main sleep rows include the
stored selected session ID.

- `grain: "local_day"` returns one row per date. Sleep displays the longest main episode on that
  wake date and includes all main episode IDs for that date. Weight includes trailing observed
  7-day and 28-day averages and their sample counts. The prior-day load field uses the previous
  calendar date, including across daylight-saving transitions. Canonical nutrition retains its
  recorded dates. The optional `required_meals` rule selects days with all the requested labels.
- `grain: "main_sleep"` returns one row per main episode, including multiple episodes on the same
  wake date. The activity window starts at the preceding main wake and ends at sleep onset.
  Workout intervals are clipped to that half-open window and overlapping time is counted once.
  A completed workout can finish exactly at onset. The last completed workout is selected by
  end time and includes its canonical ID, type, local end time, and elapsed minutes to onset.
  The preceding episode can come from any recorded provider, including when the returned sleep
  observations and workouts are provider-filtered. If the preceding episode has no valid wake
  within two calendar days of sleep onset,
  activity coverage is `unavailable`. `no_records` means there were no recorded workouts in
  the window and duration is unknown. `no_matching_records` reports zero matching recorded
  duration when records exist but the filters exclude them. An invalid or missing workout end
  yields `partial` coverage and a null duration and final workout. Activity IDs are capped at
  100 per window, with the total and truncation flag retained.
- An explicit `timezone` aligns sleep and activity clocks and activity-derived daily dates.
  The default sleep series uses the profile zone. Daily activity and load retain source-local
  date attribution when no explicit analysis timezone is provided. `providers` selects
  sleep observations within reconciled episodes and matches contributing activity providers.
  `canonical_activity_types` and `modalities` filter activity records and the six analytical
  load channels. Health and body observations retain their canonical reconciliation.

See the [series tool](../packages/server/src/mcp/recovery-training-series-tool.ts),
[workout exposure repository](../packages/server/src/repositories/pre-sleep-activity-repository.ts),
and [PostgreSQL time-zone conversion rules](https://www.postgresql.org/docs/current/functions-datetime.html).

### Overview insights

`get_overview_insights` requires an `end_date` in `YYYY-MM-DD` format and accepts
an optional IANA `timezone`. It reuses the Overview's fixed 90-day window and the
same server-side calculation as `insights.compute` for the authenticated user, so
the tool returns the identical candidate set the app derives. An explicit
`timezone` uses that analysis zone; otherwise the tool uses the request's
`X-Timezone` header (default `UTC`). It requires `health:read`, `activity:read`,
and `nutrition:read`, and no input selects another user.

The result carries the `range` (`start_date`, `end_date`, `timezone`, and the
fixed `days: 90`) and the insight candidates in the computation's order. Each
candidate includes its `id`, `type`, `confidence`, `action`, `metric`, `message`,
`detail`, `effect_size`, `p_value`, optional `correlation`, `explanation`,
`confounders`, and `evidence`. Raw per-day points and grouped distributions are
omitted from the payload. Candidates the card would hide as `insufficient` are
retained, because the Overview card filters `insufficient` and then selects the
largest absolute effect; returning the full ordered set lets a caller diagnose
which candidate would surface. Every relationship is a descriptive association
or correlation over observed data and does not establish causation. The tool is
read-only and never changes the app's cached `insights.compute` request.

#### Relationship analysis examples

These are `tools/call` parameters and abbreviated structured responses from
[synthetic MCP fixtures](../packages/server/src/mcp/relationship-analysis.integration.test.ts).

**Workout finish time and sleep across 90 days**

```json
{"name":"get_recovery_training_series","arguments":{"start_date":"2026-08-23","end_date":"2026-11-20","timezone":"America/Los_Angeles","grain":"main_sleep","fields":["sleep","activity_exposure"],"workout_finish_after":"20:00"}}
```

```json
{"result":{"calendar_day_count":90,"workout_finish_counts":[{"weekday":"Thursday","before":1,"at_or_after":1,"unknown":1}],"rows":[{"date":"2026-11-12","weekday":"Thursday","sleep":{"local_start_time":"21:30:00","local_wake_time":"07:00:00","duration_minutes":520},"activity_exposure":{"last_activity":{"local_end_time":"19:00:00"}}},{"date":"2026-11-19","weekday":"Thursday","sleep":{"selected_session_id":"91000000-0000-4000-8000-000000000011","local_start_time":"22:51:43","local_wake_time":"07:00:00","duration_minutes":448},"activity_exposure":{"last_activity":{"id":"92000000-0000-4000-8000-000000000002","local_end_time":"20:30:00"},"duration":{"value_minutes":150}}}]}}
```

The later-finish Thursday episode started 81 minutes 43 seconds later, woke at the same local
time, and recorded 72 fewer minutes of sleep. Each group has one observed Thursday. The cutoff
is inclusive and compares the last workout's local clock time. The response also gives its
local date for comparisons that treat after-midnight workouts as part of the preceding evening.

**Sleep timing and awake minutes for one provider**

```json
{"name":"get_recovery_training_series","arguments":{"start_date":"2026-09-01","end_date":"2026-11-20","timezone":"America/Los_Angeles","grain":"main_sleep","fields":["sleep"],"providers":["whoop"]}}
```

```json
{"result":{"rows":[{"date":"2026-09-03","sleep":{"local_start_time":"22:00:00","local_wake_time":"08:00:00","duration_minutes":550,"stages_minutes":{"awake":50}}},{"date":"2026-11-19","sleep":{"local_start_time":"22:51:43","local_wake_time":"07:00:00","duration_minutes":448,"stages_minutes":{"awake":40},"source_session_ids":["91000000-0000-4000-8000-000000000011","91000000-0000-4000-8000-000000000012"]}}]}}
```

The shorter fixture episode started later and woke earlier while reporting less time awake.
Select `apple_health` to inspect its own source observation. Its awake time is null. Duration is
the stored source metric. `elapsed_minutes` measures the UTC interval between the stored endpoints.

**Meal coverage and the weekly weight trend**

```json
{"name":"get_recovery_training_series","arguments":{"start_date":"2026-11-18","end_date":"2026-11-20","timezone":"America/Los_Angeles","fields":["nutrition","body_weight"],"required_meals":["lunch","dinner"]}}
```

```json
{"result":{"eligible_count":1,"observed_counts":{"nutrition.total_calories":1,"nutrition.protein_g":1,"body_weight.rolling.average_7d_kg":1},"rows":[{"date":"2026-11-18","nutrition":{"total_calories":1700,"protein_g":110,"recorded_meal_labels":["dinner","lunch"],"food_entry_count":2,"timed_food_entry_count":1,"logging_completeness":"unknown_completeness"},"body_weight":{"rolling":{"average_7d_kg":71,"observed_days_7d":2}}}]}}
```

With `required_meals: ["dinner"]`, two days qualify. The mean of the two recorded calorie totals
is 1,250 kcal, while the protein sample size stays at one. The second day has a missing protein
input. These comparisons describe logged observations. The records cannot establish full-day
intake, an unrecorded workout or rest day, awake time without stage evidence, or a causal effect
of workouts or meals on sleep or weight.

`compare_performances` requires either a canonical reference activity or an explicit equivalence
key. Recorded reusable workout, route, segment, climb and test identities retain
their namespaces; reference resolution rejects ambiguous identity choices.
Caller assertions and weak name/duration candidates remain explicitly labeled;
weak candidates are not comparable performances. Sport, duration, and effort
similarity alone never establish equivalence. See the current
[identity resolver](../packages/server/src/repositories/performance-comparison-identity.ts)
and [equivalence inputs](../packages/server/src/mcp/performance-comparison-tool.ts).

Candidate activities come from canonical `fitness.v_activity`, preventing duplicate provider
workouts from being counted twice. Cycling power, heart rate, cadence, distance, elevation, and
sample coverage come from deduplicated `analytics.activity_summary_rows FINAL`; average activity
temperature is calculated from `analytics.activity_sensor_sample FINAL`. Numeric deltas are
candidate minus the requested reference or earliest in-range match. Missing values stay null.
Strength volume and Epley estimates exclude suspicious or conflicting sets. The estimate uses
`weight_kg × (1 + 0.0333 × reps)` for 2–10 completed reps of barbell bench press,
squat, back squat, or deadlift with verified source units and a Strong text-share
Failure tag. A single rep stays in workout history. RPE supplies no fatigue evidence.
Comparison estimates require the caller to specify the exact exercise ID. The chart needs three qualifying workouts.
Logged sets cannot establish form, setup, or rest protocols.
[LeSuer et al.](https://doi.org/10.1519/00124278-199711000-00001)

Exact cross-provider climbing
observations and strength sets are consolidated, while conflicting observations are excluded and
reported; climbing attempts and outcomes preserve partial/unavailable state and never produce exact
deltas unless both performances have complete coverage. Strength volume and estimated-1RM values
likewise report complete/partial/unavailable state, and their deltas require complete coverage in
both performances. Each performance includes bounded, source-record-level equivalence evidence.
Provider-reported moving duration is returned with raw
field/source evidence and remains null when providers conflict. Route context distinguishes
retained provider route identity, strongly inferred geometry, and caller assertions;
geometry quality and unavailable reasons remain explicit. See the
[comparison implementation](../packages/server/src/repositories/performance-comparison-repository.ts).
Fuzzy near matches are
explicitly not evaluated because similarity does not establish equivalence. Per-performance
equivalence evidence is capped at 100 records, moving
duration evidence at 20, and nested climbing source evidence at 20 IDs/providers; total counts and
truncation flags preserve coverage. Results use reference-bound stable keyset cursors and include
provider, member activity, timezone, quality, and deduplication provenance. The comparisons are
descriptive and make no causal claim.

Exact provider workout, route, segment, and standardized-test evidence is
materialized by the dbt-owned `analytics.activity_effort_identity` model from
retained source payloads. Climb evidence instead comes from
the canonical climbing log graph. Whole-Climb observations use Climb's
published grades; pitch observations use identified Pitch grades. Matching
and metrics share the [scoped projection](../packages/server/src/repositories/climbing-rock-observations.ts).
Route claims and geometry are projected by
`analytics.activity_route_identity`. The historical identity audit and scoped
refresh procedure is documented in the
[activity effort identity runbook](activity-effort-identity-runbook.md), while
route refresh behavior is documented by the
[analytics read-model contract](../analytics/README.md#activity-read-models).
It never treats a provider activity instance ID, a matching name, or an ordinary
workout best as proof of equivalence, and it does not make provider network
requests to fill gaps. MCP clients must report missing identity evidence as a
coverage limitation rather than infer an exact repeat; the [MCP specification's
tool guidance](https://modelcontextprotocol.io/specification/2025-06-18/server/tools)
likewise treats tools as explicit operations rather than hidden background work.

`get_cycling_performance` reads the deduped `cycling_activity` and
`activity_power_curve` models. Per-ride FTP is 95% of the best observed
20-minute effort in that ride's trailing 90-day window; intensity factor divides
normalized power by that contemporaneous estimate. Missing power remains
`null`, and both power and elevation aggregates report activity coverage. See the
[cycling-performance repository](../packages/server/src/repositories/cycling-performance-repository.ts).

`get_climbing_catalogue_context({climbing_log_entry_id})` reads the same
informational cache as web/mobile climb details. Missing, pending, ready and
error states remain explicit; candidate links preserve source attribution,
match confidence and inherited tag context. This read-only tool does not
initiate external lookups; use **Find catalogue info** in climb details to
populate or refresh the cache. Enrichment expires and never changes recorded
climbs or metrics. See the [tool](../packages/server/src/mcp/climbing-catalogue-tool.ts)
and [cache contract](climbing-trait-coverage.md#informational-catalogue-cache).

`get_climbing_sessions` returns climbing sessions and hiking outings with
attached logs. Each log includes current Climb/Area/Pitch definitions,
published and reported grades, scoped attempts and outcomes, notes, provenance
and source links. Rock aggregates use whole-Climb attempts and compatible
published grades, with unknown free-send outcomes reported separately.
Generic or pitch completion does not become a whole-route free send. See the
[session tool](../packages/server/src/mcp/climbing-sessions-tool.ts) and
[canonical contract](../packages/server/src/contracts/climbing-log-contracts.ts).
`get_finger_loading` reports
effective load as `bodyweight_kg + external_load_kg` (a negative external load
represents assistance) and computes total time under tension as hold duration
times set count. See the [climbing repository](../packages/server/src/repositories/climbing-repository.ts)
and [finger-loading reader](../packages/server/src/repositories/climbing-training-log-repository.ts).

## Repeated cycling analysis workflow

Use `find_repeated_efforts` with an explicit date range and
`canonical_types: ["cycling"]`. Start with strong discovery; opt into
`equivalence_strength: "weak"` only when reporting name/duration candidates.
Follow `nextCursor` with the same scope before reporting counts or rankings.
Counts describe canonical repetitions per identity group, not source uploads;
one ride can belong to multiple groups. The
[discovery repository](../packages/server/src/repositories/repeated-efforts-repository.ts)
enforces 2,000 canonical activities and 250 route candidates per request and
fails when the range must be narrowed. Do not sum independent date windows as
an all-history group count: repeats can span those windows.

Prioritize exact reusable workouts and standardized tests, then exact or
high-confidence routes/climbs, then strongly comparable structured efforts,
then weak name/duration candidates. The current
[identity kinds](../packages/server/src/repositories/repeated-effort-types.ts)
have no standalone structured-protocol discovery kind; inspect returned
interval execution/provenance rather than inventing a protocol match.
Provider activity instance IDs are provenance, not reusable template IDs.

For several leading groups, pass each returned `effortId` to `get_effort_trend`
using the same date range. Inspect the underlying `compare_performances`
evidence: route direction/confidence/gaps, interval origin and targets,
measurement kinds, devices, sample coverage, missing metrics, and FTP age.
Preserve `quality`, `assumptions`, `caveats`, nulls and truncation markers in
the interpretation. Trends retain at most 100 chronological repetitions;
narrow the range when the returned caveat indicates truncation. See the
[trend repository](../packages/server/src/repositories/effort-trend-repository.ts)
and [comparison contract](../packages/server/src/mcp/performance-comparison-output.ts).

Only after identity-aware comparisons, use `get_cycling_performance` for
generic observed power and coverage. Ordinary workout bests are lower-bound
observed capability, not maximal capacity. **Lower observed power does not
demonstrate fitness decline.** Even exact identity does not prove maximal
intent or comparable conditions; the
[trend tool's interpretation contract](../packages/server/src/mcp/effort-trend-tool.ts)
explicitly preserves this false-fitness guard.

Report provider exact support from the provider attached to identity evidence,
not every provider on a merged activity. Missing exact repeats do not prove a
provider lacks identity support. Missing retained payload fields, unavailable
route geometry/sensors, and incomplete ClickHouse/dbt historical refreshes
remain limitations. The [historical identity runbook](activity-effort-identity-runbook.md)
describes supported retained fields and the separate scoped refresh; neither
discovery nor the report fetches provider history or refreshes models.

Operators can generate the same analysis using the
[TypeScript report command](../scripts/README.md#verification--tooling), which
retains the full comparison/trend responses and their provenance.

### Lamberts Submaximal Cycle Test

Call `get_cycling_training_metrics` with `test_protocol: "lamberts_submaximal_cycle_test"`
and an inclusive local date range. The result lists eligible recorded FIT tests newest first.
Use `next_cursor` with the same dates and filters to see earlier tests. The range comparison
reports stage 2 and stage 3 power changes between the earliest and latest eligible tests when
both observations are available.

Use the returned equipment and indoor/outdoor information as context. The response includes
eligible tests across trainers and reports the maximum heart rate measurement method as `unknown`.
Keep missing stage data, exertion ratings, and recovery posture unknown in the interpretation.
Previously imported files need a fresh FIT import to capture the workout structure used for
eligibility. [LSCT protocol and evidence](../packages/server/README.md#mcp-activity-and-cycling-analytics).

### Historical verification record — 2026-09-10

The exact Task 11 command was attempted with the authenticated environment:

```bash
rtk pnpm tsx scripts/with-env.ts -- pnpm tsx scripts/report-repeated-cycling-efforts.ts --start=2000-01-01 --end=2099-12-31
```

Actual result (exit 1):

```text
[repeated-cycling-report] Historical verification blocked: --user-id is required; use one explicitly authorized user and date range
```

Infisical environment loading succeeded, but the brief supplied no user UUID.
The CLI did not query a historical dataset or run comparisons. Rerun with an
authorized user UUID and the intended timezone.

A read-only lookup of one activity already returned by the authenticated MCP
was attempted in the configured local database to resolve that user's scope.
It failed with `relation "fitness.v_activity" does not exist`. Thus the local
repository environment also lacks a required serving view; it is not ready
for the report even after a user UUID is supplied.

The authenticated Dofek MCP connection did provide real stored-data evidence
through `get_cycling_performance`, but those personal activity dates, counts,
coverage values, and provider names are intentionally omitted from this
repository. They established source presence, **not exact identity support**.
The tool catalog exposed the older comparison contract and did not expose
`find_repeated_efforts` or `get_effort_trend`.

Three reference-based comparison requests were submitted against the existing
MCP surface for selected observed rides. They had not returned when the user requested completion without
waiting, so waiting was stopped. No longitudinal result or exact identity
claim is inferred from those attempts.

The inconsistent requested-range/per-ride coverage is unresolved; it prevents
claiming that this connection verified all historical cycling data. Counts by
equivalence, exact provider repeats, route repeats, most frequent identities,
and multi-year repetitions remain unverified. The separate full-test prerequisite
failure is recorded in the [incident baseline](production-incident-baseline.md#2026-09-10--task-11-validation-blocked-by-docker-aio-capacity).

## Connect A Header-Capable Client

For MCP clients that support custom remote HTTP headers directly, configure the URL and a manually created bearer token:

```json
{
  "mcpServers": {
    "dofek": {
      "url": "https://dofek.fit/api/mcp",
      "headers": {
        "Authorization": "Bearer dofek_mcp_..."
      }
    }
  }
}
```

For clients that need a local bridge, use `mcp-remote`:

```bash
pnpm dlx mcp-remote https://dofek.fit/api/mcp --header "Authorization: Bearer dofek_mcp_..."
```

## Manual Verification

Use the official inspector during development:

```bash
pnpm dlx @modelcontextprotocol/inspector@latest
```

Set the transport to Streamable HTTP, URL to `https://dofek.fit/api/mcp`, and include the bearer token header.

## Directory Listings

Dofek publishes one remote Streamable HTTP endpoint. The [MCP Registry remote-server format](https://modelcontextprotocol.io/registry/remote-servers) requires that endpoint to be publicly accessible and records it in the `remotes` field. Version `0.1.0` of the checked-in [registry entry](../registry/dofek/server.json) is [active in the official MCP Registry](https://registry.modelcontextprotocol.io/v0.1/servers/io.github.Asherlc%2Fdofek/versions/latest). ChatGPT plugin review also requires a verified individual or business identity, a production MCP URL, a support URL, policy URLs, accurate tool annotations, and reviewer-ready test credentials ([OpenAI submission requirements](https://developers.openai.com/plugins/deploy/submission)).

For other clients, use the OAuth setup above when the client supports remote MCP OAuth discovery, or the bearer-header configuration when it does not. Clients that support MCP Apps UI render `render_health_explorer`; other clients receive the same readable JSON snapshot.

## Local Axiom MCP

The repo `.mcp.json` also exposes an `axiom` MCP server for production log queries. It starts `mcp-server-axiom` through `npx` and derives `AXIOM_TOKEN`, `AXIOM_URL`, and `AXIOM_ORG_ID` from the authenticated local Axiom CLI config. The collector routes logs to `dofek-logs` and traces to `dofek-traces` ([source](../deploy/otel-collector-config.yaml)). Log metadata uses `['attributes.custom']['key']`; see the [Axiom runbook](axiom-observability-runbook.md) for current and historical query paths and [Axiom's map syntax](https://axiom.co/docs/apl/data-types/map-fields).

```bash
axiom auth status --no-spinner
```

If your current MCP client session does not show Axiom tools, restart the session so `.mcp.json` is reloaded. Until then, use the CLI directly:

```bash
axiom query "['dofek-logs'] | where _time > ago(24h) | search 'Slow query' | project _time, body | sort by _time desc | limit 50" -f json --no-spinner
```

## Local XcodeBuildMCP

The repository configures XcodeBuildMCP in both `.mcp.json` and
`.codex/config.toml` so supported agents can build, install, launch, inspect, and
capture logs from the iOS app:

```json
{
  "mcpServers": {
    "xcodebuildmcp": {
      "command": "pnpm",
      "args": ["dlx", "xcodebuildmcp@2.6.2", "mcp"]
    }
  }
}
```

Restart the agent session after cloning or changing the MCP configuration so
the tool catalog reloads. If the current session cannot expose dynamically added
MCP tools, the same package provides a CLI fallback:

```bash
pnpm dlx xcodebuildmcp@2.6.2 simulator list
```

Follow the upstream getting-started guide for prerequisites and tool names:
<https://www.xcodebuildmcp.com/#get-started>. Version 2.6.2 is pinned here and
in both repository MCP configurations so every client loads the reviewed tool
release.

## Auth Failures

Missing or invalid tokens return `401` with `WWW-Authenticate: Bearer`. Tokens without the required tool scope return a tool-level insufficient-scope error.

### ChatGPT reconnect and scope changes

When ChatGPT cannot open the consent flow, inspect the failed reconnect request
in the browser's Network panel before changing Dofek. Record only its timestamp,
method, URL path, HTTP status, requested scope names, response error, and request
ID. Do not share or retain raw HAR files, authorization headers, cookies, tokens,
or authorization codes.

Compare the requested scopes against both public discovery documents:

```text
https://dofek.fit/.well-known/oauth-protected-resource/api/mcp
https://dofek.fit/.well-known/oauth-authorization-server
```

The [OpenAI authentication guide](https://developers.openai.com/plugins/build/auth)
describes resource and authorization-server discovery and the tool-level
security metadata needed to trigger consent. Correlate the browser request with
Dofek authorization/token logs to identify which system rejected it. Successful
tool discovery alone does not verify write authorization.

For developer-mode connections, OpenAI documents selecting **Refresh** on the
saved connection after changing authentication or tool metadata, verifying the
updated metadata, and testing again in a new conversation. See
[Refresh metadata](https://developers.openai.com/plugins/deploy/connect-chatgpt#refresh-metadata).
If the saved OAuth metadata cannot be refreshed, creating a fresh development
app is a documented way to fetch updated OAuth metadata; see
[OAuth app configuration](https://help.openai.com/en/articles/12584461-developer-mode-and-mcp-apps-in-chatgpt).
Use the canonical endpoint and automatic OAuth discovery. Preserve the existing
connection until the replacement is verified.

The [2026-09-30 reconnect incident](production-incident-baseline.md#2026-09-30--chatgpt-browser-reconnect-cannot-obtain-a-setup-url-unresolved)
returned ChatGPT HTTP 400 `Requested scopes are not allowed for connector`
before redirecting to Dofek, even though live discovery advertised the requested
nutrition scopes. That evidence establishes a ChatGPT connector scope rejection;
it does not prove that its saved metadata is stale. Verify the result after
refreshing or recreating the app before marking the incident resolved.
