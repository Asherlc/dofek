import { and, eq, type SQLWrapper, sql } from "drizzle-orm";
import { z } from "zod";
import type { TokenSet } from "../auth/oauth.ts";
import { reportProviderAuthDiagnostic } from "../lib/provider-diagnostics.ts";
import { logger } from "../logger.ts";
import {
  decryptCredentialValue,
  deriveCredentialIdentifier,
  encryptCredentialValue,
} from "../security/credential-encryption.ts";
import type { SyncDatabase } from "./index.ts";
import { oauthToken, providerConnection, webhookSubscription } from "./schema/reference.ts";
import { getTokenUserId } from "./token-user-context.ts";

const providerTimingSchema = z.tuple([
  z.object({
    throughFenceMs: z.number().nonnegative(),
    catalogMs: z.number().nonnegative(),
    connectionMs: z.number().nonnegative(),
  }),
]);

function resolveUserId(userId?: string): string {
  const scopedUserId = userId ?? getTokenUserId();
  if (!scopedUserId) {
    throw new Error(
      "Token operation requires userId (pass userId explicitly or run inside runWithTokenUser).",
    );
  }
  return scopedUserId;
}

function oauthTokenContext(
  scopedUserId: string,
  providerId: string,
  columnName: "access_token" | "provider_account_id" | "refresh_token",
): {
  tableName: string;
  columnName: string;
  scopeId: string;
} {
  return {
    tableName: "fitness.oauth_token",
    columnName,
    scopeId: `${scopedUserId}:${providerId}`,
  };
}

function normalizeProviderAccountId(providerAccountId: string): string {
  const normalizedProviderAccountId = providerAccountId.trim();
  if (!normalizedProviderAccountId) {
    throw new Error("OAuth provider account ID must not be empty");
  }
  return normalizedProviderAccountId;
}

function deriveProviderAccountLookupId(providerId: string, providerAccountId: string): string {
  return deriveCredentialIdentifier(normalizeProviderAccountId(providerAccountId), {
    tableName: "fitness.oauth_token",
    columnName: "provider_account_lookup_id",
    scopeId: providerId,
  });
}

export function deriveProviderAccountKey(
  providerId: string,
  providerAccountId: string,
  userId?: string,
): string {
  const scopedUserId = resolveUserId(userId);
  return deriveCredentialIdentifier(
    normalizeProviderAccountId(providerAccountId),
    oauthTokenContext(scopedUserId, providerId, "provider_account_id"),
  );
}

interface ProviderEnsureDatabase {
  execute(query: SQLWrapper): Promise<unknown>;
}

type ProviderConnectionTransaction = ProviderEnsureDatabase & Pick<SyncDatabase, "insert">;

interface ProviderConnectionDatabase {
  transaction<T>(callback: (transaction: ProviderConnectionTransaction) => Promise<T>): Promise<T>;
}

type ProviderAuthorizationTransaction = Pick<SyncDatabase, "delete">;

interface ProviderAuthorizationDatabase {
  transaction<T>(
    callback: (transaction: ProviderAuthorizationTransaction) => Promise<T>,
  ): Promise<T>;
}

/**
 * Ensure a provider row exists. Idempotent — does nothing if already present.
 */
export async function ensureProvider(
  db: ProviderEnsureDatabase,
  id: string,
  name: string,
  apiBaseUrl?: string,
  userId?: string,
): Promise<string> {
  const resolvedUserId = resolveUserId(userId);
  const startNs = process.hrtime.bigint();
  try {
    // Take the user fence before the provider row, matching user-owned writes.
    // Left join keeps the final row even when the per-account insert is skipped on conflict.
    const executeResult = await db.execute(
      sql`WITH user_write_fence AS MATERIALIZED (
            SELECT fitness.lock_and_reject_account_erasure_write(${resolvedUserId}::uuid)
          ), timed_fence AS MATERIALIZED (
            SELECT clock_timestamp() AS fenced_at
            FROM user_write_fence
          ), ensured_provider AS (
            INSERT INTO fitness.provider (id, name, api_base_url, user_id)
            SELECT ${id}, ${name}, ${apiBaseUrl ?? null}, NULL
            FROM timed_fence
            WHERE true
            ON CONFLICT (id) DO UPDATE
              SET name = EXCLUDED.name,
                  api_base_url = EXCLUDED.api_base_url
            RETURNING id, clock_timestamp() AS catalog_at
          ), ensured_connection AS (
            INSERT INTO fitness.provider_connection (user_id, provider_id)
            SELECT ${resolvedUserId}, id
            FROM ensured_provider
            ON CONFLICT (user_id, provider_id) DO NOTHING
            RETURNING 1
          )
          SELECT
            (EXTRACT(epoch FROM (fenced_at - statement_timestamp())) * 1000)::double precision AS "throughFenceMs",
            (EXTRACT(epoch FROM (ensured_provider.catalog_at - fenced_at)) * 1000)::double precision AS "catalogMs",
            (EXTRACT(epoch FROM (clock_timestamp() - ensured_provider.catalog_at)) * 1000)::double precision AS "connectionMs"
          FROM timed_fence
          CROSS JOIN ensured_provider
          LEFT JOIN ensured_connection ON true`,
    );

    const totalMs = Number(process.hrtime.bigint() - startNs) / 1_000_000;

    if (totalMs >= 1000) {
      const parsed = providerTimingSchema.safeParse(executeResult);
      if (parsed.success) {
        logger.info("Slow provider setup", { ...parsed.data[0], totalMs });
      }
    }
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`ensureProvider(${id}) failed for user ${resolvedUserId}: ${message}`, {
      cause: error,
    });
  }
  return id;
}

/**
 * Save (upsert) OAuth tokens for a provider scoped to a user.
 */
export async function saveTokens(
  db: Pick<SyncDatabase, "insert">,
  providerId: string,
  tokens: TokenSet,
  userId?: string,
): Promise<void> {
  const scopedUserId = resolveUserId(userId);
  const normalizedProviderAccountId =
    tokens.providerAccountId === undefined
      ? undefined
      : normalizeProviderAccountId(tokens.providerAccountId);
  const encryptedAccessToken = await encryptCredentialValue(
    tokens.accessToken,
    oauthTokenContext(scopedUserId, providerId, "access_token"),
  );
  const encryptedRefreshToken = tokens.refreshToken
    ? await encryptCredentialValue(
        tokens.refreshToken,
        oauthTokenContext(scopedUserId, providerId, "refresh_token"),
      )
    : null;
  const encryptedProviderAccountId = normalizedProviderAccountId
    ? await encryptCredentialValue(
        normalizedProviderAccountId,
        oauthTokenContext(scopedUserId, providerId, "provider_account_id"),
      )
    : undefined;
  const providerAccountLookupId =
    normalizedProviderAccountId === undefined
      ? undefined
      : deriveProviderAccountLookupId(providerId, normalizedProviderAccountId);
  await db
    .insert(oauthToken)
    .values({
      userId: scopedUserId,
      providerId,
      accessToken: encryptedAccessToken,
      authorizationId: tokens.authorizationId ?? null,
      refreshToken: encryptedRefreshToken,
      providerAccountId: encryptedProviderAccountId ?? null,
      providerAccountLookupId: providerAccountLookupId ?? null,
      expiresAt: tokens.expiresAt,
      scopes: tokens.scopes,
      updatedAt: new Date(),
    })
    .onConflictDoUpdate({
      target: [oauthToken.userId, oauthToken.providerId],
      set: {
        accessToken: encryptedAccessToken,
        authorizationId:
          tokens.authorizationId === undefined
            ? sql`${oauthToken.authorizationId}`
            : tokens.authorizationId,
        refreshToken: encryptedRefreshToken,
        providerAccountId:
          encryptedProviderAccountId === undefined
            ? sql`${oauthToken.providerAccountId}`
            : encryptedProviderAccountId,
        providerAccountLookupId:
          providerAccountLookupId === undefined
            ? sql`${oauthToken.providerAccountLookupId}`
            : providerAccountLookupId,
        expiresAt: tokens.expiresAt,
        scopes: tokens.scopes,
        updatedAt: new Date(),
      },
    });
  reportProviderAuthDiagnostic(providerId, "tokens_saved", scopedUserId, tokens);
}

/** Find authorization owners without decrypting or scanning stored account IDs. */
export async function findTokenUsersByProviderAccountId(
  db: Pick<SyncDatabase, "select">,
  providerId: string,
  providerAccountId: string,
): Promise<string[]> {
  const lookupId = deriveProviderAccountLookupId(providerId, providerAccountId);
  const rows = await db
    .select({ userId: oauthToken.userId })
    .from(oauthToken)
    .where(
      and(eq(oauthToken.providerId, providerId), eq(oauthToken.providerAccountLookupId, lookupId)),
    );
  return rows.map((row) => row.userId);
}

/**
 * Atomically establish a user's provider connection and persist its tokens.
 * A token write failure rolls back the connection so clients never observe an
 * authorized provider without usable credentials.
 */
export async function connectProviderWithTokens(
  db: ProviderConnectionDatabase,
  provider: {
    id: string;
    name: string;
    apiBaseUrl: string;
  },
  tokens: TokenSet,
  userId: string,
): Promise<void> {
  await db.transaction(async (transaction) => {
    await ensureProvider(transaction, provider.id, provider.name, provider.apiBaseUrl, userId);
    await saveTokens(transaction, provider.id, tokens, userId);
  });
}

/**
 * Delete stored tokens for a provider scoped to a user
 * (e.g., after a revoked refresh token).
 * After deletion, `loadTokens` returns null and the provider won't be synced
 * until the user re-authorizes.
 */
export async function deleteTokens(
  db: SyncDatabase,
  providerId: string,
  userId?: string,
): Promise<void> {
  const scopedUserId = resolveUserId(userId);
  await db
    .delete(oauthToken)
    .where(and(eq(oauthToken.providerId, providerId), eq(oauthToken.userId, scopedUserId)));
  reportProviderAuthDiagnostic(providerId, "tokens_deleted", scopedUserId);
}

/**
 * Remove a user's provider authorization while preserving previously imported data.
 * Authorization state is deleted explicitly in one transaction so cleanup also
 * works before the provider-connection foreign keys have been validated.
 */
export async function deleteProviderAuthorization(
  db: ProviderAuthorizationDatabase,
  providerId: string,
  userId?: string,
): Promise<void> {
  const scopedUserId = resolveUserId(userId);
  await db.transaction(async (transaction) => {
    const authorizationOwner = and(
      eq(providerConnection.providerId, providerId),
      eq(providerConnection.userId, scopedUserId),
    );
    await transaction
      .delete(webhookSubscription)
      .where(
        and(
          eq(webhookSubscription.providerId, providerId),
          eq(webhookSubscription.userId, scopedUserId),
        ),
      );
    await transaction
      .delete(oauthToken)
      .where(and(eq(oauthToken.providerId, providerId), eq(oauthToken.userId, scopedUserId)));
    await transaction.delete(providerConnection).where(authorizationOwner);
  });
}

/**
 * Load stored tokens for a provider scoped to a user. Returns null if none exist.
 */
export async function loadTokens(
  db: Pick<SyncDatabase, "select">,
  providerId: string,
  userId?: string,
): Promise<TokenSet | null> {
  const scopedUserId = resolveUserId(userId);
  const rows = await db
    .select()
    .from(oauthToken)
    .where(and(eq(oauthToken.providerId, providerId), eq(oauthToken.userId, scopedUserId)))
    .limit(1);

  if (rows.length === 0) {
    reportProviderAuthDiagnostic(providerId, "tokens_missing", scopedUserId);
    return null;
  }

  const row = rows[0];
  if (!row) return null;
  const decryptedAccessToken = await decryptCredentialValue(
    row.accessToken,
    oauthTokenContext(scopedUserId, providerId, "access_token"),
  );
  const decryptedRefreshToken = row.refreshToken
    ? await decryptCredentialValue(
        row.refreshToken,
        oauthTokenContext(scopedUserId, providerId, "refresh_token"),
      )
    : null;
  const decryptedProviderAccountId = row.providerAccountId
    ? await decryptCredentialValue(
        row.providerAccountId,
        oauthTokenContext(scopedUserId, providerId, "provider_account_id"),
      )
    : undefined;
  reportProviderAuthDiagnostic(providerId, "tokens_loaded", scopedUserId, {
    expiresAt: row.expiresAt,
    refreshToken: decryptedRefreshToken,
  });
  return {
    accessToken: decryptedAccessToken,
    ...(row.authorizationId ? { authorizationId: row.authorizationId } : {}),
    refreshToken: decryptedRefreshToken,
    expiresAt: row.expiresAt,
    ...(decryptedProviderAccountId
      ? {
          providerAccountId: decryptedProviderAccountId,
        }
      : {}),
    scopes: row.scopes ?? null,
  };
}
