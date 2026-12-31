import type { Database } from "dofek/db";
import { AccountErasureUserFencedError } from "dofek/db/account-erasure";
import { captureException } from "dofek/lib/error-reporting";
import express, {
  type ErrorRequestHandler,
  type NextFunction,
  type Request,
  type Response,
  Router,
} from "express";
import rateLimit from "express-rate-limit";
import { isPersonalAccessToken } from "../mcp/access-token-verifier.ts";
import { validateMcpToken } from "../mcp/token-repository.ts";
import { queueActivityFit } from "./queue-activity-fit.ts";

const MAX_FIT_BYTES = 16 * 1024 * 1024;

function authenticatedFitOwner(res: Response): string {
  const userId: unknown = res.locals.fitUserId;
  if (typeof userId !== "string") throw new Error("Missing authenticated FIT owner");
  return userId;
}

function isSingleFitContainer(body: unknown): body is Buffer {
  if (!Buffer.isBuffer(body) || body.length < 14) return false;
  const headerSize = body[0];
  return (
    (headerSize === 12 || headerSize === 14) &&
    body.subarray(8, 12).equals(Buffer.from(".FIT")) &&
    body.readUInt32LE(4) > 0 &&
    headerSize + body.readUInt32LE(4) + 2 === body.length
  );
}

const bodyErrorHandler: ErrorRequestHandler = (error: unknown, _req, res, next) => {
  if (
    error instanceof Error &&
    "status" in error &&
    (error.status === 413 || error.status === 415 || error.status === 400)
  ) {
    res.status(error.status).json({ error: "Invalid FIT request body or size." });
    return;
  }
  next(error);
};

export function createActivityFitRouter(deps: {
  db: Pick<Database, "execute" | "transaction">;
}): Router {
  const router = Router();
  router.post(
    "/fit",
    async (req: Request, res: Response, next: NextFunction) => {
      const authorization = req.get("authorization");
      const token = authorization?.startsWith("Bearer ") ? authorization.slice(7).trim() : null;
      if (!token || !isPersonalAccessToken(token)) {
        res.status(401).json({ error: "A Dofek personal bearer token is required." });
        return;
      }
      try {
        const credential = await validateMcpToken(deps.db, token);
        if (!credential) {
          res.status(401).json({ error: "Invalid, revoked or expired Dofek token." });
          return;
        }
        if (!credential.scopes.includes("activity:write")) {
          res.status(403).json({ error: "Token requires activity:write scope." });
          return;
        }
        res.locals.fitUserId = credential.userId;
        next();
      } catch (error) {
        captureException(error);
        res.status(500).json({ error: "Failed to validate Dofek token." });
      }
    },
    ...fitUploadHandlers(deps.db, (res) => ({ userId: authenticatedFitOwner(res) })),
  );
  return router;
}

export function fitUploadHandlers(
  db: Pick<Database, "transaction">,
  owner: (res: Response) => { userId: string; source?: { providerId: string; name: string } },
) {
  return [
    rateLimit({
      windowMs: 60_000,
      limit: 30,
      keyGenerator: (_request, response) => owner(response).userId,
      standardHeaders: "draft-7",
      legacyHeaders: false,
      message: { error: "Too many uploads; try again shortly." },
    }),
    express.raw({ type: "application/octet-stream", limit: MAX_FIT_BYTES, inflate: false }),
    async (req: Request, res: Response) => {
      if (!req.is("application/octet-stream")) {
        res.status(415).json({ error: "Use application/octet-stream." });
        return;
      }
      if (!isSingleFitContainer(req.body)) {
        res.status(400).json({ error: "Expected one complete FIT file." });
        return;
      }
      const { userId, source } = owner(res);
      try {
        const result = await queueActivityFit(db, userId, req.body, source);
        if (result === "invalid") {
          res.status(400).json({ error: "Expected a valid FIT activity." });
          return;
        }
        if (result === "rate-limited") {
          res.status(429).json({ error: "Too many uploads; try again shortly." });
          return;
        }
        res
          .status(result.state === "failed" ? 409 : result.state === "completed" ? 200 : 202)
          .json(result);
      } catch (error) {
        if (error instanceof AccountErasureUserFencedError) {
          res.status(409).json({ error: error.message });
          return;
        }
        captureException(error);
        res.status(503).json({ error: "FIT upload could not be queued. Retry shortly." });
      }
    },
    bodyErrorHandler,
  ];
}
