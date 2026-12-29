import { createHash } from "node:crypto";
import { access, readFile } from "node:fs/promises";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  FitDecoderError,
  type FitStreamConsumer,
  type FitStreamMetadata,
  InvalidFitInputError,
} from "../../../../src/fit/stream-decoder.ts";
import { makeTransactionalTestDatabase } from "../../../../src/providers/test-helpers.ts";
import { queueActivityFit } from "./queue-activity-fit.ts";

const mocks = vi.hoisted(() => ({
  findUpload: vi.fn(),
  rateAllowed: vi.fn(),
  createUpload: vi.fn(),
  markUploaded: vi.fn(),
  queueUpload: vi.fn(),
  putObject: vi.fn(),
  stream: vi.fn(),
  ensureActivitySource: vi.fn(),
}));
vi.mock("dofek/db/file-upload", () => ({
  findActivityFitUploadForUser: mocks.findUpload,
  isFileUploadRateAllowed: mocks.rateAllowed,
  createFileUpload: mocks.createUpload,
  markFileUploadObjectUploaded: mocks.markUploaded,
  queueCompletedFileUpload: mocks.queueUpload,
}));
vi.mock("../repositories/activity-submission.ts", () => ({
  ensureActivitySource: mocks.ensureActivitySource,
}));
vi.mock("dofek/file-upload-storage", () => ({
  createImportUploadStorageFromEnv: () => ({ putObject: mocks.putObject }),
}));
vi.mock("../../../../src/fit/stream-decoder.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../../../src/fit/stream-decoder.ts")>()),
  streamFitFile: mocks.stream,
}));

const owner = "00000000-0000-4000-8000-000000000001";
const body = Buffer.from([12, 16, 0, 0, 1, 0, 0, 0, 46, 70, 73, 84, 0, 0, 0]);
const digest = createHash("sha256").update(body).digest("hex");
const existing = { id: "previous-upload", state: "completed" };
const validMetadata: FitStreamMetadata = {
  fileId: null,
  fileType: 4,
  fileTypeName: "activity",
  fieldOccurrences: [],
  isWeightFile: false,
  recoveryError: null,
  session: {
    sport: "cycling",
    startTime: new Date("2026-07-01T12:00:00Z"),
    totalElapsedTime: 60,
    totalTimerTime: 60,
    totalDistance: 0,
    raw: {},
  },
};

function testDatabase() {
  const database = makeTransactionalTestDatabase({
    execute: vi.fn(),
    select: vi.fn(),
    insert: vi.fn(),
    delete: vi.fn(),
  });
  const transaction = vi.spyOn(database, "transaction");
  return { database, transaction };
}
function decode(metadata: FitStreamMetadata) {
  mocks.stream.mockImplementationOnce(async (filePath: string, consumer: FitStreamConsumer) => {
    expect(await readFile(filePath)).toEqual(body);
    await consumer.onMetadata(metadata);
    return { messageCount: 0 };
  });
}

beforeEach(() => {
  vi.resetAllMocks();
  mocks.findUpload.mockResolvedValue(null);
  mocks.rateAllowed.mockResolvedValue(true);
  mocks.queueUpload.mockResolvedValue({ state: "queued" });
});

describe("FIT upload admission", () => {
  it("returns an existing owner-scoped upload without decoding or checking the creation quota", async () => {
    const { database, transaction } = testDatabase();
    mocks.findUpload.mockResolvedValue(existing);
    expect(await queueActivityFit(database, owner, body)).toEqual({
      uploadId: existing.id,
      state: existing.state,
    });
    expect(transaction).toHaveBeenCalledOnce();
    expect(mocks.findUpload).toHaveBeenCalledExactlyOnceWith(database, owner, digest, undefined);
    expect(mocks.rateAllowed).not.toHaveBeenCalled();
    expect(mocks.stream).not.toHaveBeenCalled();
    expect(mocks.createUpload).not.toHaveBeenCalled();
  });
  it("rejects an exhausted creation quota without decoding", async () => {
    const { database, transaction } = testDatabase();
    mocks.rateAllowed.mockResolvedValue(false);
    expect(await queueActivityFit(database, owner, body)).toBe("rate-limited");
    expect(transaction).toHaveBeenCalledOnce();
    expect(mocks.rateAllowed).toHaveBeenCalledExactlyOnceWith(database, owner, "initiate");
    expect(mocks.stream).not.toHaveBeenCalled();
    expect(mocks.putObject).not.toHaveBeenCalled();
  });
  it("rechecks the duplicate and quota after decoding, inside the write fence", async () => {
    const { database, transaction } = testDatabase();
    mocks.findUpload.mockResolvedValueOnce(null).mockResolvedValueOnce(existing);
    decode(validMetadata);
    expect(await queueActivityFit(database, owner, body)).toEqual({
      uploadId: existing.id,
      state: existing.state,
    });
    expect(transaction).toHaveBeenCalledTimes(2);
    expect(mocks.findUpload.mock.calls).toEqual([
      [database, owner, digest, undefined],
      [database, owner, digest, undefined],
    ]);
    expect(mocks.rateAllowed).toHaveBeenCalledOnce();
    expect(mocks.stream).toHaveBeenCalledOnce();
    expect(mocks.createUpload).not.toHaveBeenCalled();
    expect(mocks.putObject).not.toHaveBeenCalled();
  });
  it("rejects a quota exhausted during decoding without staging bytes", async () => {
    const { database, transaction } = testDatabase();
    mocks.rateAllowed.mockResolvedValueOnce(true).mockResolvedValueOnce(false);
    decode(validMetadata);
    expect(await queueActivityFit(database, owner, body)).toBe("rate-limited");
    expect(transaction).toHaveBeenCalledTimes(2);
    expect(mocks.rateAllowed).toHaveBeenCalledTimes(2);
    expect(mocks.stream).toHaveBeenCalledOnce();
    expect(mocks.createUpload).not.toHaveBeenCalled();
    expect(mocks.putObject).not.toHaveBeenCalled();
  });
  it("stages the exact validated bytes and queues a user-owned upload", async () => {
    const { database, transaction } = testDatabase();
    decode(validMetadata);
    const result = await queueActivityFit(database, owner, body);
    expect(result).toMatchObject({ uploadId: expect.any(String), state: "queued" });
    expect(transaction).toHaveBeenCalledTimes(2);
    expect(mocks.findUpload).toHaveBeenCalledTimes(2);
    expect(mocks.ensureActivitySource).not.toHaveBeenCalled();
    expect(mocks.rateAllowed).toHaveBeenCalledTimes(2);
    const create = mocks.createUpload.mock.calls[0]?.[1];
    expect(result).toEqual({ uploadId: create.id, state: "queued" });
    expect(create).toMatchObject({
      userId: owner,
      importType: "fit-file",
      expectedSizeBytes: body.length,
      expectedSha256: digest,
      originalFilename: "activity.fit",
      contentType: "application/octet-stream",
      objectKey: `imports/${owner}/${create.id}/source`,
      partSizeBytes: 16 * 1024 * 1024,
      since: new Date(0),
    });
    expect(mocks.stream).toHaveBeenCalledBefore(database.execute);
    expect(database.execute).toHaveBeenCalledBefore(mocks.createUpload);
    expect(mocks.putObject).toHaveBeenCalledExactlyOnceWith(
      `imports/${owner}/${create.id}/source`,
      body,
      "application/octet-stream",
    );
    expect(mocks.markUploaded).toHaveBeenCalledExactlyOnceWith(
      database,
      create.id,
      owner,
      "single",
    );
    expect(mocks.queueUpload).toHaveBeenCalledExactlyOnceWith(database, create.id, owner, {
      importJobId: `file-import-${create.id}`,
      objectSizeBytes: body.length,
    });
    const filePath = mocks.stream.mock.calls[0]?.[0];
    expect(typeof filePath).toBe("string");
    await expect(access(filePath)).rejects.toMatchObject({ code: "ENOENT" });
  });
  it("scopes app uploads to the source provider and records sourceProviderId", async () => {
    const { database } = testDatabase();
    decode(validMetadata);
    const source = { providerId: "app-ext_runner", name: "Runner" };

    const result = await queueActivityFit(database, owner, body, source);

    expect(result).toMatchObject({ uploadId: expect.any(String), state: "queued" });
    expect(mocks.findUpload.mock.calls).toEqual([
      [database, owner, digest, "app-ext_runner"],
      [database, owner, digest, "app-ext_runner"],
    ]);
    expect(mocks.ensureActivitySource).toHaveBeenCalledExactlyOnceWith(database, source);
    expect(mocks.ensureActivitySource.mock.invocationCallOrder[0]).toBeLessThan(
      mocks.findUpload.mock.invocationCallOrder[1] ?? 0,
    );
    const create = mocks.createUpload.mock.calls[0]?.[1];
    expect(create).toMatchObject({
      userId: owner,
      sourceProviderId: "app-ext_runner",
      importType: "fit-file",
    });
  });
  it.each([
    { fileType: 9 },
    { isWeightFile: true },
    { recoveryError: "damaged tail" },
    { session: null },
    {
      session: {
        ...validMetadata.session,
        startTime: new Date(NaN),
        sport: "cycling",
        totalElapsedTime: 0,
        totalTimerTime: 0,
        totalDistance: 0,
        raw: {},
      },
    },
  ])("rejects incomplete or unsupported activity metadata %j", async (overrides) => {
    const { database } = testDatabase();
    decode({ ...validMetadata, ...overrides });
    expect(await queueActivityFit(database, owner, body)).toBe("invalid");
    expect(mocks.createUpload).not.toHaveBeenCalled();
  });
  it("rejects typed invalid FIT input but propagates operational decoder errors", async () => {
    const { database } = testDatabase();
    mocks.stream.mockRejectedValueOnce(new InvalidFitInputError("input rejected"));
    expect(await queueActivityFit(database, owner, body)).toBe("invalid");
    const failure = new FitDecoderError("Native FIT decoder failed: operational failure");
    mocks.stream.mockRejectedValueOnce(failure);
    await expect(queueActivityFit(database, owner, body)).rejects.toBe(failure);
    expect(mocks.createUpload).not.toHaveBeenCalled();
  });
  it("propagates storage errors before completing the upload", async () => {
    const { database } = testDatabase();
    decode(validMetadata);
    const failure = new Error("object store unavailable");
    mocks.putObject.mockRejectedValue(failure);
    await expect(queueActivityFit(database, owner, body)).rejects.toBe(failure);
    expect(mocks.markUploaded).not.toHaveBeenCalled();
    expect(mocks.queueUpload).not.toHaveBeenCalled();
  });
});
