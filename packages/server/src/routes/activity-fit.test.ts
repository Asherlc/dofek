import express from "express";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createActivityFitRouter } from "./activity-fit.ts";
import { postRawInProcess } from "./test-helpers.ts";

const mocks = vi.hoisted(() => ({ token: vi.fn(), queue: vi.fn() }));
vi.mock("../mcp/token-repository.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../mcp/token-repository.ts")>()),
  validateMcpToken: mocks.token,
}));
vi.mock("./queue-activity-fit.ts", () => ({ queueActivityFit: mocks.queue }));
const owner = "00000000-0000-0000-0000-000000000001";
const db = { transaction: vi.fn(), execute: vi.fn() };
const app = express();
app.use("/api/activities", createActivityFitRouter({ db }));
const path = "/api/activities/fit";
const headers = {
  authorization: "Bearer dofek_mcp_token",
  "content-type": "application/octet-stream",
};
// A minimal single FIT container. The native activity validator is exercised separately.
const fit = Buffer.from([12, 16, 0, 0, 1, 0, 0, 0, 46, 70, 73, 84, 0, 0, 0]);

beforeEach(() => {
  vi.resetAllMocks();
  mocks.token.mockResolvedValue({ userId: owner, scopes: ["activity:write"] });
  mocks.queue.mockResolvedValue({ uploadId: "upload", state: "queued" });
});

describe("raw FIT uploads", () => {
  it("queues bytes for the authenticated user", async () => {
    expect(await postRawInProcess(app, path, fit, headers)).toMatchObject({
      status: 202,
      body: { uploadId: "upload", state: "queued" },
    });
    expect(mocks.queue).toHaveBeenCalledWith(db, owner, fit);
  });
  it("rejects invalid and absent bearer credentials", async () => {
    expect((await postRawInProcess(app, path, fit, { ...headers, authorization: "" })).status).toBe(
      401,
    );
    mocks.token.mockResolvedValue(null);
    expect((await postRawInProcess(app, path, fit, headers)).status).toBe(401);
    expect(mocks.queue).not.toHaveBeenCalled();
  });
  it("rejects OAuth and session credentials and tokens without explicit upload permission", async () => {
    expect(
      (
        await postRawInProcess(app, path, fit, {
          ...headers,
          authorization: "Bearer opaque-oauth-token",
        })
      ).status,
    ).toBe(401);
    expect(mocks.token).not.toHaveBeenCalled();
    mocks.token.mockResolvedValue({ userId: owner, scopes: ["activity:read", "sync:write"] });
    expect((await postRawInProcess(app, path, fit, headers)).status).toBe(403);
    expect(mocks.queue).not.toHaveBeenCalled();
  });
  it("rejects wrong media types, empty and malformed bodies", async () => {
    expect(
      (await postRawInProcess(app, path, fit, { ...headers, "content-type": "application/json" }))
        .status,
    ).toBe(415);
    expect((await postRawInProcess(app, path, Buffer.alloc(0), headers)).status).toBe(400);
    expect((await postRawInProcess(app, path, Buffer.from("invalid"), headers)).status).toBe(400);
    expect(mocks.queue).not.toHaveBeenCalled();
  });
  it("rejects oversized bodies", async () => {
    expect(
      (await postRawInProcess(app, path, Buffer.alloc(16 * 1024 * 1024 + 1), headers)).status,
    ).toBe(413);
    expect(mocks.queue).not.toHaveBeenCalled();
  });
});

describe("upload results", () => {
  it.each([
    ["completed", 200],
    ["queued", 202],
    ["processing", 202],
    ["failed", 409],
  ] as const)("reports %s uploads with status %s", async (state, status) => {
    mocks.queue.mockResolvedValue({ uploadId: "upload", state });
    expect(await postRawInProcess(app, path, fit, headers)).toMatchObject({
      status,
      body: { uploadId: "upload", state },
    });
  });
  it.each([
    ["invalid", 400],
    ["rate-limited", 429],
  ] as const)("reports %s", async (result, status) => {
    mocks.queue.mockResolvedValue(result);
    expect((await postRawInProcess(app, path, fit, headers)).status).toBe(status);
  });
  it("reports queue failures as retryable", async () => {
    mocks.queue.mockRejectedValue(new Error("storage unavailable"));
    expect((await postRawInProcess(app, path, fit, headers)).status).toBe(503);
  });
});
