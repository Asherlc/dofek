import { z } from "zod";

const deviceDiagnosticsIntervalSchema = z.object({
  start: z.iso.datetime(),
  end: z.iso.datetime(),
  status: z.enum(["recorded", "noSamples", "unavailable", "future"]),
  processedFrom: z.iso.datetime().nullable(),
  processedThrough: z.iso.datetime().nullable(),
});

export const deviceDiagnosticsCoverageSchema = z.object({
  date: z.iso.date(),
  timeZone: z.string(),
  dayStart: z.iso.datetime(),
  dayEnd: z.iso.datetime(),
  historyPending: z.boolean().optional(),
  tracks: z.array(
    z.object({
      key: z.string(),
      deviceKey: z.string(),
      deviceLabel: z.string().nullable(),
      providerId: z.string(),
      providerLabel: z.string(),
      signal: z.enum(["heartRate", "motion"]),
      intervals: z.array(deviceDiagnosticsIntervalSchema),
    }),
  ),
});

export type DeviceDiagnosticsCoverage = z.infer<typeof deviceDiagnosticsCoverageSchema>;
export type DeviceDiagnosticsInterval = z.infer<typeof deviceDiagnosticsIntervalSchema>;
