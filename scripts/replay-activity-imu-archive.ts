import { createHash } from "node:crypto";
import { Readable } from "node:stream";
import { parseArgs } from "node:util";
import { GetObjectCommand } from "@aws-sdk/client-s3";
import { z } from "zod";
import {
  ANALYTICS_PUBLICATION_RESOURCE,
  withAnalyticsQueryOwner,
} from "../src/analytics/analytics-query-owner.ts";
import { createClickHouseClientFromEnv } from "../src/db/clickhouse.ts";
import { createDatabaseFromEnv } from "../src/db/index.ts";
import {
  planArchivedImuBatch,
  readActivityImuArchive,
  requireArchivedImuDeletesApplied,
} from "../src/metric-stream/activity-imu-archive.ts";
import { selectActivityImuEvents } from "../src/metric-stream/activity-imu-scope.ts";
import { applyMetricStreamEventsToClickHouse } from "../src/metric-stream/clickhouse-sink.ts";
import { parseMetricStreamArchiveObjectKey } from "../src/metric-stream/r2-replay.ts";
import { createR2Client, requiredR2EnvironmentVariable } from "../src/r2-storage.ts";

const { values } = parseArgs({
  options: {
    "user-id": { type: "string" },
    "activity-group-id": { type: "string" },
    "archive-object": { type: "string" },
  },
});
const args = z
  .object({ "user-id": z.uuid(), "activity-group-id": z.uuid(), "archive-object": z.string() })
  .parse(values);
const scope = { userId: args["user-id"], groupId: args["activity-group-id"] };
const key = args["archive-object"];
parseMetricStreamArchiveObjectKey(key);

const bucket = requiredR2EnvironmentVariable("METRIC_STREAM_R2_BUCKET");
const storage = createR2Client();
const database = createDatabaseFromEnv();
const clickHouse = createClickHouseClientFromEnv();
try {
  const { Body: body } = await storage.send(new GetObjectCommand({ Bucket: bucket, Key: key }));
  if (!(body instanceof Readable)) throw new Error("The IMU archive object has no readable body");
  const { samples, deleteIds } = await readActivityImuArchive(body, scope.userId);
  // The live sink must remain able to acquire publication ownership and acknowledge deletes.
  await requireArchivedImuDeletesApplied(clickHouse, deleteIds);
  // Keep archive imports on the same publication lane and account fences as live ingestion.
  const intent = createHash("sha256")
    .update(JSON.stringify([scope, key]))
    .digest("hex");
  const batchSize = 1_000;
  const processed = await withAnalyticsQueryOwner(
    database,
    clickHouse,
    { resourceId: ANALYTICS_PUBLICATION_RESOURCE, intentId: `activity-imu-archive:${intent}` },
    async ({ client }) => {
      let count = 0;
      for (let offset = 0; offset < samples.length; offset += batchSize) {
        const batch = samples.slice(offset, offset + batchSize);
        const eligible = await selectActivityImuEvents(database, batch, scope);
        const { reconcile, inserts } = await planArchivedImuBatch(
          client.query.bind(client),
          scope.userId,
          eligible,
        );
        const allowed = new Set(reconcile);
        count += await applyMetricStreamEventsToClickHouse(client, reconcile, undefined, {
          select: async () => allowed,
          archiveInserts: inserts,
        });
      }
      return count;
    },
  );
  console.log(`Processed ${processed} activity IMU samples for the ClickHouse serving copy.`);
} finally {
  await Promise.all([clickHouse.close?.(), database.$client.end()]);
  storage.destroy();
}
