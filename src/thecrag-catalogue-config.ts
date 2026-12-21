import { z } from "zod";

const configuration = z.strictObject({
  environment: z.literal("production"),
  applicationKey: z.string().regex(/^[!-~]+$/),
});

/** Parse the worker-only setting without including credential contents in errors. */
export function parseTheCragCatalogueConfig(raw: string | undefined) {
  if (raw === undefined || raw === "disabled") return undefined;
  try {
    const result = configuration.safeParse(JSON.parse(raw));
    if (result.success) return result.data;
  } catch {
    // Keep malformed setting contents out of errors and telemetry.
  }
  throw new Error("Invalid THECRAG_CATALOGUE configuration.");
}
