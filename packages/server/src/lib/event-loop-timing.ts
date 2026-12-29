import { performance } from "node:perf_hooks";

const EVENT_LOOP_SAMPLE_INTERVAL_MS = 25;

interface EventLoopTiming {
  durationMs: number;
  activeMs: number;
  maxTickLatenessMs: number;
}

/** Measure event-loop activity and the largest timer delay until the caller stops sampling. */
export function startEventLoopTiming(): () => EventLoopTiming {
  const startedAt = performance.now();
  const eventLoopStart = performance.eventLoopUtilization();
  let lastTickAt = startedAt;
  let maxTickLatenessMs = 0;
  const sample = () => {
    const now = performance.now();
    maxTickLatenessMs = Math.max(
      maxTickLatenessMs,
      now - lastTickAt - EVENT_LOOP_SAMPLE_INTERVAL_MS,
    );
    lastTickAt = now;
  };
  const interval = setInterval(sample, EVENT_LOOP_SAMPLE_INTERVAL_MS);
  interval.unref();
  return () => {
    clearInterval(interval);
    sample();
    return {
      durationMs: performance.now() - startedAt,
      activeMs: performance.eventLoopUtilization(eventLoopStart).active,
      maxTickLatenessMs,
    };
  };
}
