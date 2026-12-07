import { once } from "node:events";
import { createServer } from "node:http";
import { HttpResponse, http, passthrough } from "msw";
import { setupServer } from "msw/node";
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";

const upstreamCounter = vi.hoisted(() => vi.fn());

vi.mock("@opentelemetry/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@opentelemetry/api")>()),
  metrics: { getMeter: () => ({ createCounter: () => ({ add: upstreamCounter }) }) },
}));

import { sendPlainTextEmail } from "./email.ts";
import { isRecordedUpstreamHttpServerError } from "./lib/upstream-http-metrics.ts";

const server = setupServer();
const emailEndpoint = "https://api.brevo.com/v3/smtp/email";
const email = {
  subject: "Test subject",
  text: "Test email",
  toEmail: "recipient@example.test",
};

beforeAll(() => server.listen({ onUnhandledFrame: "error" }));
beforeEach(() => {
  vi.stubEnv("BREVO_API_KEY", "test-key");
  vi.stubEnv("EXPORT_EMAIL_FROM", "sender@example.test");
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.clearAllMocks();
  server.resetHandlers();
});
afterAll(() => server.close());

it.each([
  [503, true],
  [403, false],
  [400, false],
])(
  "classifies email failures using Brevo's actual HTTP %i response",
  async (status, metricOnly) => {
    server.use(
      http.post(emailEndpoint, () => HttpResponse.text("  delivery failed  ", { status })),
    );

    const error = await sendPlainTextEmail(email).catch((failure: unknown) => failure);

    expect(error).toMatchObject({
      message: `Brevo email request failed with status ${status}: delivery failed`,
    });
    expect(isRecordedUpstreamHttpServerError(error)).toBe(metricOnly);
    if (status >= 500) {
      expect(upstreamCounter).toHaveBeenCalledExactlyOnceWith(1, {
        service: "brevo",
        operation: "send-email",
        status_code: status,
      });
    } else {
      expect(upstreamCounter).not.toHaveBeenCalled();
    }
  },
);

it("keeps the Brevo status when the response body is whitespace", async () => {
  server.use(http.post(emailEndpoint, () => HttpResponse.text("  ", { status: 503 })));

  const error = await sendPlainTextEmail(email).catch((failure: unknown) => failure);

  expect(error).toMatchObject({ message: "Brevo email request failed with status 503" });
  expect(isRecordedUpstreamHttpServerError(error)).toBe(true);
});

it("keeps the Brevo status when reading the response body fails", async () => {
  const fixture = createServer((_request, response) => {
    response.writeHead(503, { connection: "close", "content-length": "50" });
    response.end("truncated");
  });
  fixture.listen(0, "127.0.0.1");
  await once(fixture, "listening");
  try {
    const address = fixture.address();
    if (address === null || typeof address === "string") throw new Error("Expected TCP address");
    const fixtureUrl = `http://127.0.0.1:${address.port}/email`;
    server.use(
      http.post(emailEndpoint, () => HttpResponse.redirect(fixtureUrl, 303)),
      http.get(fixtureUrl, () => passthrough()),
    );

    const error = await sendPlainTextEmail(email).catch((failure: unknown) => failure);

    expect(error).toMatchObject({
      message: "Brevo email request failed with status 503",
      cause: expect.any(TypeError),
    });
    expect(isRecordedUpstreamHttpServerError(error)).toBe(false);
    expect(upstreamCounter).toHaveBeenCalledExactlyOnceWith(1, {
      service: "brevo",
      operation: "send-email",
      status_code: 503,
    });
  } finally {
    await new Promise<void>((resolve) => fixture.close(() => resolve()));
  }
});
