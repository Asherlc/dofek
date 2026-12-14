import { AsyncLocalStorage } from "node:async_hooks";
import { logger } from "./logger.ts";

interface ClickHouseReadTiming {
  offsetMs: number;
  waitMs: number;
  postAdmissionMs: number;
}

export interface ProcedureTiming {
  path: string;
  startedAt: number;
  isQuery: boolean;
  timing?: TrpcTiming;
  clickhouseReads?: ClickHouseReadTiming[];
}

export const activeProcedure = new AsyncLocalStorage<ProcedureTiming>();

interface CompletedProcedure {
  procedure: string;
  startedAt: number;
  durationMs: number;
  outcome: "ok" | "error";
  clickhouseReads?: ClickHouseReadTiming[];
}

export class TrpcTiming {
  readonly contextStartedAt = Date.now();
  sessionMs = 0;
  contextMs = 0;

  #lastCompletionAt: number | undefined;
  #procedures: CompletedProcedure[] = [];
  #omittedCount = 0;
  #hasQuery = false;
  #retainedReadCount = 0;
  #omittedReadCount = 0;

  finishContext(): void {
    this.contextMs = Date.now() - this.contextStartedAt;
  }

  recordRead(state: ProcedureTiming, interval: ClickHouseReadTiming): void {
    if (this.#retainedReadCount >= 32) {
      this.#omittedReadCount += 1;
      return;
    }
    this.#retainedReadCount += 1;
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
      this.#omittedReadCount += state.clickhouseReads?.length ?? 0;
      return;
    }
    this.#procedures.push({
      procedure: state.path,
      startedAt: state.startedAt,
      durationMs: completedAt - state.startedAt,
      outcome: ok ? "ok" : "error",
      ...(state.clickhouseReads ? { clickhouseReads: [...state.clickhouseReads] } : {}),
    });
  }

  finish(startedAt: number, totalMs: number): void {
    if (totalMs <= 100 || (!this.#hasQuery && totalMs < 150)) {
      return;
    }
    const lastCompletionAt = this.#lastCompletionAt ?? this.contextStartedAt + this.contextMs;
    logger.info("trpc.slow_request", {
      totalMs,
      contextMs: this.contextMs,
      sessionMs: this.sessionMs,
      tailMs: startedAt + totalMs - lastCompletionAt,
      omittedCount: this.#omittedCount,
      ...(this.#omittedReadCount > 0 ? { omittedReadCount: this.#omittedReadCount } : {}),
      procedures: JSON.stringify(
        this.#procedures.map(
          ({ procedure, startedAt: procedureStartedAt, durationMs, outcome, clickhouseReads }) => ({
            procedure,
            offsetMs: procedureStartedAt - startedAt,
            durationMs,
            outcome,
            clickhouseReads,
          }),
        ),
      ),
    });
  }
}
