import { beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { identifyUser, resetUser } from "./telemetry";
import { createTrpcFetch } from "./trpc-fetch";

const mockCaptureException = vi.hoisted(() => vi.fn());
const mockLogInfo = vi.hoisted(() => vi.fn());
const mockLogWarn = vi.hoisted(() => vi.fn());

vi.mock("./telemetry", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./telemetry")>()),
  captureException: mockCaptureException,
  logger: { info: mockLogInfo, warn: mockLogWarn },
}));

describe("createTrpcFetch", () => {
  beforeEach(() => {
    resetUser();
    mockCaptureException.mockClear();
    mockLogInfo.mockClear();
    mockLogWarn.mockClear();
  });

  it("throws an actionable error when tRPC receives a non-JSON response", async () => {
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(
      new Response("payload too large", {
        status: 413,
        statusText: "Payload Too Large",
        headers: { "content-type": "text/plain" },
      }),
    );
    const trpcFetch = createTrpcFetch(fetchImpl);

    await expect(
      trpcFetch("https://dofek.test/api/trpc/whoopBleSync.pushRealtimeData"),
    ).rejects.toThrow(
      "Non-JSON tRPC response from whoopBleSync.pushRealtimeData: 413 Payload Too Large, content-type text/plain, payload too large",
    );
  });

  it("throws a typed HTTP failure for an HTML 502 before body diagnostics", async () => {
    const { HttpResponseError, classifyHandledFailure } = await import(
      "@dofek/telemetry/handled-failure"
    );
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(
      new Response("<html>Bad Gateway</html>", {
        status: 502,
        statusText: "Bad Gateway",
        headers: { "content-type": "text/html" },
      }),
    );
    const trpcFetch = createTrpcFetch(fetchImpl);

    let thrown: unknown;
    try {
      await trpcFetch("https://dofek.test/api/trpc/processing.status", {
        headers: { "x-dofek-upload-id": "11111111-1111-4111-8111-111111111111" },
      });
    } catch (error: unknown) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(HttpResponseError);
    expect(classifyHandledFailure(thrown)).toBe("http_5xx");
    expect(mockLogInfo).toHaveBeenCalledWith(
      "whoop-ble",
      "upload_http_response",
      expect.objectContaining({ httpStatus: 502 }),
    );
    expect(mockCaptureException).not.toHaveBeenCalled();
  });

  it("passes structured tRPC 5xx envelopes through with body intact", async () => {
    const envelope = { error: { code: -32603, message: "INTERNAL_SERVER_ERROR" } };
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(
      new Response(JSON.stringify(envelope), {
        status: 500,
        headers: { "content-type": "application/json" },
      }),
    );
    const trpcFetch = createTrpcFetch(fetchImpl);

    const response = await trpcFetch("https://dofek.test/api/trpc/processing.status");
    await expect(response.json()).resolves.toEqual(envelope);
  });

  it("keeps the diagnostic error when the body preview cannot be read", async () => {
    const response = new Response("payload too large", {
      status: 413,
      statusText: "Payload Too Large",
      headers: { "content-type": "text/plain" },
    });
    const previewError = new Error("clone failed");
    vi.spyOn(response, "clone").mockImplementation(() => {
      throw previewError;
    });
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(response);
    const trpcFetch = createTrpcFetch(fetchImpl);

    await expect(
      trpcFetch("https://dofek.test/api/trpc/whoopBleSync.pushRealtimeData"),
    ).rejects.toThrow(
      "Non-JSON tRPC response from whoopBleSync.pushRealtimeData: 413 Payload Too Large, content-type text/plain, body preview unavailable",
    );
    expect(mockCaptureException).toHaveBeenCalledWith(previewError, {
      source: "trpc-response-body-preview",
    });
  });

  it("handles relative tRPC URLs in diagnostic errors", async () => {
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(
      new Response("payload too large", {
        status: 413,
        statusText: "Payload Too Large",
        headers: { "content-type": "text/plain" },
      }),
    );
    const trpcFetch = createTrpcFetch(fetchImpl);

    await expect(trpcFetch("/api/trpc/whoopBleSync.pushRealtimeData")).rejects.toThrow(
      "Non-JSON tRPC response from whoopBleSync.pushRealtimeData: 413 Payload Too Large, content-type text/plain, payload too large",
    );
  });

  it("reports absent content type without using an empty string sentinel", async () => {
    const responseBody = new TextEncoder().encode("payload too large");
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(
      new Response(responseBody, {
        status: 413,
        statusText: "Payload Too Large",
      }),
    );
    const trpcFetch = createTrpcFetch(fetchImpl);

    await expect(
      trpcFetch("https://dofek.test/api/trpc/whoopBleSync.pushRealtimeData"),
    ).rejects.toThrow(
      "Non-JSON tRPC response from whoopBleSync.pushRealtimeData: 413 Payload Too Large, content-type absent, payload too large",
    );
  });

  it("throws an actionable error when tRPC receives an empty JSON response", async () => {
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(
      new Response(null, {
        status: 204,
        statusText: "No Content",
        headers: { "content-type": "application/json" },
      }),
    );
    const trpcFetch = createTrpcFetch(fetchImpl);

    const response = await trpcFetch("https://dofek.test/api/trpc/processing.status");

    await expect(response.json()).rejects.toThrow(
      "The server returned an empty response for processing.status: 204 No Content, content-type application/json",
    );
  });

  it("classifies empty JSON bodies without content-length as empty responses", async () => {
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(
      new Response("  ", {
        status: 200,
        statusText: "OK",
        headers: { "content-type": "application/json" },
      }),
    );
    const trpcFetch = createTrpcFetch(fetchImpl);

    const response = await trpcFetch("https://dofek.test/api/trpc/processing.status");

    await expect(response.json()).rejects.toThrow(
      "The server returned an empty response for processing.status: 200 OK, content-type application/json",
    );
  });

  it("replaces JSON parser errors with the tRPC path and response status", async () => {
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(
      new Response("{", {
        status: 200,
        statusText: "OK",
        headers: { "content-type": "application/json" },
      }),
    );
    const trpcFetch = createTrpcFetch(fetchImpl);

    const response = await trpcFetch("https://dofek.test/api/trpc/processing.status");

    let thrownError: unknown;
    try {
      await response.json();
    } catch (error) {
      thrownError = error;
    }

    expect(thrownError).toBeInstanceOf(Error);
    if (!(thrownError instanceof Error)) throw new Error("Expected an Error");
    expect(thrownError.message).toBe(
      "The server returned an invalid response for processing.status: 200 OK, content-type application/json",
    );
    expect(thrownError.cause).toBeInstanceOf(SyntaxError);
    expect(mockCaptureException).toHaveBeenCalledWith(thrownError, {});
  });

  it("passes JSON responses through unchanged", async () => {
    const response = new Response(JSON.stringify({ result: { data: { json: { inserted: 1 } } } }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(response);
    const trpcFetch = createTrpcFetch(fetchImpl);

    await expect(
      trpcFetch("https://dofek.test/api/trpc/whoopBleSync.pushRealtimeData"),
    ).resolves.toBe(response);
    expect(mockLogWarn).not.toHaveBeenCalled();
  });

  it("warns with safe metadata when the fetch request rejects", async () => {
    const requestError = new Error("Network request failed");
    const fetchImpl = vi.fn<typeof fetch>().mockRejectedValue(requestError);
    const trpcFetch = createTrpcFetch(fetchImpl);

    const canParse = vi.spyOn(URL, "canParse").mockImplementation(() => {
      throw new Error("The native URL implementation has no canParse method");
    });
    try {
      await expect(
        trpcFetch(
          "https://dofek.test/api/trpc/insights.compute,processing.status?batch=1&input=%7B%7D",
        ),
      ).rejects.toBe(requestError);
    } finally {
      canParse.mockRestore();
    }

    expect(mockLogWarn).toHaveBeenCalledWith(
      "trpc",
      "trpc_request_failed",
      expect.objectContaining({
        trpcProcedures: "insights.compute,processing.status",
        phase: "request",
        elapsedMs: expect.any(Number),
      }),
    );
    const metadata = z.record(z.string(), z.unknown()).parse(mockLogWarn.mock.calls[0]?.[2]);
    expect(metadata).not.toHaveProperty("trpcPath");
    expect(JSON.stringify(metadata)).not.toContain("https://");
    expect(JSON.stringify(metadata)).not.toContain("input=");
  });

  it("omits procedure metadata for invalid or non-tRPC request URLs", async () => {
    const requestError = new Error("Network request failed");
    const fetchImpl = vi.fn<typeof fetch>().mockRejectedValue(requestError);
    const trpcFetch = createTrpcFetch(fetchImpl);

    await expect(trpcFetch("https://dofek.test/not-trpc/insights.compute")).rejects.toBe(
      requestError,
    );
    await expect(trpcFetch("http://[::1")).rejects.toBe(requestError);

    for (const call of mockLogWarn.mock.calls) {
      expect(call[0]).toBe("trpc");
      expect(call[1]).toBe("trpc_request_failed");
      const metadata = z.record(z.string(), z.unknown()).parse(call[2]);
      expect(metadata).toMatchObject({ phase: "request" });
      expect(metadata).not.toHaveProperty("trpcProcedures");
      expect(metadata).not.toHaveProperty("trpcPath");
      expect(JSON.stringify(metadata)).not.toContain("not-trpc");
      expect(JSON.stringify(metadata)).not.toContain("[::1");
    }
    expect(mockCaptureException).not.toHaveBeenCalled();
  });

  it("preserves the transport rejection if the diagnostic logger throws", async () => {
    const requestError = new Error("Network request failed");
    const trpcFetch = createTrpcFetch(vi.fn<typeof fetch>().mockRejectedValue(requestError));
    mockLogWarn.mockImplementationOnce(() => {
      throw new Error("Diagnostic logger failed");
    });

    await expect(trpcFetch("/api/trpc/insights.compute")).rejects.toBe(requestError);
  });

  it("warns with safe metadata when reading the JSON body rejects", async () => {
    const bodyError = new Error("body stream interrupted");
    const response = new Response(null, {
      status: 200,
      headers: { "content-type": "application/json" },
    });
    vi.spyOn(response, "text").mockRejectedValue(bodyError);
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(response);
    const trpcFetch = createTrpcFetch(fetchImpl);

    const result = await trpcFetch("https://dofek.test/api/trpc/insights.compute");
    await expect(result.json()).rejects.toBe(bodyError);

    expect(mockLogWarn).toHaveBeenCalledWith(
      "trpc",
      "trpc_request_failed",
      expect.objectContaining({
        trpcProcedures: "insights.compute",
        phase: "response_body",
        elapsedMs: expect.any(Number),
      }),
    );
    expect(mockCaptureException).not.toHaveBeenCalled();
  });

  it("does not warn for caller-cancelled request when session is current", async () => {
    identifyUser({ id: "first-account", name: "First User", email: null });
    const abortError = Object.assign(new Error("Aborted"), { name: "AbortError" });
    const controller = new AbortController();
    const fetchImpl = vi.fn<typeof fetch>().mockRejectedValue(abortError);
    const trpcFetch = createTrpcFetch(fetchImpl);

    controller.abort();
    await expect(
      trpcFetch("https://dofek.test/api/trpc/insights.compute", { signal: controller.signal }),
    ).rejects.toBe(abortError);

    expect(mockLogWarn).not.toHaveBeenCalled();
    expect(mockCaptureException).not.toHaveBeenCalled();
  });

  it("does not warn for a rejection from a retired session", async () => {
    identifyUser({ id: "first-account", name: "First User", email: null });
    const requestError = new Error("Network request failed");
    let rejectFetch: ((error: unknown) => void) | undefined;
    const fetchImpl = vi.fn<typeof fetch>().mockImplementation(
      () =>
        new Promise<Response>((_resolve, reject) => {
          rejectFetch = reject;
        }),
    );
    const trpcFetch = createTrpcFetch(fetchImpl);
    const request = trpcFetch("https://dofek.test/api/trpc/insights.compute");

    await vi.waitFor(() => {
      expect(rejectFetch).toBeTypeOf("function");
    });
    identifyUser({ id: "second-account", name: "Second User", email: null });
    rejectFetch?.(requestError);

    await expect(request).rejects.toBe(requestError);
    expect(mockLogWarn).not.toHaveBeenCalled();
    expect(mockCaptureException).not.toHaveBeenCalled();
  });

  it("inherits an aborted Request signal when the override is null", async () => {
    const abortError = Object.assign(new Error("Aborted"), { name: "AbortError" });
    const controller = new AbortController();
    const request = new Request("https://dofek.test/api/trpc/insights.compute", {
      signal: controller.signal,
    });
    controller.abort();
    const trpcFetch = createTrpcFetch(vi.fn<typeof fetch>().mockRejectedValue(abortError));

    await expect(trpcFetch(request, { signal: null })).rejects.toBe(abortError);
    expect(mockLogWarn).not.toHaveBeenCalled();
  });

  it("does not warn for retired-session response body rejection when caller cancelled", async () => {
    identifyUser({ id: "first-account", name: "First User", email: null });
    const abortError = Object.assign(new Error("Aborted"), { name: "AbortError" });
    const controller = new AbortController();
    const response = new Response(null, {
      status: 200,
      headers: { "content-type": "application/json" },
    });
    let rejectBody: ((error: unknown) => void) | undefined;
    vi.spyOn(response, "text").mockImplementation(
      () =>
        new Promise<string>((_resolve, reject) => {
          rejectBody = reject;
        }),
    );
    const trpcFetch = createTrpcFetch(vi.fn<typeof fetch>().mockResolvedValue(response));
    const result = await trpcFetch("https://dofek.test/api/trpc/insights.compute", {
      signal: controller.signal,
    });
    const body = result.json();

    await vi.waitFor(() => {
      expect(rejectBody).toBeTypeOf("function");
    });
    controller.abort();
    identifyUser({ id: "second-account", name: "Second User", email: null });
    rejectBody?.(abortError);

    await expect(body).rejects.toBe(abortError);
    expect(mockLogWarn).not.toHaveBeenCalled();
    expect(mockCaptureException).not.toHaveBeenCalled();
  });

  it("records actual HTTP status with upload correlation before response diagnostics", async () => {
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(
      new Response("payload too large", {
        status: 413,
        headers: { "content-type": "text/plain" },
      }),
    );
    const trpcFetch = createTrpcFetch(fetchImpl);

    await expect(
      trpcFetch("https://dofek.test/api/trpc/whoopBleSync.pushRealtimeData", {
        headers: { "x-dofek-upload-id": "11111111-1111-4111-8111-111111111111" },
      }),
    ).rejects.toThrow("413");

    expect(mockLogInfo).toHaveBeenCalledWith(
      "whoop-ble",
      "upload_http_response",
      expect.objectContaining({
        event: "upload_http_response",
        batchId: "11111111-1111-4111-8111-111111111111",
        httpStatus: 413,
        elapsedMs: expect.any(Number),
      }),
    );
  });

  it.each(["different-account", "logged-out", "same-account-new-session"])(
    "retires pending upload response telemetry after the session changes (%s)",
    async (transition) => {
      identifyUser({ id: "first-account", name: "First User", email: null });
      let resolveResponse: ((response: Response) => void) | undefined;
      const fetchImpl = vi.fn<typeof fetch>().mockImplementation(
        () =>
          new Promise<Response>((resolve) => {
            resolveResponse = resolve;
          }),
      );
      const trpcFetch = createTrpcFetch(fetchImpl);
      const request = trpcFetch("https://dofek.test/api/trpc/whoopBleSync.pushRealtimeData", {
        headers: { "x-dofek-upload-id": "11111111-1111-4111-8111-111111111111" },
      });

      if (transition === "different-account") {
        identifyUser({ id: "second-account", name: "Current User", email: null });
      } else {
        resetUser();
        if (transition === "same-account-new-session") {
          identifyUser({ id: "first-account", name: "Current User", email: null });
        }
      }
      const response = new Response('{"result":{"data":{"inserted":1}}}', {
        headers: { "content-type": "application/json" },
      });
      if (!resolveResponse) throw new Error("HTTP request did not start.");
      resolveResponse(response);

      await expect(request).resolves.toBe(response);
      expect(mockLogInfo).not.toHaveBeenCalled();
      await expect(response.json()).resolves.toEqual({ result: { data: { inserted: 1 } } });
    },
  );

  it("preserves a retired request's malformed JSON error without reporting it under the next account", async () => {
    identifyUser({ id: "first-account", name: "First User", email: null });
    const response = new Response("{", { headers: { "content-type": "application/json" } });
    const trpcFetch = createTrpcFetch(vi.fn<typeof fetch>().mockResolvedValue(response));
    const result = await trpcFetch("https://dofek.test/api/trpc/whoopBleSync.pushRealtimeData");
    identifyUser({ id: "second-account", name: "Second User", email: null });

    await expect(result.json()).rejects.toThrow(
      "The server returned an invalid response for whoopBleSync.pushRealtimeData: 200, content-type application/json",
    );
    expect(mockCaptureException).toHaveBeenCalledWith(expect.any(Error), { retiredLifetime: true });
  });

  it("checks the captured session after a pending JSON body read finishes", async () => {
    identifyUser({ id: "first-account", name: "First User", email: null });
    const response = new Response("{", { headers: { "content-type": "application/json" } });
    let resolveBody: ((body: string) => void) | undefined;
    vi.spyOn(response, "text").mockImplementation(
      () =>
        new Promise<string>((resolve) => {
          resolveBody = resolve;
        }),
    );
    const trpcFetch = createTrpcFetch(vi.fn<typeof fetch>().mockResolvedValue(response));
    const result = await trpcFetch("https://dofek.test/api/trpc/whoopBleSync.pushRealtimeData");
    const body = result.json();
    identifyUser({ id: "second-account", name: "Second User", email: null });
    if (!resolveBody) throw new Error("JSON body read did not start.");
    resolveBody("{");

    await expect(body).rejects.toThrow("The server returned an invalid response");
    expect(mockCaptureException).toHaveBeenCalledWith(expect.any(Error), { retiredLifetime: true });
  });

  it("preserves retired non-JSON response diagnostics when a pending preview read fails", async () => {
    identifyUser({ id: "first-account", name: "First User", email: null });
    const response = new Response("payload too large", {
      status: 413,
      headers: { "content-type": "text/plain" },
    });
    const preview = response.clone();
    vi.spyOn(response, "clone").mockReturnValue(preview);
    let rejectPreview: ((error: Error) => void) | undefined;
    vi.spyOn(preview, "text").mockImplementation(
      () =>
        new Promise<string>((_resolve, reject) => {
          rejectPreview = reject;
        }),
    );
    const trpcFetch = createTrpcFetch(vi.fn<typeof fetch>().mockResolvedValue(response));
    const request = trpcFetch("https://dofek.test/api/trpc/whoopBleSync.pushRealtimeData");
    await vi.waitFor(() => {
      expect(rejectPreview).toBeTypeOf("function");
    });
    identifyUser({ id: "second-account", name: "Second User", email: null });
    rejectPreview?.(new Error("Retired response preview failed"));

    await expect(request).rejects.toThrow(
      "Non-JSON tRPC response from whoopBleSync.pushRealtimeData: 413, content-type text/plain, body preview unavailable",
    );
    expect(mockCaptureException).toHaveBeenCalledWith(
      new Error("Retired response preview failed"),
      { source: "trpc-response-body-preview", retiredLifetime: true },
    );
  });
});
