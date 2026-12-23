import { createHash } from "node:crypto";
import { TRPCError } from "@trpc/server";
import {
  decryptCredentialValue,
  encryptCredentialValue,
  isEncryptedCredentialValue,
} from "dofek/security/credential-encryption";
import { z } from "zod";

const activitySearchCursorSchema = z.string().max(2_048).refine(isEncryptedCredentialValue);

export function activitySearchCursor<Schema extends z.ZodType>(
  schema: Schema,
  scope: readonly unknown[],
) {
  const scopeId = createHash("sha256").update(JSON.stringify(scope)).digest("hex");
  const context = { tableName: "activity_search", columnName: "cursor", scopeId };
  return {
    async decode(cursor: string): Promise<z.output<Schema>> {
      try {
        const token = activitySearchCursorSchema.parse(cursor);
        return schema.parse(JSON.parse(await decryptCredentialValue(token, context)));
      } catch {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: "Search filters changed. Start a new search.",
        });
      }
    },
    encode(position: z.output<Schema>): Promise<string> {
      return encryptCredentialValue(JSON.stringify(position), context);
    },
  };
}
