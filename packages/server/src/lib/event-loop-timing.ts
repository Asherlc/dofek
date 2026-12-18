import { performance } from "node:perf_hooks";

const EVENT_LOOP_SAMPLE_INTERVAL_MS = 25;

interface EventLoopTiming {
  durationMs: number;
  activeMs: number;
  maxTickLatenessMs: number;
}

/** Sample event loop utilisation on a 25ms unref'd interval.
 *
 * Returns a stop function that clears the interval, takes a final sample,
 * and returns { durationMs, activeMs, maxTickLatenessMs }. Call exactly once;
 * a close listener can also invoke it for aborted or missed requests.
 */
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
