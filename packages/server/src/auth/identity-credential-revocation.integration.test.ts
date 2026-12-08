import { OAuth2Tokens } from "arctic";
import { isRecordedUpstreamHttpServerError } from "dofek/lib/upstream-http-metrics";
import { HttpResponse, http } from "msw";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { createIntegrationMswFixture } from "../../../../src/test/early-msw-lifecycle.ts";
import { failOnUnhandledExternalRequest } from "../../../../src/test/msw.ts";
import { revokeIdentityCredentials } from "./identity-credential-revocation.ts";

const server = createIntegrationMswFixture();

describe("identity credential revocation", () => {
  beforeAll(() => {
    server.activate({ onUnhandledFrame: failOnUnhandledExternalRequest });
  });

  afterEach(() => server.resetHandlers());
  afterAll(() => server.deactivate());

  it("revokes the Google refresh token issued by a failed callback", async () => {
    server.use(
      http.post("https://oauth2.googleapis.com/revoke", async ({ request }) => {
        const body = new URLSearchParams(await request.text());
        expect(body.get("token")).toBe("google-refresh");
        return new HttpResponse(null, { status: 200 });
      }),
    );
    const tokens = new OAuth2Tokens({
      access_token: "google-access",
      refresh_token: "google-refresh",
      token_type: "Bearer",
      expires_in: 3600,
    });

    await expect(revokeIdentityCredentials("google", tokens)).resolves.toBeUndefined();
  });

  it("treats an already-invalid Google token as revoked", async () => {
    server.use(
      http.post("https://oauth2.googleapis.com/revoke", () =>
        HttpResponse.json({ error: "invalid_token" }, { status: 400 }),
      ),
    );
    const tokens = new OAuth2Tokens({
      access_token: "google-access",
      token_type: "Bearer",
      expires_in: 3600,
    });

    await expect(revokeIdentityCredentials("google", tokens)).resolves.toBeUndefined();
  });

  it("surfaces other Google revocation failures with the provider error", async () => {
    server.use(
      http.post("https://oauth2.googleapis.com/revoke", () =>
        HttpResponse.json({ error: "invalid_request" }, { status: 400 }),
      ),
    );
    const tokens = new OAuth2Tokens({
      access_token: "google-access",
      token_type: "Bearer",
      expires_in: 3600,
    });

    await expect(revokeIdentityCredentials("google", tokens)).rejects.toThrow(
      "Google credential revocation failed (400): invalid_request",
    );
  });

  it("counts a confirmed Google 5xx even when the error body is not JSON", async () => {
    server.use(
      http.post("https://oauth2.googleapis.com/revoke", () =>
        HttpResponse.text("Unavailable", { status: 503 }),
      ),
    );
    const tokens = new OAuth2Tokens({
      access_token: "google-access",
      token_type: "Bearer",
      expires_in: 3600,
    });
    const error = await revokeIdentityCredentials("google", tokens).catch(
      (failure: unknown) => failure,
    );
    expect(error).toBeInstanceOf(SyntaxError);
    expect(isRecordedUpstreamHttpServerError(error)).toBe(true);
  });

  it("requires the Apple client ID before attempting credential revocation", async () => {
    const tokens = new OAuth2Tokens({
      access_token: "apple-access",
      token_type: "Bearer",
      expires_in: 3600,
      id_token: "apple-id-token",
    });

    await expect(revokeIdentityCredentials("apple", tokens)).rejects.toThrow(
      "APPLE_CLIENT_ID is required for Apple credential revocation",
    );
  });

  it("surfaces a malformed Google revocation response", async () => {
    server.use(
      http.post(
        "https://oauth2.googleapis.com/revoke",
        () =>
          new HttpResponse("not-json", {
            status: 502,
            headers: { "Content-Type": "application/json" },
          }),
      ),
    );
    const tokens = new OAuth2Tokens({
      access_token: "google-access",
      token_type: "Bearer",
      expires_in: 3600,
    });

    await expect(revokeIdentityCredentials("google", tokens)).rejects.toThrow(SyntaxError);
  });
});
