import { isDeepStrictEqual } from "node:util";
import { CANONICAL_ACTIVITY_TYPES } from "@dofek/training/activity-types";
import type { Database } from "dofek/db";
import { withAccountErasureUserWriteFence } from "dofek/db/account-erasure";
import { activity } from "dofek/db/schema/activity";
import { ensureProvider } from "dofek/db/tokens";
import { and, eq } from "drizzle-orm";
import { z } from "zod";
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
    .refine((value) => Number.isFinite(Date.parse(value))),
  duration_seconds: z.number().int().positive().max(2147483647),
  distance_meters: z.number().nonnegative().optional(),
});

export async function submitActivity(
  db: Pick<Database, "transaction">,
  userId: string,
  source: { providerId: string; name: string },
  input: z.infer<typeof activitySubmissionSchema>,
) {
  return withAccountErasureUserWriteFence(db, userId, async (transaction) => {
    const { providerId } = source;
    // The provider upsert takes a row lock before checking the external identity.
    await ensureProvider(transaction, providerId, source.name, undefined, userId);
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
        endedAt: new Date(startedAt.getTime() + input.duration_seconds * 1000),
        activityType: { canonicalType: input.sport, providerType: input.sport, modality: null },
      },
      { name: input.name },
    );
    if (!record) throw new Error("Activity insert did not return an ID");
    return { created: true, activityId: record.id };
  });
}
