import {
  type ProviderActivityType,
  resolveProviderActivityType,
} from "@dofek/training/activity-types";
import { isIndoorCyclingModality } from "@dofek/training/endurance-types";
import {
  createActivityTypeMapper,
  RIDE_WITH_GPS_ACTIVITY_TYPE_MAP,
} from "@dofek/training/training";
import { and, eq } from "drizzle-orm";
import { z } from "zod";
import type { OAuthConfig, TokenSet } from "../auth/oauth.ts";
import { exchangeCodeForTokens, getOAuthRedirectUri } from "../auth/oauth.ts";
import { resolveOAuthTokens } from "../auth/resolve-tokens.ts";
import type { SyncDatabase } from "../db/index.ts";
import {
  type MetricStreamSourceRow,
  replaceMetricStreamBatch,
} from "../db/metric-stream-writer.ts";
import {
  finishProviderActivityListSync,
  markProviderActivityAbsent,
  markProviderActivityPresent,
  upsertProviderActivity,
} from "../db/provider-activity-sync.ts";
import { userSettings } from "../db/schema/account.ts";
import { SOURCE_TYPE_API } from "../db/sensor-channels.ts";
import { getTokenUserId } from "../db/token-user-context.ts";
import { ensureProvider } from "../db/tokens.ts";
import { createProviderRateLimitFetch } from "../lib/provider-rate-limit-fetch.ts";
import type { SyncRun } from "./sync-run.ts";
import type {
  ProviderAuthSetup,
  ProviderIdentity,
  SyncError,
  SyncProvider,
  SyncResult,
} from "./types.ts";

const RIDE_WITH_GPS_PROVIDER_ID = "ride-with-gps";

// ============================================================
// RideWithGPS API types
// ============================================================

export interface RideWithGpsTrackPoint {
  longitude?: number;
  latitude?: number;
  distanceMeters?: number;
  elevationMeters?: number;
  epochSeconds?: number;
  /** Speed from `track_points[].s`, observed in the live API payload as meters per second. */
  speedMetersPerSecond?: number;
  temperatureCelsius?: number;
  heartRateBpm?: number;
  cadenceRpm?: number;
  powerWatts?: number;
}

// Zod schema for track points from the RideWithGPS API.
// Transforms the API's compact single-letter field names to descriptive names.
const rideWithGpsTrackPointSchema = z
  .object({
    x: z.number().optional(),
    y: z.number().optional(),
    d: z.number().optional(),
    e: z.number().optional(),
    t: z.number().optional(),
    // RideWithGPS documents `s` in meters per second. Accept the raw numeric
    // sample here; parseTrackPoints omits an invalid negative speed without
    // rejecting the rest of an otherwise valid activity.
    s: z.number().optional(),
    T: z.number().optional(),
    h: z.number().optional(),
    c: z.number().optional(),
    p: z.number().optional(),
  })
  .transform(
    (raw): RideWithGpsTrackPoint => ({
      longitude: raw.x ?? undefined,
      latitude: raw.y ?? undefined,
      distanceMeters: raw.d ?? undefined,
      elevationMeters: raw.e,
      epochSeconds: raw.t,
      speedMetersPerSecond: raw.s,
      temperatureCelsius: raw.T,
      heartRateBpm: raw.h,
      cadenceRpm: raw.c,
      powerWatts: raw.p,
    }),
  );

/** Raw API track point shape (single-letter keys), for constructing test fixtures */
export type RideWithGpsApiTrackPoint = z.input<typeof rideWithGpsTrackPointSchema>;

export interface RideWithGpsTripSummary {
  id: number;
  name: string;
  description?: string | null;
  departed_at?: string | null;
  activity_type?: string | null;
  distance?: number | null;
  duration?: number | null;
  moving_time?: number | null;
  elevation_gain?: number | null;
  elevation_loss?: number | null;
  created_at: string;
  updated_at: string;
  /** Recording source/device — e.g., "ridewithgps_iphone", "garmin_connect". */
  source?: string | null;
}

const rideWithGpsTripSummarySchema = z.object({
  id: z.number(),
  name: z.string(),
  description: z.string().nullable().optional(),
  departed_at: z.string().nullable().optional(),
  activity_type: z.string().nullable().optional(),
  distance: z.number().nullable().optional(),
  duration: z.number().nullable().optional(),
  moving_time: z.number().nullable().optional(),
  elevation_gain: z.number().nullable().optional(),
  elevation_loss: z.number().nullable().optional(),
  created_at: z.string(),
  updated_at: z.string(),
  source: z.string().nullable().optional(),
});

// Zod schema for the full trip detail response, including track point transform
const rideWithGpsTripDetailSchema = rideWithGpsTripSummarySchema.extend({
  track_points: z.array(rideWithGpsTrackPointSchema).default([]),
});

export type RideWithGpsTripDetail = z.output<typeof rideWithGpsTripDetailSchema>;

/** Raw API trip detail shape (single-letter track point keys), for constructing test fixtures */
export type RideWithGpsApiTripDetail = z.input<typeof rideWithGpsTripDetailSchema>;

export interface RideWithGpsSyncItem {
  item_type: "route" | "trip";
  item_id: number;
  action: "created" | "updated" | "deleted" | "added" | "removed";
  datetime: string;
}

export interface RideWithGpsSyncResponse {
  items: RideWithGpsSyncItem[];
  meta: { rwgps_datetime: string };
}

export interface RideWithGpsTripListResponse {
  trips: RideWithGpsTripSummary[];
  meta: {
    pagination: {
      record_count: number;
      page_count: number;
      page_size: number;
      next_page_url?: string | null;
    };
  };
}

const rideWithGpsTripListResponseSchema = z.object({
  trips: z.array(rideWithGpsTripSummarySchema),
  meta: z.object({
    pagination: z.object({
      record_count: z.number(),
      page_count: z.number(),
      page_size: z.number(),
      next_page_url: z.string().nullable().optional(),
    }),
  }),
});

// ============================================================
// OAuth configuration
// ============================================================

const RWGPS_OAUTH_AUTHORIZE_URL = "https://ridewithgps.com/oauth/authorize";
const RWGPS_OAUTH_TOKEN_URL = "https://ridewithgps.com/oauth/token.json";

export function rideWithGpsOAuthConfig(host?: string): OAuthConfig | null {
  const clientId = process.env.RWGPS_CLIENT_ID;
  if (!clientId) return null;
  const clientSecret = process.env.RWGPS_CLIENT_SECRET;
  if (!clientSecret) return null;

  return {
    providerId: RIDE_WITH_GPS_PROVIDER_ID,
    clientId,
    clientSecret,
    authorizeUrl: RWGPS_OAUTH_AUTHORIZE_URL,
    tokenUrl: RWGPS_OAUTH_TOKEN_URL,
    revokeUrl: "https://ridewithgps.com/oauth/revoke",
    redirectUri: getOAuthRedirectUri(host),
    scopes: ["user"],
  };
}

// ============================================================
// Activity type mapping
// ============================================================

const mapRwgpsType = createActivityTypeMapper(RIDE_WITH_GPS_ACTIVITY_TYPE_MAP);

export function mapActivityType(rawType: string | null | undefined): ProviderActivityType {
  if (!rawType) return resolveProviderActivityType("cycling", "cycling");
  return mapRwgpsType(rawType);
}

// ============================================================
// Pure parsing functions
// ============================================================

export interface ParsedActivity {
  externalId: string;
  activityType: ProviderActivityType;
  name: string;
  startedAt: Date;
  endedAt: Date | undefined;
  notes: string | undefined;
  sourceName: string | undefined;
  localTimeCoordinates: { latitude: number; longitude: number } | undefined;
  raw: RideWithGpsTripSummary;
}

export interface ParsedTrackPoint {
  recordedAt: Date;
  lat: number;
  lng: number;
  altitude: number | undefined;
  speed: number | undefined;
  temperature: number | undefined;
  heartRate: number | undefined;
  cadence: number | undefined;
  power: number | undefined;
}

export function parseTripToActivity(
  trip: RideWithGpsTripSummary & { track_points?: RideWithGpsTrackPoint[] },
): ParsedActivity {
  const startedAt = trip.departed_at ? new Date(trip.departed_at) : new Date(trip.created_at);
  const endedAt = trip.duration ? new Date(startedAt.getTime() + trip.duration * 1000) : undefined;
  const location = trip.track_points?.find(
    (point) =>
      point.latitude !== undefined &&
      point.longitude !== undefined &&
      Number.isFinite(point.latitude) &&
      Number.isFinite(point.longitude) &&
      point.latitude >= -90 &&
      point.latitude <= 90 &&
      point.longitude >= -180 &&
      point.longitude <= 180,
  );

  return {
    externalId: String(trip.id),
    activityType: mapActivityType(trip.activity_type),
    name: trip.name,
    startedAt,
    endedAt,
    notes: trip.description ?? undefined,
    sourceName: trip.source ?? undefined,
    localTimeCoordinates:
      location?.latitude !== undefined && location.longitude !== undefined
        ? { latitude: location.latitude, longitude: location.longitude }
        : undefined,
    raw: trip,
  };
}

export function parseTrackPoints(points: RideWithGpsTrackPoint[]): ParsedTrackPoint[] {
  const result: ParsedTrackPoint[] = [];
  for (const point of points) {
    // Skip points without a timestamp — can't publish metric stream samples
    if (point.epochSeconds === undefined) continue;
    // Skip points without coordinates — indoor/GPS-less activities may omit lat/lng
    if (point.latitude === undefined || point.longitude === undefined) continue;

    result.push({
      recordedAt: new Date(point.epochSeconds * 1000),
      lat: point.latitude,
      lng: point.longitude,
      altitude: point.elevationMeters,
      speed: (point.speedMetersPerSecond ?? 0) >= 0 ? point.speedMetersPerSecond : undefined,
      temperature: point.temperatureCelsius,
      heartRate: point.heartRateBpm,
      cadence: point.cadenceRpm,
      power: point.powerWatts,
    });
  }
  return result;
}

export function buildRideWithGpsMetricRows(options: {
  activityId: string;
  externalId: string;
  activityType: ProviderActivityType;
  trackPoints: RideWithGpsTrackPoint[];
}): MetricStreamSourceRow[] {
  const parsedTrackPoints = parseTrackPoints(options.trackPoints);
  const indoor = isIndoorCyclingModality(options.activityType.modality);

  if (!indoor && options.activityType.canonicalType === "cycling") {
    let speedCount = 0;
    let totalSpeed = 0;
    let maxSpeed = 0;
    for (const point of parsedTrackPoints) {
      if (point.speed === undefined) continue;
      speedCount += 1;
      totalSpeed += point.speed;
      maxSpeed = Math.max(maxSpeed, point.speed);
    }
    const averageSpeed = totalSpeed / Math.max(speedCount, 1);
    if (maxSpeed > 30 || averageSpeed > 20) {
      throw new Error(
        `RideWithGPS cycling speed is implausible for activity ${options.activityId} (external ${options.externalId}): avg ${averageSpeed.toFixed(2)} m/s, max ${maxSpeed.toFixed(2)} m/s`,
      );
    }
  }

  return parsedTrackPoints.map((point) => ({
    recordedAt: point.recordedAt,
    activityId: options.activityId,
    externalId: options.externalId,
    providerId: RIDE_WITH_GPS_PROVIDER_ID,
    lat: point.lat,
    lng: point.lng,
    altitude: point.altitude,
    speed: indoor ? undefined : point.speed,
    temperature: point.temperature,
    heartRate: point.heartRate,
    cadence: point.cadence,
    power: point.power,
  }));
}

// ============================================================
// API client
// ============================================================

const RWGPS_API_BASE = "https://ridewithgps.com";

export class RideWithGpsClient {
  #accessToken: string;
  #fetchFn: typeof globalThis.fetch;

  constructor(accessToken: string, fetchFn: typeof globalThis.fetch = globalThis.fetch) {
    this.#accessToken = accessToken;
    this.#fetchFn = fetchFn;
  }

  async #get<T>(path: string, params?: Record<string, string>): Promise<T> {
    const url = new URL(path, RWGPS_API_BASE);
    if (params) {
      for (const [key, value] of Object.entries(params)) {
        url.searchParams.set(key, value);
      }
    }
    const response = await this.#fetchFn(url.toString(), {
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${this.#accessToken}`,
      },
    });
    if (!response.ok) {
      const text = await response.text();
      throw new Error(`RWGPS API error (${response.status}): ${text}`);
    }
    return response.json();
  }

  async sync(since: string): Promise<RideWithGpsSyncResponse> {
    return this.#get<RideWithGpsSyncResponse>("/api/v1/sync.json", {
      since,
      assets: "trips",
    });
  }

  async listTrips(page: number, pageSize = 100): Promise<RideWithGpsTripListResponse> {
    const data = await this.#get<unknown>("/api/v1/trips.json", {
      page: String(page),
      page_size: String(pageSize),
    });
    return rideWithGpsTripListResponseSchema.parse(data);
  }

  async getTrip(id: number): Promise<{ trip: RideWithGpsTripDetail }> {
    const data = await this.#get<unknown>(`/api/v1/trips/${id}.json`);
    return z.object({ trip: rideWithGpsTripDetailSchema }).parse(data);
  }
}

// ============================================================
// Sync cursor helpers
// ============================================================

const SYNC_CURSOR_KEY = "rwgps_sync_cursor";

function resolveScopedUserId(userId?: string): string {
  const scopedUserId = userId ?? getTokenUserId();
  if (!scopedUserId) {
    throw new Error("ride-with-gps sync requires a userId");
  }
  return scopedUserId;
}

async function loadSyncCursor(db: SyncDatabase, userId?: string): Promise<string | null> {
  const scopedUserId = resolveScopedUserId(userId);
  const rows = await db
    .select({ value: userSettings.value })
    .from(userSettings)
    .where(and(eq(userSettings.userId, scopedUserId), eq(userSettings.key, SYNC_CURSOR_KEY)))
    .limit(1);

  if (rows.length === 0 || !rows[0]) return null;
  const cursorSchema = z.object({ cursor: z.string().optional() }).catch({ cursor: undefined });
  const value = cursorSchema.parse(rows[0].value);
  return value.cursor ?? null;
}

async function saveSyncCursor(db: SyncDatabase, cursor: string, userId?: string): Promise<void> {
  const scopedUserId = resolveScopedUserId(userId);
  await db
    .insert(userSettings)
    .values({
      userId: scopedUserId,
      key: SYNC_CURSOR_KEY,
      value: { cursor },
    })
    .onConflictDoUpdate({
      target: [userSettings.userId, userSettings.key],
      set: { value: { cursor }, updatedAt: new Date() },
    });
}

function isInWindow(date: Date, since: Date, until: Date): boolean {
  return date.getTime() >= since.getTime() && date.getTime() <= until.getTime();
}

// ============================================================
// Provider
// ============================================================

export class RideWithGpsProvider implements SyncProvider {
  readonly id = RIDE_WITH_GPS_PROVIDER_ID;
  readonly name = "RideWithGPS";
  #fetchFn: typeof globalThis.fetch;

  constructor(fetchFn: typeof globalThis.fetch = globalThis.fetch) {
    this.#fetchFn = createProviderRateLimitFetch("ride-with-gps", fetchFn);
  }

  validate(): string | null {
    if (!process.env.RWGPS_CLIENT_ID) return "RWGPS_CLIENT_ID is not set";
    if (!process.env.RWGPS_CLIENT_SECRET) return "RWGPS_CLIENT_SECRET is not set";
    return null;
  }

  activityUrl(externalId: string): string {
    return `https://ridewithgps.com/trips/${externalId}`;
  }

  authSetup(options?: { host?: string }): ProviderAuthSetup {
    const config = rideWithGpsOAuthConfig(options?.host);
    if (!config) throw new Error("RWGPS_CLIENT_ID and RWGPS_CLIENT_SECRET are required");

    return {
      oauthConfig: config,
      exchangeCode: (code: string, codeVerifier?: string) =>
        exchangeCodeForTokens(
          config,
          code,
          this.#fetchFn,
          codeVerifier ? { codeVerifier } : undefined,
        ),
      apiBaseUrl: RWGPS_API_BASE,
      getUserIdentity: async (accessToken: string): Promise<ProviderIdentity> => {
        const response = await this.#fetchFn(`${RWGPS_API_BASE}/users/current.json`, {
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${accessToken}`,
          },
        });
        if (!response.ok) {
          const text = await response.text();
          throw new Error(`RWGPS user API error (${response.status}): ${text}`);
        }
        const data: {
          user: { id: number; email?: string | null; name?: string | null };
        } = await response.json();
        return {
          providerAccountId: String(data.user.id),
          email: data.user.email ?? null,
          emailVerified: false,
          name: data.user.name ?? null,
        };
      },
    };
  }

  async #resolveTokens(db: SyncDatabase): Promise<TokenSet> {
    return resolveOAuthTokens({
      db,
      providerId: this.id,
      providerName: this.name,
      getOAuthConfig: () => rideWithGpsOAuthConfig(),
      fetchFn: this.#fetchFn,
    });
  }

  async sync(run: SyncRun): Promise<SyncResult> {
    const { db, window, options } = run;
    const since = window.since;
    const start = Date.now();
    const errors: SyncError[] = [];
    let recordsSynced = 0;

    await ensureProvider(db, this.id, this.name, RWGPS_API_BASE);

    let tokens: TokenSet;
    try {
      tokens = await this.#resolveTokens(db);
    } catch (err) {
      return {
        provider: this.id,
        recordsSynced: 0,
        errors: [
          {
            message: err instanceof Error ? err.message : String(err),
          },
        ],
        duration: Date.now() - start,
      };
    }

    const client = new RideWithGpsClient(tokens.accessToken, this.#fetchFn);
    const scopedUserId = resolveScopedUserId(options?.userId);

    // Load sync cursor or fall back to since param
    const cursor = (await loadSyncCursor(db, scopedUserId)) ?? since.toISOString();

    let syncResponse: RideWithGpsSyncResponse;
    try {
      syncResponse = await client.sync(cursor);
    } catch (err) {
      return {
        provider: this.id,
        recordsSynced: 0,
        errors: [
          {
            message: `Sync endpoint failed: ${err instanceof Error ? err.message : String(err)}`,
            cause: err,
          },
        ],
        duration: Date.now() - start,
      };
    }

    const tripIdsToSync = new Set<number>();
    const syncFeedTripIds = new Set<number>();
    const deletedTripIds = new Set<number>();
    const presentInventoryExternalIds = new Set<string>();
    let completedInventoryScan = true;
    let syncCursorSafeToAdvance = true;

    for (const item of syncResponse.items) {
      if (item.item_type !== "trip") continue;
      if (item.action === "deleted" || item.action === "removed") {
        deletedTripIds.add(item.item_id);
        try {
          await markProviderActivityAbsent(db, {
            providerId: this.id,
            externalId: String(item.item_id),
            userId: scopedUserId,
          });
        } catch (err) {
          syncCursorSafeToAdvance = false;
          errors.push({
            message: `Failed to delete trip ${item.item_id}: ${err instanceof Error ? err.message : String(err)}`,
            externalId: String(item.item_id),
            cause: err,
          });
        }
        continue;
      }

      syncFeedTripIds.add(item.item_id);
      tripIdsToSync.add(item.item_id);
    }

    try {
      let page = 1;
      while (true) {
        const tripListResponse = await client.listTrips(page);
        for (const trip of tripListResponse.trips) {
          const parsed = parseTripToActivity(trip);
          if (isInWindow(parsed.startedAt, since, window.until)) {
            tripIdsToSync.add(trip.id);
            presentInventoryExternalIds.add(String(trip.id));
          }
        }

        const pageCount = tripListResponse.meta.pagination.page_count;
        if (tripListResponse.trips.length === 0 || page >= pageCount) break;
        page++;
      }
    } catch (err) {
      completedInventoryScan = false;
      errors.push({
        message: `Trip inventory endpoint failed: ${err instanceof Error ? err.message : String(err)}`,
        cause: err,
      });
    }

    for (const tripId of tripIdsToSync) {
      if (deletedTripIds.has(tripId)) continue;

      try {
        const { trip } = await client.getTrip(tripId);
        const parsed = parseTripToActivity(trip);
        const fromSyncFeed = syncFeedTripIds.has(tripId);
        if (!fromSyncFeed && !isInWindow(parsed.startedAt, since, window.until)) continue;

        const activityRow = await upsertProviderActivity(
          db,
          {
            providerId: this.id,
            externalId: parsed.externalId,
            activityType: parsed.activityType,
            startedAt: parsed.startedAt,
            endedAt: parsed.endedAt,
            name: parsed.name,
            notes: parsed.notes,
            sourceName: parsed.sourceName,
            localTimeCoordinates: parsed.localTimeCoordinates,
            raw: parsed.raw,
          },
          {
            activityType: parsed.activityType,
            startedAt: parsed.startedAt,
            endedAt: parsed.endedAt,
            name: parsed.name,
            notes: parsed.notes,
            sourceName: parsed.sourceName,
            raw: parsed.raw,
          },
        );

        await markProviderActivityPresent(db, {
          providerId: this.id,
          externalId: parsed.externalId,
          userId: scopedUserId,
        });

        const activityId = activityRow?.id;
        if (!activityId) continue;

        const metricRows = buildRideWithGpsMetricRows({
          activityId,
          externalId: parsed.externalId,
          activityType: parsed.activityType,
          trackPoints: trip.track_points ?? [],
        });
        // metricRows still use the legacy shape; convert and publish to metric stream.
        await replaceMetricStreamBatch(
          db,
          { activityId, userId: scopedUserId },
          metricRows,
          SOURCE_TYPE_API,
          options.metricStreamPublisher,
        );

        recordsSynced++;
      } catch (err) {
        if (syncFeedTripIds.has(tripId)) {
          syncCursorSafeToAdvance = false;
        }
        errors.push({
          message: `Failed to sync trip ${tripId}: ${err instanceof Error ? err.message : String(err)}`,
          externalId: String(tripId),
          cause: err,
        });
      }
    }

    if (completedInventoryScan) {
      await finishProviderActivityListSync(db, {
        providerId: this.id,
        userId: scopedUserId,
        windowStart: since,
        windowEnd: window.until,
        presentExternalIds: presentInventoryExternalIds,
      });
    }

    // Save sync cursor for next run
    if (syncCursorSafeToAdvance && syncResponse.meta?.rwgps_datetime) {
      await saveSyncCursor(db, syncResponse.meta.rwgps_datetime, scopedUserId);
    }

    return { provider: this.id, recordsSynced, errors, duration: Date.now() - start };
  }
}
