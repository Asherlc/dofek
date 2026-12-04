import type { Database } from "dofek/db";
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
