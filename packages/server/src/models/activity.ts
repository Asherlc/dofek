import type { ActivityDataState } from "@dofek/format/activity-data-state";
import type { RecordLocalTimeContext } from "@dofek/format/record-local-time";
import type { ActivityOriginEvidence } from "@dofek/providers/activity-origin";
import type { ActivitySourceTree } from "@dofek/providers/activity-source-tree";
import type { ClimbingLogActivitySession } from "../contracts/climbing-log-contracts.ts";
import { averageRunPaceSecondsPerKm } from "../lib/average-run-pace.ts";
import { activityMeasurementState } from "../services/activity-data-state.ts";
import { type ActivityOriginColumns, activityOriginFromColumns } from "./activity-origin.ts";
import type { ActivitySource } from "./activity-source.ts";
import {
  ActivitySourceAttribution,
  type ProviderLookup,
  type SourceExternalIdEntry,
  type SourceLink,
} from "./activity-source-attribution.ts";
import {
  type ActivitySourceDecisionDetail,
  buildActivitySourceDecision,
} from "./activity-source-decision.ts";
import { buildActivitySourceTree } from "./activity-source-tree.ts";

export type {
  ActivitySource,
  ActivitySourceDecisionDetail,
  ProviderLookup,
  SourceExternalIdEntry,
  SourceLink,
};

const FIT_RECOVERY_WARNING =
  "Some activity data could not be recovered from the original file. The available data was imported; this activity may be incomplete.";

/** Running-form evidence for one resolved activity, mirroring the running.dynamics row vocabulary. */
export interface ActivityRunningForm {
  cadence: number | null;
  cadenceBasis: "cadence_samples" | "step_intervals" | "unknown";
  cadenceObservedSeconds: number | null;
  cadenceCoveragePercent: number | null;
  strideLengthMeters: number | null;
  stanceTimeMs: number | null;
  verticalOscillationMm: number | null;
}

export interface ActivityDetail {
  climbingLogSessions: ClimbingLogActivitySession[];
  id: string;
  displayedDate: string;
  resolvedFrom?: string;
  activityType: string;
  /** Recording origin type for source provenance. */
  primaryActivityType: string | null;
  rawType: string | null;
  modality: string | null;
  startedAt: string;
  endedAt: string | null;
  durationMin: number | null;
  name: string | null;
  notes: string | null;
  perceivedExertion: number | null;
  providerId: string;
  localTimeContext: RecordLocalTimeContext;
  subsource: string | null;
  sourceProviders: string[];
  sourceLinks: SourceLink[];
  sourceTree: ActivitySourceTree;
  sourceDecision: ActivitySourceDecisionDetail | null;
  avgHr: number | null;
  avgHrState: ActivityDataState;
  maxHr: number | null;
  maxHrState: ActivityDataState;
  avgPower: number | null;
  avgPowerState: ActivityDataState;
  maxPower: number | null;
  maxPowerState: ActivityDataState;
  avgSpeed: number | null;
  avgSpeedState: ActivityDataState;
  maxSpeed: number | null;
  maxSpeedState: ActivityDataState;
  avgCadence: number | null;
  avgCadenceState: ActivityDataState;
  /** Server-derived pace for a canonical run with positive average speed. */
  avgPaceSecondsPerKm?: number;
  runningForm?: ActivityRunningForm;
  totalDistance: number | null;
  totalDistanceState: ActivityDataState;
  elevationGain: number | null;
  elevationGainState: ActivityDataState;
  elevationLoss: number | null;
  elevationLossState: ActivityDataState;
  sampleCount: number | null;
  sampleCountState: ActivityDataState;
  providerAbsentAt: string | null;
  fitRecoveryWarning: string | null;
}

export interface ActivityRow extends ActivityOriginColumns {
  origin_evidence: ActivityOriginEvidence[];
  id: string;
  displayed_date: string;
  resolved_from?: string | null;
  canonical_type: string;
  primary_canonical_type: string | null;
  raw_type?: string;
  modality: string | null;
  started_at: string;
  ended_at: string | null;
  name: string | null;
  notes: string | null;
  perceived_exertion: number | null;
  provider_id: string;
  timezone: string | null;
  start_utc_offset_minutes: number | null;
  end_utc_offset_minutes: number | null;
  local_time_source: RecordLocalTimeContext["source"];
  subsource: string | null;
  source_providers: string[] | null;
  source_external_ids: Array<SourceExternalIdEntry> | null;
  absent_source_external_ids?: Array<SourceExternalIdEntry> | null;
  avg_hr: number | null;
  max_hr: number | null;
  avg_power: number | null;
  max_power: number | null;
  avg_speed: number | null;
  max_speed: number | null;
  avg_cadence: number | null;
  cadence_basis?: "cadence_samples" | "step_intervals" | "unknown" | null;
  cadence_observed_seconds?: number | null;
  cadence_coverage_percent?: number | null;
  avg_stride_length?: number | null;
  avg_stance_time?: number | null;
  avg_vertical_osc?: number | null;
  total_distance: number | null;
  elevation_gain_m: number | null;
  elevation_loss_m: number | null;
  sample_count: number | null;
  fit_recovery_error: boolean;
  provider_absent_at: string | null;
}

/** Domain model for a single activity with provider-aware source links. */
export class Activity {
  readonly #row: ActivityRow;
  readonly #lookupProvider: ProviderLookup;
  readonly #sourceAttribution: ActivitySourceAttribution;

  constructor(row: ActivityRow, lookupProvider: ProviderLookup) {
    this.#row = row;
    this.#lookupProvider = lookupProvider;
    this.#sourceAttribution = ActivitySourceAttribution.fromEntries(
      row.source_external_ids,
      row.absent_source_external_ids,
    );
  }

  get id(): string {
    return String(this.#row.id);
  }

  get resolvedFrom(): string | null {
    return this.#row.resolved_from ?? null;
  }

  get activityType(): string {
    return String(this.#row.canonical_type);
  }

  get rawType(): string | null {
    return this.#row.raw_type ?? null;
  }

  get modality(): string | null {
    return this.#row.modality;
  }

  get startedAt(): string {
    return String(this.#row.started_at);
  }

  get displayedDate(): string {
    return this.#row.displayed_date;
  }

  get endedAt(): string | null {
    return this.#row.ended_at ? String(this.#row.ended_at) : null;
  }

  get durationMin(): number | null {
    const endedAt = this.endedAt;
    return endedAt === null
      ? null
      : Math.round(
          ((new Date(endedAt).getTime() - new Date(this.startedAt).getTime()) / 60_000) * 10,
        ) / 10;
  }

  get name(): string | null {
    return this.#row.name ? String(this.#row.name) : null;
  }

  get notes(): string | null {
    return this.#row.notes ? String(this.#row.notes) : null;
  }

  get perceivedExertion(): number | null {
    return this.#row.perceived_exertion != null ? Number(this.#row.perceived_exertion) : null;
  }

  get providerId(): string {
    return String(this.#row.provider_id);
  }

  get localTimeContext(): RecordLocalTimeContext {
    return {
      timezone: this.#row.timezone,
      startUtcOffsetMinutes: this.#row.start_utc_offset_minutes,
      endUtcOffsetMinutes: this.#row.end_utc_offset_minutes,
      source: this.#row.local_time_source,
    };
  }

  get subsource(): string | null {
    return this.#row.subsource ? String(this.#row.subsource) : null;
  }

  get sourceProviders(): string[] {
    const providers = new Set([
      ...(this.#row.source_providers ?? []),
      ...this.#sourceAttribution.providerIds(),
    ]);
    return [...providers].sort();
  }

  get sourceLinks(): SourceLink[] {
    return this.#sourceAttribution.toSourceLinks(this.#lookupProvider);
  }

  get avgHr(): number | null {
    return this.#row.avg_hr != null ? Number(this.#row.avg_hr) : null;
  }

  get maxHr(): number | null {
    return this.#row.max_hr != null ? Number(this.#row.max_hr) : null;
  }

  get avgPower(): number | null {
    return this.#row.avg_power != null ? Number(this.#row.avg_power) : null;
  }

  get maxPower(): number | null {
    return this.#row.max_power != null ? Number(this.#row.max_power) : null;
  }

  get avgSpeed(): number | null {
    return this.#row.avg_speed != null ? Number(this.#row.avg_speed) : null;
  }

  get maxSpeed(): number | null {
    return this.#row.max_speed != null ? Number(this.#row.max_speed) : null;
  }

  get avgCadence(): number | null {
    return this.#row.avg_cadence != null ? Number(this.#row.avg_cadence) : null;
  }

  get totalDistance(): number | null {
    return this.#row.total_distance != null ? Number(this.#row.total_distance) : null;
  }

  get elevationGain(): number | null {
    return this.#row.elevation_gain_m != null ? Number(this.#row.elevation_gain_m) : null;
  }

  get elevationLoss(): number | null {
    return this.#row.elevation_loss_m != null ? Number(this.#row.elevation_loss_m) : null;
  }

  get sampleCount(): number | null {
    return this.#row.sample_count != null ? Number(this.#row.sample_count) : null;
  }

  get providerAbsentAt(): string | null {
    return this.#row.provider_absent_at ? String(this.#row.provider_absent_at) : null;
  }

  /** Running form is additive: only a canonical run with a recorded measurement carries it. */
  #runningForm(): ActivityRunningForm | null {
    if (this.activityType !== "running") return null;
    const form: ActivityRunningForm = {
      cadence: this.avgCadence,
      cadenceBasis: this.#row.cadence_basis ?? "unknown",
      cadenceObservedSeconds: this.#row.cadence_observed_seconds ?? null,
      cadenceCoveragePercent: this.#row.cadence_coverage_percent ?? null,
      strideLengthMeters: this.#row.avg_stride_length ?? null,
      stanceTimeMs: this.#row.avg_stance_time ?? null,
      verticalOscillationMm: this.#row.avg_vertical_osc ?? null,
    };
    const hasMeasurement =
      form.cadence != null ||
      form.strideLengthMeters != null ||
      form.stanceTimeMs != null ||
      form.verticalOscillationMm != null;
    return hasMeasurement ? form : null;
  }

  /** Serialize to the ActivityDetail shape consumed by API clients. */
  toDetail(climbingLogSessions: ClimbingLogActivitySession[] = []): ActivityDetail {
    const sourceLinks = this.sourceLinks;
    const origin = activityOriginFromColumns(this.#row);
    const runningForm = this.#runningForm();
    const avgPaceSecondsPerKm =
      this.activityType === "running" ? averageRunPaceSecondsPerKm(this.avgSpeed) : null;
    return {
      id: this.id,
      displayedDate: this.displayedDate,
      ...(this.resolvedFrom ? { resolvedFrom: this.resolvedFrom } : {}),
      activityType: this.activityType,
      primaryActivityType: this.#row.primary_canonical_type,
      rawType: this.rawType,
      modality: this.modality,
      startedAt: this.startedAt,
      endedAt: this.endedAt,
      durationMin: this.durationMin,
      name: this.name,
      notes: this.notes,
      perceivedExertion: this.perceivedExertion,
      providerId: this.providerId,
      localTimeContext: this.localTimeContext,
      subsource: this.subsource,
      sourceProviders: this.sourceProviders,
      sourceLinks,
      climbingLogSessions,
      sourceTree: buildActivitySourceTree(
        origin,
        sourceLinks,
        this.#row.origin_evidence,
        climbingLogSessions,
        {
          activityType: this.activityType,
          primaryActivityType: this.#row.primary_canonical_type,
        },
      ),
      sourceDecision: buildActivitySourceDecision(
        origin,
        sourceLinks,
        this.#lookupProvider,
        climbingLogSessions,
      ),
      avgHr: this.avgHr,
      avgHrState: activityMeasurementState("Average heart rate", this.avgHr),
      maxHr: this.maxHr,
      maxHrState: activityMeasurementState("Maximum heart rate", this.maxHr),
      avgPower: this.avgPower,
      avgPowerState: activityMeasurementState("Average power", this.avgPower),
      maxPower: this.maxPower,
      maxPowerState: activityMeasurementState("Maximum power", this.maxPower),
      avgSpeed: this.avgSpeed,
      avgSpeedState: activityMeasurementState("Average speed", this.avgSpeed),
      maxSpeed: this.maxSpeed,
      maxSpeedState: activityMeasurementState("Maximum speed", this.maxSpeed),
      avgCadence: this.avgCadence,
      avgCadenceState: activityMeasurementState("Average cadence", this.avgCadence),
      ...(avgPaceSecondsPerKm != null ? { avgPaceSecondsPerKm } : {}),
      ...(runningForm ? { runningForm } : {}),
      totalDistance: this.totalDistance,
      totalDistanceState: activityMeasurementState("Distance", this.totalDistance),
      elevationGain: this.elevationGain,
      elevationGainState: activityMeasurementState("Elevation gain", this.elevationGain),
      elevationLoss: this.elevationLoss,
      elevationLossState: activityMeasurementState("Elevation loss", this.elevationLoss),
      sampleCount: this.sampleCount,
      sampleCountState: activityMeasurementState("Sample count", this.sampleCount),
      providerAbsentAt: this.providerAbsentAt,
      fitRecoveryWarning: this.#row.fit_recovery_error ? FIT_RECOVERY_WARNING : null,
    };
  }
}
