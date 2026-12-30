interface CompletedBillingBatchProcedure {
  readonly state: Readonly<{ path: string; startedAt: number }>;
  readonly durationMs: number;
  readonly outcome: "ok" | "error";
}

type BillingBatchLabel = "solo" | "no-significant-lag" | "other-procedure-lag";

interface BillingBatchEligibility {
  readonly transportMode: "buffered" | "streamed" | undefined;
  readonly pendingProcedureCount: number;
  readonly pendingOmittedCount: number;
  readonly omittedCount: number;
}

export function billingBatchLabel(
  procedures: readonly CompletedBillingBatchProcedure[],
  eligibility: BillingBatchEligibility,
): BillingBatchLabel | undefined {
  if (
    eligibility.transportMode !== "buffered" ||
    eligibility.pendingProcedureCount > 0 ||
    eligibility.pendingOmittedCount > 0 ||
    eligibility.omittedCount > 0
  ) {
    return undefined;
  }
  const billing = procedures.filter(({ state }) => state.path === "billing.status");
  if (billing.length !== 1 || billing[0]?.outcome !== "ok") return undefined;
  const siblings = procedures.filter(({ state }) => state.path !== "billing.status");
  if (siblings.length === 0) return "solo";
  const billingEnd = billing[0].state.startedAt + billing[0].durationMs;
  return siblings.some(({ state, durationMs }) => state.startedAt + durationMs - billingEnd > 100)
    ? "other-procedure-lag"
    : "no-significant-lag";
}
