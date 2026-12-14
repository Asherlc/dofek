import { AsyncLocalStorage } from "node:async_hooks";
import type { EventEmitter } from "node:events";
import { logger } from "../../logger.ts";

type OidcRoute = "authorize" | "resume" | "token";
type OidcOutcome = "interaction_started" | "authorization_success" | "grant_success" | "other";

interface OidcScope {
  route: OidcRoute;
  outcome: OidcOutcome;
  startedAt: number;
  persistenceMs: number;
  persistenceDepth: number;
  persistenceStartedAt: number | undefined;
}

export function classifyOidcTimingPath(
  pathname: string,
):
  | { route: "authorize"; path: "/authorize" }
  | { route: "resume"; path: "/authorize/:uid" }
  | { route: "token"; path: "/token" }
  | null {
  if (pathname === "/authorize" || pathname === "/authorize/") {
    return { route: "authorize", path: "/authorize" };
  }
  if (pathname.startsWith("/authorize/")) {
    const remainder = pathname.slice("/authorize/".length).replace(/\/$/, "");
    if (remainder.length > 0 && !remainder.includes("/")) {
      return { route: "resume", path: "/authorize/:uid" };
    }
    return null;
  }
  if (pathname === "/token" || pathname === "/token/") {
    return { route: "token", path: "/token" };
  }
  return null;
}

const timingStorage = new AsyncLocalStorage<OidcScope>();

export function markOidcTimingOutcome(outcome: Exclude<OidcOutcome, "other">): void {
  const scope = timingStorage.getStore();
  if (scope) scope.outcome = outcome;
}

export async function measureOidcPersistence<T>(operation: () => Promise<T> | T): Promise<T> {
  const scope = timingStorage.getStore();
  if (!scope) return operation();
  if (scope.persistenceDepth === 0) scope.persistenceStartedAt = performance.now();
  scope.persistenceDepth += 1;
  try {
    return await operation();
  } finally {
    scope.persistenceDepth -= 1;
    if (scope.persistenceDepth === 0 && scope.persistenceStartedAt !== undefined) {
      scope.persistenceMs += performance.now() - scope.persistenceStartedAt;
      scope.persistenceStartedAt = undefined;
    }
  }
}

export function runOidcTiming<T>(
  route: OidcRoute,
  response: Pick<EventEmitter, "once">,
  callback: () => T,
): T {
  const scope: OidcScope = {
    route,
    outcome: "other",
    startedAt: performance.now(),
    persistenceMs: 0,
    persistenceDepth: 0,
    persistenceStartedAt: undefined,
  };
  response.once("finish", () => {
    const finishedAt = performance.now();
    const ongoing =
      scope.persistenceDepth > 0 && scope.persistenceStartedAt !== undefined
        ? finishedAt - scope.persistenceStartedAt
        : 0;
    logger.info("mcp.oidc.timing", {
      oidc_route: scope.route,
      oidc_outcome: scope.outcome,
      oidc_duration_ms: Math.round(finishedAt - scope.startedAt),
      oidc_persistence_ms: Math.round(scope.persistenceMs + ongoing),
    });
  });
  return timingStorage.run(scope, callback);
}
