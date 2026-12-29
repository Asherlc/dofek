import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Database, TransactionDatabase } from "dofek/db";
import { withAccountErasureUserWriteFence } from "dofek/db/account-erasure";
import {
  createFileUpload,
  findActivityFitUploadForUser,
  isFileUploadRateAllowed,
  markFileUploadObjectUploaded,
  queueCompletedFileUpload,
} from "dofek/db/file-upload";
import { createImportUploadStorageFromEnv } from "dofek/file-upload-storage";
import { InvalidFitInputError, streamFitFile } from "../../../../src/fit/stream-decoder.ts";
import { ensureActivitySource } from "../repositories/activity-submission.ts";

async function validateActivity(body: Buffer): Promise<boolean> {
  const directory = await mkdtemp(join(tmpdir(), "dofek-activity-fit-"));
  try {
    const filePath = join(directory, "activity.fit");
    await writeFile(filePath, body);
    let valid = false;
    await streamFitFile(filePath, {
      onMetadata: async (metadata) => {
        valid =
          metadata.fileType === 4 &&
          !metadata.isWeightFile &&
          metadata.recoveryError === null &&
          metadata.session !== null &&
          Number.isFinite(metadata.session.startTime.getTime());
      },
      onRecordBatch: async () => {},
      onWeightBatch: async () => {},
      onDeviceInfoBatch: async () => {},
    });
    return valid;
  } catch (error) {
    if (error instanceof InvalidFitInputError) return false;
    throw error;
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

async function preflightActivityFit(
  transaction: TransactionDatabase,
  userId: string,
  digest: string,
  sourceProviderId?: string,
) {
  const existing = await findActivityFitUploadForUser(
    transaction,
    userId,
    digest,
    sourceProviderId,
  );
  if (existing) return { uploadId: existing.id, state: existing.state };
  if (!(await isFileUploadRateAllowed(transaction, userId, "initiate")))
    return "rate-limited" as const;
  return null;
}

export async function queueActivityFit(
  database: Pick<Database, "transaction">,
  userId: string,
  body: Buffer,
  source?: { providerId: string; name: string },
) {
  const digest = createHash("sha256").update(body).digest("hex");
  const preflight = await database.transaction((transaction) =>
    preflightActivityFit(transaction, userId, digest, source?.providerId),
  );
  if (preflight !== null) return preflight;
  if (!(await validateActivity(body))) return "invalid" as const;
  // Release the shared provider row before storing the file under the user write fence.
  if (source)
    await database.transaction((transaction) => ensureActivitySource(transaction, source));
  return withAccountErasureUserWriteFence(database, userId, async (transaction) => {
    const recheck = await preflightActivityFit(transaction, userId, digest, source?.providerId);
    if (recheck !== null) return recheck;
    const uploadId = randomUUID();
    const objectKey = `imports/${userId}/${uploadId}/source`;
    await createFileUpload(transaction, {
      id: uploadId,
      userId,
      importType: "fit-file",
      sourceProviderId: source?.providerId,
      objectKey,
      originalFilename: "activity.fit",
      contentType: "application/octet-stream",
      expectedSizeBytes: body.length,
      expectedSha256: digest,
      partSizeBytes: 16 * 1024 * 1024,
      expiresAt: new Date(Date.now() + 24 * 60 * 60 * 1000),
      since: new Date(0),
    });
    const storage = createImportUploadStorageFromEnv();
    await storage.putObject(objectKey, body, "application/octet-stream");
    await markFileUploadObjectUploaded(transaction, uploadId, userId, "single");
    const queued = await queueCompletedFileUpload(transaction, uploadId, userId, {
      importJobId: `file-import-${uploadId}`,
      objectSizeBytes: body.length,
    });
    return { uploadId, state: queued.state };
  });
}
