import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { UnrecoverableError, WaitingChildrenError } from "bullmq";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { FileUpload } from "../db/file-upload.ts";
import type { SyncDatabase } from "../db/index.ts";
import type { ImportUploadStorage } from "../file-upload-storage.ts";
import { makeTransactionalTestDatabase } from "../providers/test-helpers.ts";
import {
  createAppleHealthImportValidationError,
  createClimbingImportValidationError,
} from "./import-validation-error.ts";
import { OriginalFitRetentionError } from "./original-fit-retention-error.ts";
import type { ImportJobData } from "./queues.ts";
import { ArchiveValidationError } from "./validate-import-archive.ts";

const mocks = vi.hoisted(() => ({
  claim: vi.fn(),
  complete: vi.fn(),
  fail: vi.fn(),
  progress: vi.fn(),
  processImport: vi.fn(),
  validateArchive: vi.fn(),
  checksumMismatch: vi.fn(),
  lifecycle: vi.fn(),
  accountErasureAllowsQueuedUserWork: vi.fn(),
}));

vi.mock("../db/file-upload.ts", () => ({
  claimFileUploadForProcessing: mocks.claim,
  completeFileUploadProcessing: mocks.complete,
  failFileUploadProcessing: mocks.fail,
  updateFileUploadProgress: mocks.progress,
}));

vi.mock("./process-import-job.ts", () => ({ processImportJob: mocks.processImport }));
vi.mock("./validate-import-archive.ts", async (importOriginal) => ({
  ...(await importOriginal()),
  validateImportArchive: mocks.validateArchive,
}));
vi.mock("../file-upload-metrics.ts", () => ({
  fileUploadChecksumMismatchesTotal: { add: mocks.checksumMismatch },
  fileUploadLifecycleTotal: { add: mocks.lifecycle },
}));
vi.mock("./account-erasure-work-guard.ts", () => ({
  accountErasureAllowsQueuedUserWork: mocks.accountErasureAllowsQueuedUserWork,
}));

const { processFileUploadImportJob } = await import("./process-file-upload-import-job.ts");

const body = Buffer.from("verified upload body");
const digest = createHash("sha256").update(body).digest("hex");
const uploadId = "00000000-0000-4000-8000-0000000000f4";
const select = vi.fn();
const database: SyncDatabase = makeTransactionalTestDatabase({
  delete: vi.fn(),
  execute: vi.fn(),
  insert: vi.fn(),
  select,
});

function upload(overrides: Partial<FileUpload> = {}): FileUpload {
  return {
    id: uploadId,
    userId: "00000000-0000-4000-8000-0000000000f5",
    importType: "strong-csv",
    objectKey: `imports/user/${uploadId}/source`,
    originalFilename: "strong.csv",
    contentType: "text/csv",
    expectedSizeBytes: body.length,
    expectedSha256: digest,
    verifiedSha256: null,
    r2MultipartUploadId: "multipart-1",
    state: "processing",
    version: 3,
    partSizeBytes: 16 * 1024 * 1024,
    completionParts: [{ partNumber: 1, etag: '"etag"' }],
    importJobId: `file-import-${uploadId}`,
    since: new Date(0),
    weightUnit: "kg",
    timezone: "America/Los_Angeles",
    progressPercent: 0,
    errorCode: null,
    errorMessage: null,
    createdAt: new Date(),
    updatedAt: new Date(),
    expiresAt: new Date(Date.now() + 60_000),
    completedAt: null,
    objectDeletedAt: null,
    ...overrides,
  };
}

function job(importType: ImportJobData["importType"] = "strong-csv") {
  const data: ImportJobData = { uploadId, userId: upload().userId, importType };
  return {
    id: `file-import-${uploadId}`,
    queueQualifiedName: "bull:import",
    data,
    updateData: vi.fn(async () => undefined),
    moveToWaitingChildren: vi.fn(async () => false),
    getChildrenValues: vi.fn(async () => ({})),
    getIgnoredChildrenFailures: vi.fn(async () => ({})),
    extendLock: vi.fn(async () => undefined),
    updateProgress: vi.fn(async () => undefined),
    log: vi.fn(async () => undefined),
  };
}

function storageWithBody(uploadBody = body): ImportUploadStorage {
  return {
    abortMultipartUpload: vi.fn(async () => undefined),
    authorizeUploadPart: vi.fn(),
    completeMultipartUpload: vi.fn(async () => undefined),
    createMultipartUpload: vi.fn(),
    deleteObject: vi.fn(async () => undefined),
    getObjectStream: vi.fn(async () => Readable.from([uploadBody])),
    headObject: vi.fn(),
    listParts: vi.fn(),
    listObjects: vi.fn(async () => []),
  };
}

describe("processFileUploadImportJob", () => {
  let jobFilesDirectory: string;

  beforeEach(async () => {
    vi.clearAllMocks();
    jobFilesDirectory = await mkdtemp(join(tmpdir(), "file-upload-worker-test-"));
    process.env.JOB_FILES_DIR = jobFilesDirectory;
    mocks.claim.mockResolvedValue(upload());
    mocks.processImport.mockResolvedValue(undefined);
    mocks.accountErasureAllowsQueuedUserWork.mockResolvedValue(true);
  });

  afterEach(async () => {
    delete process.env.JOB_FILES_DIR;
    await rm(jobFilesDirectory, { recursive: true, force: true });
  });

  it.each([true, false])(
    "requires a registered provider before attributing an app FIT upload (exists=%s)",
    async (exists) => {
      const source = { providerId: "app-ext_runner", name: "Runner" };
      mocks.claim.mockResolvedValue(
        upload({
          importType: "fit-file",
          originalFilename: "run.fit",
          sourceProviderId: source.providerId,
        }),
      );
      select.mockReturnValueOnce({ from: () => ({ where: async () => (exists ? [source] : []) }) });
      const work = processFileUploadImportJob(job("fit-file"), database, storageWithBody());
      if (exists) {
        await work;
        expect(mocks.processImport).toHaveBeenCalledWith(
          expect.objectContaining({ data: expect.objectContaining({ source }) }),
          database,
        );
      } else {
        await expect(work).rejects.toThrow("Missing FIT upload source provider");
        expect(mocks.processImport).not.toHaveBeenCalled();
      }
      expect(select).toHaveBeenCalledWith({
        providerId: expect.anything(),
        name: expect.anything(),
      });
    },
  );

  it("verifies the full object before importing and records the digest", async () => {
    const storage = storageWithBody();

    await processFileUploadImportJob(job(), database, storage);

    expect(mocks.processImport).toHaveBeenCalledOnce();
    expect(mocks.complete).toHaveBeenCalledWith(database, uploadId, digest);
    expect(storage.deleteObject).toHaveBeenCalledWith(upload().objectKey);
    expect(existsSync(join(jobFilesDirectory, `file-upload-${uploadId}`))).toBe(false);
  });

  it.each([{ userId: "another-user" }, { importType: "fit-file" as const }])(
    "rejects a claimed upload outside the queued fence scope: %j",
    async (override) => {
      mocks.claim.mockResolvedValue(upload(override));
      const storage = storageWithBody();

      await expect(processFileUploadImportJob(job(), database, storage)).rejects.toThrow(
        "Upload owner or import type does not match its queued job",
      );
      expect(mocks.processImport).not.toHaveBeenCalled();
      expect(storage.getObjectStream).not.toHaveBeenCalled();
    },
  );

  it("does not download when erasure activates after the upload is claimed", async () => {
    mocks.accountErasureAllowsQueuedUserWork.mockResolvedValueOnce(false);
    const storage = storageWithBody();

    await processFileUploadImportJob(job(), database, storage);

    expect(storage.getObjectStream).not.toHaveBeenCalled();
    expect(mocks.processImport).not.toHaveBeenCalled();
    expect(mocks.complete).not.toHaveBeenCalled();
  });

  it("does not import a verified object when erasure activates before import", async () => {
    mocks.accountErasureAllowsQueuedUserWork
      .mockResolvedValueOnce(true)
      .mockResolvedValueOnce(false);

    await processFileUploadImportJob(job(), database, storageWithBody());

    expect(mocks.processImport).not.toHaveBeenCalled();
    expect(mocks.complete).not.toHaveBeenCalled();
  });

  it("does not complete an import when erasure activates before completion", async () => {
    mocks.accountErasureAllowsQueuedUserWork
      .mockResolvedValueOnce(true)
      .mockResolvedValueOnce(true)
      .mockResolvedValueOnce(false);

    await processFileUploadImportJob(job(), database, storageWithBody());

    expect(mocks.processImport).toHaveBeenCalledOnce();
    expect(mocks.complete).not.toHaveBeenCalled();
    expect(mocks.lifecycle).not.toHaveBeenCalled();
  });

  it("does not delete the object when erasure activates after completion", async () => {
    mocks.accountErasureAllowsQueuedUserWork
      .mockResolvedValueOnce(true)
      .mockResolvedValueOnce(true)
      .mockResolvedValueOnce(true)
      .mockResolvedValueOnce(false);
    const storage = storageWithBody();

    await processFileUploadImportJob(job(), database, storage);

    expect(mocks.complete).toHaveBeenCalledWith(database, uploadId, digest);
    expect(mocks.lifecycle).toHaveBeenCalledWith(1, {
      state: "completed",
      import_type: "strong-csv",
    });
    expect(storage.deleteObject).not.toHaveBeenCalled();
  });

  it("publishes the retained upload file only after download verification", async () => {
    const filePath = join(jobFilesDirectory, `file-upload-${uploadId}`, "source.csv");
    let finalFileExistedDuringDownload: boolean | undefined;
    const objectStorage = storageWithBody();
    vi.mocked(objectStorage.getObjectStream).mockResolvedValue(
      Readable.from(
        (async function* () {
          yield body.subarray(0, 5);
          await new Promise<void>((resolve) => setImmediate(resolve));
          finalFileExistedDuringDownload = existsSync(filePath);
          yield body.subarray(5);
        })(),
      ),
    );

    await processFileUploadImportJob(job(), database, objectStorage);

    expect(finalFileExistedDuringDownload).toBe(false);
  });

  it("rejects a digest mismatch before the importer runs", async () => {
    mocks.claim.mockResolvedValue(upload({ expectedSha256: "b".repeat(64) }));
    const storage = storageWithBody();

    await expect(processFileUploadImportJob(job(), database, storage)).rejects.toThrow(
      "SHA-256 mismatch",
    );

    expect(mocks.processImport).not.toHaveBeenCalled();
    expect(mocks.fail).toHaveBeenCalledWith(
      database,
      uploadId,
      "IMPORT_REJECTED",
      "Upload SHA-256 mismatch",
    );
    expect(mocks.checksumMismatch).toHaveBeenCalledWith(1, { import_type: "strong-csv" });
  });

  it("rejects a size mismatch before the importer runs", async () => {
    mocks.claim.mockResolvedValue(upload({ expectedSizeBytes: body.length + 1 }));

    await expect(processFileUploadImportJob(job(), database, storageWithBody())).rejects.toThrow(
      `Upload size mismatch: expected ${body.length + 1}, received ${body.length}`,
    );

    expect(mocks.processImport).not.toHaveBeenCalled();
    expect(mocks.fail).toHaveBeenCalledWith(
      database,
      uploadId,
      "IMPORT_REJECTED",
      `Upload size mismatch: expected ${body.length + 1}, received ${body.length}`,
    );
  });

  it("maps durable job data and forwards bounded progress and checkpoints", async () => {
    const durableJob = job();
    mocks.processImport.mockImplementation(async (localImportJob) => {
      expect(localImportJob.data).toEqual({
        filePath: join(jobFilesDirectory, `file-upload-${uploadId}`, "source.csv"),
        since: new Date(0).toISOString(),
        userId: upload().userId,
        importType: "strong-csv",
        weightUnit: "kg",
        timezone: "America/Los_Angeles",
        checkpoint: undefined,
      });
      await localImportJob.updateData({ ...localImportJob.data, checkpoint: { phase: "ready" } });
      await localImportJob.updateProgress({ percentage: 120.8 });
      await localImportJob.updateProgress({ message: "working" });
    });

    await processFileUploadImportJob(durableJob, database, storageWithBody());

    expect(durableJob.updateData).toHaveBeenCalledWith({
      ...durableJob.data,
      checkpoint: { phase: "ready" },
    });
    expect(mocks.progress).toHaveBeenCalledWith(database, uploadId, 99);
    expect(durableJob.updateProgress).toHaveBeenNthCalledWith(1, { percentage: 120.8 });
    expect(durableJob.updateProgress).toHaveBeenNthCalledWith(2, { message: "working" });
    expect(mocks.lifecycle).toHaveBeenCalledWith(1, {
      state: "completed",
      import_type: "strong-csv",
    });
  });

  it("validates zip archives before importing", async () => {
    mocks.claim.mockResolvedValue(
      upload({ originalFilename: "GARMIN.ZIP", importType: "garmin-dump" }),
    );

    await processFileUploadImportJob(job("garmin-dump"), database, storageWithBody());

    expect(mocks.validateArchive).toHaveBeenCalledWith(
      join(jobFilesDirectory, `file-upload-${uploadId}`, "source.zip"),
    );
    expect(mocks.validateArchive.mock.invocationCallOrder[0]).toBeLessThan(
      mocks.processImport.mock.invocationCallOrder[0] ?? 0,
    );
  });

  it("records malformed Crimpd archives as actionable unrecoverable validation failures", async () => {
    mocks.claim.mockResolvedValue(upload({ originalFilename: "crimpd.zip", importType: "crimpd" }));
    const message = "ZIP archive contains an unsafe entry path";
    mocks.validateArchive.mockRejectedValueOnce(new ArchiveValidationError(message));
    await expect(
      processFileUploadImportJob(job("crimpd"), database, storageWithBody()),
    ).rejects.toMatchObject({
      name: "ClimbingImportValidationError",
      message,
    });
    expect(mocks.fail).toHaveBeenCalledWith(
      database,
      uploadId,
      "ClimbingImportValidationError",
      message,
    );
    expect(mocks.processImport).not.toHaveBeenCalled();
    expect(existsSync(join(jobFilesDirectory, `file-upload-${uploadId}`))).toBe(false);
  });

  it("persists a corrupt Crimpd member rejection after archive metadata validation passes", async () => {
    const message =
      "Crimpd ZIP contains corrupt or truncated workouts.csv. Download your logbook again from Crimpd and upload the new ZIP.";
    mocks.claim.mockResolvedValue(upload({ originalFilename: "crimpd.zip", importType: "crimpd" }));
    mocks.validateArchive.mockResolvedValueOnce(undefined);
    mocks.processImport.mockRejectedValueOnce(createClimbingImportValidationError(message));
    await expect(
      processFileUploadImportJob(job("crimpd"), database, storageWithBody()),
    ).rejects.toMatchObject({ name: "ClimbingImportValidationError", message });
    expect(mocks.validateArchive).toHaveBeenCalledOnce();
    expect(mocks.processImport).toHaveBeenCalledOnce();
    expect(mocks.fail).toHaveBeenCalledWith(
      database,
      uploadId,
      "ClimbingImportValidationError",
      message,
    );
    expect(mocks.complete).not.toHaveBeenCalled();
  });

  it("keeps Crimpd archive filesystem failures retryable and preserves other import behavior", async () => {
    const filesystemFailure = Object.assign(new Error("disk read failed"), { code: "EIO" });
    mocks.claim.mockResolvedValue(upload({ originalFilename: "crimpd.zip", importType: "crimpd" }));
    mocks.validateArchive.mockRejectedValueOnce(filesystemFailure);
    await expect(
      processFileUploadImportJob(job("crimpd"), database, storageWithBody()),
    ).rejects.toBe(filesystemFailure);
    expect(mocks.fail).not.toHaveBeenCalled();
    expect(mocks.processImport).not.toHaveBeenCalled();

    const malformed = new ArchiveValidationError("Invalid ZIP");
    mocks.claim.mockResolvedValue(
      upload({ originalFilename: "garmin.zip", importType: "garmin-dump" }),
    );
    mocks.validateArchive.mockRejectedValueOnce(malformed);
    await expect(
      processFileUploadImportJob(job("garmin-dump"), database, storageWithBody()),
    ).rejects.toBe(malformed);
    expect(mocks.fail).not.toHaveBeenCalled();
  });

  it("uses a safe fallback extension for invalid filenames", async () => {
    mocks.claim.mockResolvedValue(upload({ originalFilename: "archive.bad-name" }));

    await processFileUploadImportJob(job(), database, storageWithBody());

    expect(mocks.processImport.mock.calls[0]?.[0].data.filePath).toBe(
      join(jobFilesDirectory, `file-upload-${uploadId}`, "source.bin"),
    );
  });

  it("preserves and verifies the local file while a Garmin flow waits for children", async () => {
    const durableJob = job("garmin-dump");
    durableJob.data = {
      ...durableJob.data,
      checkpoint: { phase: "ready" },
    };
    mocks.claim.mockResolvedValue(upload({ importType: "garmin-dump" }));
    mocks.processImport.mockRejectedValueOnce(new WaitingChildrenError());
    const objectStorage = storageWithBody();

    await expect(processFileUploadImportJob(durableJob, database, objectStorage)).rejects.toThrow(
      WaitingChildrenError,
    );
    expect(existsSync(join(jobFilesDirectory, `file-upload-${uploadId}`, "source.csv"))).toBe(true);

    mocks.processImport.mockResolvedValueOnce(undefined);
    await processFileUploadImportJob(durableJob, database, objectStorage);

    expect(objectStorage.getObjectStream).toHaveBeenCalledOnce();
    expect(existsSync(join(jobFilesDirectory, `file-upload-${uploadId}`))).toBe(false);
  });

  it("rejects a corrupt retained work file", async () => {
    const workDirectory = join(jobFilesDirectory, `file-upload-${uploadId}`);
    await writeFile(join(jobFilesDirectory, "placeholder"), "ready");
    const objectStorage = storageWithBody();
    mocks.processImport.mockRejectedValueOnce(new WaitingChildrenError());
    await expect(processFileUploadImportJob(job(), database, objectStorage)).rejects.toThrow(
      WaitingChildrenError,
    );
    await writeFile(join(workDirectory, "source.csv"), "corrupt");

    await expect(processFileUploadImportJob(job(), database, objectStorage)).rejects.toThrow(
      "Retained upload work file failed integrity verification",
    );
  });

  it("preserves a Garmin upload source after original retention fails and reuses it on retry", async () => {
    const durableJob = job("garmin-dump");
    mocks.claim.mockResolvedValue(
      upload({ importType: "garmin-dump", originalFilename: "garmin.zip" }),
    );
    const error = new OriginalFitRetentionError(
      "Some original FIT files could not be saved. Try the import again.",
      { cause: new Error("R2 unavailable") },
    );
    mocks.processImport.mockRejectedValueOnce(error);
    const objectStorage = storageWithBody();
    const filePath = join(jobFilesDirectory, `file-upload-${uploadId}`, "source.zip");

    await expect(processFileUploadImportJob(durableJob, database, objectStorage)).rejects.toBe(
      error,
    );

    expect(existsSync(filePath)).toBe(true);
    expect(await readFile(filePath)).toEqual(body);
    expect(mocks.complete).not.toHaveBeenCalled();
    expect(objectStorage.deleteObject).not.toHaveBeenCalled();

    await processFileUploadImportJob(durableJob, database, objectStorage);

    expect(objectStorage.getObjectStream).toHaveBeenCalledOnce();
    expect(mocks.complete).toHaveBeenCalledOnce();
    expect(objectStorage.deleteObject).toHaveBeenCalledWith(upload().objectKey);
    expect(existsSync(filePath)).toBe(false);
  });

  it("records unrecoverable importer failures and cleans the work directory", async () => {
    mocks.processImport.mockRejectedValue(new UnrecoverableError("Invalid import contents"));

    await expect(processFileUploadImportJob(job(), database, storageWithBody())).rejects.toThrow(
      "Invalid import contents",
    );

    expect(mocks.fail).toHaveBeenCalledWith(
      database,
      uploadId,
      "IMPORT_REJECTED",
      "Invalid import contents",
    );
    expect(mocks.lifecycle).toHaveBeenCalledWith(1, {
      state: "failed",
      import_type: "strong-csv",
    });
    expect(existsSync(join(jobFilesDirectory, `file-upload-${uploadId}`))).toBe(false);
  });

  it("records a validation rejection under its specific error name", async () => {
    mocks.processImport.mockRejectedValue(
      createAppleHealthImportValidationError("Apple Health ZIP must contain export.xml"),
    );

    await expect(processFileUploadImportJob(job(), database, storageWithBody())).rejects.toThrow(
      "Apple Health ZIP must contain export.xml",
    );

    expect(mocks.fail).toHaveBeenCalledWith(
      database,
      uploadId,
      "AppleHealthImportValidationError",
      "Apple Health ZIP must contain export.xml",
    );
  });

  it("returns without reading R2 for an already completed upload", async () => {
    mocks.claim.mockResolvedValue(upload({ state: "completed", completedAt: new Date() }));
    const storage = storageWithBody();

    await processFileUploadImportJob(job(), database, storage);

    expect(storage.getObjectStream).not.toHaveBeenCalled();
    expect(mocks.processImport).not.toHaveBeenCalled();
  });
});
