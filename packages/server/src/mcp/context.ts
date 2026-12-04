import type { Database } from "dofek/db";
import { getAccessWindowForUser } from "../billing/access-window-repository.ts";
import type { AccessWindow } from "../billing/entitlement.ts";
import type { ActivitySensorStore } from "../repositories/activity-repository.ts";
import type { McpScope } from "./token-repository.ts";

export interface DofekMcpContext {
  db: Pick<Database, "execute" | "select" | "transaction">;
  userId: string;
  clientId: string;
  scopes: McpScope[];
  timezone: string;
  accessWindow?: AccessWindow;
  sensorStore?: ActivitySensorStore;
}

export async function accessWindowInTimezone(context: DofekMcpContext, timezone: string) {
  if (context.accessWindow?.kind === "limited" && timezone !== context.timezone) {
    return getAccessWindowForUser(context.db, context.userId, timezone);
  }
  return context.accessWindow;
}
