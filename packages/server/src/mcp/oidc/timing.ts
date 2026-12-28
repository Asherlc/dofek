import { AsyncLocalStorage } from "node:async_hooks";
import type { EventEmitter } from "node:events";
import { logger } from "../../logger.ts";

type OidcRoute = "authorize" | "resume" | "token";
type OidcOutcome = "interaction_started" | "authorization_success" | "grant_success" | "other";
type OidcCimdFetchResult =
  | "full_response"
  | "not_modified"
  | "other_response"
  | "failed"
  | "multiple";
type OidcGrantType = "authorization_code" | "refresh_token";
export type OidcNavigation = "unknown" | "navigation" | "automation";

interface OidcScope {
  route: OidcRoute;
  outcome: OidcOutcome;
  navigation: OidcNavigation;
  startedAt: number;
  persistenceMs: number;
  persistenceDepth: number;
  persistenceStartedAt: number | undefined;
  cimdFetchMs: number | undefined;
  cimdFetchResult: OidcCimdFetchResult | undefined;
  grant?: { type: OidcGrantType; preConsumeNonStorageMs: number; succeededAt?: number };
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
  if (scope) {
    scope.outcome = outcome;
    if (outcome === "grant_success" && scope.grant) scope.grant.succeededAt = performance.now();
  }
}

export function markOidcGrantConsumed(type: OidcGrantType): void {
  const scope = timingStorage.getStore();
  if (scope?.route === "token") {
    scope.grant = {
      type,
      preConsumeNonStorageMs: performance.now() - scope.startedAt - scope.persistenceMs,
    };
  }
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
  navigation: OidcNavigation = "unknown",
): T {
  const scope: OidcScope = {
    route,
    outcome: "other",
    navigation,
    startedAt: performance.now(),
    persistenceMs: 0,
    persistenceDepth: 0,
    persistenceStartedAt: undefined,
    cimdFetchMs: undefined,
    cimdFetchResult: undefined,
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
      ...(scope.route === "authorize" ? { oidc_navigation: scope.navigation } : {}),
      oidc_duration_ms: Math.round(finishedAt - scope.startedAt),
      oidc_persistence_ms: Math.round(scope.persistenceMs + ongoing),
      ...(scope.cimdFetchMs !== undefined
        ? {
            oidc_cimd_fetch_ms: Math.round(scope.cimdFetchMs),
            oidc_cimd_fetch_result: scope.cimdFetchResult,
          }
        : {}),
      ...(scope.grant?.succeededAt !== undefined && scope.outcome === "grant_success"
        ? {
            oidc_grant_type: scope.grant.type,
            oidc_pre_consume_non_storage_ms: Math.round(scope.grant.preConsumeNonStorageMs),
            oidc_after_grant_ms: Math.round(finishedAt - scope.grant.succeededAt),
          }
        : {}),
    });
  });
  return timingStorage.run(scope, callback);
}

export async function oidcTimingFetch(
  input: Parameters<typeof globalThis.fetch>[0],
  init?: Parameters<typeof globalThis.fetch>[1],
): Promise<Response> {
  const scope = timingStorage.getStore();
  // In pinned oidc-provider v9.12.2 the CIMD metadata fetch is the only
  // explicit GET with redirect: "manual"; JWKS/sector GETs lack manual and
  // the other manual-redirect calls (backchannel) are POSTs.
  const shouldMeasure =
    (scope?.route === "authorize" || scope?.route === "token") &&
    init?.method?.toUpperCase() === "GET" &&
    init?.redirect === "manual";

  if (!shouldMeasure) {
    return globalThis.fetch(input, init);
  }

  const startedAt = performance.now();
  let result: OidcCimdFetchResult = "failed";
  try {
    const response = await globalThis.fetch(input, init);
    result =
      response.status === 200
        ? "full_response"
        : response.status === 304
          ? "not_modified"
          : "other_response";
    return response;
  } finally {
    scope.cimdFetchMs = performance.now() - startedAt;
    scope.cimdFetchResult = scope.cimdFetchResult === undefined ? result : "multiple";
  }
}
