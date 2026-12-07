import { recordUpstreamHttpFailure } from "./lib/upstream-http-metrics.ts";

interface PlainTextEmailInput {
  subject: string;
  text: string;
  toEmail: string;
  signal?: AbortSignal;
}

interface BrevoEmailConfig {
  apiKey: string;
  fromEmail: string;
}

const BREVO_EMAIL_URL = "https://api.brevo.com/v3/smtp/email";

function requiredEnv(name: string): string {
  const value = process.env[name];
  if (!value) {
    throw new Error(`${name} environment variable is required`);
  }
  return value;
}

function readBrevoConfig(): BrevoEmailConfig {
  return {
    apiKey: requiredEnv("BREVO_API_KEY"),
    fromEmail: requiredEnv("EXPORT_EMAIL_FROM"),
  };
}

export async function sendPlainTextEmail(input: PlainTextEmailInput): Promise<void> {
  const config = readBrevoConfig();
  const response = await fetch(BREVO_EMAIL_URL, {
    body: JSON.stringify({
      sender: { email: config.fromEmail },
      subject: input.subject,
      textContent: input.text,
      to: [{ email: input.toEmail }],
    }),
    headers: {
      accept: "application/json",
      "api-key": config.apiKey,
      "content-type": "application/json",
    },
    method: "POST",
    signal: input.signal,
  });

  if (!response.ok) {
    const status = `Brevo email request failed with status ${response.status}`;
    let body: string;
    try {
      body = (await response.text()).trim();
    } catch (cause: unknown) {
      input.signal?.throwIfAborted();
      recordUpstreamHttpFailure(response, "brevo", "send-email", response.status);
      throw new Error(status, { cause });
    }
    throw recordUpstreamHttpFailure(
      new Error(body.length > 0 ? `${status}: ${body}` : status),
      "brevo",
      "send-email",
      response.status,
    );
  }
}
