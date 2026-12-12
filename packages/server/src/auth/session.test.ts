import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  createSession,
  deleteSession,
  validateSession,
  validateSessionWithReason,
} from "./session.ts";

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
        { user_id: "user-abc", created_at: authenticatedAt, is_valid: true },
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
  });

  describe("validateSessionWithReason", () => {
    it("returns session and no reason when valid", async () => {
      const authenticatedAt = new Date("2026-07-26T12:00:00.000Z");
      mockExecute.mockResolvedValue([
        { user_id: "user-abc", created_at: authenticatedAt, is_valid: true },
      ]);

      const result = await validateSessionWithReason(mockDb, "valid-session");

      expect(result).toEqual({
        session: { authenticatedAt, userId: "user-abc" },
        reason: null,
      });
      expect(mockExecute).toHaveBeenCalledTimes(1);
    });

    it("returns expired reason when session exists but is expired", async () => {
      const authenticatedAt = new Date("2026-07-26T12:00:00.000Z");
      mockExecute.mockResolvedValue([
        { user_id: "user-abc", created_at: authenticatedAt, is_valid: false },
      ]);

      const result = await validateSessionWithReason(mockDb, "expired-session");

      expect(result).toEqual({
        session: null,
        reason: "expired",
      });
      expect(mockExecute).toHaveBeenCalledTimes(1);
    });

    it("returns unknown_or_revoked reason when session does not exist", async () => {
      mockExecute.mockResolvedValue([]);

      const result = await validateSessionWithReason(mockDb, "nonexistent-session");

      expect(result).toEqual({
        session: null,
        reason: "unknown_or_revoked",
      });
      expect(mockExecute).toHaveBeenCalledTimes(1);
    });

    it("fails closed when the row is malformed (missing is_valid)", async () => {
      mockExecute.mockResolvedValue([
        { user_id: "user-abc", created_at: new Date("2026-07-26T12:00:00.000Z") },
      ]);

      await expect(validateSessionWithReason(mockDb, "session-token")).rejects.toThrow();
    });
  });

  describe("deleteSession", () => {
    it("executes a DELETE query", async () => {
      await deleteSession(mockDb, "session-to-delete");

      expect(mockExecute).toHaveBeenCalledTimes(1);
    });
  });
});
