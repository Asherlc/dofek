import { createHash } from "node:crypto";
import type { AddressInfo } from "node:net";
import { sql } from "drizzle-orm";
import type express from "express";
import { HttpResponse, http } from "msw";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { createEncryptedAccountErasureSnapshot } from "../../../../src/account-erasure/remote-snapshot.ts";
import { setupTestDatabase, type TestContext } from "../../../../src/db/test-helpers.ts";
import { createIntegrationMswFixture } from "../../../../src/test/early-msw-lifecycle.ts";
import { createSession } from "../auth/session.ts";
import { createApp } from "../index.ts";
import { executeWithSchema } from "../lib/typed-sql.ts";
import { logger } from "../logger.ts";
import { submitActivity } from "../repositories/activity-submission.ts";
import { DeveloperClientRepository } from "../repositories/developer-client-repository.ts";
import { makeMockSensorStore } from "../routers/test-helpers.ts";
import { syntheticFit } from "../routes/activity-fit-test-helpers.ts";
import { hashSecret } from "../routes/external-write-api-primitives.ts";
import { createMcpOidcAdapter } from "./oidc/adapter.ts";
import {
  listMcpConnectedApps,
  revokeMcpConnectedApp,
  updateMcpConnectedAppScopes,
} from "./token-repository.ts";

/**
 * oidc-provider authorization server integration tests.
 *
 * These require a running Postgres (via `pnpm test:integration` / Docker). They
 * exercise the oidc-provider-backed Dofek MCP authorization server: discovery
 * metadata advertising RFC 9207 `iss` and CIMD support, and the authorization
 * flow for public clients.
 */

const discoverySchema = z.object({
  issuer: z.string(),
  authorization_endpoint: z.string(),
  token_endpoint: z.string(),
  registration_endpoint: z.string().optional(),
  authorization_response_iss_parameter_supported: z.literal(true),
  client_id_metadata_document_supported: z.literal(true),
  scopes_supported: z.array(z.string()),
});

const redirectUri = "https://claude.ai/api/mcp/auth_callback";

function getPort(server: ReturnType<express.Express["listen"]>): number {
  const address = server.address();
  if (address !== null && typeof address === "object") {
    return (address satisfies AddressInfo).port;
  }
  throw new Error("Server address is not an object");
}

describe("MCP oidc-provider authorization server", () => {
  let context: TestContext;
  let baseUrl: string;
  let closeServer: () => Promise<void>;

  beforeAll(async () => {
    context = await setupTestDatabase();
    const app = createApp(context.db, makeMockSensorStore(), { mcpAuthRateLimit: false });
    const server = app.listen(0);
    await new Promise<void>((resolve) => server.once("listening", resolve));
    baseUrl = `http://localhost:${getPort(server)}`;
    closeServer = () =>
      new Promise((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve())),
      );
  }, 120_000);

  afterAll(async () => {
    await closeServer?.();
    await context?.cleanup();
  });

  beforeEach(async () => {
    await context.db.execute(sql`DELETE FROM fitness.mcp_oidc_adapter`);
  });

  it("publishes authorization server discovery with RFC 9207 iss and CIMD support", async () => {
    const metadata = discoverySchema.parse(
      await (
        await fetch(`${baseUrl}/.well-known/oauth-authorization-server`, {
          headers: { "x-forwarded-proto": "https" },
        })
      ).json(),
    );
    expect(metadata.issuer).toBe("https://app.example.test/");
    expect(new URL(metadata.token_endpoint).protocol).toBe("https:");
    expect(metadata.authorization_response_iss_parameter_supported).toBe(true);
    expect(metadata.client_id_metadata_document_supported).toBe(true);
    expect(metadata.scopes_supported).toContain("health:read");
    expect(metadata.scopes_supported).toContain("offline_access");
  });

  it("defaults authorization requests without resource to Dofek's MCP resource", async () => {
    const clientId = "default-resource-test-client";
    await createMcpOidcAdapter(context.db)("Client").upsert(clientId, {
      client_id: clientId,
      redirect_uris: [redirectUri],
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      token_endpoint_auth_method: "none",
    });
    const verifier = "integration-pkce-verifier";
    const challenge = createHash("sha256").update(verifier).digest("base64url");
    const authorizeUrl = new URL("/authorize", baseUrl);
    authorizeUrl.search = new URLSearchParams({
      client_id: clientId,
      redirect_uri: redirectUri,
      response_type: "code",
      scope: "health:read",
      state: "default-resource-state",
      code_challenge: challenge,
      code_challenge_method: "S256",
    }).toString();

    const timingSpy = vi.spyOn(logger, "info");
    let response: Response;
    try {
      response = await fetch(authorizeUrl, { redirect: "manual" });
      expect(timingSpy).toHaveBeenCalledWith(
        "mcp.oidc.timing",
        expect.objectContaining({ oidc_route: "authorize", oidc_outcome: "interaction_started" }),
      );
    } finally {
      timingSpy.mockRestore();
    }
    expect(response.status).toBe(303);
    const interactions = await executeWithSchema(
      context.db,
      z.object({ payload: z.record(z.string(), z.unknown()) }),
      sql`SELECT payload FROM fitness.mcp_oidc_adapter WHERE model = 'Interaction' LIMIT 1`,
    );
    expect(interactions[0]?.payload).toMatchObject({
      params: { resource: "https://app.example.test/api/mcp" },
    });
  });

  it.each([
    { startedAt: "2026-03-08T01:30:00-05:00", start: -300, end: -240 },
    { startedAt: "2026-12-01T10:00:00-04:00", start: -240, end: -240 },
  ])(
    "uses home daylight-saving rules only for matching start offsets ($startedAt)",
    async ({ startedAt, start, end }) => {
      const [owner] = await executeWithSchema(
        context.db,
        z.object({ id: z.string() }),
        sql`INSERT INTO fitness.user_profile (name,email) VALUES ('Runner',gen_random_uuid()::text || '@example.test') RETURNING id`,
      );
      if (!owner) throw new Error("Missing owner");
      await context.db.execute(sql`INSERT INTO fitness.user_settings (user_id,key,value)
      VALUES (${owner.id},'homeTimezone','"America/New_York"'::jsonb)`);
      const result = await submitActivity(
        context.db,
        owner.id,
        { providerId: "app-ext_clock", name: "Clock" },
        {
          external_id: "transition",
          name: "Night run",
          sport: "running",
          started_at: startedAt,
          duration_seconds: 7200,
        },
      );
      const rows = await executeWithSchema(
        context.db,
        z.object({ start_offset: z.number(), end_offset: z.number() }),
        sql`SELECT start_utc_offset_minutes::int AS start_offset, end_utc_offset_minutes::int AS end_offset
          FROM fitness.activity WHERE id=${result?.activityId}`,
      );
      expect(rows).toEqual([{ start_offset: start, end_offset: end }]);
    },
  );

  it.each(["disconnect", "registration revocation"])(
    "authorizes activities and blocks writes and renewal after %s",
    async (scenario) => {
      const [owner] = await executeWithSchema(
        context.db,
        z.object({ id: z.string() }),
        sql`INSERT INTO fitness.user_profile (name,email) VALUES ('Developer',gen_random_uuid()::text || '@example.test') RETURNING id`,
      );
      if (!owner) throw new Error("Missing owner");
      const repository = new DeveloperClientRepository(context.db);
      const register = (scope: "activity:write" | "nutrition:write") =>
        repository.createOwned(
          owner.id,
          { name: "Run & Ride", redirectUris: [redirectUri], scopes: [scope] },
          hashSecret("client-secret"),
        );
      const { clientId } = await register("activity:write");
      const mealClient = await register("nutrition:write");
      const adapter = createMcpOidcAdapter(context.db);
      expect(await adapter("Client").find(mealClient.clientId)).toBeUndefined();
      const resource = "https://app.example.test/api/v1";
      const verifier = "activity-api-verifier-with-at-least-43-characters";
      const authorize = (target: string, scope: string) =>
        "/authorize?" +
        new URLSearchParams({
          client_id: clientId,
          redirect_uri: redirectUri,
          response_type: "code",
          scope,
          resource: target,
          state: "app-state",
          code_challenge: createHash("sha256").update(verifier).digest("base64url"),
          code_challenge_method: "S256",
        });
      const cookies = new Map<string, string>();
      async function visit(path: string, form?: Record<string, string>) {
        const url = new URL(path, baseUrl);
        const response = await fetch(baseUrl + url.pathname + url.search, {
          method: form ? "POST" : "GET",
          redirect: "manual",
          headers: {
            "x-forwarded-proto": "https",
            cookie: Array.from(cookies.values()).join("; "),
          },
          body: form ? new URLSearchParams(form) : undefined,
        });
        for (const value of response.headers.getSetCookie()) {
          const pair = value.split(";")[0];
          if (pair) cookies.set(pair.slice(0, pair.indexOf("=")), pair);
        }
        return response;
      }
      function location(response: Response) {
        return z.string().parse(response.headers.get("location"));
      }
      const forbidden = await visit(authorize(resource, "health:read"));
      expect(location(forbidden)).toContain("error=invalid_scope");
      const wrong = await visit(authorize("https://app.example.test/api/mcp", "activity:write"));
      expect(location(wrong)).toContain("error=invalid_target");
      const first = await visit(
        `${authorize(resource, "activity:write offline_access")}&prompt=consent`,
      );
      const login = await visit(location(first));
      expect(location(login)).toContain("/login?returnTo=");
      const { sessionId } = await createSession(context.db, owner.id);
      cookies.set("session", `session=${sessionId}`);
      const resume = await visit(location(first));
      const consent = location(await visit(location(resume)));
      const page = await (await visit(consent)).text();
      expect(page).toContain("Run &amp; Ride");
      expect(page).toContain("Upload activities");
      expect(page).toContain("offline");
      expect(page).toContain(new URL(redirectUri).origin);
      const approval = await visit(consent, { approval: "approve" });
      const callback = new URL(location(await visit(location(approval))));
      expect(callback.searchParams.get("state")).toBe("app-state");
      const tokenSchema = z.object({
        access_token: z.string(),
        refresh_token: z.string(),
        scope: z.literal("activity:write"),
      });
      const tokens = tokenSchema.parse(
        await (
          await visit("/token", {
            grant_type: "authorization_code",
            client_id: clientId,
            resource,
            redirect_uri: redirectUri,
            code_verifier: verifier,
            code: z.string().parse(callback.searchParams.get("code")),
          })
        ).json(),
      );
      const refresh = (token: string) =>
        visit("/token", {
          grant_type: "refresh_token",
          client_id: clientId,
          resource,
          refresh_token: token,
        });
      const sessionIndependent = await adapter("RefreshToken").find(tokens.refresh_token);
      expect(sessionIndependent).toBeDefined();
      expect(sessionIndependent?.expiresWithSession).not.toBe(true);
      const rotated = tokenSchema.parse(await (await refresh(tokens.refresh_token)).json());
      expect(rotated.refresh_token).not.toBe(tokens.refresh_token);
      await context.db.execute(sql`INSERT INTO fitness.user_settings (user_id, key, value)
        VALUES (${owner.id}, 'homeTimezone', '"Asia/Colombo"'::jsonb)`);
      const activity = {
        external_id: "run-42",
        name: "Morning run",
        sport: "running",
        started_at: "2026-08-14T00:30:00+05:30",
        duration_seconds: 1800,
        distance_meters: 5200,
      };
      const post = (token: string, body: object = activity) =>
        fetch(`${baseUrl}/api/v1/activities`, {
          method: "POST",
          headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
          body: JSON.stringify(body),
        });
      const submitRaw = (body: string, contentType: string) =>
        fetch(`${baseUrl}/api/v1/activities`, {
          method: "POST",
          headers: { authorization: `Bearer ${rotated.access_token}`, "content-type": contentType },
          body,
        });
      expect((await submitRaw("{", "application/json")).status).toBe(400);
      expect((await submitRaw(JSON.stringify(activity), "text/plain")).status).toBe(415);
      expect(
        (await submitRaw(JSON.stringify({ name: "x".repeat(32768) }), "application/json")).status,
      ).toBe(413);
      const firstWrite = await post(rotated.access_token);
      expect(firstWrite.status).toBe(201);
      const result = z.object({ activityId: z.uuid() }).parse(await firstWrite.json());
      const duplicate = await post(rotated.access_token);
      expect(duplicate.status).toBe(200);
      expect(await duplicate.json()).toEqual(result);
      expect((await post(rotated.access_token, { ...activity, duration_seconds: 30 })).status).toBe(
        409,
      );
      expect((await post(rotated.access_token, { ...activity, user_id: owner.id })).status).toBe(
        422,
      );
      expect((await post(sessionId)).status).toBe(401);
      const anonymous = await fetch(`${baseUrl}/api/v1/activities`, { method: "POST" });
      expect(anonymous.status).toBe(401);
      expect(anonymous.headers.get("www-authenticate")).toContain("Bearer");
      const rows = await executeWithSchema(
        context.db,
        z.object({
          source_name: z.string(),
          canonical_type: z.string(),
          raw: z.unknown(),
          start_offset: z.number().nullable(),
          end_offset: z.number().nullable(),
          local_time_source: z.string(),
        }),
        sql`SELECT source_name,canonical_type,raw,start_utc_offset_minutes::int AS start_offset,end_utc_offset_minutes::int AS end_offset,local_time_source FROM fitness.activity WHERE id=${result.activityId} AND user_id=${owner.id}`,
      );
      expect(rows).toEqual([
        {
          source_name: "Run & Ride",
          canonical_type: "running",
          raw: activity,
          start_offset: 330,
          end_offset: 330,
          local_time_source: "provider_offset",
        },
      ]);
      const storage = createIntegrationMswFixture(
        http.put(
          "http://fit-storage.test/imports/*",
          () => new HttpResponse(null, { status: 200 }),
        ),
      );
      vi.stubEnv("R2_ENDPOINT", "http://fit-storage.test");
      vi.stubEnv("R2_ACCESS_KEY_ID", "test");
      vi.stubEnv("R2_SECRET_ACCESS_KEY", "test");
      vi.stubEnv("IMPORT_R2_BUCKET", "imports");
      storage.activate({ onUnhandledFrame: "bypass" });
      try {
        const headers = {
          authorization: `Bearer ${rotated.access_token}`,
          "content-type": "application/octet-stream",
        };
        const upload = () =>
          fetch(`${baseUrl}/api/v1/uploads`, {
            headers,
            method: "POST",
            body: new Uint8Array(syntheticFit()),
          });
        const queued = await upload();
        expect(queued.status).toBe(202);
        const receipt = z
          .object({ uploadId: z.uuid(), state: z.literal("queued") })
          .parse(await queued.json());
        expect(await (await upload()).json()).toEqual(receipt);
        const status = () => fetch(`${baseUrl}/api/v1/uploads/${receipt.uploadId}`, { headers });
        expect(await (await status()).json()).toEqual(receipt);
        await context.db.execute(
          sql`UPDATE fitness.file_upload SET source_provider_id=NULL WHERE id=${receipt.uploadId}`,
        );
        expect((await status()).status).toBe(404);
      } finally {
        storage.deactivate();
        vi.unstubAllEnvs();
      }
      // Upload sources must not require a remote-provider disconnect during deletion.
      await expect(
        context.db.transaction((transaction) =>
          createEncryptedAccountErasureSnapshot(transaction, owner.id, []),
        ),
      ).resolves.toBeTruthy();
      const apps = await listMcpConnectedApps(context.db, owner.id);
      expect(apps.items).toMatchObject([
        { name: "Run & Ride", scopes: ["activity:write"], isActive: true },
      ]);
      expect(
        await updateMcpConnectedAppScopes(context.db, owner.id, clientId, resource, [
          "health:read",
        ]),
      ).toBe(false);
      const remainingCredentials = () =>
        executeWithSchema(
          context.db,
          z.object({ model: z.string() }),
          sql`SELECT model FROM fitness.mcp_oidc_adapter
            WHERE payload->>'clientId' = ${clientId}
              AND model IN ('Grant', 'AccessToken', 'RefreshToken', 'AuthorizationCode')`,
        );
      expect((await remainingCredentials()).map((row) => row.model)).toEqual(
        expect.arrayContaining(["Grant", "AccessToken", "RefreshToken"]),
      );
      if (scenario === "disconnect") {
        expect(await revokeMcpConnectedApp(context.db, owner.id, clientId, resource)).toBe(true);
      } else await repository.revokeOwned(owner.id, clientId);
      expect(await remainingCredentials()).toEqual([]);
      expect((await post(rotated.access_token)).status).toBe(401);
      expect((await refresh(rotated.refresh_token)).status).toBeGreaterThanOrEqual(400);
    },
  );

  it.each(["revocation", "refresh replay"])(
    "issues public MCP tokens without offline_access and enforces %s",
    async (scenario) => {
      const resource = "https://app.example.test/api/mcp";
      const clientId = "issued-token-client";
      const grantId = "issued-token-grant";
      const code = "integration-authorization-code";
      const verifier = "integration-pkce-verifier-with-at-least-43-characters";
      const rows = await executeWithSchema(
        context.db,
        z.object({ id: z.string() }),
        sql`INSERT INTO fitness.user_profile (name, email) VALUES ('OAuth Test', 'issued-token@test.com') RETURNING id`,
      );
      const accountId = rows[0]?.id;
      if (!accountId) throw new Error("Failed to create OAuth test user");
      const adapter = createMcpOidcAdapter(context.db);
      await adapter("Client").upsert(clientId, {
        client_id: clientId,
        redirect_uris: [redirectUri],
        grant_types: ["authorization_code", "refresh_token"],
        response_types: ["code"],
        token_endpoint_auth_method: "none",
      });
      await adapter("Grant").upsert(
        grantId,
        { jti: grantId, accountId, clientId, resources: { [resource]: "health:read" } },
        3600,
      );
      await adapter("AuthorizationCode").upsert(
        code,
        {
          jti: code,
          accountId,
          clientId,
          grantId,
          redirectUri,
          scope: "health:read",
          resource,
          codeChallenge: createHash("sha256").update(verifier).digest("base64url"),
          codeChallengeMethod: "S256",
        },
        600,
      );
      try {
        const timingSpy = vi.spyOn(logger, "info");
        let response: Response;
        let body: unknown;
        try {
          response = await fetch(`${baseUrl}/token`, {
            method: "POST",
            headers: {
              "content-type": "application/x-www-form-urlencoded",
              "x-forwarded-proto": "https",
            },
            body: new URLSearchParams({
              grant_type: "authorization_code",
              client_id: clientId,
              code,
              code_verifier: verifier,
              redirect_uri: redirectUri,
              resource,
            }),
          });
          body = await response.json();
          expect(timingSpy).toHaveBeenCalledWith(
            "mcp.oidc.timing",
            expect.objectContaining({
              oidc_route: "token",
              oidc_outcome: "grant_success",
              oidc_grant_type: "authorization_code",
            }),
          );
        } finally {
          timingSpy.mockRestore();
        }
        expect(response.status, JSON.stringify(body)).toBe(200);
        const { access_token, refresh_token } = z
          .object({ access_token: z.string(), refresh_token: z.string() })
          .parse(body);
        const initialize = (token: string) =>
          fetch(`${baseUrl}/api/mcp`, {
            method: "POST",
            headers: {
              authorization: `Bearer ${token}`,
              "content-type": "application/json",
              accept: "application/json, text/event-stream",
            },
            body: JSON.stringify({
              jsonrpc: "2.0",
              id: 1,
              method: "initialize",
              params: {
                protocolVersion: "2025-06-18",
                capabilities: {},
                clientInfo: { name: "oauth-regression", version: "1" },
              },
            }),
          });
        const initialized = await initialize(access_token);
        expect(initialized.status).toBe(200);
        expect(await initialized.text()).toContain("serverInfo");
        if (scenario === "revocation") {
          const revoked = await fetch(`${baseUrl}/revoke`, {
            method: "POST",
            headers: {
              "content-type": "application/x-www-form-urlencoded",
              "x-forwarded-proto": "https",
            },
            body: new URLSearchParams({
              client_id: clientId,
              token: access_token,
              token_type_hint: "access_token",
            }),
          });
          expect(revoked.status).toBe(200);
          expect((await initialize(access_token)).status).toBe(401);
          return;
        }
        const refresh = () =>
          fetch(`${baseUrl}/token`, {
            method: "POST",
            headers: {
              "content-type": "application/x-www-form-urlencoded",
              "x-forwarded-proto": "https",
            },
            body: new URLSearchParams({
              grant_type: "refresh_token",
              client_id: clientId,
              refresh_token,
              resource,
            }),
          });
        const refreshTiming = vi.spyOn(logger, "info");
        let refreshed: Response;
        try {
          refreshed = await refresh();
          expect(refreshTiming).toHaveBeenCalledWith(
            "mcp.oidc.timing",
            expect.objectContaining({
              oidc_route: "token",
              oidc_outcome: "grant_success",
              oidc_grant_type: "refresh_token",
            }),
          );
        } finally {
          refreshTiming.mockRestore();
        }
        const refreshedBody = await refreshed.json();
        expect(refreshed.status, JSON.stringify(refreshedBody)).toBe(200);
        const rotated = z
          .object({ access_token: z.string(), refresh_token: z.string() })
          .parse(refreshedBody);
        expect(rotated.refresh_token).not.toBe(refresh_token);
        expect((await initialize(rotated.access_token)).status).toBe(200);
        const replayed = await refresh();
        expect(replayed.status).toBe(400);
        expect(await replayed.json()).toMatchObject({ error: "invalid_grant" });
        expect((await initialize(rotated.access_token)).status).toBe(401);
      } finally {
        await context.db.execute(
          sql`DELETE FROM fitness.user_profile WHERE id = ${accountId}::uuid`,
        );
      }
    },
  );
});
