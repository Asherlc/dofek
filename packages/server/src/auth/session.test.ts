import { beforeEach, describe, expect, it, vi } from "vitest";
import { createSession, deleteSession, lookupSession, validateSession } from "./session.ts";

const mockExecute = vi.fn();

function createMockDb() {
  return { execute: mockExecute };
}

type MockDb = ReturnType<typeof createMockDb>;

describe("session", () => {
  let mockDb: MockDb;

  beforeEach(() => {
    vi.clearAllMocks();
    mockExecute.mockResolvedValue([]);
    mockDb = createMockDb();
  });

  describe("createSession", () => {
    it("inserts a session and returns session info", async () => {
      const result = await createSession(mockDb, "user-123");

      expect(mockExecute).toHaveBeenCalledTimes(1);
      expect(result.userId).toBe("user-123");
      expect(result.sessionId).toHaveLength(64); // 32 bytes = 64 hex chars
      expect(result.expiresAt).toBeInstanceOf(Date);
      // Expires ~30 days from now
      const thirtyDaysMs = 30 * 24 * 60 * 60 * 1000;
      const diff = result.expiresAt.getTime() - Date.now();
      expect(diff).toBeGreaterThan(thirtyDaysMs - 1000);
      expect(diff).toBeLessThanOrEqual(thirtyDaysMs);
    });

    it("generates unique session tokens", async () => {
      const result1 = await createSession(mockDb, "user-1");
      const result2 = await createSession(mockDb, "user-1");

      expect(result1.sessionId).not.toBe(result2.sessionId);
    });

    it("generates hex-only session tokens", async () => {
      const result = await createSession(mockDb, "user-1");
      expect(result.sessionId).toMatch(/^[0-9a-f]{64}$/);
    });
  });

  describe("validateSession", () => {
    it("returns userId when session is valid", async () => {
      const authenticatedAt = new Date("2026-07-26T12:00:00.000Z");
      mockExecute.mockResolvedValue([
        { user_id: "user-abc", created_at: authenticatedAt, not_expired: true },
      ]);

      const result = await validateSession(mockDb, "session-token");

      expect(result).toEqual({ authenticatedAt, userId: "user-abc" });
      expect(mockExecute).toHaveBeenCalledTimes(1);
    });

    it("returns null when no matching session exists", async () => {
      mockExecute.mockResolvedValue([]);

      const result = await validateSession(mockDb, "nonexistent");

      expect(result).toBeNull();
    });

    it("returns null when result set is empty", async () => {
      mockExecute.mockResolvedValue([]);

      const result = await validateSession(mockDb, "bad-session");

      expect(result).toBeNull();
    });

    it("returns null when Postgres reports the row as expired", async () => {
      mockExecute.mockResolvedValue([
        {
          user_id: "user-abc",
          created_at: new Date("2026-07-26T12:00:00.000Z"),
          not_expired: false,
        },
      ]);

      const result = await validateSession(mockDb, "expired-session");

      expect(result).toBeNull();
      expect(mockExecute).toHaveBeenCalledTimes(1);
    });
  });

  describe("lookupSession", () => {
    it("returns a valid lookup for a non-expired row with one query", async () => {
      const authenticatedAt = new Date("2026-07-26T12:00:00.000Z");
      mockExecute.mockResolvedValue([
        { user_id: "user-abc", created_at: authenticatedAt, not_expired: true },
      ]);

      const result = await lookupSession(mockDb, "session-token");

      expect(result).toEqual({ kind: "valid", authenticatedAt, userId: "user-abc" });
      expect(mockExecute).toHaveBeenCalledTimes(1);
    });

    it("discriminates an expired row without exposing its userId", async () => {
      mockExecute.mockResolvedValue([
        {
          user_id: "user-abc",
          created_at: new Date("2026-07-26T12:00:00.000Z"),
          not_expired: false,
        },
      ]);

      const result = await lookupSession(mockDb, "expired-session");

      expect(result).toEqual({ kind: "rejected", reason: "expired" });
      expect(mockExecute).toHaveBeenCalledTimes(1);
    });

    it("reports a missing row as unrecognized_or_revoked with one query", async () => {
      mockExecute.mockResolvedValue([]);

      const result = await lookupSession(mockDb, "deleted-or-unknown-session");

      expect(result).toEqual({ kind: "rejected", reason: "unrecognized_or_revoked" });
      expect(mockExecute).toHaveBeenCalledTimes(1);
    });

    it("fails closed when the row is malformed (missing not_expired)", async () => {
      mockExecute.mockResolvedValue([
        { user_id: "user-abc", created_at: new Date("2026-07-26T12:00:00.000Z") },
      ]);

      await expect(lookupSession(mockDb, "session-token")).rejects.toThrow();
    });
  });

  describe("deleteSession", () => {
    it("executes a DELETE query", async () => {
      await deleteSession(mockDb, "session-to-delete");

      expect(mockExecute).toHaveBeenCalledTimes(1);
    });
  });
});
