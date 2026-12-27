import type { HealthRecord } from "./records.ts";
import { metersPerUnit, normalizeRunningQuantity } from "./running-quantities.ts";

// Nutrition records -> foodEntry + foodEntryNutrient rows.
export const NUTRITION_TYPES: Record<string, string> = {
  HKQuantityTypeIdentifierDietaryEnergyConsumed: "calories",
  HKQuantityTypeIdentifierDietaryProtein: "proteinG",
  HKQuantityTypeIdentifierDietaryCarbohydrates: "carbsG",
  HKQuantityTypeIdentifierDietaryFatTotal: "fatG",
  HKQuantityTypeIdentifierDietaryFiber: "fiberG",
  HKQuantityTypeIdentifierDietaryWater: "waterMl",
  HKQuantityTypeIdentifierDietarySodium: "sodiumMg",
  HKQuantityTypeIdentifierDietarySugar: "sugarG",
  HKQuantityTypeIdentifierDietaryCholesterol: "cholesterolMg",
  HKQuantityTypeIdentifierDietaryFatSaturated: "saturatedFatG",
  HKQuantityTypeIdentifierDietaryPotassium: "potassiumMg",
  HKQuantityTypeIdentifierDietaryVitaminA: "vitaminAMcg",
  HKQuantityTypeIdentifierDietaryVitaminC: "vitaminCMg",
  HKQuantityTypeIdentifierDietaryVitaminD: "vitaminDMcg",
  HKQuantityTypeIdentifierDietaryCalcium: "calciumMg",
  HKQuantityTypeIdentifierDietaryIron: "ironMg",
  HKQuantityTypeIdentifierDietaryMagnesium: "magnesiumMg",
  HKQuantityTypeIdentifierDietaryZinc: "zincMg",
};

const kilograms = { kg: 1, g: 0.001, lb: 0.45359237, oz: 0.028349523125, st: 6.35029318 };
const grams = { kg: 1000, g: 1, mg: 0.001, mcg: 1e-6, µg: 1e-6, μg: 1e-6, ug: 1e-6 };
const milliliters = { mL: 1, ml: 1, L: 1000, l: 1000 };
const kilocalories = { kcal: 1, cal: 0.001, kJ: 1 / 4.184, J: 1 / 4184 };

/** Use the same conversion in preflight and insertion. Leave the raw XML record intact. */
export function normalizeXmlQuantity(record: HealthRecord): number {
  const { type, unit, value } = record;
  const running = normalizeRunningQuantity(type, value, unit);
  if (running !== undefined) return running;
  // Untagged legacy records already use the writer's input units (meters for distance).
  if (unit == null) return value;

  function scale(factors: Readonly<Record<string, number>>): number {
    const factor = unit != null && Object.hasOwn(factors, unit) ? factors[unit] : undefined;
    if (factor === undefined) throw new Error(`Unsupported unit "${unit}" for ${type}`);
    return factor;
  }
  switch (type) {
    case "HKQuantityTypeIdentifierBodyMass":
      return value * scale(kilograms);
    case "HKQuantityTypeIdentifierHeight":
    case "HKQuantityTypeIdentifierWaistCircumference":
      return value * (scale(metersPerUnit) * 100);
    case "HKQuantityTypeIdentifierDistanceWalkingRunning":
    case "HKQuantityTypeIdentifierDistanceWheelchair":
      return value * scale(metersPerUnit);
    case "HKQuantityTypeIdentifierBodyTemperature":
    case "HKQuantityTypeIdentifierAppleSleepingWristTemperature":
      if (["F", "degF", "°F"].includes(unit)) return ((value - 32) * 5) / 9;
      if (["C", "degC", "°C"].includes(unit)) return value;
      throw new Error(`Unsupported unit "${unit}" for ${type}`);
  }

  const field = NUTRITION_TYPES[type];
  if (!field) return value;
  if (field === "waterMl") return value * scale(milliliters);
  if (field === "calories") return value * scale(kilocalories);
  const perGram = field.endsWith("Mcg") ? 1e6 : field.endsWith("Mg") ? 1000 : 1;
  return value * (scale(grams) * perGram);
}
