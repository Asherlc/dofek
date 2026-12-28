import { randomUUID } from "node:crypto";
import { Encoder, Profile, Utils } from "@garmin/fitsdk";
import { sql } from "drizzle-orm";
import express from "express";
import { HttpResponse, http } from "msw";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  findFileUploadForUser,
  listPendingFileUploadOutboxRequests,
} from "../../../../src/db/file-upload.ts";
import { setupTestDatabase, type TestContext } from "../../../../src/db/test-helpers.ts";
import { createIntegrationMswFixture } from "../../../../src/test/early-msw-lifecycle.ts";
import { createSession } from "../auth/session.ts";
import { createMcpToken, revokeMcpToken, updateMcpTokenScopes } from "../mcp/token-repository.ts";
import { createActivityFitRouter } from "./activity-fit.ts";
import { postRawInProcess } from "./test-helpers.ts";

function syntheticFit(
  type: "activity" | "weight" = "activity",
  heartRate = 110,
  includeSampleTimestamp = true,
): Buffer {
  const timestamp = Utils.convertDateToDateTime(new Date("2026-07-01T12:00:00Z"));
  const sampleTimestamp = includeSampleTimestamp ? { timestamp } : {};
  const encoder = new Encoder();
  encoder.writeMesg({ mesgNum: Profile.MesgNum.FILE_ID, type, timeCreated: timestamp });
  if (type === "activity") {
    encoder.writeMesg({ mesgNum: Profile.MesgNum.RECORD, ...sampleTimestamp, heartRate });
    encoder.writeMesg({
      mesgNum: Profile.MesgNum.SESSION,
      startTime: timestamp,
      timestamp: timestamp + 60,
      totalElapsedTime: 60,
      sport: "cycling",
    });
  } else {
    encoder.writeMesg({ mesgNum: Profile.MesgNum.WEIGHT_SCALE, ...sampleTimestamp, weight: 72 });
  }
  return Buffer.from(encoder.close());
}

describe("FIT activity upload", () => {
  let context: TestContext;
  let app: express.Express;
  const owners = [randomUUID(), randomUUID()];
  const tokens: string[] = [];
  const writes: Buffer[] = [];
  const server = createIntegrationMswFixture(
    http.put("http://fit-storage.test/imports/*", async ({ request }) => {
      writes.push(Buffer.from(await request.arrayBuffer()));
      return new HttpResponse(null, { status: 200 });
    }),
  );

  beforeAll(async () => {
    context = await setupTestDatabase();
    vi.stubEnv("R2_ENDPOINT", "http://fit-storage.test");
    vi.stubEnv("R2_ACCESS_KEY_ID", "test");
    vi.stubEnv("R2_SECRET_ACCESS_KEY", "test");
    vi.stubEnv("IMPORT_R2_BUCKET", "imports");
    server.activate({ onUnhandledFrame: "bypass" });
    for (const owner of owners) {
      await context.db.execute(
        sql`INSERT INTO fitness.user_profile (id, name) VALUES (${owner}, 'Synthetic FIT owner')`,
      );
      tokens.push(
        (
          await createMcpToken(context.db, {
            userId: owner,
            name: "FIT upload",
            scopes: ["activity:write"],
            expiresAt: null,
          })
        ).token,
      );
    }
    app = express();
    app.use("/api/activities", createActivityFitRouter({ db: context.db }));
  }, 120_000);

  afterAll(async () => {
    server.deactivate();
    vi.unstubAllEnvs();
    await context?.cleanup();
  });

  function post(body: Buffer, token: string | undefined = tokens[0]) {
    return postRawInProcess(app, "/api/activities/fit", body, {
      "content-type": "application/octet-stream",
      authorization: `Bearer ${token}`,
    });
  }

  it("queues a real synthetic activity exactly once per owner, including concurrent requests", async () => {
    const fit = syntheticFit();
    const [first, duplicate] = await Promise.all([post(fit), post(fit)]);
    expect(first.status).toBe(202);
    expect(duplicate).toMatchObject({ status: 202, body: first.body });
    const other = await post(fit, tokens[1]);
    expect(other.status).toBe(202);
    expect(other.body).not.toEqual(first.body);
    const pending = await listPendingFileUploadOutboxRequests(context.db, 100);
    const owned = pending.filter((entry) => owners.includes(entry.userId));
    expect(owned).toHaveLength(2);
    for (const entry of owned) {
      expect(await findFileUploadForUser(context.db, entry.uploadId, entry.userId)).toMatchObject({
        importType: "fit-file",
        state: "queued",
        expectedSizeBytes: fit.length,
      });
      expect(
        await findFileUploadForUser(
          context.db,
          entry.uploadId,
          owners.find((owner) => owner !== entry.userId) ?? "",
        ),
      ).toBeNull();
    }
    expect(writes).toEqual([fit, fit]);
  });

  it("rolls back queue admission on storage failure and accepts an identical retry", async () => {
    const fit = syntheticFit("activity", 120);
    const before = await listPendingFileUploadOutboxRequests(context.db, 100);
    server.use(
      http.put(
        "http://fit-storage.test/imports/*",
        () => new HttpResponse("<Error><Code>AccessDenied</Code></Error>", { status: 403 }),
      ),
    );
    try {
      expect((await post(fit)).status).toBe(503);
      expect(await listPendingFileUploadOutboxRequests(context.db, 100)).toEqual(before);
    } finally {
      server.resetHandlers();
    }
    expect((await post(fit)).status).toBe(202);
    expect(await listPendingFileUploadOutboxRequests(context.db, 100)).toHaveLength(
      before.length + 1,
    );
  });

  it("rejects a valid weight file and corrupted FIT bytes before storage", async () => {
    const before = writes.length;
    expect((await post(syntheticFit("weight"))).status).toBe(400);
    const corrupt = syntheticFit();
    corrupt[corrupt.length - 1] ^= 255;
    expect((await post(corrupt)).status).toBe(400);
    expect(writes).toHaveLength(before);
  });

  it.each(["activity", "weight"] as const)(
    "rejects %s samples missing timestamps before storage",
    async (type) => {
      const before = writes.length;
      const response = await post(syntheticFit(type, 110, false));
      expect(writes).toHaveLength(before);
      expect(response).toMatchObject({
        status: 400,
        body: { error: "Expected a valid FIT activity." },
      });
    },
  );

  it("requires a dedicated unexpired, unrevoked personal token", async () => {
    const owner = owners[0];
    if (!owner) throw new Error("Missing test owner");
    const fit = syntheticFit("activity", 130);
    const before = writes.length;
    const session = await createSession(context.db, owner);
    expect((await post(fit, session.sessionId)).status).toBe(401);
    expect((await post(fit, "opaque-oauth-access-token")).status).toBe(401);
    const readOnly = await createMcpToken(context.db, {
      userId: owner,
      name: "Reader",
      scopes: ["activity:read", "sync:write"],
      expiresAt: null,
    });
    expect((await post(fit, readOnly.token)).status).toBe(403);
    expect(
      await updateMcpTokenScopes(context.db, owner, readOnly.metadata.id, ["activity:write"]),
    ).toBeNull();
    expect((await post(fit, readOnly.token)).status).toBe(403);
    const expired = await createMcpToken(context.db, {
      userId: owner,
      name: "Expired",
      scopes: ["activity:write"],
      expiresAt: new Date(0),
    });
    expect((await post(fit, expired.token)).status).toBe(401);
    expect(writes).toHaveLength(before);
    const uploadOnly = await createMcpToken(context.db, {
      userId: owner,
      name: "Upload only",
      scopes: ["activity:write"],
      expiresAt: null,
    });
    expect(uploadOnly.metadata.scopes).toEqual(["activity:write"]);
    expect((await post(fit, uploadOnly.token)).status).toBe(202);
    await revokeMcpToken(context.db, owner, uploadOnly.metadata.id);
    expect((await post(fit, uploadOnly.token)).status).toBe(401);
    expect(writes).toHaveLength(before + 1);
  });
});
