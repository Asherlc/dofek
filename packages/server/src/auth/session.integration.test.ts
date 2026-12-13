import { sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { setupTestDatabase, type TestContext } from "../../../../src/db/test-helpers.ts";
import { createSession, deleteSession, lookupSession, validateSession } from "./session.ts";

const TEST_USER_ID = "00000000-0000-0000-0000-000000000001";
const SECOND_TEST_USER_ID = "00000000-0000-0000-0000-000000000002";

describe("Auth session (integration)", () => {
  let ctx: TestContext;

  beforeAll(async () => {
    ctx = await setupTestDatabase();
  }, 120_000);

  afterAll(async () => {
    await ctx?.cleanup();
  });

  beforeEach(async () => {
    await ctx.db.execute(sql`DELETE FROM fitness.session`);
  });

  describe("createSession", () => {
    it("creates a session and returns sessionId, userId, and expiresAt", async () => {
      const result = await createSession(ctx.db, TEST_USER_ID);

      expect(result.sessionId).toBeDefined();
      expect(result.sessionId).toHaveLength(64); // 32 bytes hex
      expect(result.userId).toBe(TEST_USER_ID);
      expect(result.expiresAt).toBeInstanceOf(Date);
      expect(result.expiresAt.getTime()).toBeGreaterThan(Date.now());
    });

    it("creates unique session tokens for each call", async () => {
      const session1 = await createSession(ctx.db, TEST_USER_ID);
      const session2 = await createSession(ctx.db, TEST_USER_ID);

      expect(session1.sessionId).not.toBe(session2.sessionId);
    });

    it("persists session in the database", async () => {
      const session = await createSession(ctx.db, TEST_USER_ID);

      const rows = await ctx.db.execute<{ id: string; user_id: string }>(
        sql`SELECT id, user_id FROM fitness.session WHERE id = ${session.sessionId}`,
      );
      expect(rows.length).toBe(1);
      expect(rows[0]?.user_id).toBe(TEST_USER_ID);
    });
  });

  describe("validateSession", () => {
    it("returns userId for a valid, non-expired session", async () => {
      const session = await createSession(ctx.db, TEST_USER_ID);

      const result = await validateSession(ctx.db, session.sessionId);

      expect(result).not.toBeNull();
      expect(result?.userId).toBe(TEST_USER_ID);
    });

    it("returns null for a non-existent session", async () => {
      const result = await validateSession(ctx.db, "nonexistent-session-token");
      expect(result).toBeNull();
    });

    it("isolates concurrent sessions per user and revoking one leaves the other valid", async () => {
      await ctx.db.execute(
        sql`INSERT INTO fitness.user_profile (id, name)
            VALUES (${SECOND_TEST_USER_ID}, 'Second Test User')
            ON CONFLICT (id) DO NOTHING`,
      );
      const first = await createSession(ctx.db, TEST_USER_ID);
      const second = await createSession(ctx.db, SECOND_TEST_USER_ID);

      const [firstResult, secondResult] = await Promise.all([
        validateSession(ctx.db, first.sessionId),
        validateSession(ctx.db, second.sessionId),
      ]);

      expect(firstResult?.userId).toBe(TEST_USER_ID);
      expect(secondResult?.userId).toBe(SECOND_TEST_USER_ID);
      expect(firstResult?.authenticatedAt).toBeInstanceOf(Date);
      expect(secondResult?.authenticatedAt).toBeInstanceOf(Date);

      await deleteSession(ctx.db, second.sessionId);

      await expect(validateSession(ctx.db, second.sessionId)).resolves.toBeNull();
      expect((await validateSession(ctx.db, first.sessionId))?.userId).toBe(TEST_USER_ID);
    });

    it("returns null for an expired session", async () => {
      // Insert a session that expired in the past
      const expiredSessionId = `expired-session-${Date.now().toString(16)}`;
      await ctx.db.execute(
        sql`INSERT INTO fitness.session (id, user_id, expires_at)
            VALUES (${expiredSessionId}, ${TEST_USER_ID}, ${new Date("2020-01-01").toISOString()})`,
      );

      const result = await validateSession(ctx.db, expiredSessionId);
      expect(result).toBeNull();
    });
  });

  describe("lookupSession", () => {
    it("returns a valid lookup for a non-expired session", async () => {
      const session = await createSession(ctx.db, TEST_USER_ID);

      const result = await lookupSession(ctx.db, session.sessionId);

      expect(result.kind).toBe("valid");
      if (result.kind === "valid") {
        expect(result.userId).toBe(TEST_USER_ID);
        expect(result.authenticatedAt).toBeInstanceOf(Date);
      }
    });

    it("discriminates a session expired by Postgres time, not the JS clock", async () => {
      const postgresExpiredSessionId = `pg-expired-session-${Date.now().toString(16)}`;
      await ctx.db.execute(
        sql`INSERT INTO fitness.session (id, user_id, expires_at)
            VALUES (${postgresExpiredSessionId}, ${TEST_USER_ID}, NOW() - INTERVAL '1 minute')`,
      );

      const result = await lookupSession(ctx.db, postgresExpiredSessionId);

      expect(result).toEqual({ kind: "rejected", reason: "expired" });
      await expect(validateSession(ctx.db, postgresExpiredSessionId)).resolves.toBeNull();
    });

    it("accepts a session expiring in the Postgres future", async () => {
      const postgresValidSessionId = `pg-valid-session-${Date.now().toString(16)}`;
      await ctx.db.execute(
        sql`INSERT INTO fitness.session (id, user_id, expires_at)
            VALUES (${postgresValidSessionId}, ${TEST_USER_ID}, NOW() + INTERVAL '1 hour')`,
      );

      const result = await lookupSession(ctx.db, postgresValidSessionId);

      expect(result.kind).toBe("valid");
    });

    it("returns unrecognized_or_revoked for a never-created session", async () => {
      const result = await lookupSession(ctx.db, "never-created-session-token");

      expect(result).toEqual({ kind: "rejected", reason: "unrecognized_or_revoked" });
    });

    it("returns unrecognized_or_revoked after the row is deleted (revocation)", async () => {
      const session = await createSession(ctx.db, TEST_USER_ID);
      await deleteSession(ctx.db, session.sessionId);

      const result = await lookupSession(ctx.db, session.sessionId);

      expect(result).toEqual({ kind: "rejected", reason: "unrecognized_or_revoked" });
      await expect(validateSession(ctx.db, session.sessionId)).resolves.toBeNull();
    });
  });

  describe("deleteSession", () => {
    it("removes the session from the database", async () => {
      const session = await createSession(ctx.db, TEST_USER_ID);

      await deleteSession(ctx.db, session.sessionId);

      const result = await validateSession(ctx.db, session.sessionId);
      expect(result).toBeNull();
    });

    it("does not throw when deleting a non-existent session", async () => {
      await expect(deleteSession(ctx.db, "nonexistent-token")).resolves.not.toThrow();
    });
  });
});
