import { once } from "node:events";
import { createServer } from "node:http";
import {
  CompleteMultipartUploadCommand,
  ListObjectsV2Command,
  S3ServiceException,
} from "@aws-sdk/client-s3";
import type { NodeOptions } from "@sentry/node";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { captureException } from "./lib/error-reporting.ts";
import { initProductionSentry } from "./lib/sentry.ts";
import { createR2Client } from "./r2-storage.ts";

const { addUpstreamError, captureSentry, capturePostHog, initSentry } = vi.hoisted(() => ({
  addUpstreamError: vi.fn(),
  captureSentry: vi.fn().mockReturnValue("event-id"),
  capturePostHog: vi.fn(),
  initSentry: vi.fn<(options: NodeOptions) => void>(),
}));

vi.mock("@opentelemetry/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@opentelemetry/api")>()),
  metrics: {
    getMeter: () => ({
      createCounter: (name: string) => ({
        add: name === "external.http.server_errors" ? addUpstreamError : vi.fn(),
      }),
    }),
  },
}));
vi.mock("@sentry/node", () => ({ captureException: captureSentry, init: initSentry }));
vi.mock("./lib/posthog.ts", () => ({
  capturePostHogException: capturePostHog,
  initProductionPostHog: vi.fn(),
}));

const credentials = { accessKeyId: "access-key", secretAccessKey: "secret-key" };

async function serveStorage(
  statuses: readonly number[],
  successBody = "<ListBucketResult><IsTruncated>false</IsTruncated></ListBucketResult>",
) {
  const requests: string[] = [];
  const server = createServer((request, response) => {
    const status = statuses[requests.length] ?? statuses.at(-1) ?? 500;
    requests.push(request.url ?? "");
    response.writeHead(status, { "content-type": "application/xml" });
    const code = status === 403 ? "AccessDenied" : "InternalError";
    response.end(
      status === 200
        ? successBody
        : `<Error><Code>${code}</Code><Message>Storage request failed</Message></Error>`,
    );
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("Expected TCP address");
  const client = createR2Client({ ...credentials, endpoint: `http://127.0.0.1:${address.port}` });
  return {
    requests,
    complete: () =>
      client.send(
        new CompleteMultipartUploadCommand({
          Bucket: "dofek-imports",
          Key: "imports/example",
          UploadId: "upload",
          MultipartUpload: { Parts: [{ ETag: "etag", PartNumber: 1 }] },
        }),
      ),
    list: () =>
      client.send(new ListObjectsV2Command({ Bucket: "dofek-imports", Prefix: "imports/" })),
    async close() {
      client.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

describe("createR2Client", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubEnv("AWS_MAX_ATTEMPTS", "2");
  });

  afterEach(() => vi.unstubAllEnvs());

  it("uses path-style addressing for local HTTP-compatible object storage", () => {
    const client = createR2Client({
      ...credentials,
      endpoint: "http://account-erasure-minio:9000",
    });
    expect(client.config.forcePathStyle).toBe(true);
    client.destroy();
  });

  it("keeps virtual-host addressing for Cloudflare R2", () => {
    const client = createR2Client({
      ...credentials,
      endpoint: "https://account.r2.cloudflarestorage.com",
    });
    expect(client.config.forcePathStyle).toBe(false);
    client.destroy();
  });

  it("counts a terminal upstream 500 once and keeps it out of exception tracking", async () => {
    const storage = await serveStorage([500]);
    try {
      const error: unknown = await storage.list().catch((failure: unknown) => failure);
      expect(error).toBeInstanceOf(S3ServiceException);
      expect(error).toMatchObject({ $metadata: { httpStatusCode: 500, attempts: 2 } });
      expect(storage.requests).toHaveLength(2);

      const wrapper = new Error("Import cleanup failed", { cause: error });
      expect(captureException(wrapper)).toBeUndefined();
      expect(captureSentry).not.toHaveBeenCalled();
      expect(capturePostHog).not.toHaveBeenCalled();
      expect(addUpstreamError).toHaveBeenCalledExactlyOnceWith(1, {
        service: "cloudflare-r2",
        operation: "ListObjectsV2Command",
        status_code: 500,
      });

      expect(captureException(new AggregateError([error, wrapper]))).toBeUndefined();
      const mixed = new AggregateError([error, new Error("Database write failed")]);
      expect(captureException(mixed)).toBe("event-id");

      vi.stubEnv("DEPLOY_ENVIRONMENT", "production");
      initProductionSentry("https://key@sentry.example/456");
      const beforeSend = initSentry.mock.calls[0]?.[0].beforeSend;
      if (!beforeSend) throw new Error("Sentry beforeSend was not configured");
      const event = { type: undefined, message: "Import cleanup failed" };
      expect(beforeSend(event, { originalException: wrapper })).toBeNull();
      expect(beforeSend(event, { originalException: mixed })).toBe(event);
    } finally {
      await storage.close();
    }
  });

  it("does not count a transient 500 recovered by the SDK retry", async () => {
    const storage = await serveStorage([500, 200]);
    try {
      await expect(storage.list()).resolves.toMatchObject({ IsTruncated: false });
      expect(storage.requests).toHaveLength(2);
      expect(addUpstreamError).not.toHaveBeenCalled();
    } finally {
      await storage.close();
    }
  });

  it("keeps authorization errors reportable", async () => {
    const storage = await serveStorage([403]);
    try {
      const error: unknown = await storage.list().catch((failure: unknown) => failure);
      expect(error).toBeInstanceOf(S3ServiceException);
      expect(error).toMatchObject({ $metadata: { httpStatusCode: 403 } });
      expect(captureException(error)).toBe("event-id");
      expect(addUpstreamError).not.toHaveBeenCalled();
    } finally {
      await storage.close();
    }
  });

  it.each([
    new Error("Local SDK failure without a response"),
    Object.assign(new Error("Local SDK failure"), { $response: { statusCode: 503 } }),
    Object.defineProperty(new Error("Local SDK accessor failure"), "$response", {
      get() {
        throw new Error("Accessor must not be invoked");
      },
    }),
    "Local middleware rejection",
  ])("preserves a local SDK failure without a recorded wire response (%s)", async (failure) => {
    const client = createR2Client({
      ...credentials,
      endpoint: "http://127.0.0.1:1",
    });
    client.middlewareStack.add(() => () => Promise.reject(failure), {
      step: "build",
      name: "simulateLocalFailure",
    });
    try {
      await expect(client.send(new ListObjectsV2Command({ Bucket: "dofek-imports" }))).rejects.toBe(
        failure,
      );
      expect(captureException(failure)).toBe("event-id");
      expect(addUpstreamError).not.toHaveBeenCalled();
    } finally {
      client.destroy();
    }
  });

  it("keeps SDK-generated 503 errors from an HTTP 200 response reportable", async () => {
    const storage = await serveStorage(
      [200],
      "<Error><Code>InternalError</Code><Message>Storage rejected completion</Message></Error>",
    );
    try {
      const error = await storage.complete().catch((failure: unknown) => failure);
      expect(error).toMatchObject({ $metadata: { httpStatusCode: 503 } });
      expect(captureException(error)).toBe("event-id");
      expect(addUpstreamError).not.toHaveBeenCalled();
    } finally {
      await storage.close();
    }
  });
});
