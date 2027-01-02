import { processingPollInterval } from "@dofek/providers/processing-status";
import { useCallback, useLayoutEffect, useRef } from "react";
import { trpc } from "../lib/trpc.ts";

export function useProcessingStatus(
  input: {
    providerId?: string;
    datasets?: Array<
      | "activity"
      | "hiking"
      | "cycling"
      | "sleep"
      | "recovery"
      | "training"
      | "body"
      | "nutrition"
      | "providers"
    >;
  },
  canDisplay = true,
) {
  const demand = useRef<"waiting" | "refresh" | undefined>(undefined);
  const getProcessingDemand = useCallback(() => demand.current, []);
  const result = trpc.processing.status.useQuery(input, {
    refetchInterval: (query) => processingPollInterval(query.state.data?.overallStatus ?? "ready"),
    trpc: { context: { getProcessingDemand } },
  });

  useLayoutEffect(() => {
    demand.current = canDisplay
      ? result.data !== undefined
        ? "refresh"
        : result.isLoading
          ? "waiting"
          : undefined
      : undefined;
    return () => {
      demand.current = undefined;
    };
  }, [canDisplay, result.data, result.isLoading]);

  return result;
}
