import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { dateSchema } from "../lib/date-schema.ts";
import { CyclingPerformanceRepository } from "../repositories/cycling-performance-repository.ts";
import { registerAuthorizedTool } from "./authorized-tool.ts";
import type { DofekMcpContext } from "./context.ts";
import { requireMcpScope } from "./token-repository.ts";
import { cyclingPerformanceOutputSchema } from "./tool-output.ts";
import { jsonToolResult } from "./tool-result.ts";
import { restrictHistoryRange } from "./tool-utils.ts";

/** Register exact-range, load-normalized cycling analytics. */
export function registerCyclingPerformanceTool(server: McpServer, context: DofekMcpContext): void {
  registerAuthorizedTool(
    server,
    ["activity:read"],
    "get_cycling_performance",
    {
      title: "Get Cycling Performance",
      description:
        "Return per-ride normalized power, intensity factor, configured FTP, 5s/1m/5m/20m best efforts, rolling-90-day bests, elevation gain, selected-range coverage, and all-history power availability by modality.",
      annotations: { readOnlyHint: true, openWorldHint: false, destructiveHint: false },
      inputSchema: z.object({ start_date: dateSchema, end_date: dateSchema }),
      outputSchema: cyclingPerformanceOutputSchema,
    },
    async ({ start_date, end_date }) => {
      requireMcpScope(context.scopes, "activity:read");
      ({ start_date, end_date } = restrictHistoryRange(start_date, end_date, context.accessWindow));
      if (!context.sensorStore) {
        throw new Error("get_cycling_performance requires the ClickHouse analytics store");
      }
      return jsonToolResult({
        range: { start_date, end_date, timezone: context.timezone },
        ...(await new CyclingPerformanceRepository(
          context.db,
          context.sensorStore,
          context.userId,
          context.timezone,
          context.accessWindow,
        ).listRange(start_date, end_date)),
      });
    },
  );
}
