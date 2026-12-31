import { isDeepStrictEqual } from "node:util";
import {
  offsetMinutesFromTimestamp,
  resolveRecordLocalTimeContext,
} from "@dofek/format/record-local-time";
import { CANONICAL_ACTIVITY_TYPES } from "@dofek/training/activity-types";
import type { Database, TransactionDatabase } from "dofek/db";
import { withAccountErasureUserWriteFence } from "dofek/db/account-erasure";
import { activity } from "dofek/db/schema/activity";
import { and, eq, sql } from "drizzle-orm";
import { z } from "zod";
import { loadUserHomeTimezone } from "../../../../src/db/home-timezone.ts";
import { upsertProviderActivity } from "../../../../src/db/provider-activity-sync.ts";

const label = z
  .string()
  .trim()
  .min(1)
  .max(256)
  .refine((value) => !value.includes("\0"));
export const activitySubmissionSchema = z.strictObject({
  external_id: label,
  name: label,
  sport: z.enum(CANONICAL_ACTIVITY_TYPES),
  started_at: z.iso
    .datetime({ offset: true })
    .refine(
      (value) => Number.isFinite(Date.parse(value)) && offsetMinutesFromTimestamp(value) !== null,
    ),
  duration_seconds: z.number().int().positive().max(2147483647),
  distance_meters: z.number().nonnegative().optional(),
});

// Apps are upload sources. They have no remote provider account for Dofek to disconnect.
export async function ensureActivitySource(
  transaction: TransactionDatabase,
  source: { providerId: string; name: string },
) {
  await transaction.execute(sql`INSERT INTO fitness.provider (id, name)
    VALUES (${source.providerId}, ${source.name})
    ON CONFLICT (id) DO UPDATE SET name = EXCLUDED.name
    WHERE fitness.provider.name IS DISTINCT FROM EXCLUDED.name`);
}

export async function submitActivity(
  db: Pick<Database, "transaction">,
  userId: string,
  source: { providerId: string; name: string },
  input: z.infer<typeof activitySubmissionSchema>,
) {
  return withAccountErasureUserWriteFence(db, userId, async (transaction) => {
    const { providerId } = source;
    await ensureActivitySource(transaction, source);
    const externalId = `json:${input.external_id}`;
    const [existing] = await transaction
      .select({ id: activity.id, raw: activity.raw })
      .from(activity)
      .where(
        and(
          eq(activity.userId, userId),
          eq(activity.providerId, providerId),
          eq(activity.externalId, externalId),
        ),
      );
    if (existing)
      return isDeepStrictEqual(existing.raw, input)
        ? { created: false, activityId: existing.id }
        : null;
    const startedAt = new Date(input.started_at);
    const endedAt = new Date(startedAt.getTime() + input.duration_seconds * 1000);
    const homeTimezone = await loadUserHomeTimezone(transaction, userId);
    const startUtcOffsetMinutes = offsetMinutesFromTimestamp(input.started_at);
    const homeContext = homeTimezone
      ? resolveRecordLocalTimeContext({
          startedAt,
          endedAt,
          timezone: homeTimezone,
          source: "user_home_timezone",
        })
      : null;
    const record = await upsertProviderActivity(
      transaction,
      {
        userId,
        providerId,
        externalId,
        sourceName: source.name,
        raw: input,
        name: input.name,
        startedAt,
        homeTimezone,
        localTimeSource: "provider_offset",
        startUtcOffsetMinutes,
        endUtcOffsetMinutes:
          homeContext && homeContext.startUtcOffsetMinutes === startUtcOffsetMinutes
            ? homeContext.endUtcOffsetMinutes
            : startUtcOffsetMinutes,
        endedAt,
        activityType: { canonicalType: input.sport, providerType: input.sport, modality: null },
      },
      { name: input.name },
    );
    if (!record) throw new Error("Activity insert did not return an ID");
    return { created: true, activityId: record.id };
  });
}
