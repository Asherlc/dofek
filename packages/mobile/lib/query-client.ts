import { QUERY_CACHE_MAX_AGE_MS } from "@dofek/scoring/query-cache";
import { isStructuredTrpcError } from "@dofek/telemetry/handled-failure";
import { QueryCache, QueryClient } from "@tanstack/react-query";
import { captureException } from "./telemetry";

const IDENTIFIER = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;

/** Fixed label for a structured tRPC failure; never the raw server code. */
function queryFailureTag(error: unknown): string {
  if (!(error instanceof Error) || !isStructuredTrpcError(error)) return "UNKNOWN";
  if (
    "data" in error &&
    typeof error.data === "object" &&
    error.data !== null &&
    "code" in error.data
  ) {
    const code = error.data.code;
    if (code === "UNAUTHORIZED" || code === "FORBIDDEN" || code === "INTERNAL_SERVER_ERROR") {
      return code;
    }
  }
  return "OTHER_TRPC_ERROR";
}

/** Procedure path only from the exact tRPC query-key shape; input is never read. */
function trpcPathTag(queryKey: readonly unknown[]): string | undefined {
  if (queryKey.length !== 2) return undefined;
  const [path, options] = queryKey;
  if (!Array.isArray(path) || path.length !== 2) return undefined;
  if (
    typeof options !== "object" ||
    options === null ||
    Array.isArray(options) ||
    !("type" in options) ||
    (options.type !== "query" && options.type !== "infinite")
  ) {
    return undefined;
  }
  const [segment, procedure] = path;
  if (typeof segment !== "string" || typeof procedure !== "string") return undefined;
  if (!IDENTIFIER.test(segment) || !IDENTIFIER.test(procedure)) return undefined;
  return `${segment}.${procedure}`;
}

export function isTransientNetworkError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return /network connection was lost|request timed out|network request failed|(?:^|\b)(?:user )?cancel(?:led|ed)\b/i.test(
    message,
  );
}

export function createAppQueryClient() {
  return new QueryClient({
    queryCache: new QueryCache({
      onError(error, query) {
        const trpcPath = trpcPathTag(query.queryKey);
        captureException(
          error,
          { source: "react-query", failureCount: query.state.fetchFailureCount },
          {
            tags: {
              queryFailure: queryFailureTag(error),
              ...(trpcPath ? { trpcPath } : {}),
            },
          },
        );
      },
    }),
    defaultOptions: {
      queries: {
        staleTime: 1000 * 60 * 5,
        gcTime: QUERY_CACHE_MAX_AGE_MS,
        refetchOnMount: false,
        refetchOnWindowFocus: false,
        retry: false,
      },
    },
  });
}
