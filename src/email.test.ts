import { HttpResponse, http } from "msw";
import { setupServer } from "msw/node";
import { afterAll, afterEach, beforeAll, expect, it, vi } from "vitest";
import { sendPlainTextEmail } from "./email.ts";
import { isRecordedUpstreamHttpServerError } from "./lib/upstream-http-metrics.ts";

const server = setupServer();

beforeAll(() => server.listen({ onUnhandledFrame: "error" }));
afterEach(() => {
  vi.unstubAllEnvs();
  server.resetHandlers();
});
afterAll(() => server.close());

it.each([
  [503, true],
  [403, false],
])(
  "classifies email failures using Brevo's actual HTTP %i response",
  async (status, metricOnly) => {
    vi.stubEnv("BREVO_API_KEY", "test-key");
    vi.stubEnv("EXPORT_EMAIL_FROM", "sender@example.test");
    server.use(
      http.post("https://api.brevo.com/v3/smtp/email", () =>
        HttpResponse.text("delivery failed", { status }),
      ),
    );

    const error = await sendPlainTextEmail({
      subject: "Test subject",
      text: "Test email",
      toEmail: "recipient@example.test",
    }).catch((failure: unknown) => failure);

    expect(error).toMatchObject({
      message: `Brevo email request failed with status ${status}: delivery failed`,
    });
    expect(isRecordedUpstreamHttpServerError(error)).toBe(metricOnly);
  },
);
