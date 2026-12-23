import { ActivitySearchIndex } from "./opensearch.ts";

export function createActivitySearchErasureIndexFromEnv(
  environment: NodeJS.ProcessEnv = process.env,
): ActivitySearchIndex | undefined {
  const uri = environment.ACTIVITY_SEARCH_ERASE_URL;
  if (uri) return new ActivitySearchIndex(uri);
  if (
    environment.ACTIVITY_SEARCH_ENABLED === "true" ||
    environment.ACTIVITY_SEARCH_RETENTION_TOKEN
  ) {
    throw new Error("ACTIVITY_SEARCH_ERASE_URL is required for activity search erasure.");
  }
  return undefined;
}
