/**
 * Daily SpO2/skin-temperature candidates from the weighted measurement
 * buckets. Sums are divided by exact sample counts, grouped by local
 * day/provider/source/channel so callers keep priority resolution.
 * Bounded windows also carry a UTC `measured_date` key envelope one
 * day outside the local window; the precise local timestamp
 * predicates below remain authoritative.
 */
export function dailyHealthMeasurementCte(includeWindowStart: boolean): string {
  return `sample_daily AS (
    SELECT toDate(toTimeZone(m.measured_at, {timezone:String})) AS date,
      m.provider_id AS provider_id, m.source_name AS source_name,
      if(m.channel = 'spo2', sum(m.value_sum) / sum(m.sample_count), NULL) AS spo2_avg,
      if(m.channel = 'skin_temperature', sum(m.value_sum) / sum(m.sample_count), NULL) AS skin_temp_c
    FROM analytics.daily_health_measurement AS measurement FINAL
    ARRAY JOIN measurement.measurements AS m
    WHERE measurement.user_id = {userId:UUID}
      ${includeWindowStart ? "AND measurement.measured_date >= toDate({spo2WindowStart:String}) - INTERVAL 1 DAY" : ""}
      AND measurement.measured_date <= toDate({spo2EndDate:String}) + INTERVAL 1 DAY
      ${includeWindowStart ? "AND m.measured_at >= toDateTime64({spo2WindowStart:String}, 6, {timezone:String})" : ""}
      AND m.measured_at < toDateTime64(addDays(toDate({spo2EndDate:String}), 1), 6, {timezone:String})
      AND (m.channel = 'spo2' OR m.measured_at <= now64(3) + INTERVAL 5 MINUTE)
    GROUP BY date, m.provider_id, m.source_name, m.channel
  ),
  spo2_sample_daily AS (
    SELECT date, provider_id, source_name, spo2_avg FROM sample_daily WHERE spo2_avg IS NOT NULL
  ),
  temperature_sample_daily AS (
    SELECT date, provider_id, source_name, skin_temp_c FROM sample_daily WHERE skin_temp_c IS NOT NULL
  )`;
}

/** Typed samples are decoded by dbt; callers retain their local-day/source selection. */
export function healthSensorSamplesSql(channel: "spo2" | "skin_temperature"): string {
  return `SELECT sample.id AS id, sample.measured_at AS recorded_at,
      health_sensor.provider_id AS provider_id,
      sample.source_name AS source_name, sample.value AS scalar
    FROM analytics.daily_health_sensor AS health_sensor FINAL
    ARRAY JOIN health_sensor.samples AS sample
    WHERE health_sensor.user_id = {userId:UUID} AND sample.channel = '${channel}'`;
}
