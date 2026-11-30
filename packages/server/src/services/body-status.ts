import type { Database } from "dofek/db";
import { captureException } from "dofek/lib/error-reporting";
import { SettingsRepository } from "../repositories/settings-repository.ts";

/** Parse the configured goal weight without swallowing an unavailable settings store. */
export async function lookupGoalWeightKg(
  db: Pick<Database, "execute" | "transaction">,
  userId: string,
): Promise<number | null> {
  const goalSetting = await new SettingsRepository(db, userId).get("goalWeight");
  const parsed = goalSetting?.value != null ? Number(goalSetting.value) : null;
  return parsed != null && Number.isFinite(parsed) ? parsed : null;
}

/**
 * Existing Body route boundary: a goal-weight lookup failure is reported but
 * does not hide an otherwise available body status. The findings feed calls
 * `lookupGoalWeightKg` directly so the same failure surfaces to the caller.
 */
export async function readGoalWeightKg(
  db: Pick<Database, "execute" | "transaction">,
  userId: string,
): Promise<number | null> {
  try {
    return await lookupGoalWeightKg(db, userId);
  } catch (error) {
    captureException(error);
    return null;
  }
}
