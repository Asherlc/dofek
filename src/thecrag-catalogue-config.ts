import { z } from "zod";

const apiConfiguration = z.strictObject({
  environment: z.literal("production"),
  applicationKey: z.string().regex(/^[!-~]+$/),
});

/** Parse the worker-only setting without including credential contents in errors. */
export function parseTheCragCatalogueConfig(raw: string | undefined) {
  if (raw === undefined || raw === "browser") return { mode: "browser" as const };
  if (raw === "disabled") return { mode: "disabled" as const };
  try {
    const result = apiConfiguration.safeParse(JSON.parse(raw));
    if (result.success) return { mode: "api" as const, ...result.data };
  } catch {
    // Keep malformed setting contents out of errors and telemetry.
  }
  throw new Error("Invalid THECRAG_CATALOGUE configuration.");
}
