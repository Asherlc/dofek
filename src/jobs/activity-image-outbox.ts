import type { JobsOptions } from "bullmq";
import {
  AccountErasureUserFencedError,
  withAccountErasureUserWriteFence,
} from "../db/account-erasure.ts";
import {
  type ActivityImageDatabase,
  listPendingActivityImageWork,
  markActivityImageDispatched,
  reconcileActivityImageWork,
} from "../db/activity-images.ts";
import { captureException } from "../lib/error-reporting.ts";

const EXACT_SETUP_MESSAGE = "Connection terminated due to connection timeout";
const EXACT_CHECKOUT_MESSAGE = "timeout exceeded when trying to connect";
const SAMPLE_INTERVAL_MS = 250;

function timeoutCategory(error: unknown): "setup" | "checkout" | "unknown" {
  let current = error;
  for (let depth = 0; depth < 8 && current instanceof Error; depth++) {
    if (current.message === EXACT_SETUP_MESSAGE) return "setup";
    if (current.message === EXACT_CHECKOUT_MESSAGE) return "checkout";
    current = current.cause;
  }
  return "unknown";
}

export interface ActivityImageQueue {
  add(
    name: string,
    data: { workId: string; userId: string } | { backfillId: string; userId: string },
    options?: JobsOptions,
  ): Promise<unknown>;
}
export async function dispatchActivityImageOutbox(
  db: ActivityImageDatabase,
  queue: ActivityImageQueue,
  limit = 100,
): Promise<number> {
  const pending = await listPendingActivityImageWork(db, limit);
  let count = 0;
  for (const work of pending) {
    try {
      await withAccountErasureUserWriteFence(db, work.userId, async (tx) => {
        await queue.add(
          "acquire",
          { workId: work.id, userId: work.userId },
          { jobId: `activity-image-${work.id}`, removeOnComplete: true, removeOnFail: true },
        );
        await markActivityImageDispatched(tx, work.id);
      });
      count++;
    } catch (error) {
      if (!(error instanceof AccountErasureUserFencedError)) throw error;
    }
  }
  return count;
}
export function startActivityImageOutboxDispatcher(
  db: ActivityImageDatabase,
  queue: ActivityImageQueue,
  reconcile: () => Promise<void>,
  dispatchBackfills: () => Promise<void>,
): { close(): Promise<void> } {
  let closed = false;
  let active: Promise<void> | null = null;
  let lastReconcile = 0;
  const tick = () => {
    if (closed || active) return;
    active = (async () => {
      const runStep = async (name: string, step: () => Promise<unknown>) => {
        const startedAt = performance.now();
        let previous = startedAt;
        let maxTimerLatenessMs = 0;
        const sample = () => {
          const now = performance.now();
          maxTimerLatenessMs = Math.max(maxTimerLatenessMs, now - previous - SAMPLE_INTERVAL_MS);
          previous = now;
        };
        const interval = setInterval(sample, SAMPLE_INTERVAL_MS);
        interval.unref();
        try {
          await step();
        } catch (error) {
          sample();
          captureException(error, {
            tags: { source: "activity-image-outbox" },
            extra: {
              stepName: name,
              timeoutCategory: timeoutCategory(error),
              stepDurationMs: previous - startedAt,
              maxTimerLatenessMs,
            },
          });
        } finally {
          clearInterval(interval);
        }
      };
      if (Date.now() - lastReconcile >= 300_000) {
        lastReconcile = Date.now();
        await runStep("reconcileActivityImageWork", () => reconcileActivityImageWork(db));
        await runStep("reconcile", reconcile);
      }
      await runStep("dispatchActivityImageOutbox", () => dispatchActivityImageOutbox(db, queue));
      await runStep("dispatchBackfills", dispatchBackfills);
    })().finally(() => {
      active = null;
    });
  };
  const timer = setInterval(tick, 5000);
  tick();
  return {
    async close() {
      closed = true;
      clearInterval(timer);
      await active;
    },
  };
}
