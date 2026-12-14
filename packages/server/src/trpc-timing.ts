import { AsyncLocalStorage } from "node:async_hooks";
import type { OperationStatus } from "./lib/operation-progress.ts";
import { logger } from "./logger.ts";

export const activeProcedure = new AsyncLocalStorage<string>();

export interface SyncStatusTiming {
  lookupMs?: number;
  progressMs?: number;
  invalidateMs?: number;
  status?: OperationStatus["status"];
}

interface CompletedProcedure {
  procedure: string;
  startedAt: number;
  durationMs: number;
  outcome: "ok" | "error";
  syncStatus?: SyncStatusTiming;
}

export class TrpcTiming {
  readonly contextStartedAt = Date.now();
  sessionMs = 0;
  contextMs = 0;

  #lastCompletionAt: number | undefined;
  #procedures: CompletedProcedure[] = [];
  #omittedCount = 0;

  finishContext(): void {
    this.contextMs = Date.now() - this.contextStartedAt;
  }

  recordProcedure(
    procedure: string,
    startedAt: number,
    ok: boolean,
    syncStatus?: SyncStatusTiming,
  ): void {
    const completedAt = Date.now();
    this.#lastCompletionAt = completedAt;
    if (this.#procedures.length >= 32) {
      this.#omittedCount += 1;
      return;
    }
    this.#procedures.push({
      procedure,
      startedAt,
      durationMs: completedAt - startedAt,
      outcome: ok ? "ok" : "error",
      syncStatus,
    });
  }

  finish(startedAt: number, totalMs: number): void {
    if (totalMs < 150) {
      return;
    }
    const lastCompletionAt = this.#lastCompletionAt ?? this.contextStartedAt + this.contextMs;
    logger.info("trpc.slow_request", {
      totalMs,
      contextMs: this.contextMs,
      sessionMs: this.sessionMs,
      tailMs: startedAt + totalMs - lastCompletionAt,
      omittedCount: this.#omittedCount,
      procedures: JSON.stringify(
        this.#procedures.map(
          ({ procedure, startedAt: procedureStartedAt, durationMs, outcome, syncStatus }) => ({
            procedure,
            offsetMs: procedureStartedAt - startedAt,
            durationMs,
            outcome,
            syncStatus,
          }),
        ),
      ),
    });
  }
}
