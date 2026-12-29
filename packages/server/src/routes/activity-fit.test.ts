import { gzipSync } from "node:zlib";
import { AccountErasureUserFencedError } from "dofek/db/account-erasure";
import express from "express";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createActivityFitRouter } from "./activity-fit.ts";
import { postRawInProcess } from "./test-helpers.ts";

const mocks = vi.hoisted(() => ({ token: vi.fn(), queue: vi.fn(), captureException: vi.fn() }));
vi.mock("dofek/lib/error-reporting", () => ({ captureException: mocks.captureException }));
vi.mock("../mcp/token-repository.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../mcp/token-repository.ts")>()),
  validateMcpToken: mocks.token,
}));
vi.mock("./queue-activity-fit.ts", () => ({ queueActivityFit: mocks.queue }));
const owner = "00000000-0000-0000-0000-000000000001";
const db = { transaction: vi.fn(), execute: vi.fn() };
let app: express.Express;
const path = "/api/activities/fit";
const headers = {
  authorization: "Bearer dofek_mcp_token",
  "content-type": "application/octet-stream",
};

// Test the HTTP container boundary independently of the native activity validator.
function fitContainer(headerSize: number, dataSize = 1): Buffer {
  const body = Buffer.alloc(headerSize + dataSize + 2);
  body.writeUInt8(headerSize, 0);
  body.writeUInt32LE(dataSize, 4);
  body.write(".FIT", 8);
  return body;
}
const fit = fitContainer(12);

async function post(body = fit, requestHeaders: Record<string, string> = headers) {
  const response = await postRawInProcess(app, path, body, requestHeaders);
  return { status: response.status, body: response.body };
}

beforeEach(() => {
  app = express();
  app.use("/api/activities", createActivityFitRouter({ db }));
  vi.resetAllMocks();
  mocks.token.mockResolvedValue({ userId: owner, scopes: ["activity:write"] });
  mocks.queue.mockResolvedValue({ uploadId: "upload", state: "queued" });
});
afterEach(() => {
  vi.useRealTimers();
});

describe("raw FIT uploads", () => {
  it.each([12, 14])(
    "queues complete %s-byte header FIT containers for the authenticated user",
    async (headerSize) => {
      const body = fitContainer(headerSize);
      expect(await post(body, { ...headers, authorization: "Bearer dofek_mcp_token " })).toEqual({
        status: 202,
        body: { uploadId: "upload", state: "queued" },
      });
      expect(mocks.token).toHaveBeenCalledWith(db, "dofek_mcp_token");
      expect(mocks.queue).toHaveBeenCalledWith(db, owner, body, undefined);
    },
  );
  it("rejects invalid and absent bearer credentials", async () => {
    expect(await post(fit, { "content-type": "application/octet-stream" })).toEqual({
      status: 401,
      body: { error: "A Dofek personal bearer token is required." },
    });
    mocks.token.mockResolvedValue(null);
    expect(await post()).toEqual({
      status: 401,
      body: { error: "Invalid, revoked or expired Dofek token." },
    });
    expect(mocks.queue).not.toHaveBeenCalled();
  });
  it("rejects OAuth and session credentials and tokens without explicit upload permission", async () => {
    expect(await post(fit, { ...headers, authorization: "Bearer opaque-oauth-token" })).toEqual({
      status: 401,
      body: { error: "A Dofek personal bearer token is required." },
    });
    expect(mocks.token).not.toHaveBeenCalled();
    mocks.token.mockResolvedValue({ userId: owner, scopes: ["activity:read", "sync:write"] });
    expect(await post()).toEqual({
      status: 403,
      body: { error: "Token requires activity:write scope." },
    });
    expect(mocks.queue).not.toHaveBeenCalled();
  });
  it("reports token validation failures", async () => {
    const error = new Error("token store unavailable");
    mocks.token.mockRejectedValue(error);
    expect(await post()).toEqual({
      status: 500,
      body: { error: "Failed to validate Dofek token." },
    });
    expect(mocks.captureException).toHaveBeenCalledWith(error);
    expect(mocks.queue).not.toHaveBeenCalled();
  });
  it("rejects wrong media types and unsupported content encoding", async () => {
    expect(await post(fit, { ...headers, "content-type": "application/json" })).toEqual({
      status: 415,
      body: { error: "Use application/octet-stream." },
    });
    expect(await post(gzipSync(fit), { ...headers, "content-encoding": "gzip" })).toEqual({
      status: 415,
      body: { error: "Invalid FIT request body or size." },
    });
    expect(mocks.queue).not.toHaveBeenCalled();
  });
  it.each([
    ["empty body", Buffer.alloc(0)],
    ["short header", fit.subarray(0, 8)],
    ["unsupported header size", fitContainer(13)],
    ["empty declared data", fitContainer(12, 0)],
    ["incorrect signature", Buffer.from(fit).fill(0, 8, 12)],
    ["truncated data", fit.subarray(0, 14)],
    ["extra trailing data", Buffer.concat([fit, Buffer.alloc(1)])],
    ["concatenated containers", Buffer.concat([fit, fit])],
  ])("rejects %s", async (_label, body) => {
    expect(await post(body)).toEqual({
      status: 400,
      body: { error: "Expected one complete FIT file." },
    });
    expect(mocks.queue).not.toHaveBeenCalled();
  });
  it("rejects a mismatched HTTP content length", async () => {
    expect(await post(fit, { ...headers, "content-length": String(fit.length + 1) })).toEqual({
      status: 400,
      body: { error: "Invalid FIT request body or size." },
    });
    expect(mocks.queue).not.toHaveBeenCalled();
  });
  it("rejects oversized bodies", async () => {
    expect(await post(Buffer.alloc(16 * 1024 * 1024 + 1))).toEqual({
      status: 413,
      body: { error: "Invalid FIT request body or size." },
    });
    expect(mocks.queue).not.toHaveBeenCalled();
  });
  it("forwards unexpected body stream failures to the application error handler", async () => {
    const brokenApp = express();
    brokenApp.use((request, _response, next) => {
      request.setEncoding("utf8");
      next();
    });
    brokenApp.use("/api/activities", createActivityFitRouter({ db }));
    const downstream: express.ErrorRequestHandler = (_error, _request, response, _next) => {
      response.status(500).json({ error: "Application error" });
    };
    brokenApp.use(downstream);
    expect(await postRawInProcess(brokenApp, path, fit, headers)).toMatchObject({
      status: 500,
      body: { error: "Application error" },
    });
    expect(mocks.queue).not.toHaveBeenCalled();
  });
});

describe("upload results", () => {
  it.each([
    ["completed", 200],
    ["queued", 202],
    ["processing", 202],
    ["failed", 409],
  ])("reports %s uploads with status %s", async (state, status) => {
    mocks.queue.mockResolvedValue({ uploadId: "upload", state });
    expect(await post()).toEqual({ status, body: { uploadId: "upload", state } });
  });
  it.each([
    ["invalid", 400, "Expected a valid FIT activity."],
    ["rate-limited", 429, "Too many uploads; try again shortly."],
  ])("reports %s", async (result, status, error) => {
    mocks.queue.mockResolvedValue(result);
    expect(await post()).toEqual({ status, body: { error } });
  });
  it("rejects an upload while the owner's account is being deleted", async () => {
    mocks.queue.mockRejectedValue(new AccountErasureUserFencedError());
    expect(await post()).toEqual({
      status: 409,
      body: { error: "Account deletion is active for this user." },
    });
    expect(mocks.captureException).not.toHaveBeenCalled();
  });
  it("reports queue failures as retryable", async () => {
    const error = new Error("storage unavailable");
    mocks.queue.mockRejectedValue(error);
    expect(await post()).toEqual({
      status: 503,
      body: { error: "FIT upload could not be queued. Retry shortly." },
    });
    expect(mocks.captureException).toHaveBeenCalledWith(error);
  });
});

it("limits authenticated owners before reading additional request bodies", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  const startedAt = Date.now();
  for (let index = 0; index < 30; index++) {
    expect((await post()).status).toBe(202);
  }
  const response = await postRawInProcess(app, path, Buffer.alloc(16 * 1024 * 1024 + 1), {
    ...headers,
    authorization: "Bearer dofek_mcp_another_token",
  });
  expect(response).toMatchObject({
    status: 429,
    body: { error: "Too many uploads; try again shortly." },
    headers: { ratelimit: expect.stringContaining("limit=30") },
  });
  expect(response.headers["x-ratelimit-limit"]).toBeUndefined();
  expect(await post(fit, { ...headers, "content-type": "application/json" })).toEqual({
    status: 429,
    body: { error: "Too many uploads; try again shortly." },
  });
  expect(mocks.queue).toHaveBeenCalledTimes(30);
  const otherOwner = "00000000-0000-4000-8000-000000000002";
  mocks.token.mockResolvedValueOnce({ userId: otherOwner, scopes: ["activity:write"] });
  expect(
    (await post(fit, { ...headers, authorization: "Bearer dofek_mcp_other_owner" })).status,
  ).toBe(202);
  expect(mocks.queue).toHaveBeenLastCalledWith(db, otherOwner, fit, undefined);
  vi.setSystemTime(startedAt + 59_999);
  expect((await post()).status).toBe(429);
  vi.setSystemTime(startedAt + 60_000);
  expect((await post()).status).toBe(202);
});
