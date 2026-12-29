import { randomBytes, randomUUID } from "node:crypto";
import { mkdir, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import {
  buildClickHouseBootstrapStatements,
  type ClickHouseClient,
  createClickHouseClientFromEnv,
  parsePostgresConnectionForClickHouse,
} from "../../../../src/db/clickhouse.ts";
import { buildActivityVo2MaxEstimateTableSql } from "../../../../src/db/clickhouse-activity-vo2max-estimate.ts";
import {
  buildDedupedSensorBackfillSql,
  buildSensorScalarSampleBackfillSql,
} from "../../../../src/db/clickhouse-deduped-sensor-test-helpers.ts";
import { createMigration as createActivityLocationMemberChangeMigration } from "../../../../src/db/clickhouse-migrations/0086_activity_location_member_change.ts";
import { buildPostgresFitnessRawTableStatements } from "../../../../src/db/clickhouse-raw-tables.ts";
import type { ActivitySensorStore } from "../repositories/activity-repository.ts";
import { ClickHouseActivitySensorStore } from "../repositories/clickhouse-activity-sensor-store.ts";
import { rebuildTestActivityPowerCurve } from "./activity-power-curve-test-helpers.ts";
import {
  analyticsBuildOrder,
  buildTestAnalyticsTableStatement,
  CLICKHOUSE_TEST_VIEW_REGEX,
  type IsolatedClickHouseDatabases,
  rewriteClickHouseDatabaseNames,
} from "./clickhouse-integration-test-models.ts";
import {
  buildTestActivityHeartRateZonesSelectSql,
  buildTestActivityLocationSampleSelectSql,
  buildTestActivityLocationSummarySelectSql,
  buildTestActivityOriginSelectSql,
  buildTestActivitySensorSampleSelectSql,
  buildTestActivitySensorSummarySelectSql,
  buildTestActivityStreamPointsSelectSql,
  buildTestActivitySummarySelectSql,
  buildTestDailyRecoveryInputsSelectSql,
  buildTestDedupedActivitiesSelectSql,
  buildTestHikingActivitySelectSql,
  buildTestProviderStatsSelectSql,
  buildTestRestingHeartRateSelectSql,
} from "./clickhouse-integration-test-read-models-a.ts";
import {
  buildTestBodyMeasurementSelectSql,
  buildTestDailyActivityLoadSelectSql,
  buildTestDailyBodyMeasurementSelectSql,
  buildTestDailyHealthMeasurementSelectSql,
  buildTestDailyHealthSensorSelectSql,
  buildTestDailySleepSelectSql,
  buildTestRecoveryReadModelSelectSql,
  buildTestStrainReadModelSelectSql,
} from "./clickhouse-integration-test-read-models-b.ts";

interface ClickHouseSyncTestContext {
  addCleanup(cleanup: () => Promise<void>): void;
  connectionString: string;
}

export interface ClickHouseMetricStreamSeedRow {
  id?: string;
  activityId?: string | null;
  userId: string;
  recordedAt: string;
  channel: string;
  providerId: string;
  externalId?: string | null;
  deviceId?: string | null;
  sourceType?: string | null;
  scalar?: number | null;
  vector?: readonly number[] | null;
  point?: string;
  metadata?: string;
  generation?: number;
  isDeleted?: boolean;
  version?: number;
}

export interface ClickHouseActivityPolarizationZoneSeedRow {
  activityId: string;
  userId: string;
  startedAt: string;
  maxHr: number;
  z1Seconds: number;
  z2Seconds: number;
  z3Seconds: number;
}

interface ClickHouseTestHandle {
  client: ClickHouseClient;
  setupClient: ReturnType<typeof createIsolatedClickHouseClient>;
}

interface RawTableSync {
  columns: string[];
  tableName: string;
}

type ClickHouseTestStoreSync = (
  client: ClickHouseClient,
  connectionString: string,
) => Promise<void>;

const handlesByContext = new WeakMap<ClickHouseSyncTestContext, ClickHouseTestHandle>();
const clickHouseTestSetupSemaphoreDirectory = join(
  tmpdir(),
  "dofek-clickhouse-integration-test-slots",
);
const clickHouseTestSetupSlotCount = 2;
const clickHouseTestSetupSlotTimeoutMilliseconds = 55_000;
const clickHouseTestSetupStaleSlotMilliseconds = 300_000;
const rawTableSyncs: RawTableSync[] = [
  {
    tableName: "activity",
    columns: [
      "id",
      "group_id",
      "provider_id",
      "user_id",
      "external_id",
      "canonical_type",
      "provider_type",
      "modality",
      "started_at",
      "ended_at",
      "name",
      "notes",
      "perceived_exertion",
      "source_name",
      "timezone",
      "start_utc_offset_minutes",
      "end_utc_offset_minutes",
      "local_time_source",
      "strava_id",
      "raw",
      "provider_absent_at",
      "created_at",
    ],
  },
  {
    tableName: "sleep_session",
    columns: [
      "id",
      "provider_id",
      "user_id",
      "external_id",
      "started_at",
      "ended_at",
      "duration_minutes",
      "deep_minutes",
      "rem_minutes",
      "light_minutes",
      "awake_minutes",
      "efficiency_pct",
      "staging_available",
      "sleep_type",
      "is_nap",
      "source_name",
      "timezone",
      "start_utc_offset_minutes",
      "end_utc_offset_minutes",
      "local_time_source",
      "created_at",
    ],
  },
  {
    tableName: "sleep_stage",
    columns: ["id", "session_id", "stage", "started_at", "ended_at", "source_name", "created_at"],
  },
  {
    tableName: "daily_metrics",
    columns: [
      "id",
      "date",
      "provider_id",
      "user_id",
      "hrv",
      "spo2_avg",
      "respiratory_rate_avg",
      "steps",
      "distance_km",
      "flights_climbed",
      "exercise_minutes",
      "walking_speed",
      "walking_step_length",
      "walking_double_support_pct",
      "walking_asymmetry_pct",
      "walking_steadiness",
      "stand_hours",
      "skin_temp_c",
      "push_count",
      "wheelchair_distance_km",
      "uv_exposure",
      "source_name",
      "created_at",
    ],
  },
  {
    tableName: "food_entry",
    columns: [
      "id",
      "provider_id",
      "user_id",
      "external_id",
      "date",
      "meal",
      "food_name",
      "food_description",
      "category",
      "provider_food_id",
      "provider_serving_id",
      "number_of_units",
      "logged_at",
      "source_name",
      "source_account_key",
      "started_at",
      "ended_at",
      "barcode",
      "serving_unit",
      "serving_weight_grams",
      "raw",
      "confirmed",
      "created_at",
    ],
  },
  {
    tableName: "health_event",
    columns: [
      "id",
      "provider_id",
      "user_id",
      "external_id",
      "type",
      "value",
      "value_text",
      "unit",
      "source_name",
      "start_date",
      "end_date",
      "created_at",
    ],
  },
  {
    tableName: "clinical_record",
    columns: [
      "id",
      "user_id",
      "provider_id",
      "external_id",
      "clinical_type",
      "display_name",
      "source_name",
      "fhir_version",
      "fhir",
      "downloaded_at",
      "recorded_at",
      "issued_at",
    ],
  },
  {
    tableName: "provider",
    columns: ["id", "name", "api_base_url", "user_id", "created_at"],
  },
  {
    tableName: "provider_priority",
    columns: [
      "provider_id",
      "priority",
      "sleep_priority",
      "body_priority",
      "recovery_priority",
      "daily_activity_priority",
    ],
  },
  {
    tableName: "device_priority",
    columns: [
      "provider_id",
      "source_name_pattern",
      "priority",
      "sleep_priority",
      "body_priority",
      "recovery_priority",
      "daily_activity_priority",
    ],
  },
  {
    tableName: "sensor_provider_priority",
    columns: ["provider_id", "channel", "priority"],
  },
  {
    tableName: "sensor_device_priority",
    columns: ["provider_id", "source_name_pattern", "channel", "priority"],
  },
  {
    tableName: "user_profile",
    columns: [
      "id",
      "name",
      "email",
      "birth_date",
      "max_hr",
      "resting_hr",
      "is_admin",
      "created_at",
      "updated_at",
    ],
  },
];

function clickHouseStringLiteral(value: string): string {
  return `'${value.replaceAll("\\", "\\\\").replaceAll("'", "\\'")}'`;
}

function buildPostgresTableFunction(connectionString: string, tableName: string): string {
  const postgres = parsePostgresConnectionForClickHouse(connectionString);
  return `postgresql(${clickHouseStringLiteral(postgres.hostAndPort)}, ${clickHouseStringLiteral(
    postgres.database,
  )}, ${clickHouseStringLiteral(tableName)}, ${clickHouseStringLiteral(
    postgres.user,
  )}, ${clickHouseStringLiteral(postgres.password)}, 'fitness')`;
}

function buildRawTableInsertStatement(connectionString: string, sync: RawTableSync): string {
  const columnList = sync.columns.join(",\n  ");
  return `INSERT INTO postgres_fitness.${sync.tableName} (
  ${columnList}
)
SELECT
  ${columnList}
FROM ${buildPostgresTableFunction(connectionString, sync.tableName)}`;
}

function rewriteClickHouseTestCommand(
  query: string,
  databases: IsolatedClickHouseDatabases,
  precomputedAnalyticsSelectByName: Map<string, string>,
): string[] {
  const rewrittenQuery = rewriteClickHouseDatabaseNames(query, databases).trim();
  if (
    rewrittenQuery.startsWith(
      `CREATE MATERIALIZED VIEW IF NOT EXISTS ${databases.analytics}.activity_location_member_change_ingest`,
    )
  ) {
    return [rewrittenQuery];
  }
  const viewMatch = rewrittenQuery.match(CLICKHOUSE_TEST_VIEW_REGEX);

  if (viewMatch) {
    const viewName = viewMatch[1];
    const selectSql = viewMatch[2];
    if (!viewName || !selectSql) {
      throw new Error("Could not parse ClickHouse test view statement");
    }
    if (viewName.endsWith(".activity_summary")) {
      precomputedAnalyticsSelectByName.set(
        `${databases.analytics}.activity_summary_rows`,
        buildTestActivitySummarySelectSql(databases),
      );
      return [rewrittenQuery];
    }
    const trimmedSelectSql = selectSql.trim();
    precomputedAnalyticsSelectByName.set(
      viewName,
      buildTestAnalyticsSelectSql(viewName, trimmedSelectSql, databases),
    );
    return [buildTestAnalyticsTableStatement(viewName)];
  }

  if (
    rewrittenQuery.startsWith(
      `CREATE TABLE IF NOT EXISTS ${databases.analytics}.resting_heart_rate_sleep_window`,
    )
  ) {
    precomputedAnalyticsSelectByName.set(
      `${databases.analytics}.resting_heart_rate_sleep_window`,
      buildTestRestingHeartRateSelectSql(databases),
    );
  }

  if (rewrittenQuery.startsWith(`DROP VIEW IF EXISTS ${databases.analytics}.`)) {
    return [rewrittenQuery.replace("DROP VIEW IF EXISTS", "DROP TABLE IF EXISTS")];
  }

  const rebuildAnalyticsPrefix = `REBUILD TEST ANALYTICS TABLE ${databases.analytics}.`;
  if (rewrittenQuery.startsWith(rebuildAnalyticsPrefix)) {
    const requestedViewName = rewrittenQuery.slice("REBUILD TEST ANALYTICS TABLE ".length);
    const viewName = requestedViewName.endsWith(".activity_summary")
      ? `${databases.analytics}.activity_summary_rows`
      : requestedViewName;
    const selectSql = precomputedAnalyticsSelectByName.get(viewName);
    if (!selectSql) {
      throw new Error(`Missing ClickHouse test analytics SELECT for ${viewName}`);
    }
    const columns = viewName.endsWith(".deduped_activities")
      ? "(activity_id,provider_id,user_id,primary_activity_id,canonical_type,provider_type,modality,started_at,ended_at,source_name,name,notes,timezone,start_utc_offset_minutes,end_utc_offset_minutes,local_time_source,raw,source_synced_at,source_providers,source_external_ids,absent_source_external_ids,member_activity_ids,active_member_activity_ids,representative_activity_id,primary_provider_id,primary_source_name,origin_candidate_member_ids,origin_evidence,refresh_version,is_deleted,refreshed_at,primary_canonical_type)"
      : viewName.endsWith(".activity_summary_rows")
        ? "(activity_id,user_id,canonical_type,provider_type,modality,name,started_at,ended_at,avg_hr,max_hr,min_hr,avg_power,max_power,avg_speed,max_speed,avg_cadence,elevation_gain_legacy,total_distance,centroid_lat,centroid_lng,avg_left_balance,avg_left_torque_eff,avg_right_torque_eff,avg_left_pedal_smooth,avg_right_pedal_smooth,elevation_gain_m,elevation_loss_m,avg_stance_time,avg_vertical_osc,avg_ground_contact_time,avg_stride_length,sample_count,hr_sample_count,power_sample_count,first_sample_at,last_sample_at,best_twenty_minute_power,smoothed_avg_power,climbing_elevation_gain_m,climbing_seconds,activity_source_refresh_version,refreshed_at)"
        : "";
    return [`TRUNCATE TABLE ${viewName}`, `INSERT INTO ${viewName}${columns}\n${selectSql}`];
  }

  return [rewrittenQuery];
}

function buildTestAnalyticsSelectSql(
  viewName: string,
  selectSql: string,
  databases: IsolatedClickHouseDatabases,
): string {
  if (viewName.endsWith(".v_activity")) {
    return buildTestActivityOriginSelectSql(selectSql, databases);
  }
  if (viewName.endsWith(".provider_stats")) {
    return buildTestProviderStatsSelectSql(selectSql);
  }
  return selectSql;
}

function createIsolatedClickHouseClient(
  client: ClickHouseClient,
  databases: IsolatedClickHouseDatabases,
): ClickHouseClient & Required<Pick<ClickHouseClient, "insert">> {
  const precomputedAnalyticsSelectByName = new Map<string, string>();
  return {
    exec: (options) =>
      client.exec({
        ...options,
        query: rewriteClickHouseDatabaseNames(options.query, databases),
      }),
    command: async (options) => {
      const queries = rewriteClickHouseTestCommand(
        options.query,
        databases,
        precomputedAnalyticsSelectByName,
      );
      let result: unknown;
      for (const query of queries) {
        try {
          result = await client.command({
            ...options,
            query,
            // Match dbt's bounded build policy instead of scaling buffers with host cores.
            clickhouse_settings: { ...options.clickhouse_settings, max_threads: 1 },
          });
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          throw new Error(`ClickHouse test command failed: ${query}\n${message}`);
        }
      }
      return result;
    },
    query: <TRow extends object>(options: {
      query: string;
      format: "JSONEachRow";
      query_params?: Record<string, unknown>;
    }) => {
      const queryParams = options.query_params ? { ...options.query_params } : undefined;
      if (queryParams?.database_name === "ingest") {
        queryParams.database_name = databases.ingest;
      }
      if (queryParams?.database_name === "analytics") {
        queryParams.database_name = databases.analytics;
      }
      if (queryParams?.database_name === "postgres_fitness") {
        queryParams.database_name = databases.postgresFitness;
      }
      return client.query<TRow>({
        ...options,
        query: rewriteClickHouseDatabaseNames(options.query, databases),
        query_params: queryParams,
      });
    },
    insert: async (options) => {
      if (!client.insert) {
        throw new Error("ClickHouse integration test client does not support inserts");
      }
      return client.insert({
        ...options,
        table: rewriteClickHouseDatabaseNames(options.table, databases),
      });
    },
    close: () => client.close?.() ?? Promise.resolve(),
  };
}

function isErrorCode(error: unknown, code: string): boolean {
  return error instanceof Error && "code" in error && error.code === code;
}

async function removeStaleClickHouseTestSetupSlot(slotPath: string): Promise<void> {
  try {
    const lockStats = await stat(slotPath);
    if (Date.now() - lockStats.mtimeMs > clickHouseTestSetupStaleSlotMilliseconds) {
      await rm(slotPath, { force: true, recursive: true });
    }
  } catch (error) {
    if (!isErrorCode(error, "ENOENT")) {
      throw error;
    }
  }
}

async function acquireClickHouseTestSetupSlot(): Promise<() => Promise<void>> {
  await mkdir(clickHouseTestSetupSemaphoreDirectory, { recursive: true });
  const startedAt = Date.now();

  while (true) {
    for (let slotIndex = 0; slotIndex < clickHouseTestSetupSlotCount; slotIndex += 1) {
      const slotPath = join(clickHouseTestSetupSemaphoreDirectory, `slot-${slotIndex}`);
      await removeStaleClickHouseTestSetupSlot(slotPath);
      try {
        await mkdir(slotPath);
        return async () => {
          await rm(slotPath, { force: true, recursive: true });
        };
      } catch (error) {
        if (!isErrorCode(error, "EEXIST")) {
          throw error;
        }
      }
    }

    if (Date.now() - startedAt > clickHouseTestSetupSlotTimeoutMilliseconds) {
      throw new Error("Timed out waiting for ClickHouse integration test setup slot");
    }
    await sleep(250);
  }
}

async function createClickHouseTestStore(
  testContext: ClickHouseSyncTestContext,
  syncStore: ClickHouseTestStoreSync,
  bootstrap = bootstrapClickHouseTestSchema,
): Promise<ActivitySensorStore> {
  const suffix = randomBytes(6).toString("hex");
  const databases = {
    analytics: `analytics_test_${suffix}`,
    ingest: `ingest_test_${suffix}`,
    postgresFitness: `postgres_fitness_test_${suffix}`,
  };
  const rawClient = createClickHouseClientFromEnv();
  const setupClient = createIsolatedClickHouseClient(rawClient, databases);
  const client = setupClient;
  handlesByContext.set(testContext, { client, setupClient });

  testContext.addCleanup(async () => {
    handlesByContext.delete(testContext);
    await rawClient.command({ query: `DROP DATABASE IF EXISTS ${databases.analytics} SYNC` });
    await rawClient.command({ query: `DROP DATABASE IF EXISTS ${databases.ingest} SYNC` });
    await rawClient.command({ query: `DROP DATABASE IF EXISTS ${databases.postgresFitness} SYNC` });
    await rawClient.close?.();
  });

  const releaseSlot = await acquireClickHouseTestSetupSlot();
  try {
    await bootstrap(setupClient, testContext.connectionString);
    await syncStore(setupClient, testContext.connectionString);
  } finally {
    await releaseSlot();
  }

  return new ClickHouseActivitySensorStore(client);
}

export async function createClickHouseTestActivitySensorStore(
  testContext: ClickHouseSyncTestContext,
): Promise<ActivitySensorStore> {
  return createClickHouseTestStore(testContext, syncClickHouseTestActivitySensorStoreWithClient);
}

/** Reader fixtures populate final tables directly and do not rebuild source models. */
export async function createClickHouseTestActivitySensorReaderStore(
  testContext: ClickHouseSyncTestContext,
): Promise<ActivitySensorStore> {
  return createClickHouseTestStore(testContext, async () => {});
}

export async function createClickHouseTestRawSensorStore(
  testContext: ClickHouseSyncTestContext,
): Promise<ActivitySensorStore> {
  return createClickHouseTestStore(testContext, syncClickHouseRawTablesWithClient);
}

const sleepEpisodeRawTableNames = [
  "sleep_session",
  "sleep_stage",
  "provider_priority",
  "device_priority",
] as const;

/** Mirrors the raw inputs used by episode reconciliation. The caller seeds its serving tables. */
export async function createClickHouseTestSleepEpisodeStore(
  testContext: ClickHouseSyncTestContext,
): Promise<ActivitySensorStore> {
  return createClickHouseTestStore(
    testContext,
    (client, connectionString) =>
      syncClickHouseRawTablesWithClient(client, connectionString, sleepEpisodeRawTableNames),
    async (client) => {
      await client.command({ query: "CREATE DATABASE IF NOT EXISTS analytics" });
      await client.command({ query: "CREATE DATABASE IF NOT EXISTS postgres_fitness" });
      const statements = buildPostgresFitnessRawTableStatements();
      for (const tableName of sleepEpisodeRawTableNames) {
        const statement = statements.find((query) =>
          query.startsWith(`CREATE TABLE IF NOT EXISTS postgres_fitness.${tableName} (`),
        );
        if (!statement)
          throw new Error(`Missing ClickHouse raw fixture definition for ${tableName}`);
        await client.command({ query: statement });
      }
    },
  );
}

export async function syncClickHouseTestSleepEpisodeStore(
  testContext: ClickHouseSyncTestContext,
): Promise<void> {
  const releaseSlot = await acquireClickHouseTestSetupSlot();
  try {
    const handle = handlesByContext.get(testContext);
    if (!handle) {
      throw new Error("ClickHouse test activity sensor store has not been created");
    }
    await syncClickHouseRawTablesWithClient(
      handle.setupClient,
      testContext.connectionString,
      sleepEpisodeRawTableNames,
    );
  } finally {
    await releaseSlot();
  }
}

export async function createClickHouseTestActivityPowerCurveStore(
  testContext: ClickHouseSyncTestContext,
): Promise<ActivitySensorStore> {
  return createClickHouseTestStore(
    testContext,
    syncClickHouseTestActivityPowerCurveStoreWithClient,
  );
}

export function getClickHouseTestClient(testContext: ClickHouseSyncTestContext): ClickHouseClient {
  const handle = handlesByContext.get(testContext);
  if (!handle) {
    throw new Error("ClickHouse test activity sensor store has not been created");
  }
  return handle.client;
}

export async function seedClickHouseActivityPolarizationZone(
  testContext: ClickHouseSyncTestContext,
  row: ClickHouseActivityPolarizationZoneSeedRow,
): Promise<void> {
  await getClickHouseTestClient(testContext).command({
    query: `INSERT INTO analytics.activity_cycling_polarization (
        activity_id,
        user_id,
        canonical_type,
        started_at,
        max_hr,
        z1_microseconds,
        z2_microseconds,
        z3_microseconds,
        is_deleted,
        refresh_version,
        refreshed_at
      )
      SELECT
        {activityId:UUID},
        {userId:UUID},
        'cycling',
        parseDateTime64BestEffort({startedAt:String}, 6),
        toNullable(toInt16({maxHr:Int16})),
        toUInt64(round({z1Seconds:Float64} * 1000000.0)),
        toUInt64(round({z2Seconds:Float64} * 1000000.0)),
        toUInt64(round({z3Seconds:Float64} * 1000000.0)),
        toUInt8(0),
        toUInt64(1),
        now64(9)`,
    query_params: {
      activityId: row.activityId,
      userId: row.userId,
      startedAt: row.startedAt,
      maxHr: row.maxHr,
      z1Seconds: row.z1Seconds,
      z2Seconds: row.z2Seconds,
      z3Seconds: row.z3Seconds,
    },
  });
}

async function bootstrapClickHouseTestSchema(
  client: ClickHouseClient,
  connectionString: string,
): Promise<void> {
  const defaultTestDatabases: IsolatedClickHouseDatabases = {
    analytics: "analytics",
    ingest: "ingest",
    postgresFitness: "postgres_fitness",
  };

  for (const statement of buildClickHouseBootstrapStatements(connectionString)) {
    await client.command({ query: statement });
  }
  for (const statement of createActivityLocationMemberChangeMigration().statements.slice(0, 2)) {
    await client.command({ query: statement });
  }
  await client.command({ query: "DROP TABLE IF EXISTS analytics.deduped_activities" });
  await client.command({
    query: `CREATE VIEW IF NOT EXISTS analytics.deduped_activities
AS
${buildTestDedupedActivitiesSelectSql(defaultTestDatabases)}`,
  });
  await client.command({
    query: `CREATE VIEW IF NOT EXISTS analytics.activity_sensor_sample
AS
${buildTestActivitySensorSampleSelectSql(defaultTestDatabases)}`,
  });
  await client.command({
    query: `CREATE VIEW IF NOT EXISTS analytics.activity_location_sample
AS
${buildTestActivityLocationSampleSelectSql(defaultTestDatabases)}`,
  });
  await client.command({
    query: `CREATE VIEW IF NOT EXISTS analytics.activity_location_summary_rows
AS
${buildTestActivityLocationSummarySelectSql(defaultTestDatabases)}`,
  });
  await client.command({
    query: `CREATE VIEW IF NOT EXISTS analytics.activity_sensor_summary_rows
AS
${buildTestActivitySensorSummarySelectSql(defaultTestDatabases)}`,
  });
  await client.command({
    query: `CREATE VIEW IF NOT EXISTS analytics.activity_stream_points
AS
${buildTestActivityStreamPointsSelectSql(defaultTestDatabases)}`,
  });
  await client.command({
    query: `CREATE VIEW IF NOT EXISTS analytics.activity_heart_rate_zones
AS
${buildTestActivityHeartRateZonesSelectSql(defaultTestDatabases)}`,
  });
  await client.command({
    query: `CREATE VIEW IF NOT EXISTS analytics.hiking_activity
AS
${buildTestHikingActivitySelectSql(defaultTestDatabases)}`,
  });
  await client.command({
    query: `CREATE VIEW IF NOT EXISTS analytics.daily_recovery_inputs
AS
${buildTestDailyRecoveryInputsSelectSql(defaultTestDatabases)}`,
  });
  await client.command({
    query: `CREATE VIEW IF NOT EXISTS analytics.daily_health_sensor
AS
${buildTestDailyHealthSensorSelectSql(defaultTestDatabases)}`,
  });
  await client.command({
    query: `CREATE VIEW IF NOT EXISTS analytics.daily_health_measurement
AS
${buildTestDailyHealthMeasurementSelectSql(defaultTestDatabases)}`,
  });
  await client.command({
    query: `CREATE VIEW IF NOT EXISTS analytics.daily_sleep
AS
${buildTestDailySleepSelectSql(defaultTestDatabases)}`,
  });
  await client.command({
    query: `CREATE VIEW IF NOT EXISTS analytics.daily_recovery
AS
${buildTestRecoveryReadModelSelectSql(defaultTestDatabases)}`,
  });
  await client.command({
    query: `CREATE VIEW IF NOT EXISTS analytics.daily_activity_load
AS
${buildTestDailyActivityLoadSelectSql(defaultTestDatabases)}`,
  });
  await client.command({
    query: `CREATE VIEW IF NOT EXISTS analytics.daily_strain
AS
${buildTestStrainReadModelSelectSql(defaultTestDatabases)}`,
  });
  await client.command({
    query: `CREATE VIEW IF NOT EXISTS analytics.v_body_measurement
AS
${buildTestBodyMeasurementSelectSql(defaultTestDatabases)}`,
  });
  await client.command({
    query: `CREATE VIEW IF NOT EXISTS analytics.daily_body_measurement
AS
${buildTestDailyBodyMeasurementSelectSql(defaultTestDatabases)}`,
  });
  await client.command({ query: buildActivityVo2MaxEstimateTableSql() });

  // Dbt read model tables — created here as empty ReplacingMergeTree tables so
  // repositories can query them without errors. Tests that exercise these
  // serving paths seed the minimal final rows they need.
  await client.command({
    query: buildTestAnalyticsTableStatement("analytics.activity_route_identity"),
  });
  await client.command({
    query: buildTestAnalyticsTableStatement("analytics.activity_power_curve"),
  });
  await client.command({
    query: buildTestAnalyticsTableStatement("analytics.activity_pace_curve"),
  });
  await client.command({
    query: buildTestAnalyticsTableStatement("analytics.activity_heart_rate_distribution"),
  });
  await client.command({
    query: buildTestAnalyticsTableStatement("analytics.activity_aerobic_efficiency"),
  });
  await client.command({
    query: buildTestAnalyticsTableStatement("analytics.activity_cycling_polarization"),
  });
  await client.command({
    query: buildTestAnalyticsTableStatement("analytics.cycling_activity"),
  });
  await client.command({
    query: buildTestAnalyticsTableStatement("analytics.daily_cycling"),
  });
}

export async function syncClickHouseTestActivitySensorStore(
  testContext: ClickHouseSyncTestContext,
): Promise<void> {
  const releaseSlot = await acquireClickHouseTestSetupSlot();
  try {
    await syncClickHouseTestActivitySensorStoreWithSlot(testContext);
  } finally {
    await releaseSlot();
  }
}

export async function syncClickHouseTestActivityPowerCurveStore(
  testContext: ClickHouseSyncTestContext,
): Promise<void> {
  const releaseSlot = await acquireClickHouseTestSetupSlot();
  try {
    const handle = handlesByContext.get(testContext);
    if (!handle) {
      throw new Error("ClickHouse test activity sensor store has not been created");
    }
    await syncClickHouseTestActivityPowerCurveStoreWithClient(
      handle.setupClient,
      testContext.connectionString,
    );
  } finally {
    await releaseSlot();
  }
}

async function syncClickHouseTestActivitySensorStoreWithSlot(
  testContext: ClickHouseSyncTestContext,
): Promise<void> {
  const handle = handlesByContext.get(testContext);
  if (!handle) {
    throw new Error("ClickHouse test activity sensor store has not been created");
  }

  await syncClickHouseTestActivitySensorStoreWithClient(
    handle.setupClient,
    testContext.connectionString,
  );
}

async function syncClickHouseTestActivitySensorStoreWithClient(
  client: ClickHouseClient,
  connectionString: string,
): Promise<void> {
  await syncClickHouseRawTablesWithClient(client, connectionString);
  await rebuildClickHouseSensorAnalyticsWithClient(client);
}

async function syncClickHouseTestActivityPowerCurveStoreWithClient(
  client: ClickHouseClient,
  connectionString: string,
): Promise<void> {
  await syncClickHouseRawTablesWithClient(client, connectionString);
  await rebuildClickHouseActivityPowerCurveDependenciesWithClient(client);
}

async function syncClickHouseRawTablesWithClient(
  client: ClickHouseClient,
  connectionString: string,
  tableNames?: readonly string[],
): Promise<void> {
  const syncs = tableNames
    ? rawTableSyncs.filter((sync) => tableNames.includes(sync.tableName))
    : rawTableSyncs;
  for (const rawTableSync of syncs) {
    await client.command({
      query: `TRUNCATE TABLE postgres_fitness.${rawTableSync.tableName}`,
    });
    await client.command({
      query: buildRawTableInsertStatement(connectionString, rawTableSync),
    });
  }
}

export async function insertClickHouseMetricStreamRows(
  testContext: ClickHouseSyncTestContext,
  rows: readonly ClickHouseMetricStreamSeedRow[],
): Promise<void> {
  if (rows.length === 0) {
    return;
  }

  const handle = handlesByContext.get(testContext);
  if (!handle) {
    throw new Error("ClickHouse test activity sensor store has not been created");
  }

  await handle.setupClient.insert({
    table: "ingest.metric_stream",
    format: "JSONEachRow",
    clickhouse_settings: { date_time_input_format: "best_effort" },
    values: rows.map((row) => ({
      id: row.id ?? randomUUID(),
      activity_id: row.activityId ?? null,
      user_id: row.userId,
      recorded_at: row.recordedAt,
      channel: row.channel,
      provider_id: row.providerId,
      external_id: row.externalId ?? null,
      device_id: row.deviceId ?? null,
      source_type: row.sourceType ?? null,
      scalar: row.scalar ?? null,
      vector: row.vector ?? [],
      point: row.point ?? "",
      metadata: row.metadata ?? "",
      ingested_at: new Date().toISOString(),
      is_deleted: row.isDeleted ? 1 : 0,
      version: row.version ?? 1,
      generation: row.generation ?? 0,
    })),
  });
}

export async function rebuildClickHouseSensorAnalytics(
  testContext: ClickHouseSyncTestContext,
): Promise<void> {
  const handle = handlesByContext.get(testContext);
  if (!handle) {
    throw new Error("ClickHouse test activity sensor store has not been created");
  }

  await rebuildClickHouseSensorAnalyticsWithClient(handle.setupClient);
}

export async function executeClickHouseTestCommand(
  testContext: ClickHouseSyncTestContext,
  query: string,
): Promise<void> {
  const handle = handlesByContext.get(testContext);
  if (!handle) {
    throw new Error("ClickHouse test activity sensor store has not been created");
  }

  await handle.setupClient.command({ query });
}

export async function rebuildClickHouseTestActivityPowerCurve(
  testContext: ClickHouseSyncTestContext,
): Promise<void> {
  const handle = handlesByContext.get(testContext);
  if (!handle) throw new Error("ClickHouse test activity sensor store has not been created");
  await rebuildTestActivityPowerCurve(handle.setupClient);
}

export async function seedClickHouseMetricStreamRows(
  testContext: ClickHouseSyncTestContext,
  rows: readonly ClickHouseMetricStreamSeedRow[],
): Promise<void> {
  await insertClickHouseMetricStreamRows(testContext, rows);
  await rebuildClickHouseSensorAnalytics(testContext);
}

async function rebuildClickHouseSensorAnalyticsWithClient(client: ClickHouseClient): Promise<void> {
  await client.command({ query: "TRUNCATE TABLE analytics.sensor_scalar_sample" });
  await client.command({ query: "TRUNCATE TABLE analytics.deduped_sensor" });
  await client.command({ query: "TRUNCATE TABLE analytics.deduped_activities" });
  await client.command({ query: "TRUNCATE TABLE analytics.activity_vo2max_estimate" });
  await client.command({ query: buildSensorScalarSampleBackfillSql() });
  await client.command({ query: buildDedupedSensorBackfillSql() });

  for (const viewName of analyticsBuildOrder) {
    await client.command({ query: `REBUILD TEST ANALYTICS TABLE ${viewName}` });
  }
}

async function rebuildClickHouseActivityPowerCurveDependenciesWithClient(
  client: ClickHouseClient,
): Promise<void> {
  await client.command({ query: "TRUNCATE TABLE analytics.sensor_scalar_sample" });
  await client.command({ query: "TRUNCATE TABLE analytics.deduped_sensor" });
  await client.command({ query: "TRUNCATE TABLE analytics.deduped_activities" });
  await client.command({ query: buildSensorScalarSampleBackfillSql() });
  await client.command({ query: buildDedupedSensorBackfillSql() });

  for (const viewName of [
    "analytics.v_activity",
    "analytics.deduped_activities",
    "analytics.activity_sensor_sample",
    "analytics.activity_sensor_summary_rows",
    "analytics.activity_summary",
  ]) {
    await client.command({ query: `REBUILD TEST ANALYTICS TABLE ${viewName}` });
  }
}
