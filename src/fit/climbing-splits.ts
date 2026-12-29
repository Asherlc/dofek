import { type GradeSystem, isValidClimbingGrade } from "@dofek/training/climbing-grades";
import type { GradeComponent } from "@dofek/training/climbing-log";
import { Profile } from "@garmin/fitsdk";
import { z } from "zod";
import type { SourceClimbingLogEntry } from "../db/climbing-log-sync.ts";

const gradeSystems: Record<string, GradeSystem> = {
  vermin: "v_scale",
  font: "font",
  yds: "yds",
  french: "french",
  uiaa: "uiaa",
  ewbank: "ewbank",
  saxon: "saxon",
  brazilian: "brazilian_crux",
  britishAdjectival: "british_adjectival",
  britishTechnical: "british_technical",
};

function enumLabel(type: string, value: unknown): string | undefined {
  if (typeof value !== "number" || !Number.isInteger(value)) return undefined;
  const label: unknown = Profile.types[type]?.[value];
  return typeof label === "string" ? label : undefined;
}

export function isActiveClimbingSplit(raw: Record<string, unknown>): boolean {
  return enumLabel("splitType", raw.split_type) === "climbActive";
}

function reportedGrade(raw: Record<string, unknown>): GradeComponent[] {
  const scale = enumLabel("climbGradingScale", raw.climb_grading_scale);
  if (!scale) return [];
  const system = gradeSystems[scale];
  if (!system) return [];
  const label = enumLabel(`${scale}GradingScale`, raw.climb_grade_value);
  if (!label) return [];
  let value = label.replace(/Plus$/, "+").replace(/Minus$/, "-");
  if (system === "yds") value = value.replace(/^5/, "5.");
  if (["v_scale", "uiaa", "saxon", "british_adjectival"].includes(system)) {
    value = value.toUpperCase();
  }
  return isValidClimbingGrade(value, system) ? [{ system, value }] : [];
}

function completionFromStatus(status: string | undefined): boolean | undefined {
  if (status === "climbCompleted" || status === "success") return true;
  if (status === "climbAttempted" || status === "failure") return false;
  return undefined;
}

export function normalizeFitClimbingSplit(
  raw: Record<string, unknown>,
  activityId: string,
  activeOrdinal: number,
  sourceName?: string,
): SourceClimbingLogEntry {
  const status = enumLabel("splitStatus", raw.status);
  const statusCompleted = completionFromStatus(status);
  const sendCompleted = raw.climb_send === 1 ? true : raw.climb_send === 0 ? false : undefined;
  const completed =
    statusCompleted !== undefined &&
    sendCompleted !== undefined &&
    statusCompleted !== sendCompleted
      ? null
      : (statusCompleted ?? sendCompleted ?? null);
  const ropeMethod =
    raw.crux_discipline === "lead"
      ? "lead"
      : raw.crux_discipline === "top-rope"
        ? "top_rope"
        : undefined;
  return {
    externalId: `fit:climb:${activityId}:${activeOrdinal}`,
    activityId,
    discipline: "rock_climbing",
    title: `Climb ${activeOrdinal}`,
    ...(sourceName === undefined ? {} : { sourceName }),
    raw: z.record(z.string(), z.json()).parse(raw),
    reportedGrades: reportedGrade(raw),
    attempts: [
      {
        scope: "climb",
        sourceCompleted: completed,
        sourceResult: status ?? null,
        fellOrHung:
          typeof raw.num_falls === "number" && Number.isInteger(raw.num_falls) && raw.num_falls > 0
            ? true
            : null,
        ...(ropeMethod === undefined ? {} : { ropeMethod }),
      },
    ],
  };
}
