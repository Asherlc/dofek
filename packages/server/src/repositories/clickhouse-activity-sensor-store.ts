import { AsyncLocalStorage } from "node:async_hooks";
import { channel } from "node:diagnostics_channel";
import { ClientRequest } from "node:http";
import { ENDURANCE_ACTIVITY_TYPES } from "@dofek/training/endurance-types";
import {
  activityMetricSamplesSql,
  activityMetricSourceIdSql,
} from "dofek/db/activity-metric-query";
import type { ClickHouseCommandClient } from "dofek/db/clickhouse";
import { refreshBodyMeasurementReadModel } from "dofek/db/clickhouse-read-model-refresh";
import { z } from "zod";
import {
  type AccessWindow,
  clickHouseAccessParams,
  clickHouseAccessPredicate,
} from "../billing/entitlement.ts";
import {
  ACTIVITY_CHART_METRICS,
  type ActivityMetric,
  type ActivityMetricSourceSelection,
} from "../contracts/activity-metric-sources.ts";
import {
  clickHouseRecordedDateLowerBound,
  clickHouseToIntervalDayLowerBound,
  type RangeDays,
  rangeDaysParams,
} from "../lib/date-window.ts";
import { activeProcedure, type SensorQueryTiming } from "../trpc-timing.ts";
import { activityChartReadTiming, readClickHouseElapsedMs } from "./activity-chart-read-timing.ts";
import {
  activityMetricParams,
  activitySkinTemperatureSamplesSql,
} from "./activity-metric-sources-repository.ts";
import type {
  ActivitySensorQueryOptions,
  ActivitySensorStore,
  ActivitySensorWindow,
} from "./activity-repository.ts";
import type { StreamPointRow } from "./activity-sensor-types.ts";
import {
  getClickHouseNormalizedPowerSamples,
  getClickHousePowerCurveSamples,
  getClickHouseVo2MaxEstimates,
} from "./clickhouse-activity-sensor-analytics.ts";
import type {
  ClickHouseQueryClient,
  HeartRateZoneSecondRow,
  NormalizedPowerSampleRow,
  PowerCurveSampleRow,
  PowerZoneSecondRow,
  Vo2MaxEstimateRow,
} from "./clickhouse-activity-sensor-types.ts";

interface ClickHouseActivitySensorClient
  extends ClickHouseQueryClient,
    Pick<ClickHouseCommandClient, "command"> {}

const maxActivityWindowMs = 12 * 60 * 60 * 1000;

interface DashboardSensorQuery {
  startedAt: number;
  timing: SensorQueryTiming;
  requestSeen?: true;
}

const activeDashboardSensorQuery = new AsyncLocalStorage<DashboardSensorQuery>();

channel("http.client.request.created").subscribe((message) => {
  const query = activeDashboardSensorQuery.getStore();
  if (
    !query ||
    query.requestSeen ||
    typeof message !== "object" ||
    message === null ||
    !("request" in message) ||
    !(message.request instanceof ClientRequest)
  ) {
    return;
  }

  query.requestSeen = true;
  const request = message.request;
  query.timing.requestCreatedOffsetMs = performance.now() - query.startedAt;
  request.once("socket", () => {
    query.timing.socketAssignedOffsetMs = performance.now() - query.startedAt;
  });
  request.once("finish", () => {
    query.timing.requestFinishedOffsetMs = performance.now() - query.startedAt;
  });
  request.once("response", () => {
    query.timing.responseOffsetMs = performance.now() - query.startedAt;
  });
});

function measureDashboardSensorHttpQuery<T>(
  timing: SensorQueryTiming | undefined,
  startedAt: number,
  operation: () => Promise<T>,
): Promise<T> {
  if (activeProcedure.getStore()?.path !== "mobileDashboard.dashboardV2" || !timing) {
    return operation();
  }
  return activeDashboardSensorQuery.run({ startedAt, timing }, operation);
}

export interface ActivitySummaryReadModelRow {
  activity_id: string;
  avg_hr: number | null;
  max_hr: number | null;
  avg_power: number | null;
  max_power: number | null;
  avg_speed: number | null;
  max_speed: number | null;
  avg_cadence: number | null;
  cadence_basis?: "cadence_samples" | "step_intervals" | "unknown" | null;
  cadence_observed_seconds?: number | null;
  cadence_coverage_percent?: number | null;
  avg_stride_length?: number | null;
  avg_stance_time?: number | null;
  avg_vertical_osc?: number | null;
  total_distance: number | null;
  elevation_gain_m: number | null;
  elevation_loss_m: number | null;
  sample_count: number | null;
  centroid_lat: number | null;
  centroid_lng: number | null;
}

function maxActivityWindowEndedAt(startedAt: string): string {
  return new Date(new Date(startedAt).getTime() + maxActivityWindowMs).toISOString();
}

function queryParams(window: ActivitySensorWindow, extra: Record<string, unknown>) {
  return {
    activityId: window.activityId,
    windowStartedAt: window.startedAt,
    windowEndedAt: window.endedAt ?? maxActivityWindowEndedAt(window.startedAt),
    userId: window.userId,
    ...extra,
  };
}

function userWindowParams(days: RangeDays, userId: string, timezone: string) {
  return {
    ...rangeDaysParams(days),
    userId,
    timezone,
    enduranceActivityTypes: [...ENDURANCE_ACTIVITY_TYPES],
  };
}

function activitySensorCurveSamplesSql(
  days: RangeDays,
  accessWindow: AccessWindow | undefined,
  channel: "heart_rate" | "speed",
) {
  return `
          FROM (
            SELECT
              activity.user_id AS user_id,
              activity.activity_id AS activity_id,
              activity.started_at AS started_at,
              activity.ended_at AS ended_at,
              arrayJoin(arrayMap(
                offset -> toDate(activity.started_at) + offset,
                range(toUInt32(
                  greatest(
                    0,
                    dateDiff(
                      'day',
                      toDate(activity.started_at),
                      toDate(coalesce(activity.ended_at, activity.started_at + INTERVAL 12 HOUR))
                    )
                  ) + 1
                ))
              )) AS recorded_date
            FROM analytics.deduped_activities AS activity FINAL
            WHERE activity.user_id = {userId:UUID}
              ${clickHouseToIntervalDayLowerBound(days, "activity.started_at")}
              ${clickHouseAccessPredicate(accessWindow, "activity.started_at")}
              AND activity.is_deleted = 0
              AND coalesce(activity.provider_type, '') != 'climbing_log'
              AND has({enduranceActivityTypes:Array(String)}, activity.canonical_type)
          ) AS activity
          INNER JOIN analytics.deduped_sensor AS deduped_samples FINAL
            ON activity.user_id = deduped_samples.user_id
             AND activity.recorded_date = deduped_samples.recorded_date
          WHERE deduped_samples.user_id = {userId:UUID}
            AND deduped_samples.channel = '${channel}'
            AND deduped_samples.scalar > 0
            AND deduped_samples.is_deleted = 0
            AND deduped_samples.recorded_at >= activity.started_at
            AND deduped_samples.recorded_at <= coalesce(activity.ended_at, activity.started_at + INTERVAL 12 HOUR)
            ${clickHouseRecordedDateLowerBound(days, "deduped_samples.recorded_date")}
  `;
}

function normalizeClickHouseTimestamp(value: string): string {
  const timestamp = value.includes("T") ? value : `${value.replace(" ", "T")}Z`;
  return new Date(timestamp).toISOString();
}

const streamPointRowSchema = z.object({
  recorded_at: z.string(),
  heart_rate: z.coerce.number().nullable(),
  power: z.coerce.number().nullable(),
  speed: z.coerce.number().nullable(),
  cadence: z.coerce.number().nullable(),
  altitude: z.coerce.number().nullable(),
  lat: z.coerce.number().nullable(),
  lng: z.coerce.number().nullable(),
  skin_temperature: z.coerce.number().nullable().optional().default(null),
  skin_temperature_recorded_at: z.string().nullable().optional().default(null),
});

const heartRateZoneSecondRowSchema = z.object({
  zone: z.coerce.number(),
  seconds: z.coerce.number(),
});

export class ClickHouseActivitySensorStore implements ActivitySensorStore {
  readonly #client: ClickHouseActivitySensorClient;

  constructor(client: ClickHouseActivitySensorClient) {
    this.#client = client;
  }

  async query<TSchema extends z.ZodType>(
    schema: TSchema,
    query: string,
    params: Record<string, unknown> = {},
    options: ActivitySensorQueryOptions = {},
  ): Promise<z.infer<TSchema>[]> {
    const context = activityChartReadTiming.getStore();
    const timing = context?.zoneReadKind ? context : context?.queryTiming;
    const startedAt = timing ? performance.now() : 0;
    if (context?.queryTiming) {
      const procedureStartedAt = activeProcedure.getStore()?.startedAt;
      if (procedureStartedAt !== undefined) {
        context.queryTiming.queryOffsetMs = Date.now() - procedureStartedAt;
      }
    }
    const result = await measureDashboardSensorHttpQuery(timing, startedAt, () =>
      this.#client.query<Record<string, unknown>>({
        query,
        format: "JSONEachRow",
        query_params: params,
        ...(options.queryId ? { query_id: options.queryId } : {}),
        ...(options.abortSignal ? { abort_signal: options.abortSignal } : {}),
        ...(options.useMultipartParams ? { use_multipart_params: true } : {}),
      }),
    );
    if (timing) {
      timing.queryMs = performance.now() - startedAt;
      const elapsed = readClickHouseElapsedMs(result.response_headers?.["x-clickhouse-summary"]);
      if (elapsed !== undefined) timing.clickHouseElapsedMs = elapsed;
    }
    const bodyStartedAt = timing ? performance.now() : 0;
    const rows = await result.json();
    if (timing) timing.bodyAndJsonMs = performance.now() - bodyStartedAt;
    const mapStartedAt = timing ? performance.now() : 0;
    const mapped = rows.map((row) => schema.parse(row));
    if (timing) timing.mapRowsMs = performance.now() - mapStartedAt;
    return mapped;
  }

  async getActivitySummaries(
    activityIds: string[],
    options: {
      includeRunningForm?: boolean;
      history?: {
        userId: string;
        entries: ReadonlyArray<{ id: string; refreshVersion: string }>;
      };
    } = {},
  ): Promise<ActivitySummaryReadModelRow[]> {
    if (activityIds.length === 0) {
      return [];
    }
    const runningFormColumns = options.includeRunningForm
      ? `,
          cadence_basis,
          cadence_observed_seconds,
          cadence_coverage_percent,
          avg_stride_length,
          coalesce(avg_ground_contact_time, avg_stance_time) AS avg_stance_time,
          avg_vertical_osc`
      : "";
    const result = await this.#client.query<ActivitySummaryReadModelRow>({
      query: `
        SELECT
          toString(activity_id) AS activity_id,
          avg_hr,
          max_hr,
          avg_power,
          max_power,
          avg_speed,
          max_speed,
          avg_cadence${runningFormColumns},
          total_distance,
          elevation_gain_m,
          elevation_loss_m,
          sample_count,
          centroid_lat,
          centroid_lng
        FROM analytics.activity_summary asum
        WHERE ${
          options.history
            ? `asum.user_id = {userId:UUID}
               AND (asum.activity_id, toString(asum.activity_source_refresh_version)) IN (
                 arrayZip({activityIds:Array(UUID)}, {refreshVersions:Array(String)})
               )`
            : `asum.activity_id IN (
                 SELECT arrayJoin(CAST({activityIds:Array(String)}, 'Array(UUID)'))
               )`
        }
      `,
      format: "JSONEachRow",
      query_params: options.history
        ? {
            userId: options.history.userId,
            activityIds: options.history.entries.map((entry) => entry.id),
            refreshVersions: options.history.entries.map((entry) => entry.refreshVersion),
          }
        : { activityIds },
    });
    return result.json();
  }

  async getPowerCurveSamples(
    days: number | null,
    userId: string,
    timezone: string,
    activityTypes: readonly string[],
  ): Promise<PowerCurveSampleRow[]> {
    return getClickHousePowerCurveSamples(this.#client, days, userId, timezone, activityTypes);
  }

  async getNormalizedPowerSamples(
    days: number | null,
    userId: string,
    timezone: string,
    activityTypes: readonly string[],
  ): Promise<NormalizedPowerSampleRow[]> {
    return getClickHouseNormalizedPowerSamples(this.#client, days, userId, timezone, activityTypes);
  }

  async getVo2MaxEstimates(
    endDate: string,
    days: number,
    userId: string,
    timezone: string,
  ): Promise<Vo2MaxEstimateRow[]> {
    return getClickHouseVo2MaxEstimates(this.#client, endDate, days, userId, timezone);
  }

  async getHeartRateCurveRows(
    days: RangeDays,
    userId: string,
    timezone: string,
    accessWindow?: AccessWindow,
  ): Promise<Array<{ duration_seconds: number; best_hr: number; activity_date: string }>> {
    const result = await this.#client.query<{
      duration_seconds: number;
      best_hr: number;
      activity_date: string;
    }>({
      query: `
        WITH activity_samples AS (
          SELECT
            activity.activity_id AS activity_id,
            deduped_samples.recorded_at AS recorded_at,
            deduped_samples.scalar AS heart_rate,
            toString(toDate(toTimeZone(activity.started_at, {timezone:String}))) AS activity_date,
            row_number() OVER (
              PARTITION BY activity.activity_id
              ORDER BY deduped_samples.recorded_at
            ) AS row_number,
            sum(deduped_samples.scalar) OVER (
              PARTITION BY activity.activity_id
              ORDER BY deduped_samples.recorded_at
              ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW
            ) AS cumulative_sum
          ${activitySensorCurveSamplesSql(days, accessWindow, "heart_rate")}
        ),
        sample_rate AS (
          SELECT
            activity_id,
            greatest(
              toInt32(round(
                dateDiff('second', min(recorded_at), max(recorded_at))
                / greatest(count() - 1, 1)
              )),
              1
            ) AS interval_s
          FROM activity_samples
          GROUP BY activity_id
          HAVING count() > 1
        ),
        duration_values AS (
          SELECT arrayJoin([5, 15, 30, 60, 120, 300, 600, 1200, 1800, 3600, 5400, 7200]) AS duration_s
        ),
        duration_windows AS (
          SELECT
            duration_values.duration_s AS duration_seconds,
            greatest(1, toInt32(round(duration_values.duration_s / sample_rate.interval_s))) AS window_samples,
            (
              activity_samples.cumulative_sum - ifNull(previous_sample.cumulative_sum, 0)
            ) / toFloat64(window_samples) AS average_heart_rate,
            activity_samples.activity_date AS activity_date
          FROM duration_values
          CROSS JOIN activity_samples
          INNER JOIN sample_rate
            ON sample_rate.activity_id = activity_samples.activity_id
          LEFT JOIN activity_samples AS previous_sample
            ON previous_sample.activity_id = activity_samples.activity_id
           AND toInt64(previous_sample.row_number) = toInt64(activity_samples.row_number) - toInt64(window_samples)
          WHERE toInt64(activity_samples.row_number) >= toInt64(window_samples)
        )
        SELECT
          duration_seconds,
          toInt32(max(average_heart_rate)) AS best_hr,
          argMax(activity_date, average_heart_rate) AS activity_date
        FROM duration_windows
        GROUP BY duration_seconds
        HAVING best_hr > 0
        ORDER BY duration_seconds
      `,
      format: "JSONEachRow",
      query_params: {
        ...userWindowParams(days, userId, timezone),
        ...clickHouseAccessParams(accessWindow, timezone),
      },
    });
    return result.json();
  }

  async getPaceCurveRows(
    days: RangeDays,
    userId: string,
    timezone: string,
    accessWindow?: AccessWindow,
  ): Promise<Array<{ duration_seconds: number; best_pace: number; activity_date: string }>> {
    const result = await this.#client.query<{
      duration_seconds: number;
      best_pace: number;
      activity_date: string;
    }>({
      query: `
        WITH activity_samples AS (
          SELECT
            activity.activity_id AS activity_id,
            deduped_samples.recorded_at AS recorded_at,
            deduped_samples.scalar AS speed,
            toString(toDate(toTimeZone(activity.started_at, {timezone:String}))) AS activity_date,
            row_number() OVER (
              PARTITION BY activity.activity_id
              ORDER BY deduped_samples.recorded_at
            ) AS row_number,
            sum(deduped_samples.scalar) OVER (
              PARTITION BY activity.activity_id
              ORDER BY deduped_samples.recorded_at
              ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW
            ) AS cumulative_sum
          ${activitySensorCurveSamplesSql(days, accessWindow, "speed")}
        ),
        sample_rate AS (
          SELECT
            activity_id,
            greatest(
              toInt32(round(
                dateDiff('second', min(recorded_at), max(recorded_at))
                / greatest(count() - 1, 1)
              )),
              1
            ) AS interval_s
          FROM activity_samples
          GROUP BY activity_id
          HAVING count() > 1
        ),
        duration_values AS (
          SELECT arrayJoin([5, 15, 30, 60, 120, 300, 600, 1200, 1800, 3600, 5400, 7200]) AS duration_s
        ),
        duration_windows AS (
          SELECT
            duration_values.duration_s AS duration_seconds,
            greatest(1, toInt32(round(duration_values.duration_s / sample_rate.interval_s))) AS window_samples,
            (
              activity_samples.cumulative_sum - ifNull(previous_sample.cumulative_sum, 0)
            ) / toFloat64(window_samples) AS average_speed,
            activity_samples.activity_date AS activity_date
          FROM duration_values
          CROSS JOIN activity_samples
          INNER JOIN sample_rate
            ON sample_rate.activity_id = activity_samples.activity_id
          LEFT JOIN activity_samples AS previous_sample
            ON previous_sample.activity_id = activity_samples.activity_id
           AND toInt64(previous_sample.row_number) = toInt64(activity_samples.row_number) - toInt64(window_samples)
          WHERE toInt64(activity_samples.row_number) >= toInt64(window_samples)
        ),
        best_per_duration AS (
          SELECT
            duration_seconds,
            max(average_speed) AS best_speed,
            argMax(activity_date, average_speed) AS activity_date
          FROM duration_windows
          GROUP BY duration_seconds
        )
        SELECT
          duration_seconds,
          round(1000.0 / nullIf(best_speed, 0), 1) AS best_pace,
          activity_date
        FROM best_per_duration
        WHERE best_speed > 0
        ORDER BY duration_seconds
      `,
      format: "JSONEachRow",
      query_params: {
        ...userWindowParams(days, userId, timezone),
        ...clickHouseAccessParams(accessWindow, timezone),
      },
    });
    return result.json();
  }

  async getStream(
    window: ActivitySensorWindow,
    maxPoints: number,
    sources?: ActivityMetricSourceSelection,
  ): Promise<StreamPointRow[]> {
    if (window.providerType === "climbing_log") return [];
    const selected = ACTIVITY_CHART_METRICS.flatMap((metric) => {
      const provider = sources?.[metric.key];
      return provider ? [{ ...metric, provider }] : [];
    });
    const pointExpression = (key: ActivityMetric, index: number) =>
      selected.some((metric) => metric.key === key)
        ? "CAST(NULL, 'Nullable(Float64)')"
        : `point.${index}`;
    const skinTemperatureSamples = selected.some((metric) => metric.channel === "skin_temperature")
      ? `UNION ALL
            SELECT id, recorded_at, channel, provider_id, device_id, scalar,
              provider_priority, measurement_kind
            FROM (${activitySkinTemperatureSamplesSql})`
      : "";
    const selectedSamples = `SELECT recorded_at,
          anyIf(toNullable(scalar), channel = 'heart_rate') AS heart_rate,
          anyIf(toNullable(scalar), channel = 'power') AS power,
          anyIf(toNullable(scalar), channel = 'speed') AS speed,
          anyIf(toNullable(scalar), channel = 'cadence') AS cadence,
          anyIf(toNullable(scalar), channel = 'altitude') AS altitude,
          anyIf(toNullable(scalar), channel = 'skin_temperature') AS skin_temperature,
          maxIf(recorded_at, channel = 'skin_temperature') AS skin_temperature_recorded_at,
          NULL AS lat, NULL AS lng
        FROM (
          SELECT recorded_at, channel,
            argMin(scalar, (provider_priority, provider_id,
              channel = 'heart_rate' AND measurement_kind = 'estimated', id)) AS scalar
          FROM (
            SELECT id, recorded_at, channel, provider_id, device_id, scalar,
              provider_priority, measurement_kind
            FROM (${activityMetricSamplesSql})
            WHERE channel IN {selectedChannels:Array(String)} AND channel != 'skin_temperature'
            ${skinTemperatureSamples}
          ) AS candidates
          WHERE channel IN {selectedChannels:Array(String)}
            AND ${activityMetricSourceIdSql} = arrayElement(
              {selectedSources:Array(String)}, indexOf({selectedChannels:Array(String)}, channel)
            )
          GROUP BY recorded_at, channel
        ) AS source_samples
        GROUP BY recorded_at`;
    const timing = activityChartReadTiming.getStore();
    const queryStartedAt = performance.now();
    const result = await this.#client.query<Record<string, unknown>>({
      query: `
        WITH expanded_points AS (
          SELECT
            point.1 AS recorded_at,
            ${pointExpression("heartRate", 2)} AS heart_rate,
            ${pointExpression("power", 3)} AS power,
            ${pointExpression("speed", 4)} AS speed,
            ${pointExpression("cadence", 5)} AS cadence,
            ${pointExpression("altitude", 6)} AS altitude,
            CAST(NULL, 'Nullable(Float64)') AS skin_temperature,
            CAST(NULL AS Nullable(DateTime64(6, 'UTC'))) AS skin_temperature_recorded_at,
            point.7 AS lat,
            point.8 AS lng
          FROM analytics.activity_stream_points FINAL
          ARRAY JOIN points AS point
          WHERE user_id = {userId:UUID}
            AND activity_id = {activityId:UUID}
            AND is_deleted = 0
            AND point.1 >= parseDateTime64BestEffort({windowStartedAt:String})
            AND point.1 <= parseDateTime64BestEffort({windowEndedAt:String})
          UNION ALL ${selectedSamples}
        ),
        grouped_point_tuples AS (
          SELECT
            recorded_at,
            tuple(any(heart_rate), any(power), any(speed), any(cadence), any(altitude),
              any(skin_temperature), any(skin_temperature_recorded_at), any(lat), any(lng)) AS point_values
          FROM expanded_points
          GROUP BY recorded_at
        ),
        grouped_points AS (
          SELECT
            recorded_at,
            point_values.1 AS heart_rate,
            point_values.2 AS power,
            point_values.3 AS speed,
            point_values.4 AS cadence,
            point_values.5 AS altitude,
            point_values.6 AS skin_temperature,
            point_values.7 AS skin_temperature_recorded_at,
            point_values.8 AS lat,
            point_values.9 AS lng
          FROM grouped_point_tuples
        ),
        ranked_points AS (
          SELECT
            recorded_at,
            heart_rate,
            power,
            speed,
            cadence,
            altitude,
            skin_temperature,
            skin_temperature_recorded_at,
            lat,
            lng,
            row_number() OVER (ORDER BY recorded_at) AS point_index,
            count() OVER () AS point_count
          FROM grouped_points
        ),
        selected_points AS (
          SELECT
            recorded_at AS sample_recorded_at,
            heart_rate,
            power,
            speed,
            cadence,
            altitude,
            skin_temperature,
            skin_temperature_recorded_at,
            lat AS sample_lat,
            lng AS sample_lng,
            if(
              point_count <= toUInt64({maxPoints:UInt32}),
              point_index - 1,
              intDiv(
                (point_index - 1) * (toUInt64({maxPoints:UInt32}) - 1),
                greatest(point_count - 1, 1)
              )
            ) AS sample_bucket
          FROM ranked_points
        ),
        downsampled_points AS (
          SELECT
            sample_bucket,
            min(sample_recorded_at) AS recorded_at,
            if(
              countIf(heart_rate IS NOT NULL) = 0,
              NULL,
              argMinIf(heart_rate, sample_recorded_at, heart_rate IS NOT NULL)
            ) AS heart_rate,
            if(
              countIf(power IS NOT NULL) = 0,
              NULL,
              argMinIf(power, sample_recorded_at, power IS NOT NULL)
            ) AS power,
            if(
              countIf(speed IS NOT NULL) = 0,
              NULL,
              argMinIf(speed, sample_recorded_at, speed IS NOT NULL)
            ) AS speed,
            if(
              countIf(cadence IS NOT NULL) = 0,
              NULL,
              argMinIf(cadence, sample_recorded_at, cadence IS NOT NULL)
            ) AS cadence,
            if(
              countIf(altitude IS NOT NULL) = 0,
              NULL,
              argMinIf(altitude, sample_recorded_at, altitude IS NOT NULL)
            ) AS altitude,
            argMinIf(
              source_point.skin_temperature,
              source_point.skin_temperature_recorded_at,
              source_point.skin_temperature IS NOT NULL
            ) AS skin_temperature,
            minIf(
              source_point.skin_temperature_recorded_at,
              source_point.skin_temperature IS NOT NULL
            )
              AS skin_temperature_recorded_at,
            if(
              countIf(sample_lat IS NOT NULL AND sample_lng IS NOT NULL) = 0,
              NULL,
              argMinIf(
                sample_lat,
                sample_recorded_at,
                sample_lat IS NOT NULL AND sample_lng IS NOT NULL
              )
            ) AS lat,
            if(
              countIf(sample_lat IS NOT NULL AND sample_lng IS NOT NULL) = 0,
              NULL,
              argMinIf(
                sample_lng,
                sample_recorded_at,
                sample_lat IS NOT NULL AND sample_lng IS NOT NULL
              )
            ) AS lng
          FROM selected_points AS source_point
          GROUP BY source_point.sample_bucket
        )
        SELECT
          toString(recorded_at) AS recorded_at,
          heart_rate,
          power,
          speed,
          cadence,
          altitude,
          skin_temperature,
          skin_temperature_recorded_at,
          lat,
          lng
        FROM downsampled_points
        ORDER BY recorded_at
      `,
      format: "JSONEachRow",
      query_params: queryParams(window, {
        maxPoints,
        ...activityMetricParams(window),
        selectedChannels: selected.map((metric) => metric.channel),
        selectedSources: selected.map((metric) => metric.provider),
      }),
    });
    if (timing) {
      timing.queryMs = performance.now() - queryStartedAt;
      const elapsedMs = readClickHouseElapsedMs(result.response_headers?.["x-clickhouse-summary"]);
      if (elapsedMs !== undefined) timing.clickHouseElapsedMs = elapsedMs;
    }
    const bodyStartedAt = performance.now();
    const rows = await result.json();
    if (timing) timing.bodyAndJsonMs = performance.now() - bodyStartedAt;
    const mapStartedAt = performance.now();
    const mappedRows = rows.map((row) => {
      const parsedRow = streamPointRowSchema.parse(row);
      return {
        ...parsedRow,
        recorded_at: normalizeClickHouseTimestamp(parsedRow.recorded_at),
        skin_temperature_recorded_at: parsedRow.skin_temperature_recorded_at
          ? normalizeClickHouseTimestamp(parsedRow.skin_temperature_recorded_at)
          : null,
      };
    });
    if (timing) timing.mapRowsMs = performance.now() - mapStartedAt;
    return mappedRows;
  }

  async getHeartRateZoneSeconds(window: ActivitySensorWindow): Promise<HeartRateZoneSecondRow[]> {
    if (window.providerType === "climbing_log") return [];
    return this.query(
      heartRateZoneSecondRowSchema,
      `
        SELECT
          zone_tuple.1 AS zone,
          sum(zone_tuple.2) AS seconds
        FROM analytics.activity_heart_rate_zones FINAL
        ARRAY JOIN zones AS zone_tuple
        WHERE user_id = {userId:UUID}
          AND activity_id = {activityId:UUID}
          AND is_deleted = 0
        GROUP BY zone_tuple.1
        ORDER BY zone_tuple.1
      `,
      queryParams(window, {}),
    );
  }

  async getPowerZoneSeconds(
    window: ActivitySensorWindow,
    ftp: number,
    powerSourceId?: string,
  ): Promise<PowerZoneSecondRow[]> {
    if (window.providerType === "climbing_log") return [];
    const result = await this.#client.query<PowerZoneSecondRow>({
      query: `
        WITH power_samples AS (
          ${
            powerSourceId
              ? `SELECT recorded_at, argMin(scalar, (provider_priority, provider_id, id)) AS scalar, 1 AS has_sample
          FROM (${activityMetricSamplesSql})
          WHERE channel = 'power' AND ${activityMetricSourceIdSql} = {powerSourceId:String}
          GROUP BY recorded_at`
              : `SELECT scalar
          FROM analytics.activity_sensor_sample FINAL
          WHERE user_id = {userId:UUID}
            AND activity_id = {activityId:UUID}
            AND recorded_at >= parseDateTime64BestEffort({windowStartedAt:String})
            AND recorded_at <= parseDateTime64BestEffort({windowEndedAt:String})
            AND channel = 'power'
            AND is_deleted = 0`
          }
        )
        SELECT
          zone,
          countIf(
            ${powerSourceId ? "power_samples.has_sample = 1 AND " : ""}CASE zone
              WHEN 1 THEN scalar < {ftp:Float64} * 0.55
              WHEN 2 THEN scalar >= {ftp:Float64} * 0.55 AND scalar < {ftp:Float64} * 0.75
              WHEN 3 THEN scalar >= {ftp:Float64} * 0.75 AND scalar < {ftp:Float64} * 0.9
              WHEN 4 THEN scalar >= {ftp:Float64} * 0.9 AND scalar < {ftp:Float64} * 1.05
              WHEN 5 THEN scalar >= {ftp:Float64} * 1.05 AND scalar < {ftp:Float64} * 1.2
              WHEN 6 THEN scalar >= {ftp:Float64} * 1.2 AND scalar < {ftp:Float64} * 1.5
              WHEN 7 THEN scalar >= {ftp:Float64} * 1.5
              ELSE false
            END
          ) AS seconds
        FROM (SELECT number + 1 AS zone FROM numbers(7)) AS zones
        LEFT JOIN power_samples ON true
        GROUP BY zone
        ORDER BY zone
      `,
      format: "JSONEachRow",
      query_params: queryParams(window, {
        ftp,
        ...(powerSourceId ? { ...activityMetricParams(window), powerSourceId } : {}),
      }),
    });
    return result.json();
  }

  async refreshBodyMeasurements(): Promise<void> {
    await refreshBodyMeasurementReadModel(this.#client);
  }
}
