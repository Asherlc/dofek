import { createHash } from "node:crypto";
import type { Database } from "dofek/db";
import { captureException } from "dofek/lib/error-reporting";
import { sql } from "drizzle-orm";
import type { Provider } from "oidc-provider";
import { z } from "zod";
import { executeWithSchema } from "../lib/typed-sql.ts";
import {
  type McpScope,
  markMcpConnectedAppUsed,
  mcpScopeSchema,
  validateMcpToken,
} from "./token-repository.ts";

export const PERSONAL_TOKEN_PREFIX = "dofek_mcp_";

export type VerifiedMcpPrincipal =
  | {
      kind: "oauth";
      tokenId: string;
      userId: string;
      clientId: string;
      scopes: McpScope[];
      expiresAt: string | null;
    }
  | {
      kind: "personal_token";
      userId: string;
      tokenId: string;
      scopes: McpScope[];
      expiresAt: string | null;
    };

export function isPersonalAccessToken(token: string): boolean {
  return token.startsWith(PERSONAL_TOKEN_PREFIX);
}

export interface VerifyMcpAccessTokenOptions {
  db: Pick<Database, "execute">;
  provider: Pick<Provider, "AccessToken">;
  resourceUrl: string;
}

const oauthTokenSchema = z.object({
  accountId: z.string().min(1),
  clientId: z.string().min(1),
  jti: z.string().min(1),
  aud: z.string(),
  scope: z.string(),
  exp: z.number().int().positive(),
});

/** Use the issuer's built-in opaque-token lookup, expiry checks, and canonical adapter state. */
export async function verifyMcpAccessToken(
  token: string,
  options: VerifyMcpAccessTokenOptions,
): Promise<VerifiedMcpPrincipal | null> {
  if (isPersonalAccessToken(token)) {
    const validated = await validateMcpToken(options.db, token);
    if (!validated) return null;
    const scopes = validated.scopes.filter((scope) => scope !== "activity:write");
    if (validated.scopes.includes("activity:write") && scopes.length === 0) return null;
    return {
      kind: "personal_token",
      userId: validated.userId,
      tokenId: validated.tokenId,
      scopes,
      expiresAt: validated.expiresAt,
    };
  }

  const accessToken = await findAccessClaims(token, options);
  if (!accessToken) return null;
  const scopes = mcpScopeSchema.array().safeParse(accessToken.scope.split(" ").filter(Boolean));
  if (!scopes.success) return null;
  const expiresAt = new Date(accessToken.exp * 1000);
  if (!Number.isFinite(expiresAt.getTime())) return null;
  const tokenIdHash = createHash("sha256").update(accessToken.jti).digest("hex");
  if (!(await markMcpConnectedAppUsed(options.db, tokenIdHash))) return null;
  return {
    kind: "oauth",
    tokenId: accessToken.jti,
    userId: accessToken.accountId,
    clientId: accessToken.clientId,
    scopes: scopes.data,
    expiresAt: expiresAt.toISOString(),
  };
}

async function findAccessClaims(token: string, options: VerifyMcpAccessTokenOptions) {
  let artifact: unknown;
  try {
    artifact = await options.provider.AccessToken.find(token);
  } catch (error) {
    captureException(error, { tags: { source: "mcp-access-token-verification" } });
    throw error;
  }
  const parsed = oauthTokenSchema.safeParse(artifact);
  if (!parsed.success || parsed.data.aud !== options.resourceUrl) return null;
  return parsed.data;
}

export async function verifyActivityAccessToken(
  token: string,
  options: VerifyMcpAccessTokenOptions,
) {
  if (isPersonalAccessToken(token)) return null;
  const access = await findAccessClaims(token, options);
  if (access?.scope !== "activity:write") return null;
  const tokenHash = createHash("sha256").update(access.jti).digest("hex");
  const [app] = await executeWithSchema(
    options.db,
    z.object({ name: z.string() }),
    sql`UPDATE fitness.mcp_oidc_adapter AS grant_row
        SET last_used_at=now()
        FROM fitness.mcp_oidc_adapter AS token, fitness.external_client AS client
        WHERE token.model='AccessToken' AND token.id=${tokenHash} AND token.expires_at>now()
        AND grant_row.model='Grant' AND grant_row.id=token.grant_id
        AND grant_row.user_id=${access.accountId}::uuid AND grant_row.expires_at>now()
        AND grant_row.payload->>'clientId'=client.client_id
        AND grant_row.payload->'resources'->>${options.resourceUrl}::text='activity:write'
        AND client.client_id=${access.clientId} AND client.revoked_at IS NULL
        AND client.scopes=ARRAY['activity:write']::text[]
        RETURNING client.name`,
  );
  return app ? { userId: access.accountId, clientId: access.clientId, appName: app.name } : null;
}
