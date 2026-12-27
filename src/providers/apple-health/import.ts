import { createHash } from "node:crypto";
import { createReadStream, createWriteStream, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { and, eq, gte, sql } from "drizzle-orm";
import sax from "sax";
import yauzl from "yauzl";
import { z } from "zod";
import type { SyncDatabase } from "../../db/index.ts";
import { replaceMetricStreamBatch } from "../../db/metric-stream-writer.ts";
import { finishProviderActivityListSync } from "../../db/provider-activity-sync.ts";
import { dailyMetrics } from "../../db/schema/activity.ts";
import { clinicalRecord, healthEvent, medicationDoseEvent } from "../../db/schema/clinical.ts";
import { foodEntry } from "../../db/schema/nutrition.ts";
import { SOURCE_TYPE_FILE } from "../../db/sensor-channels.ts";
import { getTokenUserId } from "../../db/token-user-context.ts";
import { ensureProvider } from "../../db/tokens.ts";
import { logger } from "../../logger.ts";
import type { MetricStreamEventPublisher } from "../../metric-stream/publisher.ts";
import type { SyncError, SyncResult } from "../types.ts";
import { getStringAttrs } from "./dates.ts";
import {
  ALL_ROUTED_TYPES,
  aggregateSkinTempToDailyMetrics,
  aggregateSpO2ToDailyMetrics,
  BODY_MEASUREMENT_TYPES,
  collectDailyMetrics,
  DAILY_METRIC_TYPES,
  type DailyMetricsBySource,
  METRIC_STREAM_TYPES,
  upsertBodyMeasurementBatch,
  upsertDailyMetricsBatch,
  upsertHealthEventBatch,
  upsertMetricStreamBatch,
  upsertNutritionBatch,
  upsertSleepBatch,
  upsertWorkoutBatch,
} from "./db-insertion.ts";
import {
  type FhirAllergyIntolerance,
  type FhirCondition,
  type FhirDiagnosticReport,
  type FhirMedicationRequest,
  type FhirObservation,
  fhirResourceSchema,
  parseFhirAllergyIntolerance,
  parseFhirCondition,
  parseFhirDiagnosticReport,
  parseFhirMedicationRequest,
  parseFhirObservation,
} from "./fhir.ts";
import {
  type CategoryRecord,
  type HealthRecord,
  normalizedCategoryMetadata,
  sourceCalendarDay,
} from "./records.ts";
import type { ProgressInfo } from "./streaming.ts";
import { streamHealthExport } from "./streaming.ts";
import { NUTRITION_TYPES, normalizeXmlQuantity } from "./unit-conversion.ts";
import { type HealthWorkout, workoutExternalId } from "./workouts.ts";

const appleMedicationDoseEventSchema = z
  .object({
    uuid: z.string().optional(),
    startDate: z.string(),
    scheduledDate: z.string().nullable().optional(),
    logStatus: z.union([z.number(), z.string()]).optional(),
    medicationConceptIdentifier: z.string().nullable().optional(),
    medicationDisplayName: z.string().nullable().optional(),
    sourceName: z.string().nullable().optional(),
  })
  .passthrough();

function normalizeOptionalString(value: string | null | undefined): string | null {
  const trimmed = value?.trim();
  return trimmed && trimmed.length > 0 ? trimmed : null;
}

function categoryExternalId(record: CategoryRecord): string {
  const digest = createHash("sha256")
    .update(
      JSON.stringify([
        record.type,
        record.sourceBundle,
        record.sourceName,
        record.value,
        record.startDate.toISOString(),
        record.endDate.toISOString(),
        record.metadata,
      ]),
    )
    .digest("hex");
  return `ah-category:${digest}`;
}

function parseMedicationDoseRecordedAt(value: string): Date {
  const recordedAt = new Date(value);
  if (Number.isNaN(recordedAt.getTime())) {
    throw new Error(`Invalid medication dose event startDate: ${value}`);
  }
  return recordedAt;
}

function mapMedicationDoseStatus(logStatus: number | string | undefined): string {
  if (logStatus === 1 || logStatus === "1") return "taken";
  if (logStatus === 2 || logStatus === "2") return "skipped";
  const statusText = typeof logStatus === "string" ? normalizeOptionalString(logStatus) : null;
  return statusText ?? "unknown";
}

function medicationDoseEventName(input: {
  medicationConceptIdentifier?: string | null | undefined;
  medicationDisplayName?: string | null | undefined;
}): string {
  return (
    normalizeOptionalString(input.medicationDisplayName) ??
    normalizeOptionalString(input.medicationConceptIdentifier) ??
    "Unknown medication"
  );
}

function medicationDoseEventExternalId(input: {
  medicationConceptIdentifier?: string | null | undefined;
  medicationName: string;
  scheduledDate?: string | null | undefined;
  sourceFileName: string;
  startDate: string;
  uuid?: string | null | undefined;
}): string {
  const uuid = normalizeOptionalString(input.uuid);
  if (uuid) return uuid;

  return [
    "apple-health-medication-dose",
    input.startDate,
    normalizeOptionalString(input.scheduledDate) ?? "unscheduled",
    normalizeOptionalString(input.medicationConceptIdentifier) ?? input.medicationName,
    input.sourceFileName,
  ].join(":");
}

function medicationDoseEventConflictKey(row: typeof medicationDoseEvent.$inferInsert): string {
  return `${row.userId}:${row.providerId}:${row.externalId}`;
}

function hasDuplicateMedicationDoseConflictKeys(
  rows: Array<typeof medicationDoseEvent.$inferInsert>,
): boolean {
  const keys = new Set<string>();
  for (const row of rows) {
    const key = medicationDoseEventConflictKey(row);
    if (keys.has(key)) return true;
    keys.add(key);
  }
  return false;
}

/**
 * Extract export.xml from an Apple Health export ZIP file.
 * Returns the path to the extracted XML file in a temp directory.
 */
export class AppleHealthImportValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AppleHealthImportValidationError";
    Object.setPrototypeOf(this, new.target.prototype);
  }
}

export function extractExportXml(zipPath: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const outDir = join(tmpdir(), `apple-health-import-${Date.now()}`);
    mkdirSync(outDir, { recursive: true });

    yauzl.open(zipPath, { lazyEntries: true }, (err, zipfile) => {
      if (err || !zipfile) return reject(err ?? new Error("Failed to open ZIP"));

      zipfile.readEntry();
      zipfile.on("entry", (entry) => {
        // Look for export.xml (may be in apple_health_export/ subdirectory)
        if (entry.fileName.endsWith("export.xml")) {
          zipfile.openReadStream(entry, (err2, readStream) => {
            if (err2 || !readStream) return reject(err2 ?? new Error("Failed to read entry"));
            const outPath = join(outDir, "export.xml");
            const writeStream = createWriteStream(outPath);
            readStream.pipe(writeStream);
            writeStream.on("finish", () => resolve(outPath));
            writeStream.on("error", reject);
          });
        } else {
          zipfile.readEntry();
        }
      });

      zipfile.on("end", () => {
        reject(
          new AppleHealthImportValidationError(
            "Apple Health ZIP must contain export.xml; upload the original Apple Health export archive",
          ),
        );
      });
      zipfile.on("error", reject);
    });
  });
}

// ============================================================
// Default console progress reporter
// ============================================================

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(0)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

export function defaultConsoleProgress(info: ProgressInfo): void {
  const bar =
    "\u2588".repeat(Math.floor(info.percentage / 2)) +
    "\u2591".repeat(50 - Math.floor(info.percentage / 2));
  process.stderr.write(
    `\r[apple_health] ${bar} ${info.percentage}% ` +
      `(${formatBytes(info.bytesRead)}/${formatBytes(info.totalBytes)}) ` +
      `${info.recordCount} records, ${info.workoutCount} workouts, ${info.sleepCount} sleep`,
  );
  if (info.percentage >= 100) {
    process.stderr.write("\n");
  }
}

function collectWorkoutImportErrors(workouts: HealthWorkout[]): SyncError[] {
  return workouts.flatMap((workout) => {
    const message = workout.hangTen?.activitySegmentsError;
    if (!message) return [];
    return [
      {
        message,
        externalId: workoutExternalId(workout),
      },
    ];
  });
}

// ============================================================
// Import logic (shared between CLI and sync)
// ============================================================

export async function runImport(
  db: SyncDatabase,
  providerId: string,
  xmlPath: string,
  since: Date,
  onProgress?: (info: ProgressInfo) => void,
  metricStreamPublisher?: MetricStreamEventPublisher,
): Promise<SyncResult> {
  const start = Date.now();
  const errors: SyncError[] = [];
  let recordsSynced = 0;
  const presentWorkoutExternalIds = new Set<string>();
  let latestWorkoutTimestamp: Date | null = null;
  const scopedUserId = getTokenUserId();
  if (!scopedUserId) {
    throw new Error("apple-health import requires user context");
  }

  try {
    // Daily rows and food are replaced by source date. Stream rows use an instant.
    const firstDay = since.toISOString().slice(0, 10);
    function hasDailyAverage(record: HealthRecord) {
      const field = METRIC_STREAM_TYPES[record.type];
      return field === "spo2" || field === "skinTemperature";
    }
    function includeRecord(record: HealthRecord) {
      if (!Number.isFinite(record.startDate.getTime())) {
        throw new Error(`Invalid startDate for ${record.type}`);
      }
      if (DAILY_METRIC_TYPES.has(record.type) || NUTRITION_TYPES[record.type]) {
        return sourceCalendarDay(record) >= firstDay;
      }
      return (
        record.startDate >= since ||
        (hasDailyAverage(record) && sourceCalendarDay(record) >= firstDay)
      );
    }

    // Validate the complete imported window before replacing any existing data.
    await streamHealthExport(xmlPath, since, {
      includeRecord,
      onRecordBatch: async (records) => {
        for (const record of records) {
          const nutrition = NUTRITION_TYPES[record.type];
          if (
            (nutrition || !ALL_ROUTED_TYPES.has(record.type)) &&
            !Number.isFinite(record.endDate.getTime())
          ) {
            throw new Error(`Invalid endDate for ${record.type}`);
          }
          if (nutrition && !Number.isFinite(record.creationDate.getTime())) {
            throw new Error(`Invalid creationDate for ${record.type}`);
          }
          normalizeXmlQuantity(record);
        }
      },
      onSleepBatch: async () => {},
      onWorkoutBatch: async () => {},
      onCategoryBatch: async () => {},
    });

    // Delete existing rows for this provider/time range so re-imports don't
    // create duplicate metric stream samples and additive
    // daily metric upserts don't double-count across re-imports.
    const sinceDate = sql`${firstDay}::date`;
    const metricStreamReplacementScope = {
      userId: scopedUserId,
      providerId,
      recordedAtStart: since,
    };
    await replaceMetricStreamBatch(
      db,
      metricStreamReplacementScope,
      [],
      SOURCE_TYPE_FILE,
      metricStreamPublisher,
    );
    await db
      .delete(dailyMetrics)
      .where(
        and(
          eq(dailyMetrics.userId, scopedUserId),
          eq(dailyMetrics.providerId, providerId),
          gte(dailyMetrics.date, sinceDate),
        ),
      );
    await db
      .delete(foodEntry)
      .where(
        and(
          eq(foodEntry.userId, scopedUserId),
          eq(foodEntry.providerId, providerId),
          gte(foodEntry.date, sinceDate),
        ),
      );

    const dailyTotals: DailyMetricsBySource = new Map();
    const dailyAggregateMetricRecords: HealthRecord[] = [];
    const counts = await streamHealthExport(xmlPath, since, {
      includeRecord,
      onProgress,
      onRecordBatch: async (records) => {
        // Single-pass classification instead of 5 separate .filter() calls
        const metricRecords: HealthRecord[] = [];
        const bodyRecords: HealthRecord[] = [];
        const dailyRecords: HealthRecord[] = [];
        const nutritionRecords: HealthRecord[] = [];
        const unrouted: HealthRecord[] = [];
        for (const r of records) {
          if (hasDailyAverage(r)) {
            if (sourceCalendarDay(r) >= firstDay) dailyAggregateMetricRecords.push(r);
            if (r.startDate >= since) metricRecords.push(r);
          } else if (METRIC_STREAM_TYPES[r.type]) metricRecords.push(r);
          else if (BODY_MEASUREMENT_TYPES.has(r.type)) bodyRecords.push(r);
          else if (DAILY_METRIC_TYPES.has(r.type)) dailyRecords.push(r);
          else if (NUTRITION_TYPES[r.type]) nutritionRecords.push(r);
          else if (!ALL_ROUTED_TYPES.has(r.type)) unrouted.push(r);
        }

        if (dailyRecords.length) collectDailyMetrics(dailyRecords, dailyTotals);

        // Run all table inserts in parallel -- they target independent tables
        const results = await Promise.all([
          metricRecords.length > 0
            ? upsertMetricStreamBatch(
                db,
                providerId,
                metricRecords,
                metricStreamReplacementScope,
                metricStreamPublisher,
              )
            : 0,
          bodyRecords.length > 0
            ? upsertBodyMeasurementBatch(
                db,
                providerId,
                bodyRecords,
                metricStreamReplacementScope,
                metricStreamPublisher,
              )
            : 0,
          nutritionRecords.length > 0 ? upsertNutritionBatch(db, providerId, nutritionRecords) : 0,
          unrouted.length > 0 ? upsertHealthEventBatch(db, providerId, unrouted) : 0,
        ]);
        for (const c of results) recordsSynced += c;
      },
      onSleepBatch: async (records) => {
        const sleepCount = await upsertSleepBatch(db, providerId, records);
        recordsSynced += sleepCount;
      },
      onWorkoutBatch: async (workouts) => {
        for (const workout of workouts) {
          presentWorkoutExternalIds.add(workoutExternalId(workout));
          const workoutEnd = workout.endDate ?? workout.startDate;
          if (!latestWorkoutTimestamp || workoutEnd > latestWorkoutTimestamp) {
            latestWorkoutTimestamp = workoutEnd;
          }
        }
        const workoutCount = await upsertWorkoutBatch(
          db,
          providerId,
          workouts,
          metricStreamReplacementScope,
          metricStreamPublisher,
        );
        recordsSynced += workoutCount;
        errors.push(...collectWorkoutImportErrors(workouts));
      },
      onCategoryBatch: async (records) => {
        // Insert category records into health_event table
        const rows: (typeof healthEvent.$inferInsert)[] = records.map((r) => ({
          providerId,
          externalId: categoryExternalId(r),
          type: r.type,
          valueText: r.value ?? undefined,
          sourceName: r.sourceName,
          sourceBundle: r.sourceBundle,
          metadata: normalizedCategoryMetadata(r),
          startDate: r.startDate,
          endDate: r.endDate,
        }));
        for (let i = 0; i < rows.length; i += 500) {
          await db
            .insert(healthEvent)
            .values(rows.slice(i, i + 500))
            .onConflictDoNothing();
        }
        recordsSynced += rows.length;
      },
    });

    if (dailyTotals.size) {
      recordsSynced += await upsertDailyMetricsBatch(db, providerId, dailyTotals);
    }
    if (dailyAggregateMetricRecords.length > 0) {
      await aggregateSpO2ToDailyMetrics(db, providerId, dailyAggregateMetricRecords);
      await aggregateSkinTempToDailyMetrics(db, providerId, dailyAggregateMetricRecords);
    }

    await finishProviderActivityListSync(db, {
      providerId,
      userId: scopedUserId,
      windowStart: since,
      windowEnd: latestWorkoutTimestamp ?? since,
      presentExternalIds: presentWorkoutExternalIds,
    });

    logger.info(
      `[apple_health] Parsed ${counts.recordCount} records, ` +
        `${counts.workoutCount} workouts, ${counts.sleepCount} sleep records, ` +
        `${counts.categoryCount} category events`,
    );
  } catch (err) {
    errors.push({
      message: err instanceof Error ? err.message : String(err),
      cause: err,
    });
  }

  return { provider: providerId, recordsSynced, errors, duration: Date.now() - start };
}

/**
 * Import from a file path -- accepts either a .zip or .xml file.
 */
export async function importAppleHealthFile(
  db: SyncDatabase,
  filePath: string,
  since: Date,
  onProgress?: (info: ProgressInfo) => void,
  metricStreamPublisher?: MetricStreamEventPublisher,
): Promise<SyncResult> {
  await ensureProvider(db, "apple_health", "Apple Health");

  let xmlPath: string;
  let cleanupPath: string | null = null;

  if (filePath.endsWith(".zip")) {
    logger.info(`[apple_health] Extracting ${filePath}...`);
    xmlPath = await extractExportXml(filePath);
    cleanupPath = xmlPath;
    logger.info(`[apple_health] Extracted to ${xmlPath}`);
  } else {
    xmlPath = filePath;
  }

  // Default to console progress if no callback provided
  const progressFn = onProgress ?? defaultConsoleProgress;

  logger.info(`[apple_health] Importing from ${xmlPath} (since ${since.toISOString()})`);
  const result = await runImport(
    db,
    "apple_health",
    xmlPath,
    since,
    progressFn,
    metricStreamPublisher,
  );

  // Import clinical records (lab results) from zip
  if (filePath.endsWith(".zip")) {
    logger.info("[apple_health] Importing clinical records...");
    const labCounts = await importClinicalRecords(db, "apple_health", filePath, xmlPath);
    result.recordsSynced += labCounts.inserted;
    if (labCounts.errors.length > 0) {
      result.errors.push(...labCounts.errors);
    }
    logger.info(
      `[apple_health] ${labCounts.inserted} clinical records imported, ` +
        `${labCounts.skipped} skipped, ${labCounts.errors.length} errors`,
    );

    logger.info("[apple_health] Importing medication dose events...");
    const doseEventCounts = await importMedicationDoseEvents(db, "apple_health", filePath);
    result.recordsSynced += doseEventCounts.inserted;
    if (doseEventCounts.errors.length > 0) {
      result.errors.push(...doseEventCounts.errors);
    }
    logger.info(
      `[apple_health] ${doseEventCounts.inserted} medication dose events imported, ` +
        `${doseEventCounts.skipped} skipped, ${doseEventCounts.errors.length} errors`,
    );
  }

  // Clean up extracted temp file
  if (cleanupPath) {
    try {
      const { rmSync: rm } = await import("node:fs");
      const { dirname: dir } = await import("node:path");
      rm(dir(cleanupPath), { recursive: true, force: true });
    } catch {
      /* best effort */
    }
  }

  return result;
}

// ============================================================
// Clinical records import from ZIP
// ============================================================

export function readZipEntries(
  zipPath: string,
  match: (name: string) => boolean,
): Promise<{ name: string; data: Buffer }[]> {
  return new Promise((resolve, reject) => {
    const results: { name: string; data: Buffer }[] = [];
    yauzl.open(zipPath, { lazyEntries: true }, (err, zipfile) => {
      if (err || !zipfile) return reject(err ?? new Error("Failed to open ZIP"));

      zipfile.readEntry();
      zipfile.on("entry", (entry) => {
        if (match(entry.fileName)) {
          zipfile.openReadStream(entry, (err2, stream) => {
            if (err2 || !stream) {
              zipfile.close();
              reject(err2 ?? new Error(`Failed to read ZIP entry: ${entry.fileName}`));
              return;
            }
            const chunks: Buffer[] = [];
            stream.on("data", (chunk: Buffer) => chunks.push(chunk));
            stream.on("end", () => {
              results.push({ name: entry.fileName, data: Buffer.concat(chunks) });
              zipfile.readEntry();
            });
            stream.on("error", (error) => {
              zipfile.close();
              reject(error);
            });
          });
        } else {
          zipfile.readEntry();
        }
      });

      zipfile.on("end", () => resolve(results));
      zipfile.on("error", reject);
    });
  });
}

/**
 * Stream the on-disk export.xml with SAX, extracting only <ClinicalRecord>
 * sourceName -> resourceFilePath mappings. This avoids loading the full
 * 2.5GB XML into memory.
 */
export function buildSourceNameMap(xmlPath: string): Promise<Map<string, string>> {
  return new Promise((resolve, reject) => {
    const map = new Map<string, string>();
    const parser = sax.createStream(true, { trim: true });

    parser.on("opentag", (node) => {
      if (node.name === "ClinicalRecord") {
        const attrs = getStringAttrs(node);
        const sourceName: string | undefined = attrs.sourceName;
        const resourcePath: string | undefined = attrs.resourceFilePath;
        if (sourceName && resourcePath) {
          map.set(resourcePath.replace(/^\//, ""), sourceName);
        }
      }
    });

    parser.on("end", () => resolve(map));
    parser.on("error", (err) => reject(err));

    createReadStream(xmlPath, { encoding: "utf8" }).pipe(parser);
  });
}

export async function importClinicalRecords(
  db: SyncDatabase,
  providerId: string,
  zipPath: string,
  xmlPath: string,
): Promise<{ inserted: number; skipped: number; errors: SyncError[] }> {
  const errors: SyncError[] = [];
  const scopedUserId = getTokenUserId();
  if (!scopedUserId) {
    throw new Error("apple-health clinical import requires user context");
  }

  // Read all FHIR JSON files from the zip
  const clinicalFiles = await readZipEntries(
    zipPath,
    (name) => name.includes("clinical-records/") && name.endsWith(".json"),
  );

  // Parse files, separating by resource type
  const observations: { obs: FhirObservation; raw: Record<string, unknown>; fileName: string }[] =
    [];
  const diagnosticReports: {
    resource: FhirDiagnosticReport;
    raw: Record<string, unknown>;
    fileName: string;
  }[] = [];
  const medicationRequests: {
    resource: FhirMedicationRequest;
    raw: Record<string, unknown>;
    fileName: string;
  }[] = [];
  const conditions: { resource: FhirCondition; raw: Record<string, unknown>; fileName: string }[] =
    [];
  const allergies: {
    resource: FhirAllergyIntolerance;
    raw: Record<string, unknown>;
    fileName: string;
  }[] = [];
  let skipped = 0;

  for (const file of clinicalFiles) {
    try {
      const raw: unknown = JSON.parse(file.data.toString("utf-8"));
      const result = fhirResourceSchema.safeParse(raw);
      if (!result.success) {
        const resource = z.object({ resourceType: z.string() }).safeParse(raw);
        if (
          resource.success &&
          fhirResourceSchema.options.some(
            (schema) => schema.shape.resourceType.value === resource.data.resourceType,
          )
        ) {
          throw result.error;
        }
        skipped++;
        continue;
      }
      const rawFhir = z.record(z.string(), z.unknown()).parse(raw);
      switch (result.data.resourceType) {
        case "Observation":
          observations.push({ obs: result.data, raw: rawFhir, fileName: file.name });
          break;
        case "DiagnosticReport":
          diagnosticReports.push({ resource: result.data, raw: rawFhir, fileName: file.name });
          break;
        case "MedicationRequest":
          medicationRequests.push({ resource: result.data, raw: rawFhir, fileName: file.name });
          break;
        case "Condition":
          conditions.push({ resource: result.data, raw: rawFhir, fileName: file.name });
          break;
        case "AllergyIntolerance":
          allergies.push({ resource: result.data, raw: rawFhir, fileName: file.name });
          break;
      }
    } catch (err) {
      errors.push({
        message: `Failed to parse ${file.name}: ${err instanceof Error ? err.message : String(err)}`,
      });
    }
  }

  // Build source name map from XML stubs
  const sourceNameMap =
    clinicalFiles.length > 0 ? await buildSourceNameMap(xmlPath) : new Map<string, string>();

  const downloadedAt = new Date();
  const batch: (typeof clinicalRecord.$inferInsert)[] = [];

  for (const { resource, raw, fileName } of diagnosticReports) {
    try {
      const normalizedPath = fileName.replace(/^apple_health_export\//, "");
      const parsed = parseFhirDiagnosticReport(
        resource,
        sourceNameMap.get(normalizedPath) ?? "Unknown",
      );
      batch.push({
        userId: scopedUserId,
        providerId,
        externalId: parsed.externalId,
        clinicalType: "labResult",
        displayName: parsed.name,
        sourceName: parsed.sourceName,
        fhirVersion: "R4",
        fhir: raw,
        downloadedAt,
        recordedAt: parsed.recordedAt,
        issuedAt: parsed.issuedAt,
      });
    } catch (err) {
      errors.push({
        message: `DiagnosticReport ${resource.id}: ${err instanceof Error ? err.message : String(err)}`,
      });
    }
  }

  for (const { obs, raw, fileName } of observations) {
    const categories = Array.isArray(obs.category)
      ? obs.category
      : obs.category
        ? [obs.category]
        : [];
    const isLab = categories.some((cat) =>
      cat.coding?.some((c) => c.code === "laboratory" || c.code === "LAB"),
    );
    if (!isLab) {
      skipped++;
      continue;
    }

    try {
      const normalizedPath = fileName.replace(/^apple_health_export\//, "");
      const sourceName = sourceNameMap.get(normalizedPath) ?? "Unknown";
      const parsed = parseFhirObservation(obs, sourceName);
      batch.push({
        userId: scopedUserId,
        providerId,
        externalId: parsed.externalId,
        clinicalType: "labResult",
        displayName: parsed.testName,
        sourceName: parsed.sourceName,
        fhirVersion: "R4",
        fhir: raw,
        downloadedAt,
        recordedAt: parsed.recordedAt,
        issuedAt: parsed.issuedAt,
      });
    } catch (err) {
      errors.push({
        message: `Observation ${obs.id}: ${err instanceof Error ? err.message : String(err)}`,
        externalId: obs.id,
      });
    }
  }

  for (const { resource, raw, fileName } of medicationRequests) {
    try {
      const normalizedPath = fileName.replace(/^apple_health_export\//, "");
      const sourceName = sourceNameMap.get(normalizedPath) ?? "Unknown";
      const parsed = parseFhirMedicationRequest(resource, sourceName);
      batch.push({
        userId: scopedUserId,
        providerId,
        externalId: parsed.externalId,
        clinicalType: "medication",
        displayName: parsed.name,
        sourceName: parsed.sourceName,
        fhirVersion: "R4",
        fhir: raw,
        downloadedAt,
        recordedAt: parsed.authoredOn
          ? new Date(parsed.authoredOn)
          : parsed.startDate
            ? new Date(parsed.startDate)
            : undefined,
      });
    } catch (err) {
      errors.push({
        message: `MedicationRequest ${resource.id}: ${err instanceof Error ? err.message : String(err)}`,
        externalId: resource.id,
      });
    }
  }
  for (const { resource, raw, fileName } of conditions) {
    try {
      const normalizedPath = fileName.replace(/^apple_health_export\//, "");
      const sourceName = sourceNameMap.get(normalizedPath) ?? "Unknown";
      const parsed = parseFhirCondition(resource, sourceName);
      batch.push({
        userId: scopedUserId,
        providerId,
        externalId: parsed.externalId,
        clinicalType: "condition",
        displayName: parsed.name,
        sourceName: parsed.sourceName,
        fhirVersion: "R4",
        fhir: raw,
        downloadedAt,
        recordedAt: parsed.recordedDate
          ? new Date(parsed.recordedDate)
          : parsed.onsetDate
            ? new Date(parsed.onsetDate)
            : undefined,
      });
    } catch (err) {
      errors.push({
        message: `Condition ${resource.id}: ${err instanceof Error ? err.message : String(err)}`,
        externalId: resource.id,
      });
    }
  }
  for (const { resource, raw, fileName } of allergies) {
    try {
      const normalizedPath = fileName.replace(/^apple_health_export\//, "");
      const sourceName = sourceNameMap.get(normalizedPath) ?? "Unknown";
      const parsed = parseFhirAllergyIntolerance(resource, sourceName);
      batch.push({
        userId: scopedUserId,
        providerId,
        externalId: parsed.externalId,
        clinicalType: "allergy",
        displayName: parsed.name,
        sourceName: parsed.sourceName,
        fhirVersion: "R4",
        fhir: raw,
        downloadedAt,
        recordedAt: parsed.onsetDate ? new Date(parsed.onsetDate) : undefined,
      });
    } catch (err) {
      errors.push({
        message: `AllergyIntolerance ${resource.id}: ${err instanceof Error ? err.message : String(err)}`,
        externalId: resource.id,
      });
    }
  }
  for (const row of batch) {
    if ([row.recordedAt, row.issuedAt].some((date) => date && Number.isNaN(date.getTime()))) {
      errors.push({
        message: `Invalid clinical record date: ${row.externalId}`,
        externalId: row.externalId,
      });
    }
  }
  if (errors.length > 0) {
    return { inserted: 0, skipped, errors };
  }

  const inserted = await db.transaction(async (tx) => {
    // A validated ZIP is a complete replacement, including an empty archive.
    await tx
      .delete(clinicalRecord)
      .where(
        and(eq(clinicalRecord.userId, scopedUserId), eq(clinicalRecord.providerId, providerId)),
      );

    let inserted = 0;
    for (let i = 0; i < batch.length; i += 500) {
      const persisted = await tx
        .insert(clinicalRecord)
        .values(batch.slice(i, i + 500))
        .onConflictDoNothing()
        .returning({ id: clinicalRecord.id });
      inserted += persisted.length;
    }

    return inserted;
  });

  return { inserted, skipped, errors };
}

export async function importMedicationDoseEvents(
  db: SyncDatabase,
  providerId: string,
  zipPath: string,
): Promise<{ inserted: number; skipped: number; errors: SyncError[] }> {
  const errors: SyncError[] = [];
  const scopedUserId = getTokenUserId();
  if (!scopedUserId) {
    throw new Error("apple-health medication dose import requires user context");
  }

  const doseEventFiles = await readZipEntries(
    zipPath,
    (name) => name.endsWith(".json") && name.includes("MedicationDoseEvent"),
  );

  const skipped = 0;
  const batch: (typeof medicationDoseEvent.$inferInsert)[] = [];

  for (const file of doseEventFiles) {
    try {
      const raw: unknown = JSON.parse(file.data.toString("utf-8"));
      const parsed = appleMedicationDoseEventSchema.parse(raw);
      const medicationName = medicationDoseEventName(parsed);

      batch.push({
        providerId,
        userId: scopedUserId,
        externalId: medicationDoseEventExternalId({
          ...parsed,
          medicationName,
          sourceFileName: file.name,
        }),
        medicationName,
        medicationConceptId: normalizeOptionalString(parsed.medicationConceptIdentifier),
        doseStatus: mapMedicationDoseStatus(parsed.logStatus),
        recordedAt: parseMedicationDoseRecordedAt(parsed.startDate),
        sourceName: normalizeOptionalString(parsed.sourceName),
        raw,
      });
    } catch (err) {
      errors.push({
        message: `MedicationDoseEvent ${file.name}: ${err instanceof Error ? err.message : String(err)}`,
      });
    }
  }

  if (errors.length > 0) {
    return { inserted: 0, skipped, errors };
  }

  await db.transaction(async (tx) => {
    await tx
      .delete(medicationDoseEvent)
      .where(
        and(
          eq(medicationDoseEvent.userId, scopedUserId),
          eq(medicationDoseEvent.providerId, providerId),
        ),
      );

    const upsertMedicationDoseEvents = async (
      values: Array<typeof medicationDoseEvent.$inferInsert>,
    ) => {
      await tx
        .insert(medicationDoseEvent)
        .values(values)
        .onConflictDoUpdate({
          target: [
            medicationDoseEvent.userId,
            medicationDoseEvent.providerId,
            medicationDoseEvent.externalId,
          ],
          set: {
            medicationName: sql`excluded.medication_name`,
            medicationConceptId: sql`excluded.medication_concept_id`,
            doseStatus: sql`excluded.dose_status`,
            recordedAt: sql`excluded.recorded_at`,
            sourceName: sql`excluded.source_name`,
            raw: sql`excluded.raw`,
          },
        });
    };

    for (let batchStart = 0; batchStart < batch.length; batchStart += 500) {
      const batchSlice = batch.slice(batchStart, batchStart + 500);
      if (hasDuplicateMedicationDoseConflictKeys(batchSlice)) {
        for (const row of batchSlice) {
          await upsertMedicationDoseEvents([row]);
        }
      } else {
        await upsertMedicationDoseEvents(batchSlice);
      }
    }
  });

  return { inserted: batch.length, skipped, errors };
}
