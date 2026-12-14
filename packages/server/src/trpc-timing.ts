import { AsyncLocalStorage } from "node:async_hooks";
import type { OperationStatus } from "./lib/operation-progress.ts";
import { logger } from "./logger.ts";

interface ClickHouseReadTiming {
  offsetMs: number;
  waitMs: number;
  postAdmissionMs: number;
}

export interface SyncStatusTiming {
  lookupMs?: number;
  progressMs?: number;
  invalidateMs?: number;
  status?: OperationStatus["status"];
}

export interface ProcedureTiming {
  path: string;
  startedAt: number;
  isQuery: boolean;
  timing?: TrpcTiming;
  clickhouseReads?: ClickHouseReadTiming[];
  syncStatus?: SyncStatusTiming;
}

export const activeProcedure = new AsyncLocalStorage<ProcedureTiming>();

interface CompletedProcedure {
  state: ProcedureTiming;
  durationMs: number;
  outcome: "ok" | "error";
}

export class TrpcTiming {
  readonly contextStartedAt = Date.now();
  sessionMs = 0;
  contextMs = 0;

  #lastCompletionAt: number | undefined;
  #procedures: CompletedProcedure[] = [];
  #omittedCount = 0;
  #hasQuery = false;
  #completedReadCount = 0;
  #pendingReadCount = 0;

  finishContext(): void {
    this.contextMs = Date.now() - this.contextStartedAt;
  }

  readStarted(): void {
    this.#pendingReadCount += 1;
  }

  recordRead(state: ProcedureTiming, interval: ClickHouseReadTiming): void {
    this.#pendingReadCount -= 1;
    this.#completedReadCount += 1;
    if (this.#completedReadCount > 32) {
      return;
    }
    if (!state.clickhouseReads) {
      state.clickhouseReads = [];
    }
    state.clickhouseReads.push(interval);
  }

  recordProcedure(state: ProcedureTiming, ok: boolean): void {
    this.#hasQuery ||= state.isQuery;
    const completedAt = Date.now();
    this.#lastCompletionAt = completedAt;
    if (this.#procedures.length >= 32) {
      this.#omittedCount += 1;
      return;
    }
    this.#procedures.push({
      state,
      durationMs: completedAt - state.startedAt,
      outcome: ok ? "ok" : "error",
    });
  }

  finish(startedAt: number, totalMs: number): void {
    if (totalMs <= 100 || (!this.#hasQuery && totalMs < 150)) {
      return;
    }
    const lastCompletionAt = this.#lastCompletionAt ?? this.contextStartedAt + this.contextMs;
    const visibleReadCount = this.#procedures.reduce(
      (total, { state }) => total + (state.clickhouseReads?.length ?? 0),
      0,
    );
    const omittedReadCount = this.#completedReadCount - visibleReadCount;
    logger.info("trpc.slow_request", {
      totalMs,
      contextMs: this.contextMs,
      sessionMs: this.sessionMs,
      tailMs: startedAt + totalMs - lastCompletionAt,
      omittedCount: this.#omittedCount,
      ...(omittedReadCount > 0 ? { omittedReadCount } : {}),
      ...(this.#pendingReadCount > 0 ? { pendingReadCount: this.#pendingReadCount } : {}),
      procedures: JSON.stringify(
        this.#procedures.map(({ state, durationMs, outcome }) => ({
          procedure: state.path,
          offsetMs: state.startedAt - startedAt,
          durationMs,
          outcome,
          clickhouseReads: state.clickhouseReads,
          syncStatus: state.syncStatus,
        })),
      ),
    });
  }
}
