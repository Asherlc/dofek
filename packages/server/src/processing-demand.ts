import { z } from "zod";

const processingDemandSchema = z.enum(["waiting", "cached"]).optional();

export function processingDemandForRequest(
  calls: readonly { path: string }[] | undefined,
  header: string | string[] | undefined,
) {
  if (calls?.length !== 1 || calls[0]?.path !== "processing.status") return undefined;
  return processingDemandSchema.safeParse(header).data;
}
