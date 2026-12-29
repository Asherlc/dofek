import {
  type ActivityModality,
  isActivityDetailType,
  type LegacyActivityType,
  type ProviderActivityType,
  resolveProviderActivityType,
} from "./activity-types.ts";

export { isActivityDetailType };

export const OTHER_ACTIVITY_TYPE = "__other__";

export const STRENGTH_ACTIVITY_TYPES = ["strength"] as const;

export interface StrengthExerciseIdentity {
  exerciseName: string;
  equipment: string | null;
}

/** Compare the structured identity used by strength history series. */
export function isSameStrengthExercise(
  left: StrengthExerciseIdentity,
  right: StrengthExerciseIdentity,
): boolean {
  return left.exerciseName === right.exerciseName && left.equipment === right.equipment;
}

/** Collision-safe React/list key for a structured strength exercise identity. */
export function strengthExerciseIdentityKey(identity: StrengthExerciseIdentity): string {
  return JSON.stringify([identity.exerciseName, identity.equipment]);
}

/** Match the exercise aliases used by the logged-set comparison. */
export function loggedStrengthExerciseIdentity(identity: StrengthExerciseIdentity) {
  const name = identity.exerciseName.trim().replace(/\s+/g, " ");
  const equipment = identity.equipment?.trim().replace(/\s+/g, " ") || null;
  const normalizedEquipment = equipment?.toLowerCase() ?? null;
  const delimiter = " - ";
  const suffixStart = name.lastIndexOf(delimiter);
  const baseName =
    suffixStart >= 0 &&
    name.slice(suffixStart + delimiter.length).toLowerCase() === normalizedEquipment
      ? name.slice(0, suffixStart)
      : name;
  const exerciseName =
    normalizedEquipment === "dumbbell" && baseName.toLowerCase() === "bench fly"
      ? "Chest Fly"
      : baseName;
  return {
    key: strengthExerciseIdentityKey({
      exerciseName: exerciseName.toLowerCase(),
      equipment: normalizedEquipment,
    }),
    exerciseName,
    equipment: normalizedEquipment === "dumbbell" ? "Dumbbell" : equipment,
    plainName: exerciseName === name,
  };
}

function ambiguousStrengthExerciseNames(
  identities: readonly StrengthExerciseIdentity[],
): ReadonlySet<string> {
  const seen = new Set<string>();
  const ambiguous = new Set<string>();
  for (const identity of identities) {
    if (seen.has(identity.exerciseName)) ambiguous.add(identity.exerciseName);
    seen.add(identity.exerciseName);
  }
  return ambiguous;
}

function equipmentDisplayLabel(equipment: string | null): string {
  const normalizedEquipment = equipment?.trim().toLowerCase();
  if (!normalizedEquipment) return "Unspecified Equipment";
  return normalizedEquipment
    .split(/[_\s-]+/)
    .map((word) => `${word.charAt(0).toUpperCase()}${word.slice(1)}`)
    .join(" ");
}

function strengthExerciseDisplayLabel(
  identity: StrengthExerciseIdentity,
  namesRequiringEquipment: ReadonlySet<string>,
): string {
  if (!namesRequiringEquipment.has(identity.exerciseName)) return identity.exerciseName;
  return `${identity.exerciseName} (${equipmentDisplayLabel(identity.equipment)})`;
}

function losslessEquipmentDiscriminator(equipment: string | null): string {
  return equipment === null ? "recorded without equipment" : `recorded as “${equipment}”`;
}

function groupByLabel<T>(
  values: readonly T[],
  labelFor: (value: T) => string,
): ReadonlyMap<string, T[]> {
  const groups = new Map<string, T[]>();
  for (const value of values) {
    const label = labelFor(value);
    const group = groups.get(label);
    if (group) group.push(value);
    else groups.set(label, [value]);
  }
  return groups;
}

export interface StrengthExerciseDisplayLabel {
  baseLabel: string;
  discriminator: string | null;
  label: string;
}

function strengthExercisePresentation(
  baseLabel: string,
  discriminator: string | null,
): StrengthExerciseDisplayLabel {
  return {
    baseLabel,
    discriminator,
    label: discriminator ? `${baseLabel} — ${discriminator}` : baseLabel,
  };
}

/**
 * Allocate concise, deterministic labels for strength identities rendered together.
 * Readable labels stay unchanged unless they collide; collisions gain the lossless
 * recorded equipment value, with a stable ordinal only for a second-order collision.
 */
export function strengthExerciseDisplayLabels(
  identities: readonly StrengthExerciseIdentity[],
): readonly StrengthExerciseDisplayLabel[] {
  const ambiguousNames = ambiguousStrengthExerciseNames(identities);
  const entries = identities.map((identity) => ({
    identity,
    presentation: strengthExercisePresentation(
      strengthExerciseDisplayLabel(identity, ambiguousNames),
      null,
    ),
  }));
  const readableGroups = groupByLabel(entries, ({ presentation }) => presentation.label);
  for (const group of readableGroups.values()) {
    if (group.length < 2) continue;
    for (const entry of group) {
      entry.presentation = strengthExercisePresentation(
        entry.presentation.baseLabel,
        losslessEquipmentDiscriminator(entry.identity.equipment),
      );
    }
  }

  const usedLabels = new Set(entries.map(({ presentation }) => presentation.label));
  const discriminatedGroups = groupByLabel(entries, ({ presentation }) => presentation.label);
  const collisionGroups = [...discriminatedGroups.values()].filter((group) => group.length > 1);

  for (const group of collisionGroups) {
    const identityGroups = groupByLabel(group, ({ identity }) => identity.exerciseName);
    const sortedIdentityGroups = [...identityGroups]
      .map(([identityKey, identityEntries]) => ({ identityKey, identityEntries }))
      .sort((left, right) => left.identityKey.localeCompare(right.identityKey));
    let variant = 1;
    for (const { identityEntries } of sortedIdentityGroups) {
      for (const entry of identityEntries) {
        let discriminator = entry.presentation.discriminator
          ? `${entry.presentation.discriminator} · variant ${variant}`
          : `variant ${variant}`;
        let allocated = strengthExercisePresentation(entry.presentation.baseLabel, discriminator);
        while (usedLabels.has(allocated.label)) {
          variant += 1;
          discriminator = entry.presentation.discriminator
            ? `${entry.presentation.discriminator} · variant ${variant}`
            : `variant ${variant}`;
          allocated = strengthExercisePresentation(entry.presentation.baseLabel, discriminator);
        }
        entry.presentation = allocated;
        usedLabels.add(allocated.label);
        variant += 1;
      }
    }
  }

  return entries.map(({ presentation }) => presentation);
}

// ============================================================
// Cycling activity types
// ============================================================

/**
 * All canonical activity types considered "cycling" for consolidated views.
 * Individual activities show the specific subtype, but aggregated views
 * (weekly volume, PMC, cycling page) treat them as one sport.
 */
export const CYCLING_ACTIVITY_TYPES = ["cycling"] as const;

export type CyclingActivityType = (typeof CYCLING_ACTIVITY_TYPES)[number];

/** Check whether an activity type is a cycling variant. */
export function isCyclingActivity(activityType: string): activityType is CyclingActivityType {
  return activityType === "cycling";
}

/** Cadence unit for display based on activity type. */
export function cadenceUnit(activityType: string): "rpm" | "steps/min" {
  return isCyclingActivity(activityType) ? "rpm" : "steps/min";
}

/** Y-axis label for cadence charts. */
export function cadenceAxisLabel(activityType: string): string {
  return `Cadence (${cadenceUnit(activityType)})`;
}

// ============================================================
// Endurance activity types
// ============================================================

// ============================================================
// Activity type mapper factory
// ============================================================

/**
 * Creates a mapping function from provider-specific types to canonical types.
 * Unknown provider types default to "other".
 */
export function createActivityTypeMapper<K extends string | number>(
  providerMappings: Record<K, LegacyActivityType>,
): (providerType: K) => ProviderActivityType {
  return (providerType: K): ProviderActivityType => {
    return resolveProviderActivityType(providerType, providerMappings[providerType] ?? "other");
  };
}

// ============================================================
// Provider-specific mapping constants
// ============================================================

/** Strava sport_type → canonical activity type */
export const STRAVA_ACTIVITY_TYPE_MAP: Record<string, LegacyActivityType> = {
  Ride: "road_cycling",
  VirtualRide: "virtual_cycling",
  MountainBikeRide: "mountain_biking",
  GravelRide: "gravel_cycling",
  EBikeRide: "e_bike_cycling",
  EMountainBikeRide: "e_bike_cycling",
  Run: "running",
  VirtualRun: "running",
  TrailRun: "running",
  Walk: "walking",
  Hike: "hiking",
  Swim: "swimming",
  WeightTraining: "strength",
  Yoga: "yoga",
  Rowing: "rowing",
  Canoeing: "rowing",
  Kayaking: "rowing",
  Elliptical: "elliptical",
  NordicSki: "skiing",
  AlpineSki: "skiing",
  BackcountrySki: "skiing",
  Snowboard: "skiing",
  IceSkate: "skating",
  RollerSki: "skiing",
  Crossfit: "strength",
  RockClimbing: "climbing",
};

/** Wahoo workout_type_id (numeric) → canonical activity type */
export const WAHOO_WORKOUT_TYPE_MAP: Record<number, LegacyActivityType> = {
  0: "cycling",
  1: "running",
  2: "running", // treadmill
  3: "indoor_cycling",
  4: "mountain_biking",
  5: "gravel_cycling",
  6: "swimming",
  7: "yoga",
  8: "walking",
  9: "hiking",
  10: "rowing",
  11: "strength",
  12: "elliptical",
  13: "skiing",
};

/** Polar sport (lowercased) → canonical activity type */
export const POLAR_SPORT_MAP: Record<string, LegacyActivityType> = {
  running: "running",
  cycling: "cycling",
  swimming: "swimming",
  walking: "walking",
  hiking: "hiking",
  strength_training: "strength",
  yoga: "yoga",
  pilates: "pilates",
  cross_country_skiing: "cross_country_skiing",
  rowing: "rowing",
  elliptical: "elliptical",
  mountain_biking: "mountain_biking",
  trail_running: "trail_running",
  cross_training: "cross_training",
  group_exercise: "group_exercise",
  stretching: "stretching",
  dance: "dance",
  martial_arts: "martial_arts",
  tennis: "tennis",
  basketball: "basketball",
  soccer: "soccer",
  golf: "golf",
  ice_hockey: "ice_hockey",
  skiing: "skiing",
  snowboarding: "snowboarding",
  skating: "skating",
  rock_climbing: "rock_climbing",
  surfing: "surfing",
  kayaking: "kayaking",
  functional_training: "functional_fitness",
  bootcamp: "bootcamp",
  boxing: "boxing",
  core: "core",
  aqua_fitness: "aqua_fitness",
  circuit_training: "circuit_training",
  triathlon: "triathlon",
  indoor_cycling: "indoor_cycling",
  indoor_rowing: "rowing",
  indoor_running: "running",
  indoor_walking: "walking",
  treadmill_running: "running",
  stair_climbing: "stairmaster",
};

/** Garmin activityType → canonical activity type */
export const GARMIN_ACTIVITY_TYPE_MAP: Record<string, LegacyActivityType> = {
  // Running
  RUNNING: "running",
  TRAIL_RUNNING: "running",
  TREADMILL_RUNNING: "running",
  TRACK_RUNNING: "running",
  // Cycling
  CYCLING: "cycling",
  MOUNTAIN_BIKING: "mountain_biking",
  ROAD_BIKING: "road_cycling",
  INDOOR_CYCLING: "indoor_cycling",
  GRAVEL_CYCLING: "gravel_cycling",
  VIRTUAL_RIDE: "virtual_cycling",
  // Swimming
  SWIMMING: "swimming",
  LAP_SWIMMING: "swimming",
  OPEN_WATER_SWIMMING: "swimming",
  // Walking / Hiking
  WALKING: "walking",
  HIKING: "hiking",
  // Strength / Cardio
  STRENGTH_TRAINING: "strength",
  INDOOR_CARDIO: "cardio",
  // Other fitness
  YOGA: "yoga",
  PILATES: "pilates",
  ELLIPTICAL: "elliptical",
  ROWING: "rowing",
  ULTRA_RUNNING: "running",
  VIRTUAL_RUN: "running",
  BMX: "bmx",
  CYCLOCROSS: "cyclocross",
  RECUMBENT_CYCLING: "cycling",
  E_BIKE_MOUNTAIN: "e_bike_cycling",
  E_BIKE_FITNESS: "e_bike_cycling",
  CASUAL_WALKING: "walking",
  SPEED_WALKING: "walking",
  FITNESS_EQUIPMENT: "cardio",
  STAIR_CLIMBING: "cardio",
  BREATHWORK: "breathwork",
  INDOOR_ROWING: "rowing",
  KAYAKING: "kayaking",
  STAND_UP_PADDLEBOARDING: "paddleboarding",
  SURFING: "surfing",
  WHITEWATER_RAFTING: "rowing",
  RESORT_SKIING_SNOWBOARDING_WS: "skiing",
  CROSS_COUNTRY_SKIING_WS: "skiing",
  BACKCOUNTRY_SKIING_SNOWBOARDING_WS: "skiing",
  SKATE_SKIING_WS: "skiing",
  SNOWSHOEING_WS: "snowshoeing",
  ICE_SKATING: "skating",
  TENNIS: "tennis",
  TABLE_TENNIS: "tennis",
  BADMINTON: "badminton",
  PICKLEBALL: "pickleball",
  RACQUETBALL: "racquetball",
  SQUASH: "squash",
  PADEL: "padel",
  SOCCER: "soccer",
  BASKETBALL: "basketball",
  VOLLEYBALL: "volleyball",
  AMERICAN_FOOTBALL: "football",
  RUGBY: "rugby",
  CRICKET: "cricket",
  HOCKEY: "hockey",
  LACROSSE: "lacrosse",
  SOFTBALL: "softball",
  BASEBALL: "baseball",
  BOULDERING: "climbing",
  INDOOR_CLIMBING: "climbing",
  TRIATHLON: "triathlon",
  MULTI_SPORT: "multisport",
  TRANSITION: "transition",
  GOLF: "golf",
  HORSEBACK_RIDING: "equestrian",
  HUNTING: "hunting",
  FISHING: "fishing",
  SKATING: "skating",
  INLINE_SKATING: "skating",
  DISC_GOLF: "disc_golf",
  JUMPMASTER: "skydiving",
  SKY_DIVING: "skydiving",
  WINGSUIT_FLYING: "skydiving",
  PARAGLIDING: "paragliding",
  HANG_GLIDING: "paragliding",
  DIVING: "diving",
  SNORKELING: "snorkeling",
  NAVIGATE: "navigation",
  GEOCACHING: "geocaching",
  OTHER: "other",
};

/** Oura activity (lowercased) → canonical activity type */
export const OURA_ACTIVITY_TYPE_MAP: Record<string, LegacyActivityType> = {
  walking: "walking",
  running: "running",
  cycling: "cycling",
  swimming: "swimming",
  hiking: "hiking",
  yoga: "yoga",
  elliptical: "elliptical",
  rowing: "rowing",
  strength_training: "strength",
  weight_training: "strength",
  dancing: "dancing",
  pilates: "pilates",
  indoor_cycling: "indoor_cycling",
  stairmaster: "stairmaster",
  other: "other",
};

/** RideWithGPS activity_type → canonical activity type */
export const RIDE_WITH_GPS_ACTIVITY_TYPE_MAP: Record<string, LegacyActivityType> = {
  cycling: "cycling",
  "cycling:generic": "cycling",
  "cycling:road": "road_cycling",
  "cycling:mountain": "mountain_biking",
  "cycling:gravel": "gravel_cycling",
  "cycling:cyclocross": "cyclocross",
  "cycling:track": "track_cycling",
  mountain_biking: "mountain_biking",
  road_cycling: "road_cycling",
  gravel_cycling: "gravel_cycling",
  cyclocross: "cyclocross",
  track_cycling: "track_cycling",
  running: "running",
  trail_running: "running",
  walking: "walking",
  "walking:hiking": "hiking",
  hiking: "hiking",
  swimming: "swimming",
};

/** Apple Health HKWorkoutActivityType → normalized lowercase name */
export const APPLE_HEALTH_WORKOUT_TYPE_MAP: Record<string, LegacyActivityType> = {
  HKWorkoutActivityTypeAmericanFootball: "american_football",
  HKWorkoutActivityTypeArchery: "archery",
  HKWorkoutActivityTypeAustralianFootball: "australian_football",
  HKWorkoutActivityTypeBadminton: "badminton",
  HKWorkoutActivityTypeBaseball: "baseball",
  HKWorkoutActivityTypeBasketball: "basketball",
  HKWorkoutActivityTypeBowling: "bowling",
  HKWorkoutActivityTypeBoxing: "boxing",
  HKWorkoutActivityTypeClimbing: "climbing",
  HKWorkoutActivityTypeCricket: "cricket",
  HKWorkoutActivityTypeCrossCountrySkiing: "cross_country_skiing",
  HKWorkoutActivityTypeCrossTraining: "cross_training",
  HKWorkoutActivityTypeCurling: "curling",
  HKWorkoutActivityTypeCycling: "cycling",
  HKWorkoutActivityTypeDance: "dance",
  HKWorkoutActivityTypeDownhillSkiing: "downhill_skiing",
  HKWorkoutActivityTypeElliptical: "elliptical",
  HKWorkoutActivityTypeEquestrianSports: "equestrian",
  HKWorkoutActivityTypeFencing: "fencing",
  HKWorkoutActivityTypeFishing: "fishing",
  HKWorkoutActivityTypeFunctionalStrengthTraining: "functional_strength",
  HKWorkoutActivityTypeGolf: "golf",
  HKWorkoutActivityTypeGymnastics: "gymnastics",
  HKWorkoutActivityTypeHandball: "handball",
  HKWorkoutActivityTypeHiking: "hiking",
  HKWorkoutActivityTypeHockey: "hockey",
  HKWorkoutActivityTypeHunting: "hunting",
  HKWorkoutActivityTypeLacrosse: "lacrosse",
  HKWorkoutActivityTypeMartialArts: "martial_arts",
  HKWorkoutActivityTypeMindAndBody: "mind_and_body",
  HKWorkoutActivityTypeMixedCardio: "mixed_cardio",
  HKWorkoutActivityTypePaddleSports: "paddle_sports",
  HKWorkoutActivityTypePlay: "play",
  HKWorkoutActivityTypePreparationAndRecovery: "preparation_and_recovery",
  HKWorkoutActivityTypeRacquetball: "racquetball",
  HKWorkoutActivityTypeRowing: "rowing",
  HKWorkoutActivityTypeRugby: "rugby",
  HKWorkoutActivityTypeRunning: "running",
  HKWorkoutActivityTypeSailing: "sailing",
  HKWorkoutActivityTypeSkatingSports: "skating",
  HKWorkoutActivityTypeSnowSports: "snow_sports",
  HKWorkoutActivityTypeSoccer: "soccer",
  HKWorkoutActivityTypeSoftball: "softball",
  HKWorkoutActivityTypeSquash: "squash",
  HKWorkoutActivityTypeStairClimbing: "stair_climbing",
  HKWorkoutActivityTypeSurfingSports: "surfing",
  HKWorkoutActivityTypeSwimming: "swimming",
  HKWorkoutActivityTypeTableTennis: "table_tennis",
  HKWorkoutActivityTypeTennis: "tennis",
  HKWorkoutActivityTypeTrackAndField: "track_and_field",
  HKWorkoutActivityTypeTraditionalStrengthTraining: "strength_training",
  HKWorkoutActivityTypeVolleyball: "volleyball",
  HKWorkoutActivityTypeWalking: "walking",
  HKWorkoutActivityTypeWaterFitness: "water_fitness",
  HKWorkoutActivityTypeWaterPolo: "water_polo",
  HKWorkoutActivityTypeWaterSports: "water_sports",
  HKWorkoutActivityTypeWrestling: "wrestling",
  HKWorkoutActivityTypeYoga: "yoga",
  HKWorkoutActivityTypeBarre: "barre",
  HKWorkoutActivityTypeCoreTraining: "core_training",
  HKWorkoutActivityTypeFlexibility: "flexibility",
  HKWorkoutActivityTypeHighIntensityIntervalTraining: "hiit",
  HKWorkoutActivityTypeJumpRope: "jump_rope",
  HKWorkoutActivityTypeKickboxing: "kickboxing",
  HKWorkoutActivityTypePilates: "pilates",
  HKWorkoutActivityTypeSnowboarding: "snowboarding",
  HKWorkoutActivityTypeStairs: "stairs",
  HKWorkoutActivityTypeStepTraining: "step_training",
  HKWorkoutActivityTypeWheelchairWalkPace: "wheelchair_walk",
  HKWorkoutActivityTypeWheelchairRunPace: "wheelchair_run",
  HKWorkoutActivityTypeTaiChi: "tai_chi",
  HKWorkoutActivityTypeMixedMetabolicCardioTraining: "mixed_metabolic_cardio",
  HKWorkoutActivityTypeHandCycling: "hand_cycling",
  HKWorkoutActivityTypeDiscSports: "disc_sports",
  HKWorkoutActivityTypeFitnessGaming: "fitness_gaming",
  HKWorkoutActivityTypeCardioDance: "cardio_dance",
  HKWorkoutActivityTypeSocialDance: "social_dance",
  HKWorkoutActivityTypePickleball: "paddle_racquet",
  HKWorkoutActivityTypeCooldown: "cooldown",
  HKWorkoutActivityTypeSwimBikeRun: "triathlon",
  HKWorkoutActivityTypeTransition: "transition",
  HKWorkoutActivityTypeUnderwaterDiving: "underwater_diving",
  HKWorkoutActivityTypeOther: "other",
};

export interface WeeklyVolumeChartRow {
  week: string;
  canonical_type: string;
  count: number;
  hours: number;
}

export interface DailyLoadRow {
  date: string;
  dailyLoad: number;
}

const ACTIVITY_TYPE_LABELS: Record<string, string> = {
  cycling: "Cycling",
  road_cycling: "Road Cycling",
  mountain_biking: "Mountain Biking",
  gravel_cycling: "Gravel Cycling",
  indoor_cycling: "Indoor Cycling",
  virtual_cycling: "Virtual Cycling",
  e_bike_cycling: "E-Bike Cycling",
  cyclocross: "Cyclocross",
  track_cycling: "Track Cycling",
  bmx: "BMX",
  running: "Running",
  trail_running: "Trail Running",
  walking: "Walking",
  hiking: "Hiking",
  swimming: "Swimming",
  rowing: "Rowing",
  yoga: "Yoga",
  pilates: "Pilates",
  elliptical: "Elliptical",
  strength: "Strength",
  strength_training: "Strength Training",
  functional_strength: "Functional Strength",
  hangboard: "Hangboarding",
  stair_climbing: "Stair Climbing",
  cross_training: "Cross Training",
  hiit: "HIIT",
  cardio: "Cardio",
  other: "Other",
};

export type VerticalAscentActivityTypeGroup =
  | "road_cycling"
  | "mountain_biking"
  | "gravel_cycling"
  | "other_cycling";

const VERTICAL_ASCENT_ACTIVITY_TYPE_GROUP_LABELS: Record<VerticalAscentActivityTypeGroup, string> =
  {
    road_cycling: "Road Cycling",
    mountain_biking: "Mountain Biking",
    gravel_cycling: "Gravel Cycling",
    other_cycling: "Other Cycling",
  };

function toTitleCase(value: string): string {
  return value
    .split(/[_\-\s]+/)
    .filter(Boolean)
    .map((word) => {
      const lower = word.toLowerCase();
      if (lower === "hiit") return "HIIT";
      return `${lower.charAt(0).toUpperCase()}${lower.slice(1)}`;
    })
    .join(" ");
}

function normalizeActivityType(activityType: string): string {
  const normalized = activityType.trim().toLowerCase();
  if (normalized === OTHER_ACTIVITY_TYPE || normalized === "other") {
    return OTHER_ACTIVITY_TYPE;
  }
  return normalized;
}

export function formatActivityTypeLabel(activityType: string): string {
  const normalized = normalizeActivityType(activityType);
  if (normalized === OTHER_ACTIVITY_TYPE) {
    return "Other";
  }
  return ACTIVITY_TYPE_LABELS[normalized] ?? toTitleCase(normalized);
}

export function getVerticalAscentActivityTypeGroup(
  modality: ActivityModality | null,
): VerticalAscentActivityTypeGroup {
  if (modality === "road") return "road_cycling";
  if (modality === "mountain") return "mountain_biking";
  if (modality === "gravel") return "gravel_cycling";
  return "other_cycling";
}

export function formatVerticalAscentActivityTypeGroupLabel(
  activityTypeGroup: VerticalAscentActivityTypeGroup,
): string {
  return VERTICAL_ASCENT_ACTIVITY_TYPE_GROUP_LABELS[activityTypeGroup];
}

export function collapseWeeklyVolumeActivityTypes(
  rows: WeeklyVolumeChartRow[],
  maxLegendItems = 6,
): WeeklyVolumeChartRow[] {
  if (rows.length === 0) return rows;

  // Consolidate all cycling subtypes into generic "cycling" before grouping
  const normalizedRows = rows.map((row) => {
    const normalized = normalizeActivityType(row.canonical_type);
    return {
      ...row,
      canonical_type: isCyclingActivity(normalized) ? "cycling" : normalized,
    };
  });

  const totalsByType = new Map<string, number>();
  for (const row of normalizedRows) {
    totalsByType.set(row.canonical_type, (totalsByType.get(row.canonical_type) ?? 0) + row.hours);
  }

  const orderedTypes = [...totalsByType.entries()]
    .sort((a, b) => b[1] - a[1])
    .map(([type]) => type);

  const shouldCollapse = orderedTypes.length > maxLegendItems;
  const keepTypes = shouldCollapse
    ? new Set(orderedTypes.slice(0, Math.max(0, maxLegendItems - 1)))
    : new Set(orderedTypes);

  const aggregated = new Map<string, WeeklyVolumeChartRow>();
  for (const row of normalizedRows) {
    const groupedType = keepTypes.has(row.canonical_type)
      ? row.canonical_type
      : OTHER_ACTIVITY_TYPE;
    const key = `${row.week}::${groupedType}`;
    const existing = aggregated.get(key);
    if (existing) {
      existing.count += row.count;
      existing.hours += row.hours;
      continue;
    }
    aggregated.set(key, {
      week: row.week,
      canonical_type: groupedType,
      count: row.count,
      hours: row.hours,
    });
  }

  return [...aggregated.values()].sort((a, b) => {
    if (a.week !== b.week) return a.week.localeCompare(b.week);
    return a.canonical_type.localeCompare(b.canonical_type);
  });
}

/**
 * Pick the daily load row to display in "current strain" UI.
 * Always returns the latest (most recent) row so the dashboard reflects the
 * current day's rolling workload state.
 */
export function selectRecentDailyLoad<T extends DailyLoadRow>(rows: T[]): T | null {
  if (rows.length === 0) return null;
  return rows[rows.length - 1] ?? null;
}
