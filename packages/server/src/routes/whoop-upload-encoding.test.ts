import { once } from "node:events";
import { gzipSync } from "node:zlib";
import { WHOOP_SENSOR_BATCH_BYTES } from "@dofek/providers/whoop-sensors";
import { TRPCError } from "@trpc/server";
import express from "express";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { logger } from "../logger.ts";
import { mountTrpcWithWhoopEncoding, whoopUploadResponseMeta } from "./whoop-upload-encoding.ts";

vi.mock("../logger.ts", () => ({ logger: { info: vi.fn() } }));

const uploadProcedures = [
  "inertialMeasurementUnitSync.pushSamples",
  "whoopBleSync.pushRealtimeData",
  "whoopBleSync.pushSensorRecords",
];
const uploadProcedure = "whoopBleSync.pushRealtimeData";
const sample = { deviceId: "unit-test", samples: [] };
const plain = JSON.stringify(sample);
const compressed = Uint8Array.from(gzipSync(plain));
const uploadAttemptId = "5469db30-09c7-4121-91de-65e8adfbe2a0";

async function post(
  procedure: string,
  body: string | Uint8Array<ArrayBuffer>,
  headers: Record<string, string> = {},
) {
  const app = express();
  const downstream = express.Router();
  downstream.post(/.*/, (req, res) => {
    if (req.get("x-test-close") === "true") {
      res.destroy();
      return;
    }
    const testReason = req.get("x-test-session-rejection-reason");
    if (testReason !== undefined) {
      res.locals.sessionRejectionReason = testReason;
    }
    const testStatus = Number(req.get("x-test-status"));
    if (testStatus === 401) {
      res.status(401).json({ error: "Not authenticated" });
      return;
    }
    res.json("body" in req ? { parsed: true, body: req.body } : { parsed: false });
  });
  mountTrpcWithWhoopEncoding(app, downstream);
  const server = app.listen(0, "127.0.0.1");
  try {
    await once(server, "listening");
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Expected a loopback port");
    const response = await fetch(`http://127.0.0.1:${address.port}/api/trpc/${procedure}`, {
      method: "POST",
      body,
      headers: { "content-type": "application/json", ...headers },
      signal: AbortSignal.timeout(5_000),
    });
    return { status: response.status, body: await response.json() };
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

describe("mountTrpcWithWhoopEncoding", () => {
  beforeEach(() => vi.clearAllMocks());

  it("correlates a completed response even when the gzip parser rejects the upload", async () => {
    const result = await post(uploadProcedure, plain, {
      "content-encoding": "gzip",
      "x-dofek-upload-attempt-id": uploadAttemptId.toUpperCase(),
      "cf-ray": "96d4aabfa949eda2-SJC",
    });

    expect(result.status).toBe(400);
    expect(logger.info).toHaveBeenCalledExactlyOnceWith(
      "[sensor-upload] upload_response",
      expect.objectContaining({
        event: "upload_response",
        procedure: uploadProcedure,
        uploadAttemptId,
        responseOutcome: "finished",
        httpStatus: 400,
        cfRay: "96d4aabfa949eda2-SJC",
        receivedAt: expect.any(String),
        elapsedMs: expect.any(Number),
      }),
    );
  });

  it("records a closed response before headers were sent", async () => {
    await expect(
      post(uploadProcedure, plain, {
        "x-dofek-upload-attempt-id": uploadAttemptId,
        "x-test-close": "true",
      }),
    ).rejects.toThrow();

    expect(logger.info).toHaveBeenCalledExactlyOnceWith(
      "[sensor-upload] upload_response",
      expect.objectContaining({ uploadAttemptId, responseOutcome: "closed_early" }),
    );
    expect(vi.mocked(logger.info).mock.calls[0]?.[1]).not.toHaveProperty("httpStatus");
  });

  it.each(["missing", "expired", "unrecognized_or_revoked"] as const)(
    "logs sessionRejectionReason %s only on a rejected WHOOP upload",
    async (sessionRejectionReason) => {
      const result = await post(uploadProcedure, plain, {
        "x-dofek-upload-attempt-id": uploadAttemptId,
        "x-test-status": "401",
        "x-test-session-rejection-reason": sessionRejectionReason,
        cookie: "session=do-not-log-this-token",
      });

      expect(result).toEqual({ status: 401, body: { error: "Not authenticated" } });
      expect(logger.info).toHaveBeenCalledExactlyOnceWith(
        "[sensor-upload] upload_response",
        expect.objectContaining({ uploadAttemptId, httpStatus: 401, sessionRejectionReason }),
      );
      expect(JSON.stringify(vi.mocked(logger.info).mock.calls)).not.toContain(
        "do-not-log-this-token",
      );
    },
  );

  it("omits sessionRejectionReason for successful and unclassified responses", async () => {
    await expect(
      post(uploadProcedure, plain, {
        "x-dofek-upload-attempt-id": uploadAttemptId,
        "x-test-session-rejection-reason": "expired",
      }),
    ).resolves.toMatchObject({ status: 200 });
    expect(vi.mocked(logger.info).mock.calls[0]?.[1]).not.toHaveProperty("sessionRejectionReason");

    vi.clearAllMocks();
    await expect(
      post(uploadProcedure, plain, {
        "x-dofek-upload-attempt-id": uploadAttemptId,
        "x-test-status": "401",
      }),
    ).resolves.toMatchObject({ status: 401 });
    expect(vi.mocked(logger.info).mock.calls[0]?.[1]).not.toHaveProperty("sessionRejectionReason");

    vi.clearAllMocks();
    await expect(
      post(uploadProcedure, plain, {
        "x-dofek-upload-attempt-id": uploadAttemptId,
        "x-test-status": "401",
        "x-test-session-rejection-reason": "do-not-log-this-token",
      }),
    ).resolves.toMatchObject({ status: 401 });
    expect(JSON.stringify(vi.mocked(logger.info).mock.calls)).not.toContain(
      "do-not-log-this-token",
    );
    expect(vi.mocked(logger.info).mock.calls[0]?.[1]).not.toHaveProperty("sessionRejectionReason");
  });

  it("ignores ambiguous attempt headers and unrelated requests", async () => {
    await expect(
      post(uploadProcedure, plain, {
        "x-dofek-upload-attempt-id": `${uploadAttemptId}, ${uploadAttemptId}`,
      }),
    ).resolves.toMatchObject({ status: 200 });
    await expect(
      post("sync.providers", plain, { "x-dofek-upload-attempt-id": uploadAttemptId }),
    ).resolves.toMatchObject({ status: 200 });
    expect(logger.info).not.toHaveBeenCalled();
  });

  it.each(uploadProcedures)("decodes gzip submitted to %s", async (procedure) => {
    const result = await post(procedure, compressed, { "content-encoding": "GZIP" });
    expect(result).toEqual({ status: 200, body: { parsed: true, body: sample } });
  });

  it("leaves ordinary JSON and unrelated procedures for the downstream handler", async () => {
    await expect(post(uploadProcedure, plain)).resolves.toEqual({
      status: 200,
      body: { parsed: false },
    });
    await expect(
      post("sync.providers", compressed, { "content-encoding": "gzip" }),
    ).resolves.toEqual({
      status: 200,
      body: { parsed: false },
    });
  });

  it("accepts the exact decoded byte limit and rejects one extra byte", async () => {
    const padding = "x".repeat(WHOOP_SENSOR_BATCH_BYTES - JSON.stringify({ data: "" }).length);
    const encode = (data: string) => Uint8Array.from(gzipSync(JSON.stringify({ data })));
    const headers = { "content-encoding": "gzip" };
    await expect(post(uploadProcedure, encode(padding), headers)).resolves.toEqual({
      status: 200,
      body: { parsed: true, body: { data: padding } },
    });
    await expect(post(uploadProcedure, encode(`${padding}x`), headers)).resolves.toEqual({
      status: 413,
      body: { error: "Compressed sensor upload exceeds 262144 bytes when decoded" },
    });
  });

  it("returns JSON errors for malformed gzip and an unsupported charset", async () => {
    await expect(post(uploadProcedure, plain, { "content-encoding": "gzip" })).resolves.toEqual({
      status: 400,
      body: { error: "Invalid compressed sensor upload" },
    });
    await expect(
      post(uploadProcedure, compressed, {
        "content-encoding": "gzip",
        "content-type": "application/json; charset=iso-8859-1",
      }),
    ).resolves.toEqual({
      status: 415,
      body: { error: "Invalid compressed sensor upload" },
    });
  });
});

describe("whoopUploadResponseMeta", () => {
  it.each(uploadProcedures)("advertises gzip for a successful single %s mutation", (procedure) => {
    const metadata = whoopUploadResponseMeta({ type: "mutation", paths: [procedure], errors: [] });
    expect(metadata.headers?.get("accept-encoding")).toBe("gzip");
  });

  it.each([
    { type: "query" as const, paths: [uploadProcedure], errors: [] },
    { type: "mutation" as const, paths: ["sync.providers"], errors: [] },
    { type: "mutation" as const, paths: [uploadProcedure, uploadProcedure], errors: [] },
    { type: "mutation" as const, paths: undefined, errors: [] },
    {
      type: "mutation" as const,
      paths: [uploadProcedure],
      errors: [new TRPCError({ code: "UNAUTHORIZED" })],
    },
  ])("omits the capability for $type with paths $paths and errors $errors", (metadata) => {
    expect(whoopUploadResponseMeta(metadata)).toEqual({});
  });
});
