import { randomBytes } from "node:crypto";
import { performance } from "node:perf_hooks";
import { type Span, trace } from "@opentelemetry/api";
import type { Database } from "dofek/db";
import { sql } from "drizzle-orm";
import { z } from "zod";
import { executeWithSchema, timestampStringSchema } from "../lib/typed-sql.ts";
import { logger } from "../logger.ts";

const SESSION_DURATION_DAYS = 30;
const EVENT_LOOP_SAMPLE_INTERVAL_MS = 25;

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
  before_statement_ms: z.number(),
  created_at: timestampStringSchema,
  not_expired: z.boolean(),
  statement_elapsed_ms: z.number(),
  user_id: z.string(),
});

function startSessionTiming(span: Span): () => void {
  const startedAt = performance.now();
  const eventLoopStart = performance.eventLoopUtilization();
  let lastTickAt = startedAt;
  let maxTickLatenessMs = 0;
  const sample = () => {
    const now = performance.now();
    maxTickLatenessMs = Math.max(
      maxTickLatenessMs,
      now - lastTickAt - EVENT_LOOP_SAMPLE_INTERVAL_MS,
    );
    lastTickAt = now;
  };
  const interval = setInterval(sample, EVENT_LOOP_SAMPLE_INTERVAL_MS);
  interval.unref();
  return () => {
    clearInterval(interval);
    sample();
    span.setAttribute("session.lookup.duration_ms", performance.now() - startedAt);
    span.setAttribute(
      "session.event_loop.active_ms",
      performance.eventLoopUtilization(eventLoopStart).active,
    );
    span.setAttribute("session.event_loop.max_tick_lateness_ms", maxTickLatenessMs);
  };
}

function startUnsampledTiming(pool?: Pick<Database["$client"], "idleCount" | "waitingCount">) {
  const startedAt = performance.now();
  const eventLoopStart = performance.eventLoopUtilization();
  const poolIdleAtStart = pool?.idleCount;
  const poolWaitingAtStart = pool?.waitingCount;

  return (row?: z.infer<typeof sessionRowSchema>) => {
    const durationMs = performance.now() - startedAt;
    if (durationMs < 100) return;
    logger.info("session.slow_lookup", {
      durationMs,
      eventLoopActiveMs: performance.eventLoopUtilization(eventLoopStart).active,
      ...(pool ? { poolIdleAtStart, poolWaitingAtStart } : {}),
      ...(row
        ? {
            beforeStatementMs: Math.max(0, row.before_statement_ms),
            statementElapsedMs: Math.max(0, row.statement_elapsed_ms),
          }
        : {}),
    });
  };
}

/**
 * Finite reasons a presented session was rejected. `missing` means no session was presented;
 * revocation deletes rows, so an unknown or revoked session is `unrecognized_or_revoked`.
 */
export const sessionRejectionReasons = ["missing", "expired", "unrecognized_or_revoked"] as const;

/** Finite reason a presented session was rejected. */
export type SessionRejectionReason = (typeof sessionRejectionReasons)[number];

/** Discriminated result of the single session lookup underlying {@link validateSession}. */
export type SessionLookup =
  | { authenticatedAt?: Date; kind: "valid"; userId: string }
  | { kind: "rejected"; reason: Exclude<SessionRejectionReason, "missing"> };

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

/**
 * Look up a presented session token with one indexed query. Postgres evaluates
 * `expires_at > NOW()`, so a present-but-expired row is discriminated from a
 * missing row; revocation deletes rows, so a missing row is reported as
 * `unrecognized_or_revoked` rather than claiming the token was never issued.
 */
export async function lookupSession(
  db: Pick<Database, "execute"> & {
    $client?: Pick<Database["$client"], "idleCount" | "waitingCount">;
  },
  sessionId: string,
): Promise<SessionLookup> {
  const span = trace.getActiveSpan();
  const recordingSpan = span?.isRecording() ? span : undefined;
  const recordTiming = recordingSpan
    ? startSessionTiming(recordingSpan)
    : startUnsampledTiming(db.$client);

  let row: z.infer<typeof sessionRowSchema> | undefined;
  try {
    // Pre-Execute time can include lock waits for the autocommit lookup.
    const rows = await executeWithSchema(
      db,
      sessionRowSchema,
      sql`SELECT user_id, created_at, (expires_at > NOW()) AS not_expired,
          (EXTRACT(EPOCH FROM statement_timestamp() - transaction_timestamp()) * 1000)::double precision
            AS before_statement_ms,
          (EXTRACT(EPOCH FROM clock_timestamp() - statement_timestamp()) * 1000)::double precision
            AS statement_elapsed_ms
        FROM fitness.session
        WHERE id = ${sessionId}
        LIMIT 1`,
    );

    row = rows[0];
    if (!row) return { kind: "rejected", reason: "unrecognized_or_revoked" };
    if (recordingSpan !== undefined) {
      recordingSpan.setAttribute(
        "session.db.before_statement_ms",
        Math.max(0, row.before_statement_ms),
      );
      recordingSpan.setAttribute(
        "session.db.statement_elapsed_ms",
        Math.max(0, row.statement_elapsed_ms),
      );
    }
    if (!row.not_expired) return { kind: "rejected", reason: "expired" };
    return { authenticatedAt: new Date(row.created_at), kind: "valid", userId: row.user_id };
  } finally {
    recordTiming(row);
  }
}

/** Validate a session token. Returns userId if valid and not expired, null otherwise. */
export async function validateSession(
  db: Pick<Database, "execute">,
  sessionId: string,
): Promise<{ authenticatedAt?: Date; userId: string } | null> {
  const lookup = await lookupSession(db, sessionId);
  if (lookup.kind !== "valid") return null;
  return { authenticatedAt: lookup.authenticatedAt, userId: lookup.userId };
}

/** Delete a session (logout). */
export async function deleteSession(db: Database, sessionId: string): Promise<void> {
  await db.execute(sql`DELETE FROM fitness.session WHERE id = ${sessionId}`);
}
