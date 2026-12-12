import { WHOOP_SENSOR_BATCH_BYTES } from "@dofek/providers/whoop-sensors";
import type { AnyRouter } from "@trpc/server";
import type { ResponseMetaFn } from "@trpc/server/http";
import { type Express, json, type Request, type RequestHandler, type Response } from "express";
import { z } from "zod";
import { type SessionRejectionReason, sessionRejectionReasons } from "../auth/session.ts";
import { logger } from "../logger.ts";

const sensorUploadProcedures = [
  "inertialMeasurementUnitSync.pushSamples",
  "whoopBleSync.pushRealtimeData",
  "whoopBleSync.pushSensorRecords",
];

const uploadAttemptIdSchema = z.uuid();
const cloudflareRayIdSchema = z.string().regex(/^[\da-f]{16,32}(?:-[a-z]{3})?$/i);
const sessionRejectionReasonSchema = z.enum(sessionRejectionReasons);

function observeUploadResponse(req: Request, res: Response, procedure: string) {
  if (req.query.batch !== undefined) return;
  const attempt = uploadAttemptIdSchema.safeParse(req.get("x-dofek-upload-attempt-id"));
  if (!attempt.success) return;

  const uploadAttemptId = attempt.data.toLowerCase();
  res.locals.uploadAttemptId = uploadAttemptId;
  const receivedAt = new Date().toISOString();
  const startedAt = performance.now();
  const cfRay = cloudflareRayIdSchema.safeParse(req.get("cf-ray"));

  res.once("close", () => {
    // Parse the finite reason only for a sent 401; successful uploads skip the parse.
    const rejectedReason =
      res.headersSent && res.statusCode === 401
        ? sessionRejectionReasonSchema.safeParse(res.locals.sessionRejectionReason)
        : null;
    const sessionRejectionReason: SessionRejectionReason | undefined = rejectedReason?.success
      ? rejectedReason.data
      : undefined;
    logger.info("[sensor-upload] upload_response", {
      event: "upload_response",
      procedure,
      uploadAttemptId,
      receivedAt,
      elapsedMs: Math.round(performance.now() - startedAt),
      responseOutcome: res.writableFinished ? "finished" : "closed_early",
      ...(res.headersSent ? { httpStatus: res.statusCode } : {}),
      ...(sessionRejectionReason !== undefined ? { sessionRejectionReason } : {}),
      ...(cfRay.success ? { cfRay: cfRay.data } : {}),
    });
  });
}

/** Decode gzip only on the WHOOP upload endpoints before tRPC reads the stream. */
export function mountTrpcWithWhoopEncoding(app: Express, trpcMiddleware: RequestHandler) {
  const parseCompressedSensorUpload = json({ limit: WHOOP_SENSOR_BATCH_BYTES });
  for (const procedure of sensorUploadProcedures) {
    app.post(`/api/trpc/${procedure}`, (req, res, next) => {
      observeUploadResponse(req, res, procedure);
      if (req.get("content-encoding")?.toLowerCase() === "gzip") {
        parseCompressedSensorUpload(req, res, (error?: unknown) => {
          if (typeof error === "object" && error !== null && "status" in error) {
            if (error.status === 413) {
              res.status(413).json({
                error: `Compressed sensor upload exceeds ${WHOOP_SENSOR_BATCH_BYTES} bytes when decoded`,
              });
              return;
            }
            if (error.status === 400 || error.status === 415) {
              res.status(error.status).json({ error: "Invalid compressed sensor upload" });
              return;
            }
          }
          next(error);
        });
        return;
      }
      // tRPC reads the original request stream for ordinary JSON uploads.
      next();
    });
  }
  app.use("/api/trpc", trpcMiddleware);
}

type UploadResponseMetaOptions = Pick<
  Parameters<ResponseMetaFn<AnyRouter>>[0],
  "paths" | "type" | "errors"
>;

export function whoopUploadResponseMeta({ paths, type, errors }: UploadResponseMetaOptions) {
  if (
    type === "mutation" &&
    errors.length === 0 &&
    paths?.length === 1 &&
    sensorUploadProcedures.some((procedure) => procedure === paths[0])
  ) {
    return { headers: new Headers({ "Accept-Encoding": "gzip" }) };
  }
  return {};
}
