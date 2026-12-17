import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createMockDatabase } from "../../../../src/providers/test-helpers.ts";
import { createPasswordResetToken } from "./password-reset.ts";

const mocks = vi.hoisted(() => ({
  loggerInfo: vi.fn(),
  executeWithSchema: vi.fn(),
  sendPlainTextEmail: vi.fn(),
  getPublicUrlBase: vi.fn(() => "https://app.example.test"),
  normalizeEmail: vi.fn((email: string) => email.trim().toLowerCase()),
  fence: vi.fn(),
  IdentityFenceError: class extends Error {},
}));

vi.mock("../logger.ts", () => ({
  logger: { info: mocks.loggerInfo, error: vi.fn(), warn: vi.fn() },
}));
vi.mock("../lib/typed-sql.ts", () => ({ executeWithSchema: mocks.executeWithSchema }));
vi.mock("../../../../src/email.ts", () => ({ sendPlainTextEmail: mocks.sendPlainTextEmail }));
vi.mock("../lib/public-url.ts", () => ({ getPublicUrlBase: mocks.getPublicUrlBase }));
vi.mock("./password.ts", () => ({ normalizeEmail: mocks.normalizeEmail }));
vi.mock("dofek/db/account-erasure", () => ({
  AccountErasureIdentityFencedError: mocks.IdentityFenceError,
  AccountErasureUserFencedError: class extends Error {},
  withAccountErasureUserAndIdentityWriteFence: mocks.fence,
}));

describe("createPasswordResetToken timing", () => {
  let clock: number;

  beforeEach(() => {
    vi.clearAllMocks();
    clock = 0;
    vi.spyOn(performance, "now").mockImplementation(() => clock);
    mocks.sendPlainTextEmail.mockResolvedValue(undefined);
    mocks.executeWithSchema.mockImplementation(async () => {
      clock += 10;
      return [{ email: "known@example.test", user_id: "user-id" }];
    });
    const transaction = {
      execute: vi.fn(async () => {
        clock += 10;
        return [];
      }),
    };
    mocks.fence.mockImplementation(async (_db, _userId, _identities, callback) => {
      clock += 10;
      const result = await callback(transaction);
      clock += 10; // fence completion includes transaction commit
      return result;
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  function expectTiming(serviceBand: string, databaseBand: string) {
    expect(mocks.loggerInfo.mock.calls).toEqual([
      [
        "password_reset_service_timing",
        { service_duration_ms: serviceBand, db_duration_ms: databaseBand },
      ],
    ]);
  }

  it("counts lookup and protected transaction time, but excludes slow email delivery", async () => {
    const { db } = createMockDatabase();
    mocks.sendPlainTextEmail.mockImplementation(async () => {
      clock += 600;
    });

    await expect(createPasswordResetToken(db, "known@example.test")).resolves.toEqual({
      sent: true,
    });

    expectTiming("500ms_or_more", "under_100ms");
  });

  it("counts lookup, fence, and commit when slow database time crosses 500ms at commit", async () => {
    const { db } = createMockDatabase();
    mocks.executeWithSchema.mockImplementationOnce(async () => {
      clock += 460;
      return [{ email: "known@example.test", user_id: "user-id" }];
    });

    await createPasswordResetToken(db, "known@example.test");

    expectTiming("500ms_or_more", "500ms_or_more");
  });

  it.each([
    [99, "under_100ms"],
    [100, "100_499ms"],
    [499, "100_499ms"],
    [500, "500ms_or_more"],
  ] as const)("uses the expected timing band at %i ms", async (duration, expectedBand) => {
    const { db } = createMockDatabase();
    mocks.executeWithSchema.mockImplementationOnce(async () => {
      clock += duration;
      return [];
    });

    await expect(createPasswordResetToken(db, "missing@example.test")).resolves.toEqual({
      sent: false,
    });

    expectTiming(expectedBand, expectedBand);
  });

  it("records safe timing bands when the account erasure fence rejects", async () => {
    const { db } = createMockDatabase();
    mocks.fence.mockRejectedValueOnce(new mocks.IdentityFenceError());

    await expect(createPasswordResetToken(db, "known@example.test")).resolves.toEqual({
      sent: false,
    });

    expectTiming("under_100ms", "under_100ms");
  });

  it("excludes email normalization time from the database band", async () => {
    const { db } = createMockDatabase();
    mocks.normalizeEmail.mockImplementationOnce((email) => {
      clock += 500;
      return email;
    });
    mocks.executeWithSchema.mockResolvedValueOnce([]);

    await expect(createPasswordResetToken(db, "missing@example.test")).resolves.toEqual({
      sent: false,
    });

    expectTiming("500ms_or_more", "under_100ms");
  });

  it("records service timing when public URL setup throws before database timing starts", async () => {
    const { db } = createMockDatabase();
    const error = new Error("public URL setup failure");
    mocks.getPublicUrlBase.mockImplementationOnce(() => {
      clock += 500;
      throw error;
    });

    await expect(createPasswordResetToken(db, "known@example.test")).rejects.toBe(error);

    expectTiming("500ms_or_more", "under_100ms");
  });

  it("records timing and preserves unexpected database errors", async () => {
    const { db } = createMockDatabase();
    const error = new Error("database failure");
    mocks.executeWithSchema.mockImplementation(async () => {
      clock += 10;
      throw error;
    });

    await expect(createPasswordResetToken(db, "known@example.test")).rejects.toBe(error);

    expectTiming("under_100ms", "under_100ms");
  });

  it("records timing and preserves delivery errors while excluding delivery time from database time", async () => {
    const { db } = createMockDatabase();
    const error = new Error("delivery failure");
    mocks.sendPlainTextEmail.mockImplementation(async () => {
      clock += 600;
      throw error;
    });

    await expect(createPasswordResetToken(db, "known@example.test")).rejects.toBe(error);

    expectTiming("500ms_or_more", "under_100ms");
  });
});
