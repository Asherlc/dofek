import type { EquivalenceStrength } from "./repeated-effort-types.ts";

const equivalenceRanks: Record<EquivalenceStrength, number> = {
  weak_similarity: 1,
  caller_asserted: 2,
  strong_inferred: 3,
  exact: 4,
};

/** Compare evidence strengths from strongest to weakest. */
export function rankEquivalenceStrength(
  left: EquivalenceStrength,
  right: EquivalenceStrength,
): number {
  return equivalenceRanks[left] - equivalenceRanks[right];
}
