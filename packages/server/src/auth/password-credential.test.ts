import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createMockDatabase } from "../../../../src/providers/test-helpers.ts";

const { mockVerifyPassword } = vi.hoisted(() => ({ mockVerifyPassword: vi.fn() }));

vi.mock("./password.ts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./password.ts")>();
  return { ...actual, verifyPassword: (...args: unknown[]) => mockVerifyPassword(...args) };
});

import { authenticatePasswordUser } from "./password-credential.ts";

describe("authenticatePasswordUser", () => {
  let clock: number;

  beforeEach(() => {
    clock = 100;
    vi.spyOn(performance, "now").mockImplementation(() => clock);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("verifies the password and reports distinct account lookup and verification durations", async () => {
    const { db, spies } = createMockDatabase();
    spies.execute.mockImplementation(async () => {
      clock += 6;
      return [{ user_id: "synthetic-user", password_hash: "synthetic-hash" }];
    });
    mockVerifyPassword.mockImplementation(() => {
      clock += 13;
      return true;
    });

    await expect(
      authenticatePasswordUser(db, " TEST@example.com ", "synthetic-password"),
    ).resolves.toEqual({
      userId: "synthetic-user",
      accountLookupMs: 6,
      passwordVerificationMs: 13,
    });

    expect(spies.execute).toHaveBeenCalledTimes(1);
    expect(mockVerifyPassword).toHaveBeenCalledWith("synthetic-password", "synthetic-hash");
  });
});
