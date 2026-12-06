import { Counter, collectDefaultMetrics, Histogram, Registry } from "prom-client";

export const registry = new Registry();

collectDefaultMetrics({ register: registry });

export const httpRequestDuration = new Histogram({
  name: "http_request_duration_seconds",
  help: "Duration of HTTP requests in seconds",
  labelNames: ["method", "route", "status_code"] as const,
  buckets: [0.01, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10],
  registers: [registry],
});

export const trpcProcedureDuration = new Histogram({
  name: "trpc_procedure_duration_seconds",
  help: "Total duration of tRPC procedure calls in seconds",
  labelNames: ["procedure", "type", "cache_hit"] as const,
  buckets: [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5],
  registers: [registry],
});

export const trpcDbQueryDuration = new Histogram({
  name: "trpc_db_query_duration_seconds",
  help: "Duration of the database query portion of tRPC procedures (excludes cache lookup)",
  labelNames: ["procedure"] as const,
  buckets: [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5],
  registers: [registry],
});

export const trpcCacheLookupDuration = new Histogram({
  name: "trpc_cache_lookup_duration_seconds",
  help: "Duration of cache lookup in tRPC procedures",
  labelNames: ["procedure", "hit"] as const,
  buckets: [0.0001, 0.0005, 0.001, 0.005, 0.01],
  registers: [registry],
});

export const cacheHitsTotal = new Counter({
  name: "trpc_cache_hits_total",
  help: "Total number of tRPC cache hits",
  labelNames: ["procedure"] as const,
  registers: [registry],
});

export const cacheMissesTotal = new Counter({
  name: "trpc_cache_misses_total",
  help: "Total number of tRPC cache misses",
  labelNames: ["procedure"] as const,
  registers: [registry],
});

export const trpcSlowQueriesTotal = new Counter({
  name: "trpc_slow_queries_total",
  help: "Total number of slow tRPC procedure database operations",
  labelNames: ["procedure", "type"] as const,
  registers: [registry],
});

export const providerDataDeletesTotal = new Counter({
  name: "provider_data_deletes_total",
  help: "Total number of completed provider data deletions",
  labelNames: ["provider_id"] as const,
  registers: [registry],
});

export const predictorLinearFitFallbacksTotal = new Counter({
  name: "predictor_linear_fit_fallbacks_total",
  help: "Total number of linear predictor fit failures that fell back to tree predictions",
  labelNames: ["prediction_target"] as const,
  registers: [registry],
});

export const companionConnectionOperationsTotal = new Counter({
  name: "companion_connection_operations_total",
  help: "Total number of companion connection verification and revocation outcomes",
  labelNames: ["operation", "outcome"] as const,
  registers: [registry],
});

export const supportTicketOperationsTotal = new Counter({
  name: "support_ticket_operations_total",
  help: "Total number of PostHog support ticket submission outcomes",
  labelNames: ["outcome", "status_class"] as const,
  registers: [registry],
});

export const supportTicketDuration = new Histogram({
  name: "support_ticket_duration_seconds",
  help: "Duration of PostHog support ticket submissions in seconds",
  labelNames: ["outcome"] as const,
  buckets: [0.1, 0.5, 1, 2.5, 5, 10, 15, 30],
  registers: [registry],
});

export const whoopAlarmNetworkFailuresTotal = new Counter({
  name: "whoop_alarm_network_failures_total",
  help: "Total number of WHOOP cloud alarm requests that reached a confirmed network failure",
  registers: [registry],
});
