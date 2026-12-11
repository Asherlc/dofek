import { formatPmcTrainingLoadWarning, type PmcTrainingLoadWarning } from "@dofek/training/pmc";
import { PmcEwmaCalculator } from "./pmc-ewma-calculator.ts";
import type {
  PmcActivityRow,
  PmcNormalizedPowerRow,
  PmcTrainingLoadCalculator,
} from "./pmc-training-load-calculator.ts";

interface PmcChartCalculatorOptions {
  chronicTrainingLoadDays: number;
  acuteTrainingLoadDays: number;
  trainingLoadCalculator: PmcTrainingLoadCalculator;
}

interface PmcChartInput {
  currentFtp: number | null;
  activityRows: PmcActivityRow[];
  normalizedPowerRows: PmcNormalizedPowerRow[];
  queryDays: number;
  displayDays: number;
}

interface PmcChartModel {
  ftp: number | null;
}

interface PmcChart {
  unavailableReason: string | null;
  data: ReturnType<PmcEwmaCalculator["compute"]>;
  model: PmcChartModel;
  trainingLoadWarning: PmcTrainingLoadWarning | null;
}

export class PmcChartCalculator {
  readonly #trainingLoadCalculator: PmcTrainingLoadCalculator;
  readonly #ewmaCalculator: PmcEwmaCalculator;

  constructor(options: PmcChartCalculatorOptions) {
    this.#trainingLoadCalculator = options.trainingLoadCalculator;
    this.#ewmaCalculator = new PmcEwmaCalculator({
      chronicTrainingLoadDays: options.chronicTrainingLoadDays,
      acuteTrainingLoadDays: options.acuteTrainingLoadDays,
    });
  }

  buildChart(input: PmcChartInput): PmcChart {
    const powerTssByActivity = new Map(
      input.normalizedPowerRows.flatMap((row) =>
        row.power_tss == null ? [] : [[row.activity_id, row.power_tss] as const],
      ),
    );
    const thresholdPower = input.currentFtp;
    const evidenceByActivity = new Map<string, PmcNormalizedPowerRow>();
    for (const row of input.normalizedPowerRows) evidenceByActivity.set(row.activity_id, row);
    const warning: PmcTrainingLoadWarning = {
      totalCount: 0,
      missingPowerCount: 0,
      missingFtpCount: 0,
      otherCount: 0,
    };
    for (const activity of input.activityRows) {
      if (powerTssByActivity.has(activity.id)) continue;
      warning.totalCount += 1;
      const evidence = evidenceByActivity.get(activity.id);
      if (!evidence || evidence.normalized_power === undefined) {
        warning.otherCount += 1;
      } else if (
        evidence.normalized_power == null ||
        !Number.isFinite(evidence.normalized_power) ||
        evidence.normalized_power < 0
      ) {
        warning.missingPowerCount += 1;
      } else if (evidence.ftp === undefined) {
        warning.otherCount += 1;
      } else if (evidence.ftp == null || !Number.isFinite(evidence.ftp) || evidence.ftp <= 0) {
        warning.missingFtpCount += 1;
      } else {
        warning.otherCount += 1;
      }
    }
    if (warning.totalCount > 0) {
      const formatted = formatPmcTrainingLoadWarning(warning);
      return {
        data: [],
        unavailableReason: `${formatted.heading}: ${formatted.reasons.map((reason) => reason.text).join(" ")}`,
        model: { ftp: thresholdPower },
        trainingLoadWarning: warning,
      };
    }
    const dailyLoad = this.#trainingLoadCalculator.calculateDailyLoad({
      activities: input.activityRows,
      powerTssByActivity,
    });
    const data =
      dailyLoad.size === 0
        ? []
        : this.#ewmaCalculator.compute({
            dailyLoad,
            queryDays: input.queryDays,
            displayDays: input.displayDays,
          });
    const model: PmcChartModel = { ftp: thresholdPower };

    return { data, model, unavailableReason: null, trainingLoadWarning: null };
  }
}
