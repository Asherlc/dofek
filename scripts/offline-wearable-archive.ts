import { createHash } from "node:crypto";
import { once } from "node:events";
import { createReadStream, createWriteStream } from "node:fs";
import { chmod, mkdir, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { fileURLToPath } from "node:url";
import { createGunzip, createGzip } from "node:zlib";
import { GetObjectCommand, paginateListObjectsV2, type S3Client } from "@aws-sdk/client-s3";
import { WHOOP_BLE_PROVIDER_ID } from "@dofek/providers/push-providers";
import { SENSOR_RECORD_CHANNEL, whoopSensorRecordSchema } from "@dofek/providers/whoop-sensors";
import { z } from "zod";
import { readMetricStreamArchiveLines } from "../src/metric-stream/archive-lines.ts";
import {
  METRIC_STREAM_BATCH_COMPLETED_EVENT_TYPE,
  METRIC_STREAM_DELETED_EVENT_TYPE,
  metricStreamBatchCompletedEventV1Schema,
  metricStreamDeletedEventV1Schema,
  metricStreamDeletedEventV2Schema,
  metricStreamDeletedEventV3Schema,
  metricStreamEventV1Schema,
  metricStreamEventV2Schema,
} from "../src/metric-stream/events.ts";
import {
  isMetricStreamChannelAdmitted,
  normalizeMetricStreamRow,
} from "../src/metric-stream/normalization.ts";
import { parseMetricStreamArchiveObjectKey } from "../src/metric-stream/r2-replay.ts";
import { decodeWhoopSensorRecord } from "../src/metric-stream/whoop-sensor-decoder.ts";
import { createR2Client, requiredR2EnvironmentVariable } from "../src/r2-storage.ts";

const rootPrefix = "metric-stream/v1/";
const groupSize = 512;
const FRAME_CHANNEL_POLICY = { include: [SENSOR_RECORD_CHANNEL] };
const objectSchema = z.object({
  key: z.string().min(1),
  etag: z.string().min(1),
  size: z.number().int().positive(),
  lastModified: z.iso.datetime({ offset: true }),
});
const headerSchema = z.object({ version: z.number().int(), eventType: z.string().optional() });
type SnapshotObject = z.infer<typeof objectSchema>;
const chunkCheckpointSchema = z.object({
  fingerprint: z.string(),
  index: z.number().int().nonnegative(),
  digest: z.string().regex(/^[a-f0-9]{64}$/),
});
const dateTimeSchema = z.iso.datetime({ offset: true });

function coordinates(key: string) {
  const info = parseMetricStreamArchiveObjectKey(key);
  if ("transport" in info || info.lastOffset < info.firstOffset) {
    throw new Error("Archive object has no supported ordering coordinates");
  }
  return {
    topic: info.topic,
    partition: info.partition,
    firstOffset: info.firstOffset.toString(),
    lastOffset: info.lastOffset.toString(),
  };
}

async function writeSnapshot(client: S3Client, bucket: string, prefix: string, output: string) {
  if (!prefix.startsWith(rootPrefix)) throw new Error(`Use a prefix under ${rootPrefix}`);
  if (await fileExists(output)) throw new Error("Archive snapshot output already exists");
  const cutoff = new Date();
  const staged = `${output}.partial`;
  const out = createWriteStream(staged, { flags: "wx", mode: 0o600 });
  await once(out, "open");
  try {
    let count = 0;
    for await (const page of paginateListObjectsV2(
      { client },
      { Bucket: bucket, Prefix: prefix },
    )) {
      for (const item of page.Contents ?? []) {
        if (!item.LastModified) throw new Error("Archive listing omitted an object timestamp");
        if (item.LastModified > cutoff) continue;
        const itemInfo = objectSchema.parse({
          key: item.Key,
          etag: item.ETag,
          size: item.Size,
          lastModified: item.LastModified.toISOString(),
        });
        coordinates(itemInfo.key);
        if (!out.write(`${JSON.stringify(itemInfo)}\n`)) await once(out, "drain");
        count += 1;
      }
    }
    out.end();
    await once(out, "finish");
    await rename(staged, output);
    console.log(`Frozen archive snapshot contains ${count} objects`);
  } catch (error) {
    out.destroy();
    await rm(staged, { force: true });
    throw error;
  }
}

function projectSkinTemperature(event: ReturnType<typeof normalizeMetricStreamRow>) {
  if (
    event.providerId !== WHOOP_BLE_PROVIDER_ID ||
    !isMetricStreamChannelAdmitted(event.channel, FRAME_CHANNEL_POLICY) ||
    !event.metadata ||
    typeof event.metadata !== "object" ||
    !("frameHex" in event.metadata)
  ) {
    return;
  }
  const reading = decodeWhoopSensorRecord(whoopSensorRecordSchema.parse(event.metadata));
  if (reading.skinTemperatureC === null || reading.measuredAt === null) return;
  return { value: reading.skinTemperatureC, measuredAt: reading.measuredAt };
}

function retainedEvent(raw: unknown, eligible: ReadonlySet<string>) {
  const header = headerSchema.parse(raw);
  if (header.eventType === METRIC_STREAM_BATCH_COMPLETED_EVENT_TYPE) {
    metricStreamBatchCompletedEventV1Schema.parse(raw);
    return;
  }
  if (header.eventType === METRIC_STREAM_DELETED_EVENT_TYPE) {
    const schema = [
      metricStreamDeletedEventV1Schema,
      metricStreamDeletedEventV2Schema,
      metricStreamDeletedEventV3Schema,
    ][header.version - 1];
    if (!schema) throw new Error("Unsupported archive delete version");
    const event = schema.parse(raw);
    const owner = event.scope.userId;
    if (owner === undefined || eligible.has(owner.toLowerCase())) return { event };
    return;
  }
  if (header.eventType !== undefined || (header.version !== 1 && header.version !== 2)) {
    throw new Error("Unsupported archive event");
  }
  const parsed = (
    header.version === 1 ? metricStreamEventV1Schema : metricStreamEventV2Schema
  ).parse(raw);
  if (!eligible.has(parsed.userId.toLowerCase())) return;
  const event = normalizeMetricStreamRow(parsed);
  // Keep revisions even if one changes a measurement to a non-sensor payload.
  const { metadata, point: _point, ...sensor } = event;
  const context = typeof metadata === "object" && metadata !== null ? metadata : {};
  const availableAt =
    "interval_end" in context ? dateTimeSchema.parse(context.interval_end) : undefined;
  if (availableAt !== undefined && Date.parse(availableAt) < Date.parse(event.recordedAt)) {
    throw new Error("Observation became available before it was recorded");
  }
  return {
    event: sensor,
    workoutConditioned: Boolean(event.activityId || "workout_uuids" in context),
    availableAt,
    skinTemperature: projectSkinTemperature(event),
  };
}

async function scanObject(
  client: S3Client,
  bucket: string,
  item: SnapshotObject,
  eligible: ReadonlySet<string>,
  emit: (text: string) => Promise<void>,
  signal: AbortSignal,
): Promise<number> {
  const location = coordinates(item.key);
  const response = await client.send(
    new GetObjectCommand({ Bucket: bucket, Key: item.key, IfMatch: item.etag }),
    { abortSignal: signal },
  );
  if (!(response.Body instanceof Readable))
    throw new Error("Archive response has no readable body");
  if (response.ContentLength !== item.size || response.ETag !== item.etag) {
    response.Body.destroy();
    throw new Error("Archive object does not match the frozen inventory");
  }
  let objectLines = 0;
  let count = 0;
  const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
  await pipeline(
    response.Body,
    createGunzip(),
    async (source) => {
      let buffered: string[] = [];
      let bufferedBytes = 0;
      for await (const { payload, lineOrdinal } of readMetricStreamArchiveLines(
        source,
        1_000_000,
      )) {
        objectLines = lineOrdinal;
        if (payload.length === 0 || (payload.length === 1 && payload[0] === 13)) continue;
        let event: ReturnType<typeof retainedEvent>;
        try {
          event = retainedEvent(JSON.parse(decoder.decode(payload)), eligible);
        } catch {
          throw new Error(`Unrecognized archive event at ${item.key} line ${objectLines}`);
        }
        if (event) {
          const output = JSON.stringify({ ...location, line: lineOrdinal - 1, ...event });
          buffered.push(output);
          bufferedBytes += Buffer.byteLength(output) + 1;
          count += 1;
        }
        if (bufferedBytes >= 128 * 1024) {
          await emit(`${buffered.join("\n")}\n`);
          buffered = [];
          bufferedBytes = 0;
        }
      }
      if (buffered.length) await emit(`${buffered.join("\n")}\n`);
    },
    { signal },
  );
  return count;
}

async function fileExists(file: string) {
  try {
    await stat(file);
    return true;
  } catch (error) {
    if (z.object({ code: z.literal("ENOENT") }).safeParse(error).success) return false;
    throw error;
  }
}

async function chunkDigest(file: string) {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  return hash.digest("hex");
}

async function scanGroup(
  client: S3Client,
  bucket: string,
  objects: SnapshotObject[],
  eligible: ReadonlySet<string>,
  output: string,
  concurrency: number,
) {
  const staged = `${output}.partial-${process.pid}`;
  // A group is published only after every object and the gzip stream finish.
  const controller = new AbortController();
  const zipper = createGzip({ level: 1 });
  zipper.setMaxListeners(concurrency + 10);
  const compression = pipeline(zipper, createWriteStream(staged, { flags: "wx", mode: 0o600 }));
  void compression.catch((error: unknown) => controller.abort(error));
  let next = 0;
  let count = 0;
  async function emit(data: string) {
    if (!zipper.write(data)) await once(zipper, "drain", { signal: controller.signal });
  }
  const workers = Array.from({ length: Math.min(concurrency, objects.length) }, async () => {
    try {
      while (next < objects.length) {
        const item = objects[next++];
        if (!item) throw new Error("Archive group index exceeded its expected size");
        controller.signal.throwIfAborted();
        const retained = await scanObject(client, bucket, item, eligible, emit, controller.signal);
        count += retained;
      }
    } catch (error) {
      controller.abort(error);
      // Do not leave any other reader waiting on compression backpressure.
      zipper.destroy(error instanceof Error ? error : new Error(String(error)));
      throw error;
    }
  });
  try {
    await Promise.all(workers);
    zipper.end();
    await compression;
    await rename(staged, output);
    return count;
  } catch (error) {
    await Promise.allSettled([...workers, compression]);
    await rm(staged, { force: true });
    throw controller.signal.reason ?? error;
  }
}

async function scan(
  client: S3Client,
  bucket: string,
  snapshot: string,
  roster: string,
  output: string,
  concurrency: number,
) {
  const snapshotText = await readFile(snapshot, "utf8");
  const rosterText = await readFile(roster, "utf8");
  const eligible = new Set(
    z
      .array(z.guid())
      .min(1)
      .parse(JSON.parse(rosterText))
      .map((account) => account.toLowerCase()),
  );
  const objects = snapshotText
    .trim()
    .split("\n")
    .map((line) => objectSchema.parse(JSON.parse(line)));
  const keys = new Set<string>();
  for (const item of objects) {
    coordinates(item.key);
    if (keys.has(item.key)) throw new Error("Archive snapshot repeats an object key");
    keys.add(item.key);
  }
  await mkdir(output, { recursive: true, mode: 0o700 });
  await chmod(output, 0o700);
  const fingerprint = createHash("sha256")
    .update("wearable-export-v3\0")
    .update(requiredR2EnvironmentVariable("R2_ENDPOINT"))
    .update("\0")
    .update(bucket)
    .update("\0")
    .update(snapshotText)
    .update("\0")
    .update(rosterText)
    .digest("hex");
  const marker = join(output, "snapshot.sha256");
  const accountDigest = createHash("sha256").update(rosterText).digest("hex");
  if (!(await fileExists(marker))) {
    if ((await readdir(output)).length)
      throw new Error("Archive scan directory has no snapshot checkpoint");
    await writeFile(marker, fingerprint, { flag: "wx", mode: 0o600 });
  }
  if ((await readFile(marker, "utf8")) !== fingerprint) {
    throw new Error("Output already belongs to a different archive snapshot or account list");
  }
  const groups = Math.ceil(objects.length / groupSize);
  const digests: string[] = [];
  for (let index = 0; index < groups; index += 1) {
    const file = join(output, `group-${String(index).padStart(5, "0")}.jsonl.gz`);
    const checkpoint = `${file}.sha256.json`;
    if (await fileExists(checkpoint)) {
      const entry = chunkCheckpointSchema.parse(JSON.parse(await readFile(checkpoint, "utf8")));
      if (
        entry.fingerprint !== fingerprint ||
        entry.index !== index ||
        entry.digest !== (await chunkDigest(file))
      ) {
        throw new Error("Archive scan chunk does not match its checkpoint");
      }
      digests.push(entry.digest);
      continue;
    }
    // A group without a checkpoint can come from an interruption after gzip
    // publication. Read its objects again before accepting any of its data.
    const count = await scanGroup(
      client,
      bucket,
      objects.slice(index * groupSize, (index + 1) * groupSize),
      eligible,
      file,
      concurrency,
    );
    const digest = await chunkDigest(file);
    const pendingCheckpoint = `${checkpoint}.partial-${process.pid}`;
    await writeFile(pendingCheckpoint, JSON.stringify({ fingerprint, index, digest }), {
      mode: 0o600,
      flag: "wx",
    });
    await rename(pendingCheckpoint, checkpoint);
    digests.push(digest);
    console.log(
      `Scanned ${Math.min((index + 1) * groupSize, objects.length)}/${objects.length} objects. Group retained ${count} records.`,
    );
  }
  const done = join(output, "complete.json");
  const pending = `${done}.partial-${process.pid}`;
  await writeFile(
    pending,
    JSON.stringify({
      groups,
      objects: objects.length,
      fingerprint,
      accountDigest,
      digests,
    }),
    {
      mode: 0o600,
      flag: "wx",
    },
  );
  await rename(pending, done);
}

export async function runArchiveCommand(args: readonly string[]) {
  const [command, first, second, third, workers = "32"] = args;
  const concurrency = Number(workers);
  const client = createR2Client();
  try {
    const bucket = requiredR2EnvironmentVariable("METRIC_STREAM_R2_BUCKET");
    if (command === "snapshot" && first && second && args.length === 3) {
      await writeSnapshot(client, bucket, first, second);
    } else if (
      command === "scan" &&
      first &&
      second &&
      third &&
      args.length <= 5 &&
      Number.isInteger(concurrency) &&
      concurrency >= 1 &&
      concurrency <= 64
    ) {
      await scan(client, bucket, first, second, third, concurrency);
    } else {
      throw new Error(
        "Use snapshot <prefix> <output> or scan <snapshot> <accounts> <output> [1-64 workers]",
      );
    }
  } finally {
    client.destroy();
  }
}

if (fileURLToPath(import.meta.url) === resolve(process.argv[1] ?? "")) {
  await runArchiveCommand(process.argv.slice(2));
}
