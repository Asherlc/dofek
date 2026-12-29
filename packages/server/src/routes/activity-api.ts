import type { Database } from "dofek/db";
import { AccountErasureUserFencedError } from "dofek/db/account-erasure";
import { findFileUploadForUser } from "dofek/db/file-upload";
import { captureException } from "dofek/lib/error-reporting";
import express, { type ErrorRequestHandler, type Response, Router } from "express";
import rateLimit from "express-rate-limit";
import type { Provider } from "oidc-provider";
import { z } from "zod";
import { verifyActivityAccessToken } from "../mcp/access-token-verifier.ts";
import { getActivityResourceUrl } from "../mcp/oauth-config.ts";
import { activitySubmissionSchema, submitActivity } from "../repositories/activity-submission.ts";
import { fitUploadHandlers } from "./activity-fit.ts";

function owner(response: Response) {
  return z
    .object({ userId: z.string(), source: z.object({ providerId: z.string(), name: z.string() }) })
    .parse(response.locals);
}

const handleError: ErrorRequestHandler = (error: unknown, _request, response, _next) => {
  if (error instanceof AccountErasureUserFencedError) {
    response.status(409).json({ error: "This account is being deleted." });
    return;
  }
  if (
    error instanceof Error &&
    "status" in error &&
    (error.status === 400 || error.status === 413 || error.status === 415)
  ) {
    response.status(error.status).json({ error: "Invalid request encoding or size." });
    return;
  }
  captureException(error);
  response.status(500).json({ error: "Activity request failed." });
};

export function createActivityApiRouter({
  db,
  provider,
}: {
  db: Database;
  provider: Pick<Provider, "AccessToken">;
}) {
  const router = Router();
  router.use(async (request, response, next) => {
    const token = request.get("authorization")?.match(/^Bearer (\S+)$/i)?.[1];
    const principal = token
      ? await verifyActivityAccessToken(token, {
          db,
          provider,
          resourceUrl: getActivityResourceUrl().href,
        })
      : null;
    if (!principal) {
      response
        .set("WWW-Authenticate", 'Bearer realm="activities"')
        .status(401)
        .json({ error: "An active activity:write access token is required." });
      return;
    }
    response.locals.userId = principal.userId;
    response.locals.source = { providerId: `app-${principal.clientId}`, name: principal.appName };
    next();
  });
  router.post("/uploads", ...fitUploadHandlers(db, owner));
  router.use(
    rateLimit({
      windowMs: 60000,
      limit: 120,
      keyGenerator: (_request, response) => owner(response).userId,
      standardHeaders: "draft-7",
      legacyHeaders: false,
      message: { error: "Too many requests." },
    }),
  );
  router.post(
    "/activities",
    express.json({ limit: "32kb", inflate: false }),
    async (request, response) => {
      if (!request.is("application/json")) {
        response.status(415).json({ error: "Use application/json." });
        return;
      }
      const parsed = activitySubmissionSchema.safeParse(request.body);
      if (!parsed.success) {
        response
          .status(422)
          .json({ error: "Invalid activity.", details: z.flattenError(parsed.error) });
        return;
      }
      const { userId, source } = owner(response);
      const result = await submitActivity(db, userId, source, parsed.data);
      if (!result) {
        response
          .status(409)
          .json({ error: "This external_id already identifies a different activity." });
        return;
      }
      response.status(result.created ? 201 : 200).json({ activityId: result.activityId });
    },
  );
  router.get("/uploads/:id", async (request, response) => {
    const { userId, source } = owner(response);
    const id = z.uuid().safeParse(request.params.id);
    const upload = id.success ? await findFileUploadForUser(db, id.data, userId) : null;
    if (
      !upload ||
      upload.sourceProviderId !== source.providerId ||
      upload.importType !== "fit-file"
    ) {
      response.status(404).json({ error: "Upload not found." });
      return;
    }
    response.json({ uploadId: upload.id, state: upload.state });
  });
  router.use(handleError);
  return router;
}
