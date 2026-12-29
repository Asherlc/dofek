import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Encoder, Profile, Utils } from "@garmin/fitsdk";
import { and, eq } from "drizzle-orm";
import { HttpResponse, http } from "msw";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { persistClimbingLogEntries } from "../db/climbing-log-sync.ts";
import { activity, activityInterval } from "../db/schema/activity.ts";
import { climbingAttempt, climbingLogEntry, climbingLogEntryGrade } from "../db/schema/climbing.ts";
import { TEST_USER_ID } from "../db/schema/core.ts";
import { setupTestDatabase, type TestContext } from "../db/test-helpers.ts";
import { ensureProvider } from "../db/tokens.ts";
import { createCapturingMetricStreamPublisher } from "../providers/test-helpers.ts";
import { createProviderArtifactStorageTestContext } from "../test-helpers.ts";
import { importFitFile } from "./process-fit-file-import-job.ts";

const endpoint = "https://r2.fit-import-retention.test";
const archive = createProviderArtifactStorageTestContext(endpoint);
let context: TestContext;
let directory: string;

function sourceData(filePath: string, providerId = "fit-file") {
  return { filePath, originalPath: "uploaded.fit", userId: TEST_USER_ID, providerId };
}

function archivedKey(bytes: Buffer, providerId = "fit-file") {
  const digest = createHash("sha256").update(bytes).digest("hex");
  return `provider-artifacts/${TEST_USER_ID}/${providerId}/${digest}.fit`;
}

function encodedLambertsRide(workoutName: string): Buffer {
  const startedAt = Utils.convertDateToDateTime(new Date("2026-11-13T12:00:00Z"));
  const encoder = new Encoder();
  encoder.writeMesg({ mesgNum: Profile.MesgNum.FILE_ID, type: "activity" });
  encoder.writeMesg({
    mesgNum: Profile.MesgNum.WORKOUT,
    wktName: workoutName,
    sport: "cycling",
    numValidSteps: 5,
  });
  encoder.writeMesg({ mesgNum: Profile.MesgNum.ZONES_TARGET, maxHeartRate: 190 });

  let stageStart = startedAt + 120;
  for (const [index, { duration, target }] of [
    { duration: 360, target: 60 },
    { duration: 30, target: null },
    { duration: 360, target: 80 },
    { duration: 180, target: 90 },
    { duration: 90, target: null },
  ].entries()) {
    encoder.writeMesg({
      mesgNum: Profile.MesgNum.WORKOUT_STEP,
      messageIndex: index,
      durationType: "time",
      durationValue: duration * 1_000,
      ...(target === null
        ? { targetType: "open", intensity: "recovery" }
        : {
            targetType: "heartRate",
            targetValue: 0,
            customTargetValueLow: target,
            customTargetValueHigh: target,
          }),
    });
    encoder.writeMesg({
      mesgNum: Profile.MesgNum.RECORD,
      timestamp: stageStart,
      heartRate: 120,
      power: 150,
    });
    encoder.writeMesg({
      mesgNum: Profile.MesgNum.LAP,
      wktStepIndex: index,
      startTime: stageStart,
      timestamp: stageStart + duration,
      totalElapsedTime: duration,
      totalTimerTime: duration,
    });
    stageStart += duration;
  }
  encoder.writeMesg({
    mesgNum: Profile.MesgNum.SESSION,
    sport: "cycling",
    subSport: "indoorCycling",
    startTime: startedAt,
    timestamp: startedAt + 1_200,
    totalElapsedTime: 1_200,
  });
  return Buffer.from(encoder.close());
}

beforeAll(async () => {
  archive.server.activate({ onUnhandledFrame: "error" });
  context = await setupTestDatabase();
  await ensureProvider(context.db, "fit-file", "FIT File", undefined, TEST_USER_ID);
}, 60_000);

beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), "fit-import-retention-"));
  archive.originals.clear();
  archive.writes.length = 0;
  await context.db.delete(activity);
});

afterEach(async () => {
  archive.server.resetHandlers();
  await rm(directory, { recursive: true, force: true });
});

afterAll(async () => {
  archive.server.deactivate();
  archive.client.destroy();
  await context?.cleanup();
});

describe("shared native FIT import retains original files", () => {
  it("attaches the Crux FIT climbing splits to one activity with stable log and attempt IDs on replay", async () => {
    const bytes = await readFile(new URL("../fit/fixtures/climbing.fit", import.meta.url));
    const filePath = join(directory, "climbing.fit");
    await writeFile(filePath, bytes);
    const capture = createCapturingMetricStreamPublisher();
    const runImport = () =>
      importFitFile(
        context.db,
        sourceData(filePath),
        async () => {},
        capture.publisher,
        archive.storage,
      );
    expect((await runImport()).errors).toEqual([]);
    const stored = await context.db.select().from(activity);
    expect(stored).toHaveLength(1);
    const [storedActivity] = stored;
    if (!storedActivity) throw new Error("Expected stored climbing activity");
    expect(storedActivity.canonicalType).toBe("climbing");
    const readLogs = () =>
      context.db
        .select()
        .from(climbingLogEntry)
        .where(eq(climbingLogEntry.activityId, storedActivity.id))
        .orderBy(climbingLogEntry.externalId);
    const before = await readLogs();
    expect(before).toHaveLength(2);
    const attempts = [];
    for (const [index, entry] of before.entries()) {
      expect(entry).toMatchObject({
        userId: TEST_USER_ID,
        providerId: "fit-file",
        activityId: storedActivity.id,
        externalId: `fit:climb:${storedActivity.id}:${index + 1}`,
        title: `Climb ${index + 1}`,
        discipline: "rock_climbing",
        climbId: null,
        raw: {
          message_index: index,
          split_type: 9,
          status: index + 2,
          start_time: index === 0 ? "2026-11-10T12:00:00.000Z" : "2026-11-10T12:00:33.000Z",
          timestamp: index === 0 ? "2026-11-10T12:00:12.000Z" : "2026-11-10T12:00:51.000Z",
          end_time: index === 0 ? "2026-11-10T12:00:12.000Z" : "2026-11-10T12:00:51.000Z",
          first_lap_index: index * 2,
          total_elapsed_time: index === 0 ? 12 : 18,
          total_timer_time: index === 0 ? 12 : 18,
          num_falls: index === 0 ? 1 : 0,
          climb_grading_scale: 8,
          climb_grade_value: 6,
        },
      });
      expect(
        await context.db
          .select()
          .from(climbingLogEntryGrade)
          .where(eq(climbingLogEntryGrade.climbingLogEntryId, entry.id)),
      ).toEqual([expect.objectContaining({ system: "v_scale", value: "V5" })]);
      const recorded = await context.db
        .select()
        .from(climbingAttempt)
        .where(eq(climbingAttempt.climbingLogEntryId, entry.id));
      expect(recorded).toEqual([
        expect.objectContaining({
          scope: "climb",
          sourceCompleted: index === 1,
          sourceResult: index === 0 ? "climbAttempted" : "climbCompleted",
          fellOrHung: index === 0 ? true : null,
          ropeMethod: null,
          usedAid: null,
          receivedBeta: null,
          attemptIndex: null,
        }),
      ]);
      attempts.push(...recorded);
    }
    expect((await runImport()).errors).toEqual([]);
    expect(await context.db.select().from(activity)).toHaveLength(1);
    expect(await readLogs()).toEqual(before);
    for (const [index, entry] of before.entries()) {
      expect(
        await context.db
          .select()
          .from(climbingAttempt)
          .where(eq(climbingAttempt.climbingLogEntryId, entry.id)),
      ).toEqual([attempts[index]]);
      expect(
        await context.db
          .select()
          .from(climbingLogEntryGrade)
          .where(eq(climbingLogEntryGrade.climbingLogEntryId, entry.id)),
      ).toEqual([expect.objectContaining({ system: "v_scale", value: "V5" })]);
    }
    expect(await context.db.select().from(activityInterval)).toEqual([]);
    await context.db
      .delete(climbingLogEntry)
      .where(eq(climbingLogEntry.activityId, storedActivity.id));
  });

  it("imports lead and ungraded top-rope attempts without assigning a rope method to bouldering", async () => {
    // Generated by Asherlc/Crux at ed5c11c using the mixed session in test/fit.test.js.
    const bytes = await readFile(new URL("../fit/fixtures/crux-mixed.fit", import.meta.url));
    const filePath = join(directory, "crux-mixed.fit");
    await writeFile(filePath, bytes);

    const result = await importFitFile(
      context.db,
      sourceData(filePath),
      async () => {},
      createCapturingMetricStreamPublisher().publisher,
      archive.storage,
    );
    expect(result.errors).toEqual([]);

    const [stored] = await context.db.select().from(activity);
    if (!stored) throw new Error("Expected imported Crux activity");
    const rows = await context.db
      .select({
        ropeMethod: climbingAttempt.ropeMethod,
      })
      .from(climbingLogEntry)
      .innerJoin(climbingAttempt, eq(climbingAttempt.climbingLogEntryId, climbingLogEntry.id))
      .where(eq(climbingLogEntry.activityId, stored.id))
      .orderBy(climbingLogEntry.externalId);

    expect(rows.map((row) => row.ropeMethod)).toEqual(["lead", "top_rope", null]);
  });

  it.each([
    ["rockClimbing", "bouldering", "climbing"],
    ["rockClimbing", "indoorClimbing", "climbing"],
    ["cycling", "indoorCycling", "cycling"],
  ])(
    "imports only active climbing splits for native %s/%s sessions",
    async (sport, subSport, canonicalType) => {
      const startedAt = Utils.convertDateToDateTime(new Date("2026-11-10T12:00:00.000Z"));
      const encoder = new Encoder();
      encoder.writeMesg({ mesgNum: Profile.MesgNum.FILE_ID, type: "activity" });
      for (const [index, splitType] of ["climbActive", "climbRest", "climbActive"].entries()) {
        const startTime = startedAt + index * 20;
        encoder.writeMesg({
          mesgNum: Profile.MesgNum.RECORD,
          timestamp: startTime,
          heartRate: 100,
        });
        encoder.writeMesg({
          mesgNum: Profile.MesgNum.LAP,
          messageIndex: index,
          sport,
          subSport,
          startTime,
          timestamp: startTime + 20,
          totalElapsedTime: 20,
        });
        encoder.writeMesg({
          mesgNum: Profile.MesgNum.SPLIT,
          messageIndex: index,
          splitType,
          sport,
          subSport,
          startTime,
          endTime: startTime + 20,
          timestamp: startTime + 20,
          totalElapsedTime: 20,
          status: "climbCompleted",
          climbGradingScale: "vermin",
          climbGradeValue: 6,
        });
      }
      encoder.writeMesg({
        mesgNum: Profile.MesgNum.SESSION,
        sport,
        subSport,
        startTime: startedAt,
        timestamp: startedAt + 60,
        totalElapsedTime: 60,
      });
      const filePath = join(directory, "sport.fit");
      await writeFile(filePath, Buffer.from(encoder.close()));
      const result = await importFitFile(
        context.db,
        sourceData(filePath),
        async () => {},
        createCapturingMetricStreamPublisher().publisher,
        archive.storage,
      );
      expect(result.errors).toEqual([]);
      const [storedActivity] = await context.db.select().from(activity);
      if (!storedActivity) throw new Error("Expected recorded activity");
      expect(storedActivity.canonicalType).toBe(canonicalType);
      const entries = await context.db
        .select()
        .from(climbingLogEntry)
        .where(eq(climbingLogEntry.activityId, storedActivity.id))
        .orderBy(climbingLogEntry.externalId);
      if (canonicalType === "climbing") {
        expect(entries).toEqual(
          [0, 2].map((messageIndex, index) =>
            expect.objectContaining({
              activityId: storedActivity.id,
              externalId: `fit:climb:${storedActivity.id}:${index + 1}`,
              title: `Climb ${index + 1}`,
              raw: expect.objectContaining({ message_index: messageIndex, split_type: 9 }),
            }),
          ),
        );
      } else {
        expect(entries).toEqual([]);
      }
      await context.db
        .delete(climbingLogEntry)
        .where(eq(climbingLogEntry.activityId, storedActivity.id));
    },
  );

  it("retires stale FIT entries only after a complete import of the same activity and restores them on replay", async () => {
    const bytes = await readFile(new URL("../fit/fixtures/climbing.fit", import.meta.url));
    const filePath = join(directory, "climbing.fit");
    await writeFile(filePath, bytes);
    const data = {
      ...sourceData(filePath),
      activitySummary: {
        externalId: "stable-provider-climb",
        activityType: {
          canonicalType: "climbing" as const,
          providerType: "rock_climbing",
          modality: null,
        },
        startedAtIso: "2026-11-10T12:00:00.000Z",
        endedAtIso: "2026-11-10T12:01:05.000Z",
        name: "Climb session",
      },
    };
    const capture = createCapturingMetricStreamPublisher();
    const runImport = () =>
      importFitFile(context.db, data, async () => {}, capture.publisher, archive.storage);
    expect((await runImport()).errors).toEqual([]);
    const [stored] = await context.db.select().from(activity);
    if (!stored) throw new Error("Expected climbing activity");
    const readLogs = () =>
      context.db
        .select()
        .from(climbingLogEntry)
        .where(eq(climbingLogEntry.activityId, stored.id))
        .orderBy(climbingLogEntry.externalId);
    const original = await readLogs();
    expect(original).toHaveLength(2);
    await persistClimbingLogEntries(context.db, {
      userId: TEST_USER_ID,
      providerId: "fit-file",
      entries: [
        {
          externalId: "other-attached-log",
          activityId: stored.id,
          title: "Unrelated log",
          attempts: [{ scope: "climb" }],
        },
      ],
    });

    const timestamp = Utils.convertDateToDateTime(new Date(data.activitySummary.startedAtIso));
    const encodeReduced = (facts: {
      status?: "climbCompleted";
      climbSend?: 0 | 1;
      numFalls?: number;
    }) => {
      const encoder = new Encoder();
      encoder.writeMesg({ mesgNum: Profile.MesgNum.FILE_ID, type: "activity" });
      encoder.writeMesg({ mesgNum: Profile.MesgNum.RECORD, timestamp, heartRate: 91 });
      encoder.writeMesg({
        mesgNum: Profile.MesgNum.SPLIT,
        messageIndex: 0,
        splitType: "climbActive",
        sport: "rockClimbing",
        startTime: timestamp,
        endTime: timestamp + 12,
        timestamp: timestamp + 12,
        totalElapsedTime: 12,
        climbGradingScale: "vermin",
        climbGradeValue: 6,
        ...facts,
      });
      encoder.writeMesg({
        mesgNum: Profile.MesgNum.SESSION,
        sport: "rockClimbing",
        startTime: timestamp,
        timestamp: timestamp + 65,
        totalElapsedTime: 65,
      });
      return Buffer.from(encoder.close());
    };
    const corruptBytes = (input: Buffer) => {
      const corrupt = Buffer.from(input);
      corrupt.writeUInt8(corrupt.readUInt8(corrupt.length - 1) ^ 255, corrupt.length - 1);
      return corrupt;
    };
    const firstLog = original[0];
    if (!firstLog) throw new Error("Expected first climbing split");
    const readFirstAttempt = () =>
      context.db
        .select()
        .from(climbingAttempt)
        .where(eq(climbingAttempt.climbingLogEntryId, firstLog.id));
    const [originalAttempt] = await readFirstAttempt();
    if (!originalAttempt) throw new Error("Expected original climbing attempt");

    await writeFile(
      filePath,
      corruptBytes(encodeReduced({ status: "climbCompleted", climbSend: 1, numFalls: 1 })),
    );
    expect((await runImport()).errors).toEqual([]);
    expect(await readFirstAttempt()).toEqual([
      expect.objectContaining({
        id: originalAttempt.id,
        sourceCompleted: true,
        sourceResult: "climbCompleted",
        fellOrHung: true,
      }),
    ]);

    await writeFile(
      filePath,
      corruptBytes(encodeReduced({ status: "climbCompleted", climbSend: 0, numFalls: 0 })),
    );
    expect((await runImport()).errors).toEqual([]);
    expect(await readFirstAttempt()).toEqual([
      expect.objectContaining({
        id: originalAttempt.id,
        sourceCompleted: null,
        sourceResult: "climbCompleted",
        fellOrHung: null,
      }),
    ]);
    const reduced = encodeReduced({});
    const afterRecovery = await readLogs();
    expect(afterRecovery).toHaveLength(3);
    expect(afterRecovery.every((entry) => entry.providerAbsentAt === null)).toBe(true);
    expect((await context.db.select().from(activity))[0]?.fitRecoveryError).toEqual(
      expect.any(String),
    );

    await writeFile(filePath, reduced);
    expect((await runImport()).errors).toEqual([]);
    expect(await readFirstAttempt()).toEqual([
      expect.objectContaining({
        id: originalAttempt.id,
        sourceCompleted: null,
        sourceResult: null,
        fellOrHung: null,
      }),
    ]);
    const afterReduced = await readLogs();
    expect(afterReduced).toHaveLength(3);
    expect(afterReduced).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: original[0]?.id, providerAbsentAt: null }),
        expect.objectContaining({ id: original[1]?.id, providerAbsentAt: expect.any(Date) }),
        expect.objectContaining({ externalId: "other-attached-log", providerAbsentAt: null }),
      ]),
    );
    await writeFile(filePath, bytes);
    expect((await runImport()).errors).toEqual([]);
    expect((await readLogs()).every((entry) => entry.providerAbsentAt === null)).toBe(true);
    expect(await context.db.select().from(activity)).toHaveLength(1);
    await context.db.delete(climbingLogEntry).where(eq(climbingLogEntry.activityId, stored.id));
  });

  it("retains recorded Lamberts stages with original FIT evidence on a repeat import", async () => {
    const filePath = join(directory, "cycle.fit");
    await writeFile(filePath, encodedLambertsRide("LSCT"));
    const capture = createCapturingMetricStreamPublisher();
    for (const _ of [1, 2]) {
      const result = await importFitFile(
        context.db,
        sourceData(filePath),
        async () => {},
        capture.publisher,
        archive.storage,
      );
      expect(result.errors).toEqual([]);
    }
    const [storedActivity] = await context.db.select().from(activity);
    const intervals = await context.db
      .select()
      .from(activityInterval)
      .orderBy(activityInterval.intervalIndex);
    expect(intervals.map((interval) => interval.segmentType)).toEqual([
      "lsct_stage_1",
      "lsct_calibration",
      "lsct_stage_2",
      "lsct_stage_3",
      "lsct_recovery",
    ]);
    expect(intervals[0]).toMatchObject({
      startedAt: new Date("2026-11-13T12:02:00Z"),
      sourceKind: "provider_recorded",
      sourceProvider: "fit-file",
      sourceActivityId: storedActivity?.id,
      raw: {
        fitWorkout: { wkt_name: "LSCT" },
        fitZonesTarget: { max_heart_rate: 190 },
        fitWorkoutStep: { custom_target_value_low: 60 },
        fitLap: { wkt_step_index: 0 },
      },
    });
  });

  it("keeps a similar structured workout with a different name out of the test history", async () => {
    const filePath = join(directory, "cycle.fit");
    await writeFile(filePath, encodedLambertsRide("Progressive Ride"));
    const result = await importFitFile(
      context.db,
      sourceData(filePath),
      async () => {},
      createCapturingMetricStreamPublisher().publisher,
      archive.storage,
    );
    expect(result.errors).toEqual([]);
    expect(await context.db.select().from(activityInterval)).toEqual([]);
  });

  it("keeps a recoverable original after source cleanup and preserves reimport identity", async () => {
    const bytes = await readFile(new URL("../fit/fixtures/test.fit", import.meta.url));
    const filePath = join(directory, "source.fit");
    await writeFile(filePath, bytes);
    const capture = createCapturingMetricStreamPublisher();
    const result = await importFitFile(
      context.db,
      sourceData(filePath),
      async () => {},
      capture.publisher,
      archive.storage,
    );
    expect(result.errors).toEqual([]);
    const ownedActivity = and(
      eq(activity.userId, TEST_USER_ID),
      eq(activity.providerId, "fit-file"),
    );
    const before = await context.db.select().from(activity).where(ownedActivity);
    expect(before).toHaveLength(1);
    expect(before[0]?.raw).toMatchObject({ fitPath: "uploaded.fit" });

    await rm(filePath);
    const replayPath = join(directory, "recovered.fit");
    await archive.storage.materializeArtifact(archivedKey(bytes), replayPath);
    expect(await readFile(replayPath)).toEqual(bytes);
    const replay = await importFitFile(
      context.db,
      sourceData(replayPath),
      async () => {},
      capture.publisher,
      archive.storage,
    );
    expect(replay.errors).toEqual([]);
    const after = await context.db.select().from(activity).where(ownedActivity);
    expect(after).toHaveLength(1);
    expect(after[0]?.id).toBe(before[0]?.id);
    expect(after[0]?.externalId).toBe(before[0]?.externalId);
    expect(archive.writes).toEqual([archivedKey(bytes)]);
  });

  it("retains byte-exact malformed provider input even when native decoding fails", async () => {
    const bytes = Buffer.from("malformed original Wahoo FIT");
    const filePath = join(directory, "download.fit");
    await writeFile(filePath, bytes);
    const result = await importFitFile(
      context.db,
      sourceData(filePath, "wahoo"),
      async () => {},
      undefined,
      archive.storage,
    );
    expect(result.errors).toHaveLength(1);
    expect(result.recordsSynced).toBe(0);
    await rm(filePath);
    const replayPath = join(directory, "recovered.fit");
    await archive.storage.materializeArtifact(archivedKey(bytes, "wahoo"), replayPath);
    expect(await readFile(replayPath)).toEqual(bytes);
  });

  it("retains FIT file types that the current importer does not consume", async () => {
    const encoder = new Encoder();
    encoder.writeMesg({ mesgNum: Profile.MesgNum.FILE_ID, type: "monitoringB" });
    const bytes = Buffer.from(encoder.close());
    const filePath = join(directory, "monitoring.fit");
    await writeFile(filePath, bytes);
    const result = await importFitFile(
      context.db,
      sourceData(filePath, "garmin-dump"),
      async () => {},
      undefined,
      archive.storage,
    );
    expect(result).toEqual({ recordsSynced: 0, errors: [] });
    expect(archive.originals.get(archivedKey(bytes, "garmin-dump"))).toEqual(bytes);
  });

  it("does not decode or persist when the original cannot be archived", async () => {
    archive.server.use(
      http.put(
        `${endpoint}/imports/*`,
        () =>
          new HttpResponse(
            "<Error><Code>AccessDenied</Code><Message>Archive write denied</Message></Error>",
            { status: 403, headers: { "Content-Type": "application/xml" } },
          ),
      ),
    );
    const bytes = await readFile(new URL("../fit/fixtures/test.fit", import.meta.url));
    const filePath = join(directory, "source.fit");
    await writeFile(filePath, bytes);
    const capture = createCapturingMetricStreamPublisher();
    await expect(
      importFitFile(
        context.db,
        sourceData(filePath),
        async () => {},
        capture.publisher,
        archive.storage,
      ),
    ).rejects.toMatchObject({
      name: "OriginalFitRetentionError",
      cause: expect.objectContaining({ message: "Archive write denied" }),
    });
    expect(await readFile(filePath)).toEqual(bytes);
    expect(await context.db.select().from(activity)).toEqual([]);
    expect(capture.publishedMetricStreamRows).toEqual([]);
    expect(capture.deletedMetricStreamScopes).toEqual([]);
  });
});
