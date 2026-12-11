import { setTimeout as sleep } from "node:timers/promises";
import type { ConnectionOptions, Processor, Queue } from "bullmq";
import { Worker } from "bullmq";
import { captureException } from "../lib/error-reporting.ts";
import { shouldReportProviderError } from "../lib/provider-error-reporting.ts";
import { logger } from "../logger.ts";
import type { createPortableSyncSlot } from "./portable-sync-slot.ts";
import { getProviderQueueConfig, type ProviderQueueConfig } from "./provider-queue-config.ts";
import { createProviderSyncQueue, type SyncJobData } from "./queues.ts";

/** Poll cadence after a full sweep finds no runnable work anywhere. */
const IDLE_POLL_INTERVAL_MS = 1_000;
/**
 * Cap how long one candidate holds a worker open while trying to claim.
 * Waiting/prioritized jobs and already-due delayed jobs are claimed on the
 * worker's first ticks; the cap stops a far-future delayed job from keeping the
 * blocking connection — and the whole round robin — hostage until it is due.
 */
const CLAIM_WINDOW_MS = 250;
/**
 * Bound how long a candidate waits on a limiter race: a queue can become
 * rate-limited between the count check and the worker's first claim. A small
 * ceiling keeps one candidate from stalling the round robin.
 */
const RATE_LIMIT_RACE_DELAY_MS = 250;

export interface RunPortableSyncQueuesInput {
  /** Provider IDs; the caller is responsible for validating/enabling them. */
  providerIds: readonly string[];
  connection: ConnectionOptions;
  processor: Processor<SyncJobData>;
  signal: AbortSignal;
  slot: ReturnType<typeof createPortableSyncSlot>;
  onReady: () => void;
}

function reportCleanupFailure(error: unknown, tags: Record<string, string | undefined>): void {
  try {
    captureException(error, { tags: { source: "portable-sync-selector", ...tags } });
  } catch {
    logger.error("[portable-sync-selector] Failed to report cleanup error", tags);
  }
}

/**
 * Decide whether a candidate justifies opening a short-lived worker. The
 * persistent Queue instances already hold their Redis connections, so counts
 * avoid opening two new clients per candidate per sweep.
 *
 * BullMQ workers claim waiting and prioritized jobs immediately and promote
 * due delayed jobs on their first ticks.
 *
 * Stalled jobs are deliberately not a trigger: the Oracle worker that stays on
 * each eligible queue owns stalled recovery via `moveStalledJobsToWait()`. Our
 * short-lived workers pause and close cleanly, so they do not create stalls.
 */
async function hasRunnableWork(queue: Queue<SyncJobData>): Promise<boolean> {
  const [counts, due] = await Promise.all([
    queue.getJobCounts("wait", "prioritized"),
    // BullMQ counts delayed jobs strictly before the supplied millisecond.
    queue.getDelayedCount(Date.now() + 1),
  ]);
  return (counts.wait ?? 0) + (counts.prioritized ?? 0) + due > 0;
}

/**
 * Run one single-job worker against a candidate queue and resolve once it has
 * either claimed/finished a job or given up. The worker claims at most one job
 * (concurrency 1 plus `pause(true)` at processor entry) and leaves job
 * completion, native retry, and lock handling to BullMQ.
 */
async function claimOne(
  queue: Queue<SyncJobData>,
  config: ProviderQueueConfig,
  connection: ConnectionOptions,
  processor: Processor<SyncJobData>,
  signal: AbortSignal,
): Promise<boolean> {
  if (signal.aborted) return false;

  let claimed = false;
  let draining: Promise<boolean> | undefined;
  const closeErrors = new Set<unknown>();

  const worker = new Worker<SyncJobData>(
    queue.name,
    async (job, token, jobSignal) => {
      claimed = true;
      // Stop this worker from claiming another job. `true` skips waiting for
      // the active job (we are inside it) without altering BullMQ's lifecycle.
      await worker.pause(true);
      return processor(job, token, jobSignal);
    },
    {
      connection,
      autorun: false,
      concurrency: 1,
      maximumRateLimitDelay: RATE_LIMIT_RACE_DELAY_MS,
      ...(config.limiter ? { limiter: config.limiter } : {}),
    },
  );
  // BullMQ emits worker errors separately from failed job attempts.
  worker.on("error", (error: unknown) => {
    if (draining) {
      closeErrors.add(error);
    } else {
      captureException(error, {
        tags: { source: "portable-sync-selector", queue: queue.name },
      });
    }
  });
  worker.on("failed", (_job, error) => {
    if (shouldReportProviderError(error)) {
      captureException(error, {
        tags: { source: "portable-sync-worker", queue: queue.name },
      });
    }
  });

  // If another worker drains the queue first, close as soon as BullMQ reports
  // it rather than waiting out the claim window.
  const closeWorker = () => {
    // BullMQ can emit from close() and still resolve. Start observing before
    // invoking it, and retain any rejection from close() itself as well.
    draining ??= Promise.resolve()
      .then(() => worker.close())
      .then(
        () => true,
        (error: unknown) => {
          closeErrors.add(error);
          return false;
        },
      );
    return draining;
  };
  worker.once("drained", closeWorker);
  signal.addEventListener("abort", closeWorker, { once: true });

  const windowController = new AbortController();
  let failure: { error: unknown } | undefined;
  const run = worker.run().catch((error: unknown) => {
    failure = { error };
  });
  try {
    // `run()` resolves after the single claimed job finishes (`pause(true)`
    // empties the main loop). The timer is the fallback for a claim that never
    // happens, so one candidate cannot block the round robin indefinitely.
    // Both promises are observed by race, so neither can reject unhandled.
    await Promise.race([
      run,
      sleep(CLAIM_WINDOW_MS, undefined, { signal: windowController.signal }),
    ]);
  } finally {
    windowController.abort();
    signal.removeEventListener("abort", closeWorker);
  }

  // A normal close lets run() settle even if the claim window already won.
  // If close() rejected, proceed with cleanup even if run() is still pending.
  if (await closeWorker()) await run;
  for (const error of closeErrors) {
    if (!failure) {
      failure = { error };
    } else if (!Object.is(failure.error, error)) {
      reportCleanupFailure(error, { phase: "close-worker", queue: queue.name });
    }
  }
  if (failure) throw failure.error;
  return claimed;
}

/**
 * Consume eligible per-provider sync queues with a single active job globally.
 *
 * Candidates are visited round-robin via one absolute cursor advanced once per
 * visit. A provider whose limiter is currently active, or that has no
 * runnable work, is skipped without opening a worker. Each shared queue's
 * native global concurrency is held at the provider's configured cap, so
 * adding this worker cannot raise aggregate concurrency beyond that cap.
 */
export async function runPortableSyncQueues({
  providerIds,
  connection,
  processor,
  signal,
  slot,
  onReady,
}: RunPortableSyncQueuesInput): Promise<void> {
  if (signal.aborted) return;

  const candidates = providerIds.map((providerId) => ({
    providerId,
    queue: createProviderSyncQueue(providerId, connection),
    config: getProviderQueueConfig(providerId),
  }));

  let failure: { error: unknown } | undefined;
  try {
    await Promise.all(
      candidates.map(({ queue, config }) => queue.setGlobalConcurrency(config.concurrency)),
    );
    if (!signal.aborted) onReady();

    let cursor = 0;
    while (!signal.aborted) {
      const offer = await slot.renew();
      const offered = candidates.find(({ providerId }) => providerId === offer);
      if (offer && !offered) await slot.take(offer);
      let claimed = false;
      for (
        let visit = 0;
        visit < (offered ? 1 : candidates.length) && !signal.aborted;
        visit += 1
      ) {
        const index = cursor % candidates.length;
        if (!offered) cursor += 1;
        const candidate = offered ?? candidates[index];
        if (!candidate) break;
        const { queue, config } = candidate;
        if (config.limiter && (await queue.getRateLimitTtl(config.limiter.max)) > 0) {
          continue;
        }
        if (!(await hasRunnableWork(queue))) continue;
        // Direct claims and offers compete for the same idle slot.
        if (!offered && !(await slot.take(null))) break;

        claimed = await claimOne(
          queue,
          config,
          connection,
          async (job, token, jobSignal) => {
            if (offered) await slot.take(offered.providerId);
            return processor(job, token, jobSignal);
          },
          signal,
        );
        if (!claimed && !offered && !signal.aborted) await slot.renew();
        break;
      }
      if (!claimed && !signal.aborted) {
        try {
          await sleep(offered ? 100 : IDLE_POLL_INTERVAL_MS, undefined, { signal });
        } catch (error) {
          if (!signal.aborted) throw error;
        }
      }
    }
  } catch (error) {
    failure = { error };
  }

  const cleanup = [
    { run: () => slot.take(null), tags: { phase: "release-slot", redis_command: "EVAL" } },
    ...candidates.map(({ queue }) => ({
      run: () => queue.close(),
      tags: { phase: "close-queue", queue: queue.name },
    })),
  ];
  await Promise.all(
    cleanup.map(async ({ run, tags }) => {
      try {
        await run();
      } catch (error) {
        if (failure) {
          reportCleanupFailure(error, tags);
        } else {
          failure = { error };
        }
      }
    }),
  );
  if (failure) throw failure.error;
}
