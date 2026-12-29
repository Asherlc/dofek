import { PROVIDER_HTTP_REQUEST_TIMEOUT_MS } from "@dofek/provider-http/rate-limit";
import type { OAuthConfig, TokenSet } from "../../auth/oauth.ts";
import {
  exchangeCodeForTokens,
  getOAuthRedirectUri,
  refreshAccessToken,
} from "../../auth/oauth.ts";
import { resolveOAuthTokens } from "../../auth/resolve-tokens.ts";
import type { SyncDatabase } from "../../db/index.ts";
import { finishProviderActivityListSync } from "../../db/provider-activity-sync.ts";
import { createProviderRateLimitFetch } from "../../lib/provider-rate-limit-fetch.ts";
import { logger } from "../../logger.ts";
import { fetchProviderPages } from "../../sync/pagination.ts";
import { AccessTokenExpiredError, ProviderAuthenticationFailedError } from "../auth-errors.ts";
import type { SyncRun } from "../sync-run.ts";
import type {
  ProviderAuthSetup,
  ProviderIdentity,
  SyncError,
  SyncOptions,
  SyncResult,
  WebhookEvent,
  WebhookProvider,
} from "../types.ts";
import { WahooActivityPersister } from "./activity-persister.ts";
import {
  WAHOO_API_BASE,
  WahooClient,
  type WahooWorkout,
  type WahooWorkoutListResponse,
  wahooWebhookPayloadSchema,
} from "./client.ts";
import { type ParsedCardioActivity, parseWorkoutList, parseWorkoutSummary } from "./parsers.ts";

const WAHOO_MAX_WORKOUT_PAGES = 100;

export function wahooOAuthConfig(host?: string): OAuthConfig | null {
  const clientId = process.env.WAHOO_CLIENT_ID;
  const clientSecret = process.env.WAHOO_CLIENT_SECRET;
  if (!clientId || !clientSecret) return null;
  return {
    providerId: "wahoo",
    clientId,
    clientSecret,
    authorizeUrl: `${WAHOO_API_BASE}/oauth/authorize`,
    tokenUrl: `${WAHOO_API_BASE}/oauth/token`,
    redirectUri: getOAuthRedirectUri(host),
    scopes: ["email", "user_read", "workouts_read", "offline_data"],
  };
}

export class WahooProvider implements WebhookProvider {
  readonly id = "wahoo";
  readonly name = "Wahoo";
  readonly webhookScope = "app" as const;
  #fetchFn: typeof globalThis.fetch;

  constructor(fetchFn: typeof globalThis.fetch = globalThis.fetch) {
    this.#fetchFn = createProviderRateLimitFetch("wahoo", fetchFn);
  }

  validate(): string | null {
    if (!process.env.WAHOO_CLIENT_ID) return "WAHOO_CLIENT_ID is not set";
    if (!process.env.WAHOO_CLIENT_SECRET) return "WAHOO_CLIENT_SECRET is not set";
    return null;
  }

  activityUrl(externalId: string): string {
    return `https://systm.wahoofitness.com/history/activity-details/${externalId}`;
  }

  // ── Webhook implementation ──

  async registerWebhook(
    _callbackUrl: string,
    _verifyToken: string,
  ): Promise<{ subscriptionId: string; signingSecret?: string; expiresAt?: Date }> {
    // Wahoo webhooks are registered via the developer portal, not via API.
    // Configure the webhook URL at https://developers.wahooligan.com
    return { subscriptionId: "wahoo-portal-subscription" };
  }

  async unregisterWebhook(_subscriptionId: string): Promise<void> {
    // Managed via Wahoo developer portal
  }

  verifyWebhookSignature(
    _rawBody: Buffer,
    _headers: Record<string, string | string[] | undefined>,
    _signingSecret: string,
  ): boolean {
    // Wahoo webhook signature verification is not publicly documented.
    // Webhooks are registered via the developer portal with a specific URL.
    return true;
  }

  parseWebhookPayload(body: unknown): WebhookEvent[] {
    const parsed = wahooWebhookPayloadSchema.safeParse(body);

    if (!parsed.success) return [];
    const event = parsed.data;

    return [
      {
        ownerExternalId: String(event.user.id),
        eventType: event.event_type === "workout_summary.updated" ? "update" : "create",
        objectType: "workout",
        objectId: event.workout_summary?.id ? String(event.workout_summary.id) : undefined,
        metadata: { payload: event },
      },
    ];
  }

  /**
   * Sync a single workout from a webhook event. The Wahoo webhook payload
   * contains the full workout + workout_summary data, so we can upsert
   * directly without any API calls (except downloading the FIT file).
   */
  async syncWebhookEvent(
    db: SyncDatabase,
    event: WebhookEvent,
    options?: SyncOptions,
  ): Promise<SyncResult> {
    const start = Date.now();
    const errors: SyncError[] = [];
    let recordsSynced = 0;

    if (event.objectType !== "workout") {
      return { provider: this.id, recordsSynced: 0, errors: [], duration: Date.now() - start };
    }

    // Extract the full workout from the webhook metadata
    const webhookPayload = wahooWebhookPayloadSchema.safeParse(event.metadata?.payload);
    if (!webhookPayload.success) {
      errors.push({
        message: `Invalid webhook payload: ${webhookPayload.error.message}`,
        externalId: event.objectId,
      });
      return { provider: this.id, recordsSynced, errors, duration: Date.now() - start };
    }

    const payload = webhookPayload.data;

    // Build a WahooWorkout from the payload. The webhook may provide the
    // workout object directly, or we can reconstruct it from the
    // workout_summary + top-level fields.
    let workout: WahooWorkout | undefined = payload.workout;
    if (!workout && payload.workout_summary) {
      // When only workout_summary is present (e.g. workout_summary.created
      // events), we don't have enough data for a full workout record.
      // Fall back: log and skip — the full sync will pick it up.
      logger.warn(
        `[wahoo] Webhook payload has workout_summary but no workout object for event ${event.objectId}`,
      );
      return { provider: this.id, recordsSynced: 0, errors: [], duration: Date.now() - start };
    }

    if (!workout) {
      errors.push({
        message: "Webhook payload missing workout data",
        externalId: event.objectId,
      });
      return { provider: this.id, recordsSynced, errors, duration: Date.now() - start };
    }

    // If the payload includes a standalone workout_summary that's richer than
    // the one nested inside the workout, merge it in.
    if (payload.workout_summary && !workout.workout_summary) {
      workout = { ...workout, workout_summary: payload.workout_summary };
    }

    const parsed = parseWorkoutSummary(workout);
    const client = new WahooClient("", this.#fetchFn);
    const persister = new WahooActivityPersister(
      this.id,
      client,
      db,
      options?.userId,
      options?.metricStreamPublisher,
    );
    const result = await persister.persist(parsed);

    if (result.synced) {
      recordsSynced++;
    }
    errors.push(...result.errors);

    logger.info(
      `[wahoo] Webhook sync complete: ${recordsSynced} records, ${errors.length} errors (${Date.now() - start}ms)`,
    );

    return {
      provider: this.id,
      recordsSynced,
      errors,
      duration: Date.now() - start,
    };
  }

  authSetup(options?: { host?: string }): ProviderAuthSetup {
    const config = wahooOAuthConfig(options?.host);
    if (!config) throw new Error("WAHOO_CLIENT_ID and WAHOO_CLIENT_SECRET are required");
    const fetchFn = this.#fetchFn;
    return {
      oauthConfig: config,
      exchangeCode: (code) => exchangeCodeForTokens(config, code, fetchFn),
      reconnectStrategy: "deauthorize-on-token-limit",
      revokeExistingTokens: async (tokens) => {
        // Wahoo's documented DELETE endpoint removes every permission for this app and user.
        try {
          const client = new WahooClient(tokens.accessToken, this.#fetchFn);
          await client.revokeAuthorization();
          return;
        } catch (revokeError) {
          // Refresh only when Wahoo confirms the stored access token expired.
          if (!(revokeError instanceof AccessTokenExpiredError)) {
            throw revokeError;
          }
        }

        // A refreshed bearer token is needed to call the all-permissions DELETE endpoint.
        if (tokens.refreshToken) {
          logger.info("[wahoo] Access token expired, refreshing to revoke all tokens...");
          const refreshed = await refreshAccessToken(config, tokens.refreshToken, this.#fetchFn);
          const client = new WahooClient(refreshed.accessToken, this.#fetchFn);
          await client.revokeAuthorization();
          return;
        }

        throw new Error("Cannot revoke Wahoo tokens: access token expired and no refresh token");
      },
      apiBaseUrl: WAHOO_API_BASE,
      identityCapabilities: { providesEmail: false },
      getUserIdentity: async (accessToken: string): Promise<ProviderIdentity> => {
        const response = await this.#fetchFn(`${WAHOO_API_BASE}/v1/user`, {
          headers: { Authorization: `Bearer ${accessToken}` },
        });
        if (!response.ok) {
          const text = await response.text();
          throw new Error(`Wahoo user API error (${response.status}): ${text}`);
        }
        const user: {
          id: number;
          email?: string | null;
          first_name?: string | null;
          last_name?: string | null;
        } = await response.json();
        const nameParts = [user.first_name, user.last_name].filter(Boolean);
        return {
          providerAccountId: String(user.id),
          email: null,
          emailVerified: false,
          name: nameParts.length > 0 ? nameParts.join(" ") : null,
        };
      },
    };
  }

  /**
   * Resolve a valid access token — refreshing if expired.
   */
  async #resolveTokens(db: SyncDatabase, forceRefresh = false): Promise<TokenSet> {
    return resolveOAuthTokens({
      db,
      providerId: this.id,
      providerName: this.name,
      getOAuthConfig: () => wahooOAuthConfig(),
      fetchFn: this.#fetchFn,
      forceRefresh,
      refreshBeforeExpiryMs: PROVIDER_HTTP_REQUEST_TIMEOUT_MS,
    });
  }

  async sync(run: SyncRun): Promise<SyncResult> {
    const { db, window, options } = run;
    const onProgress = options?.onProgress;
    const start = Date.now();
    const errors: SyncError[] = [];
    let recordsSynced = 0;

    let tokens: TokenSet;
    try {
      tokens = await this.#resolveTokens(db);
    } catch (err) {
      errors.push({ message: err instanceof Error ? err.message : String(err), cause: err });
      return { provider: this.id, recordsSynced, errors, duration: Date.now() - start };
    }

    const fetchWithCurrentToken = createProviderRateLimitFetch(this.id, this.#fetchFn, {
      prepareRequest: async (input, init) => {
        const headers = new Headers(
          init?.headers ?? (input instanceof Request ? input.headers : undefined),
        );
        if (!headers.has("Authorization")) return init;
        if (tokens.expiresAt.getTime() <= Date.now() + PROVIDER_HTTP_REQUEST_TIMEOUT_MS) {
          tokens = await this.#resolveTokens(db);
        }
        headers.set("Authorization", `Bearer ${tokens.accessToken}`);
        return { ...init, headers };
      },
    });
    const client = new WahooClient(tokens.accessToken, fetchWithCurrentToken);
    let retriedRejectedAccessToken = false;
    const persister = new WahooActivityPersister(
      this.id,
      client,
      db,
      options?.userId,
      options.metricStreamPublisher,
    );

    const since = window.since;
    const syncWindowEnd = window.until;
    const presentActivityExternalIds = new Set<string>();
    let totalWorkouts = 0;
    let reachedSyncWindowStart = false;

    const pages = await fetchProviderPages<ParsedCardioActivity, number>({
      providerId: this.id,
      stepName: "activity_list",
      initialCursor: 1,
      maxPages: WAHOO_MAX_WORKOUT_PAGES,
      fetchPage: async (page) => {
        let response: WahooWorkoutListResponse;
        try {
          response = await client.getWorkouts(page ?? 1);
        } catch (error) {
          if (
            !(
              error instanceof AccessTokenExpiredError ||
              error instanceof ProviderAuthenticationFailedError
            ) ||
            retriedRejectedAccessToken
          ) {
            throw error;
          }
          retriedRejectedAccessToken = true;
          logger.info(
            "[wahoo] API rejected access token, refreshing and retrying workout request...",
          );
          tokens = await this.#resolveTokens(db, true);
          response = await client.getWorkouts(page ?? 1);
        }
        const parsed = parseWorkoutList(response);
        totalWorkouts = parsed.total;
        const emptyPageWithExpectedRows =
          parsed.workouts.length === 0 && parsed.total > (parsed.page - 1) * parsed.perPage;
        return {
          items: parsed.workouts,
          nextCursor: parsed.hasMore || emptyPageWithExpectedRows ? parsed.page + 1 : null,
        };
      },
      onPage: async (pageResult) => {
        for (const workout of pageResult.items) {
          if (workout.startedAt < since) {
            reachedSyncWindowStart = true;
            break;
          }
          if (workout.startedAt > syncWindowEnd) continue;

          presentActivityExternalIds.add(workout.externalId);
          const result = await persister.persist(workout);

          if (result.synced) {
            recordsSynced++;
            // no-mutate: Progress reporting is UX-only and can't fail in a testable way
            if (onProgress && totalWorkouts > 0) {
              // no-mutate
              onProgress(
                Math.round((recordsSynced / totalWorkouts) * 100),
                `${recordsSynced}/${totalWorkouts} workouts`,
              );
            }
          }
          errors.push(...result.errors);
        }
      },
      shouldStopAfterPage: () => reachedSyncWindowStart,
    });

    if (pages.degradations.length === 0) {
      await finishProviderActivityListSync(db, {
        providerId: this.id,
        userId: options?.userId,
        windowStart: since,
        windowEnd: syncWindowEnd,
        presentExternalIds: presentActivityExternalIds,
      });
    }

    return {
      provider: this.id,
      recordsSynced,
      errors,
      degradations: pages.degradations.length > 0 ? pages.degradations : undefined,
      duration: Date.now() - start,
    };
  }
}
