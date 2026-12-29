import type { z } from "zod";
import type { ActivityMetricSourceSelection } from "../contracts/activity-metric-sources.ts";
import type {
  activitySummaryReadModelRowSchema,
  hrZoneRowSchema,
  powerZoneRowSchema,
} from "./activity-repository-schemas.ts";

export interface ActivitySensorWindow {
  activityId: string;
  userId: string;
  startedAt: string;
  endedAt: string | null;
  providerType: string | null;
  memberActivityIds: string[];
}

export interface StreamPointRow {
  recorded_at: string;
  heart_rate: number | null;
  power: number | null;
  speed: number | null;
  cadence: number | null;
  altitude: number | null;
  lat: number | null;
  lng: number | null;
  skin_temperature?: number | null;
  skin_temperature_recorded_at?: string | null;
}

export interface ActivitySensorQueryOptions {
  priority?: "dashboard";
  abortSignal?: AbortSignal | undefined;
  /** Send query parameters as multipart fields (needed for very large parameter sets). */
  useMultipartParams?: boolean;
  /** Telemetry only. Labels the read stage for queue-wait attribution. */
  readStage?: "totals" | "types";
  /** Server-generated correlation ID for selected timed sleep reads. */
  queryId?: string;
}

export interface ActivitySensorQueryStore {
  /**
   * Run a raw ClickHouse query against the analytics database and parse rows
   * with the supplied Zod schema. Used by repositories that previously joined
   * fitness.deduped_sensor / fitness.activity_summary and now read from
   * analytics.deduped_sensor / analytics.activity_summary.
   */
  query<TSchema extends z.ZodType>(
    schema: TSchema,
    query: string,
    params?: Record<string, unknown>,
    options?: ActivitySensorQueryOptions,
  ): Promise<z.infer<TSchema>[]>;
}

export interface ActivitySensorReadStore extends ActivitySensorQueryStore {
  getActivitySummaries(
    activityIds: string[],
    options?: {
      includeRunningForm?: boolean;
      history?: {
        userId: string;
        entries: ReadonlyArray<{ id: string; refreshVersion: string }>;
      };
    },
  ): Promise<z.infer<typeof activitySummaryReadModelRowSchema>[]>;
  getStream(
    window: ActivitySensorWindow,
    maxPoints: number,
    sources?: ActivityMetricSourceSelection,
  ): Promise<StreamPointRow[]>;
  getHeartRateZoneSeconds(window: ActivitySensorWindow): Promise<z.infer<typeof hrZoneRowSchema>[]>;
  getPowerZoneSeconds(
    window: ActivitySensorWindow,
    ftp: number,
    powerSourceId?: string,
  ): Promise<z.infer<typeof powerZoneRowSchema>[]>;
}

/** Seconds of replay available for the window; climbing logs have no motion timeline. */
export function rotationDurationSeconds(window: ActivitySensorWindow): number {
  if (!window.endedAt || window.providerType === "climbing_log") return 0;
  return Math.max(0, (Date.parse(window.endedAt) - Date.parse(window.startedAt)) / 1000);
}
