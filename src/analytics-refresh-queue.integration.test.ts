import { randomUUID } from "node:crypto";
import { EventEmitter, once } from "node:events";
import { Queue, QueueEvents, Worker } from "bullmq";
import { describe, expect, it } from "vitest";
import {
  enqueueAnalyticsRefresh,
  enqueueAnalyticsRefreshAndWait,
  runAnalyticsRefreshJobs,
} from "./analytics-refresh-queue.ts";
import { type AnalyticsRefreshJobData, getRedisConnection } from "./jobs/queues.ts";

function deferred() {
  let resolve = () => {};
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

describe("analytics refresh queue (Redis integration)", () => {
  it("shuts down while rate limited without consuming the pending refresh", async () => {
    const connection = getRedisConnection();
    const queue = new Queue<AnalyticsRefreshJobData>(`test-analytics-cooldown-${randomUUID()}`, {
      connection,
    });
    const events = new QueueEvents(queue.name, { connection });
    const controller = new AbortController();
    const errors: Error[] = [];
    await events.waitUntilReady();
    const completed = once(events, "completed");
    const consumer = runAnalyticsRefreshJobs({
      queue,
      connection,
      intervalMilliseconds: 60_000,
      signal: controller.signal,
      reportFailure: (error) => errors.push(error),
      processRefresh: async () => {},
    });
    try {
      await completed;
      expect(await queue.getRateLimitTtl(1)).toBeGreaterThan(0);
      await enqueueAnalyticsRefresh(queue);
      controller.abort();
      await consumer;
      expect(await queue.getActiveCount()).toBe(0);
      expect(await queue.getRateLimitTtl(1)).toBeGreaterThan(0);
      expect((await queue.getWaiting()).map((job) => job.name)).toEqual(["analytics-refresh"]);
      expect(errors).toEqual([]);
    } finally {
      controller.abort();
      await consumer;
      await events.close();
      await queue.obliterate();
      await queue.close();
    }
  });

  it("uses periodic admissions for real builds at the configured cadence", async () => {
    const connection = getRedisConnection();
    const queue = new Queue<AnalyticsRefreshJobData>(`test-analytics-periodic-${randomUUID()}`, {
      connection,
    });
    const controller = new AbortController();
    const secondStarted = deferred();
    const admittedNames: string[] = [];
    const errors: Error[] = [];
    const consumer = runAnalyticsRefreshJobs({
      queue,
      connection,
      intervalMilliseconds: 500,
      signal: controller.signal,
      reportFailure: (error) => errors.push(error),
      processRefresh: async () => {
        const [active] = await queue.getActive();
        if (!active) throw new Error("A refresh must have an active queue job");
        admittedNames.push(active.name);
        if (admittedNames.length === 2) secondStarted.resolve();
      },
    });
    try {
      await secondStarted.promise;
      expect(admittedNames).toEqual(["analytics-refresh", "analytics-refresh-periodic"]);
      expect(errors).toEqual([]);
    } finally {
      controller.abort();
      await consumer;
      await queue.obliterate();
      await queue.close();
    }
  });

  it("preserves the admission limit across a replacement consumer", async () => {
    const connection = getRedisConnection();
    const queue = new Queue<AnalyticsRefreshJobData>(`test-analytics-replacement-${randomUUID()}`, {
      connection,
    });
    const firstController = new AbortController();
    const replacementController = new AbortController();
    const firstStarted = deferred();
    const replacementStarted = deferred();
    const errors: Error[] = [];
    const intervalMilliseconds = 2_000;
    let firstStart = 0;
    let replacementStart = 0;
    const consumers: Promise<void>[] = [];
    try {
      const first = runAnalyticsRefreshJobs({
        queue,
        connection,
        intervalMilliseconds,
        signal: firstController.signal,
        reportFailure: (error) => errors.push(error),
        processRefresh: async () => {
          firstStart = Date.now();
          firstStarted.resolve();
        },
      });
      consumers.push(first);
      await firstStarted.promise;
      expect(await queue.getRateLimitTtl(1)).toBeGreaterThan(0);
      firstController.abort();
      await first;
      consumers.push(
        runAnalyticsRefreshJobs({
          queue,
          connection,
          intervalMilliseconds,
          signal: replacementController.signal,
          reportFailure: (error) => errors.push(error),
          processRefresh: async () => {
            replacementStart = Date.now();
            replacementStarted.resolve();
          },
        }),
      );
      await replacementStarted.promise;
      expect(replacementStart - firstStart).toBeGreaterThanOrEqual(intervalMilliseconds - 10);
      expect(errors).toEqual([]);
    } finally {
      firstController.abort();
      replacementController.abort();
      await Promise.all(consumers);
      await queue.obliterate();
      await queue.close();
    }
  });

  it("paces actual builds across consumers while preserving the next request's completion", async () => {
    const connection = getRedisConnection();
    const queue = new Queue<AnalyticsRefreshJobData>(`test-analytics-paced-${randomUUID()}`, {
      connection,
    });
    const events = new QueueEvents(queue.name, { connection });
    const controller = new AbortController();
    const firstStarted = deferred();
    const nextStarted = deferred();
    const finishFirst = deferred();
    const finishNext = deferred();
    const starts: number[] = [];
    const errors: Error[] = [];
    const intervalMilliseconds = 500;
    let settled = false;
    const processRefresh = async () => {
      starts.push(Date.now());
      if (starts.length === 1) {
        firstStarted.resolve();
        await finishFirst.promise;
      } else {
        nextStarted.resolve();
        await finishNext.promise;
      }
    };
    let consumers: Promise<void>[] = [];
    try {
      await events.waitUntilReady();
      consumers = Array.from({ length: 2 }, () =>
        runAnalyticsRefreshJobs({
          queue,
          connection,
          processRefresh,
          intervalMilliseconds,
          reportFailure: (error) => errors.push(error),
          signal: controller.signal,
        }),
      );
      await firstStarted.promise;
      const followup = enqueueAnalyticsRefreshAndWait(
        queue,
        events,
        new AbortController().signal,
      ).then(
        () => {
          settled = true;
        },
        (error) => {
          errors.push(error);
        },
      );
      finishFirst.resolve();
      await nextStarted.promise;
      const [firstStart, nextStart] = starts;
      if (firstStart === undefined || nextStart === undefined) {
        throw new Error("Both analytics builds must have started");
      }
      expect(nextStart - firstStart).toBeGreaterThanOrEqual(intervalMilliseconds - 10);
      expect(settled).toBe(false);
      finishNext.resolve();
      await followup;
      expect(settled).toBe(true);
      expect(errors).toEqual([]);
    } finally {
      controller.abort();
      finishFirst.resolve();
      finishNext.resolve();
      await Promise.all(consumers);
      await events.close();
      await queue.obliterate();
      await queue.close();
    }
  });

  it("drains the active build on shutdown and leaves its follow-up for the replacement", async () => {
    const connection = getRedisConnection();
    const queue = new Queue<AnalyticsRefreshJobData>(`test-analytics-drain-${randomUUID()}`, {
      connection,
    });
    const controller = new AbortController();
    const started = deferred();
    const finish = deferred();
    const errors: Error[] = [];
    let builds = 0;
    let drained = false;
    const consumer = runAnalyticsRefreshJobs({
      queue,
      connection,
      intervalMilliseconds: 900_000,
      signal: controller.signal,
      reportFailure: (error) => errors.push(error),
      processRefresh: async () => {
        builds += 1;
        started.resolve();
        await finish.promise;
      },
    }).then(() => {
      drained = true;
    });
    try {
      await started.promise;
      await enqueueAnalyticsRefresh(queue);
      controller.abort();
      expect(await queue.getActiveCount()).toBe(1);
      expect(drained).toBe(false);

      finish.resolve();
      await consumer;

      expect(drained).toBe(true);
      expect(builds).toBe(1);
      const waiting = await queue.getWaiting();
      expect(waiting.filter((job) => job.name === "analytics-refresh")).toHaveLength(1);
      expect(errors).toEqual([]);
    } finally {
      controller.abort();
      finish.resolve();
      await consumer;
      await queue.obliterate();
      await queue.close();
    }
  });

  it("durably combines requests, wakes immediately, and serializes the next batch across consumers", async () => {
    const connection = getRedisConnection();
    const queue = new Queue<AnalyticsRefreshJobData>(`test-analytics-${randomUUID()}`, {
      connection,
    });
    const controller = new AbortController();
    const firstStarted = deferred();
    const secondStarted = deferred();
    const finishFirst = deferred();
    const finishSecond = deferred();
    const errors: Error[] = [];
    let builds = 0;
    let active = 0;
    let maximumActive = 0;
    let consumers: Promise<void>[] = [];
    const processRefresh = async () => {
      active += 1;
      maximumActive = Math.max(maximumActive, active);
      builds += 1;
      if (builds === 1) {
        firstStarted.resolve();
        await finishFirst.promise;
      } else {
        secondStarted.resolve();
        await finishSecond.promise;
      }
      active -= 1;
    };

    try {
      await queue.pause();
      await Promise.all(Array.from({ length: 5 }, () => enqueueAnalyticsRefresh(queue)));
      expect(await queue.getWaitingCount()).toBe(1);

      consumers = Array.from({ length: 2 }, () =>
        runAnalyticsRefreshJobs({
          queue,
          connection,
          processRefresh,
          intervalMilliseconds: 500,
          reportFailure: (error) => errors.push(error),
          signal: controller.signal,
        }),
      );
      await queue.resume();
      await firstStarted.promise;

      await Promise.all(Array.from({ length: 5 }, () => enqueueAnalyticsRefresh(queue)));
      const waiting = await queue.getWaiting();
      expect(waiting.filter((job) => job.name === "analytics-refresh")).toHaveLength(1);

      finishFirst.resolve();
      await secondStarted.promise;
      expect(builds).toBe(2);
      expect(maximumActive).toBe(1);
      expect(errors).toEqual([]);
    } finally {
      controller.abort();
      finishFirst.resolve();
      finishSecond.resolve();
      await Promise.all(consumers);
      await queue.obliterate();
      await queue.close();
    }
  }, 15_000);
});

describe("awaited analytics refresh", () => {
  it("joins queued requests, schedules after an active build, and waits for actual completion", async () => {
    const connection = getRedisConnection();
    const queue = new Queue<AnalyticsRefreshJobData>(`test-analytics-wait-${randomUUID()}`, {
      connection,
    });
    const events = new QueueEvents(queue.name, { connection });
    const controller = new AbortController();
    const started = deferred();
    const finish = deferred();
    const nextStarted = deferred();
    const finishNext = deferred();
    let builds = 0;
    let consumer: Promise<void> | undefined;
    try {
      await events.waitUntilReady();
      await queue.pause();
      await enqueueAnalyticsRefresh(queue);
      let settled = false;
      const waiting = enqueueAnalyticsRefreshAndWait(
        queue,
        events,
        new AbortController().signal,
      ).then(() => {
        settled = true;
      });
      consumer = runAnalyticsRefreshJobs({
        queue,
        connection,
        intervalMilliseconds: 500,
        signal: controller.signal,
        reportFailure: () => {},
        processRefresh: async () => {
          builds += 1;
          if (builds === 1) {
            started.resolve();
            await finish.promise;
          } else {
            nextStarted.resolve();
            await finishNext.promise;
          }
        },
      });
      await queue.resume();
      await started.promise;
      expect(settled).toBe(false);
      const followup = enqueueAnalyticsRefreshAndWait(queue, events, new AbortController().signal);
      finish.resolve();
      await waiting;
      await nextStarted.promise;
      expect(builds).toBe(2);
      finishNext.resolve();
      await followup;
      expect(builds).toBe(2);
    } finally {
      controller.abort();
      finish.resolve();
      finishNext.resolve();
      await consumer;
      await events.close();
      await queue.obliterate();
      await queue.close();
    }
  }, 15_000);

  it("rejects an unfinished refresh wait when worker shutdown cancels it", async () => {
    const connection = getRedisConnection();
    const queue = new Queue<AnalyticsRefreshJobData>(`test-analytics-shutdown-${randomUUID()}`, {
      connection,
    });
    const events = new QueueEvents(queue.name, { connection });
    const registered = deferred();
    EventEmitter.prototype.on.call(queue, "newListener", (event: string | symbol) => {
      if (event === "closing") registered.resolve();
    });
    const controller = new AbortController();
    const waiting = enqueueAnalyticsRefreshAndWait(queue, events, controller.signal);
    const rejected = expect(waiting).rejects.toThrow();
    try {
      await registered.promise;
      controller.abort(new Error("Worker shutdown"));
      await rejected;
    } finally {
      await events.close();
      const cleanup = new Queue(queue.name, { connection });
      await cleanup.obliterate();
      await cleanup.close();
      await queue.close();
    }
  }, 15_000);

  it("observes an already completed handle and propagates the worker failure", async () => {
    const connection = getRedisConnection();
    const queue = new Queue<AnalyticsRefreshJobData>(`test-analytics-completed-${randomUUID()}`, {
      connection,
    });
    const events = new QueueEvents(queue.name, { connection });
    let worker: Worker | undefined;
    let fail = false;
    try {
      await events.waitUntilReady();
      worker = new Worker(
        queue.name,
        async () => {
          if (fail) throw new Error("Projection failed");
          return "done";
        },
        { connection },
      );
      await enqueueAnalyticsRefreshAndWait(
        {
          add: async (...args) => {
            const job = await queue.add(...args);
            await job.waitUntilFinished(events);
            return job;
          },
        },
        events,
        new AbortController().signal,
      );
      fail = true;
      await expect(
        enqueueAnalyticsRefreshAndWait(queue, events, new AbortController().signal),
      ).rejects.toThrow("Projection failed");
    } finally {
      await worker?.close();
      await events.close();
      await queue.obliterate();
      await queue.close();
    }
  }, 15_000);

  it("tracks abort through retries, terminal history, and queue completion", async () => {
    const abortMessage = "Analytics refresh aborted before completion";
    const connection = getRedisConnection();
    const innerName = `test-inner-${randomUUID()}`;
    const innerQueue = new Queue<AnalyticsRefreshJobData>(innerName, { connection });
    const innerEvents = new QueueEvents(innerName, { connection });
    const followQueue = new Queue(`${innerName}-follow`, { connection });
    const failedErrors: string[] = [];
    const failedFinished: boolean[] = [];
    const innerWorker = new Worker<AnalyticsRefreshJobData>(
      innerName,
      async () => {
        throw new DOMException(abortMessage, "AbortError");
      },
      { connection },
    );
    const followWorker = new Worker(
      followQueue.name,
      async (job) => {
        if (job.attemptsMade === 0) {
          await enqueueAnalyticsRefreshAndWait(
            innerQueue,
            innerEvents,
            new AbortController().signal,
          );
        } else if (job.attemptsMade === 1) {
          throw new Error("synthetic-follow-error");
        }
      },
      { connection },
    );
    let completedAfterAbort = false;
    followWorker.on("failed", (job, error) => {
      failedErrors.push(error.message);
      failedFinished.push(Boolean(job?.finishedOn));
    });
    followWorker.on("completed", (job) => {
      completedAfterAbort = job.stacktrace?.[0]?.startsWith(`Error: ${abortMessage}\n`) === true;
    });
    try {
      await innerEvents.waitUntilReady();
      const completed = once(followWorker, "completed");
      await followQueue.add("retrying-job", {}, { attempts: 3 });
      await completed;

      const failed = once(followWorker, "failed");
      await followQueue.add("terminal-job", {}, { attempts: 1 });
      await failed;

      expect(failedErrors).toEqual([abortMessage, "synthetic-follow-error", abortMessage]);
      expect(failedFinished).toEqual([false, false, true]);
      expect(completedAfterAbort).toBe(true);
    } finally {
      await followWorker.close();
      await innerWorker.close();
      await innerEvents.close();
      await innerQueue.obliterate();
      await innerQueue.close();
      await followQueue.obliterate();
      await followQueue.close();
    }
  }, 15_000);
});
