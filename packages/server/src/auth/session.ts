import { randomBytes } from "node:crypto";
import type { Database } from "dofek/db";
import { sql } from "drizzle-orm";
import { z } from "zod";
import { executeWithSchema, timestampStringSchema } from "../lib/typed-sql.ts";

const SESSION_DURATION_DAYS = 30;

/** Generate a cryptographically random session token (64 hex chars). */
function generateSessionToken(): string {
  return randomBytes(32).toString("hex");
}

export interface SessionInfo {
  sessionId: string;
  userId: string;
  expiresAt: Date;
}

const sessionRowSchema = z.object({
  created_at: timestampStringSchema,
  user_id: z.string(),
  is_valid: z.boolean(),
});

/** Create a new session for a user. Returns the session token and expiry. */
export async function createSession(
  db: Pick<Database, "execute">,
  userId: string,
): Promise<SessionInfo> {
  const sessionId = generateSessionToken();
  const expiresAt = new Date(Date.now() + SESSION_DURATION_DAYS * 24 * 60 * 60 * 1000);

  await db.execute(
    sql`INSERT INTO fitness.session (id, user_id, expires_at)
        VALUES (${sessionId}, ${userId}, ${expiresAt.toISOString()})`,
  );

  return { sessionId, userId, expiresAt };
}

export type SessionRejectionReason = "expired" | "unknown_or_revoked";

/** Rejection reason for a request with no usable credential (server-internal only). */
export type SessionAuthRejectionReason = "missing_credential" | SessionRejectionReason;

/**
 * Validate a session token in a single query, reporting why a present-but-unusable
 * credential was rejected. Deleted and never-existing sessions are
 * indistinguishable: both return `unknown_or_revoked`. `missing_credential` is
 * derived by callers that never had a credential to look up.
 */
export async function validateSessionWithReason(
  db: Pick<Database, "execute">,
  sessionId: string,
): Promise<{
  session: { authenticatedAt?: Date; userId: string } | null;
  reason: SessionRejectionReason | null;
}> {
  const rows = await executeWithSchema(
    db,
    sessionRowSchema,
    sql`SELECT user_id, created_at, (expires_at > NOW()) AS is_valid FROM fitness.session
        WHERE id = ${sessionId}
        LIMIT 1`,
  );

  const row = rows[0];
  if (!row) return { session: null, reason: "unknown_or_revoked" };
  if (!row.is_valid) return { session: null, reason: "expired" };
  return {
    session: { authenticatedAt: new Date(row.created_at), userId: row.user_id },
    reason: null,
  };
}

/** Validate a session token. Returns userId if valid and not expired, null otherwise. */
export async function validateSession(
  db: Pick<Database, "execute">,
  sessionId: string,
): Promise<{ authenticatedAt?: Date; userId: string } | null> {
  const { session } = await validateSessionWithReason(db, sessionId);
  return session;
}

/** Delete a session (logout). */
export async function deleteSession(db: Database, sessionId: string): Promise<void> {
  await db.execute(sql`DELETE FROM fitness.session WHERE id = ${sessionId}`);
}
