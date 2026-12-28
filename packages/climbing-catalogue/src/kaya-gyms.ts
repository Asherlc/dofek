import type { z } from "zod";
import type { ClassifiedClimb, gymRowSchema } from "./kaya-schemas.ts";
import { normalizeCatalogueName } from "./matching.ts";

/** Extracts the raw numeric gym ID from a namespaced `gym:<id>` area ID. */
export function gymAreaId(id: string): string | undefined {
  return /^gym:(\d+)$/.exec(id)?.[1];
}

function nameTokens(name: string): Set<string> {
  return new Set(
    normalizeCatalogueName(name)
      .split(" ")
      .filter((token) => token.length > 0),
  );
}

export function gymRowMatchesSearch(name: string, row: z.infer<typeof gymRowSchema>): boolean {
  const searchTokens = nameTokens(name);
  if (searchTokens.size === 0) return true;
  const rowTokens = nameTokens(row.name);
  for (const token of searchTokens) if (!rowTokens.has(token)) return false;
  return true;
}

export function gymClimbName(climb: Pick<ClassifiedClimb, "id" | "color" | "grade">): string {
  const parts = [climb.color?.name, climb.grade?.name].filter(
    (part): part is string => typeof part === "string" && part.trim().length > 0,
  );
  if (parts.length === 0) return `#${climb.id}`;
  return [...parts, `#${climb.id}`].join(" ");
}
