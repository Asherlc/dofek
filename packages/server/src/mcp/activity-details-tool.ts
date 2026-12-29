import { climbingResponseVersionSchema } from "@dofek/training/climbing-log-response";
import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { loadClimbingGradePreference } from "../climbing-grade-preferences.ts";
import { serializeClimbingLogEntryDetailResponse } from "../contracts/climbing-log-contracts.ts";
import { ActivityRepository } from "../repositories/activity-repository.ts";
import { ClimbingRepository } from "../repositories/climbing-repository.ts";
import { readFingerLoadingActivity } from "../repositories/climbing-training-log-repository.ts";
import { StrengthRepository } from "../repositories/strength-repository.ts";
import { registerAuthorizedTool } from "./authorized-tool.ts";
import type { DofekMcpContext } from "./context.ts";
import type { ActivityDetailsTiming } from "./request-telemetry.ts";
import { requireMcpScope } from "./token-repository.ts";
import { activityDetailsOutputSchema } from "./tool-output.ts";
import { jsonToolResult } from "./tool-result.ts";

/** Register one-activity structured training details. */
export function registerActivityDetailsTool(server: McpServer, context: DofekMcpContext): void {
  registerAuthorizedTool(
    server,
    ["activity:read"],
    "get_activity_details",
    {
      title: "Get Activity Details",
      description:
        "Return one authenticated user's activity with its strength exercises and sets, climbing entries, and finger-loading details.",
      annotations: { readOnlyHint: true, openWorldHint: false, destructiveHint: false },
      inputSchema: z.object({
        activity_id: z.uuid(),
        response_version: climbingResponseVersionSchema.describe(
          "Defaults to 1 for legacy climbing traits. Use 2 for multiple grips and categorical wall angles, 3 for recorded source tags, or 4 to include each log's recorded location.",
        ),
      }),
      outputSchema: activityDetailsOutputSchema,
    },
    async ({ activity_id, response_version }, _toolContext, timing) => {
      const timeRead = async <T>(
        key: keyof ActivityDetailsTiming,
        read: () => Promise<T>,
      ): Promise<T> => {
        const startedAt = performance.now();
        try {
          return await read();
        } finally {
          details[key] = Math.round(performance.now() - startedAt);
        }
      };
      requireMcpScope(context.scopes, "activity:read");
      const details: ActivityDetailsTiming = {};
      timing.details = details;
      const activityRepository = new ActivityRepository(
        context.db,
        context.userId,
        context.timezone,
        context.accessWindow,
        context.sensorStore,
      );
      const activity = await timeRead("details_lookup_ms", () =>
        activityRepository.findById(activity_id),
      );
      if (!activity) throw new Error("Activity not found.");
      const stableGroupId = activity.id;
      const gradePreference = await timeRead("details_preference_ms", () =>
        loadClimbingGradePreference(context.db, context.userId),
      );
      const [strengthExercises, climbingLogEntries, fingerLoading] = await Promise.all([
        timeRead("details_strength_ms", () =>
          new StrengthRepository(
            context.db,
            context.userId,
            context.timezone,
          ).getExercisesForActivity(stableGroupId),
        ),
        timeRead("details_climbing_ms", () =>
          new ClimbingRepository(
            context.db,
            context.userId,
            context.timezone,
            context.accessWindow,
            gradePreference,
          ).getActivityLogEntries(stableGroupId),
        ),
        timeRead("details_finger_loading_ms", () =>
          readFingerLoadingActivity({
            activityId: stableGroupId,
            database: context.db,
            userId: context.userId,
          }),
        ),
      ]);
      const prepareStartedAt = performance.now();
      try {
        return jsonToolResult({
          activity,
          climbing_log_entries: climbingLogEntries.map((entry) =>
            serializeClimbingLogEntryDetailResponse(entry.toDetail(), response_version),
          ),
          finger_loading: fingerLoading,
          strength_exercises: strengthExercises.map((exercise) => exercise.toDetail()),
        });
      } finally {
        details.details_prepare_ms = Math.round(performance.now() - prepareStartedAt);
      }
    },
  );
}
