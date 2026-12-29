import type { Database } from "../db/index.ts";
import { recordCanonicalCommitInTransaction } from "./processing-event-store.ts";

export function recordCanonicalCommit(
  database: Pick<Database, "transaction">,
  input: Parameters<typeof recordCanonicalCommitInTransaction>[1],
) {
  return database.transaction((transaction) =>
    recordCanonicalCommitInTransaction(transaction, input),
  );
}
