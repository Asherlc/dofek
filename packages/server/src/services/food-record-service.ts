import { createHash } from "node:crypto";
import type { Database, TransactionDatabase } from "dofek/db";
import {
  AccountErasureUserFencedError,
  withAccountErasureUserWriteFence,
} from "dofek/db/account-erasure";
import { NUTRIENT_FIELD_BY_ID } from "dofek/db/nutrient-columns";
import { foodCategoryEnum, mealEnum } from "dofek/db/schema/enums";
import { captureException } from "dofek/lib/error-reporting";
import { z } from "zod";
import type { AccessWindow } from "../billing/entitlement.ts";
import { invalidateNutritionCaches as defaultInvalidateNutritionCaches } from "../lib/nutrition-cache.ts";
import { dateStringSchema } from "../lib/typed-sql.ts";
import {
  type AppendFoodRecordChangeInput,
  type FoodRecordActor,
  FoodRecordConflictError,
  FoodRecordNotFoundError,
  FoodRecordRepository,
  type FoodRecordRepositoryCommands,
} from "../repositories/food-record-repository.ts";
import {
  consumedAtSchema,
  type EffectiveFoodRecord,
  type FoodRecordFieldDecision,
  FoodRecordPreconditionError,
} from "../repositories/food-record-types.ts";

const nutrientIds = new Set(Object.keys(NUTRIENT_FIELD_BY_ID));
const nutrientIdSchema = z.string().refine((value) => nutrientIds.has(value), {
  message: "Unknown canonical nutrient ID",
});
const nutrientAmountSchema = z.number().finite().nonnegative();
const nullableNutrientAmountSchema = nutrientAmountSchema.nullable();
const nonemptyTextSchema = z.string().trim().min(1);
const nullableTextSchema = nonemptyTextSchema.nullable();
const mealSchema = z.enum(mealEnum.enumValues);
const categorySchema = z.enum(foodCategoryEnum.enumValues);
const editableFieldSchema = z.enum([
  "date",
  "meal",
  "foodName",
  "foodDescription",
  "category",
  "numberOfUnits",
  "servingUnit",
  "servingWeightGrams",
  "consumedAt",
]);

const createFoodRecordSchema = z
  .object({
    requestId: z.uuid(),
    date: dateStringSchema,
    meal: mealSchema.nullable().optional(),
    foodName: nonemptyTextSchema,
    foodDescription: nullableTextSchema.optional(),
    zeroCalorieEvidence: nonemptyTextSchema.optional(),
    category: categorySchema.nullable().optional(),
    numberOfUnits: z.number().finite().nonnegative().nullable().optional(),
    servingUnit: nullableTextSchema.optional(),
    servingWeightGrams: z.number().finite().nonnegative().nullable().optional(),
    consumedAt: consumedAtSchema.optional(),
    nutrients: z.record(nutrientIdSchema, nutrientAmountSchema),
  })
  .strict();

const scalarSetSchema = z
  .object({
    date: dateStringSchema.optional(),
    meal: mealSchema.nullable().optional(),
    foodName: nullableTextSchema.optional(),
    foodDescription: nullableTextSchema.optional(),
    category: categorySchema.nullable().optional(),
    numberOfUnits: z.number().finite().nonnegative().nullable().optional(),
    servingUnit: nullableTextSchema.optional(),
    servingWeightGrams: z.number().finite().nonnegative().nullable().optional(),
    consumedAt: consumedAtSchema.optional(),
  })
  .strict();

const updateFoodRecordSchema = z
  .object({
    recordId: z.uuid(),
    expectedVersion: z.uuid().nullable(),
    requestId: z.uuid(),
    set: scalarSetSchema,
    zeroCalorieEvidence: nonemptyTextSchema.optional(),
    clear: z.array(editableFieldSchema),
    nutrientSet: z.record(nutrientIdSchema, nullableNutrientAmountSchema),
    nutrientClear: z.array(nutrientIdSchema),
  })
  .strict()
  .superRefine((input, context) => {
    const setFields = new Set(Object.keys(input.set));
    for (const field of input.clear) {
      if (setFields.has(field)) {
        context.addIssue({
          code: "custom",
          path: ["clear"],
          message: `${field} cannot be both set and cleared`,
        });
      }
    }
    const setNutrients = new Set(Object.keys(input.nutrientSet));
    for (const nutrient of input.nutrientClear) {
      if (setNutrients.has(nutrient)) {
        context.addIssue({
          code: "custom",
          path: ["nutrientClear"],
          message: `${nutrient} cannot be both set and cleared`,
        });
      }
    }
    if (
      setFields.size === 0 &&
      input.clear.length === 0 &&
      setNutrients.size === 0 &&
      input.nutrientClear.length === 0 &&
      !input.zeroCalorieEvidence
    ) {
      context.addIssue({ code: "custom", message: "Update must contain at least one decision" });
    }
  })
  .transform((input) => ({
    ...input,
    clear: [...new Set(input.clear)].sort(),
    nutrientClear: [...new Set(input.nutrientClear)].sort(),
  }));

const targetCommandSchema = z
  .object({
    recordId: z.uuid(),
    expectedVersion: z.uuid().nullable(),
    requestId: z.uuid(),
  })
  .strict();

export type CreateFoodRecordInput = z.input<typeof createFoodRecordSchema>;
export type UpdateFoodRecordInput = z.input<typeof updateFoodRecordSchema>;
export type TargetFoodRecordInput = z.input<typeof targetCommandSchema>;

export type FoodRecordErrorCode =
  | "NOT_FOUND"
  | "PRECONDITION_FAILED"
  | "CONFLICT"
  | "INVALID_ARGUMENT"
  | "ACCOUNT_ERASURE_ACTIVE"
  | "INTERNAL_ERROR";

export class FoodRecordError extends Error {
  readonly code: FoodRecordErrorCode;
  readonly details: Record<string, unknown>;

  constructor(
    code: FoodRecordErrorCode,
    message: string,
    details: Record<string, unknown> = {},
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = "FoodRecordError";
    this.code = code;
    this.details = details;
  }
}

export interface FoodRecordMutationResult {
  operation: {
    changeId: string;
    resultingVersion: string;
    replayed: boolean;
  };
  record: EffectiveFoodRecord;
  affectedDates: string[];
}

type WriteFence = <T>(
  database: Pick<Database, "transaction">,
  userId: string,
  operation: (transaction: TransactionDatabase) => Promise<T>,
) => Promise<T>;

interface FoodRecordServiceDependencies {
  database: Pick<Database, "transaction">;
  userId: string;
  actor: FoodRecordActor;
  accessWindow?: AccessWindow;
  invalidateNutritionCaches?: (userId: string) => Promise<void>;
  repositoryFactory?: (
    database: Pick<Database, "execute" | "transaction">,
    userId: string,
  ) => FoodRecordRepositoryCommands;
  withUserWriteFence?: WriteFence;
}

const fieldNames: Record<string, string> = {
  date: "date",
  meal: "meal",
  foodName: "food_name",
  foodDescription: "food_description",
  category: "category",
  numberOfUnits: "number_of_units",
  servingUnit: "serving_unit",
  servingWeightGrams: "serving_weight_grams",
  consumedAt: "consumed_at",
};

const internalFoodRecordErrorMessage = "The food record request could not be completed.";
const diagnosticCodePattern = /^[0-9A-Z]{5}$/;

export type FoodRecordOperation = "create" | "update" | "delete" | "restore" | "mcp_tool";

function canonicalValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalValue);
  if (value === null || typeof value !== "object") return value;
  return Object.fromEntries(
    Object.entries(value)
      .filter(([, entry]) => entry !== undefined)
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([key, entry]) => [key, canonicalValue(entry)]),
  );
}

function requestHash(value: unknown): string {
  return createHash("sha256")
    .update(JSON.stringify(canonicalValue(value)))
    .digest("hex");
}

function sortedDates(...dates: string[]): string[] {
  return [...new Set(dates)].sort();
}

function requireRecord(
  record: EffectiveFoodRecord | null,
  recordId: string,
  version: string | null,
): EffectiveFoodRecord {
  if (record) return record;
  throw new Error(`Food record snapshot ${recordId}@${version ?? "source"} was not found`);
}

function withZeroCalorieEvidence(description: string | null | undefined, evidence: string): string {
  return [description, `Zero-calorie evidence: ${evidence}`].filter(Boolean).join("\n");
}

function validateNutrition(
  nutrients: Record<string, number | null>,
  requireComplete: boolean,
  zeroCalorieEvidence: string | undefined,
): void {
  const required = ["calories", "protein", "carbohydrate", "fat"];
  const missing = required.filter((id) => nutrients[id] === undefined || nutrients[id] === null);
  if (requireComplete && missing.length > 0) {
    throw new FoodRecordError(
      "INVALID_ARGUMENT",
      `Nutrition is missing ${missing.join(", ")}. Obtain all four values for the consumed portion from a label, manufacturer, or reliable food database; do not substitute zero for unknown nutrition.`,
      { reason: "MISSING_REQUIRED_NUTRITION", missingNutrients: missing },
    );
  }
  for (const id of required) {
    const amount = nutrients[id];
    if (amount !== undefined && amount !== null && (!Number.isFinite(amount) || amount < 0)) {
      throw new FoodRecordError(
        "INVALID_ARGUMENT",
        `The effective ${id} value is invalid. Correct it using sourced nutrition for the consumed portion.`,
        { reason: "INVALID_NUTRIENT_AMOUNT", nutrient: id },
      );
    }
  }
  const calories = nutrients.calories;
  if (calories === undefined || calories === null) return;
  // Deliberately below USDA Handbook 74 table 13's lowest protein/fat factors.
  // Allow 1 g rounding per macro and 10 kcal per portion (21 CFR 101.9(c)).
  // Carbohydrate is excluded: fiber and sugar alcohol energy factors vary.
  const minimumCalories = Math.max(
    0,
    1.8 * Math.max(0, (nutrients.protein ?? 0) - 1) +
      8 * Math.max(0, (nutrients.fat ?? 0) - 1) -
      10,
  );
  if (calories < minimumCalories) {
    throw new FoodRecordError(
      "INVALID_ARGUMENT",
      "Calories are too low for the known protein and fat. Check calories, macros, and the consumed portion against the source; preserve label calories rather than replacing them with a 4/4/9 estimate.",
      { reason: "CALORIES_BELOW_MACRO_MINIMUM", minimumCalories },
    );
  }
  if (calories === 0 && !zeroCalorieEvidence) {
    throw new FoodRecordError(
      "INVALID_ARGUMENT",
      "Zero calories require explicit evidence. Supply zero-calorie evidence identifying the label, manufacturer, reliable database, or user confirmation of a genuinely zero-calorie item; obtain missing nutrition instead of saving zeros.",
      { reason: "ZERO_CALORIE_EVIDENCE_REQUIRED" },
    );
  }
}

function parseCommand<T>(schema: z.ZodType<T>, input: unknown): T {
  const parsed = schema.safeParse(input);
  if (parsed.success) return parsed.data;
  throw new FoodRecordError("INVALID_ARGUMENT", "The food record command is invalid.", {
    issues: parsed.error.issues.map((issue) => ({
      path: issue.path.join("."),
      message: issue.message,
    })),
  });
}

function isDiagnosticError(value: unknown): value is { code?: unknown; cause?: unknown } {
  return typeof value === "object" && value !== null;
}

function diagnosticCode(error: unknown): string | null {
  const seen = new Set<object>();
  let current = error;
  while (isDiagnosticError(current) && !seen.has(current)) {
    seen.add(current);
    if (typeof current.code === "string" && diagnosticCodePattern.test(current.code)) {
      return current.code;
    }
    current = current.cause;
  }
  return null;
}

export function reportUnexpectedFoodRecordError(
  error: unknown,
  operation: FoodRecordOperation,
): void {
  const code = diagnosticCode(error);
  const diagnostic = new Error(`Food record ${operation} failed${code ? ` [${code}]` : ""}`);
  diagnostic.name = "FoodRecordUnexpectedError";
  captureException(diagnostic, {
    tags: {
      source: "food-record",
      operation,
      ...(code ? { error_code: code } : {}),
    },
  });
}

function mapDomainError(error: unknown, operation: FoodRecordOperation): never {
  if (error instanceof FoodRecordError) throw error;
  if (error instanceof FoodRecordNotFoundError) {
    throw new FoodRecordError(
      "NOT_FOUND",
      error.message,
      { recordId: error.recordId },
      { cause: error },
    );
  }
  if (error instanceof FoodRecordPreconditionError) {
    throw new FoodRecordError(
      "PRECONDITION_FAILED",
      error.message,
      { sourceEntryId: error.sourceEntryId },
      { cause: error },
    );
  }
  if (error instanceof FoodRecordConflictError) {
    throw new FoodRecordError(
      "CONFLICT",
      error.message,
      { recordId: error.recordId, currentVersion: error.currentVersion },
      { cause: error },
    );
  }
  if (error instanceof AccountErasureUserFencedError) {
    throw new FoodRecordError(
      "ACCOUNT_ERASURE_ACTIVE",
      "Account deletion is active. Wait for deletion to complete before changing food records.",
      {},
      { cause: error },
    );
  }
  reportUnexpectedFoodRecordError(error, operation);
  throw new FoodRecordError("INTERNAL_ERROR", internalFoodRecordErrorMessage);
}

export class FoodRecordService {
  readonly #database: Pick<Database, "transaction">;
  readonly #userId: string;
  readonly #actor: FoodRecordActor;
  readonly #accessWindow?: AccessWindow;
  readonly #invalidateNutritionCaches: (userId: string) => Promise<void>;
  readonly #repositoryFactory: NonNullable<FoodRecordServiceDependencies["repositoryFactory"]>;
  readonly #withUserWriteFence: WriteFence;

  constructor(dependencies: FoodRecordServiceDependencies) {
    this.#database = dependencies.database;
    this.#userId = dependencies.userId;
    this.#actor = dependencies.actor;
    this.#accessWindow = dependencies.accessWindow;
    this.#invalidateNutritionCaches =
      dependencies.invalidateNutritionCaches ?? defaultInvalidateNutritionCaches;
    this.#repositoryFactory =
      dependencies.repositoryFactory ??
      ((database, userId) => new FoodRecordRepository(database, userId));
    this.#withUserWriteFence = dependencies.withUserWriteFence ?? withAccountErasureUserWriteFence;
  }

  async create(input: CreateFoodRecordInput): Promise<FoodRecordMutationResult> {
    const command = parseCommand(createFoodRecordSchema, input);
    const { requestId: _requestId, ...hashedCommand } = command;
    const hash = requestHash({ kind: "create", actor: this.#actor, payload: hashedCommand });
    try {
      const outcome = await this.#withUserWriteFence(
        this.#database,
        this.#userId,
        async (transaction) => {
          const repository = this.#repositoryFactory(transaction, this.#userId);
          const head = await repository.createSourceAndIdentity({
            ...command,
            ...(command.zeroCalorieEvidence
              ? {
                  foodDescription: withZeroCalorieEvidence(
                    command.foodDescription,
                    command.zeroCalorieEvidence,
                  ),
                }
              : {}),
            externalId: `mcp:${command.requestId}`,
            requestHash: hash,
            actor: this.#actor,
          });
          const record = requireRecord(
            await repository.get(head.identityId, head.replayed ? this.#accessWindow : undefined),
            head.identityId,
            head.version,
          );
          if (!head.replayed) {
            validateNutrition(command.nutrients, true, command.zeroCalorieEvidence);
            validateNutrition(record.nutrients, true, command.zeroCalorieEvidence);
          }
          return {
            result: {
              operation: {
                changeId: head.changeId,
                resultingVersion: head.version,
                replayed: head.replayed,
              },
              record,
              affectedDates: head.replayed ? [] : [record.date],
            },
            replayed: head.replayed,
          };
        },
      );
      if (!outcome.replayed) await this.#invalidateNutritionCaches(this.#userId);
      return outcome.result;
    } catch (error: unknown) {
      return mapDomainError(error, "create");
    }
  }

  async update(input: UpdateFoodRecordInput): Promise<FoodRecordMutationResult> {
    const command = parseCommand(updateFoodRecordSchema, input);
    const fields: Record<string, FoodRecordFieldDecision> = {};
    for (const [name, value] of Object.entries(command.set)) {
      const field = fieldNames[name];
      if (field) fields[field] = { operation: "set", value };
    }
    for (const name of command.clear) {
      const field = fieldNames[name];
      if (field) fields[field] = { operation: "clear" };
    }
    const nutrients: AppendFoodRecordChangeInput["nutrients"] = {};
    for (const [nutrientId, amount] of Object.entries(command.nutrientSet)) {
      nutrients[nutrientId] = { operation: "set", amount };
    }
    for (const nutrientId of command.nutrientClear) {
      nutrients[nutrientId] = { operation: "clear", amount: null };
    }
    return this.#append(command, "update", fields, nutrients, null);
  }

  async delete(input: TargetFoodRecordInput): Promise<FoodRecordMutationResult> {
    return this.#append(parseCommand(targetCommandSchema, input), "delete", {}, {}, true);
  }

  async restore(input: TargetFoodRecordInput): Promise<FoodRecordMutationResult> {
    return this.#append(parseCommand(targetCommandSchema, input), "restore", {}, {}, false);
  }

  async #append(
    command: z.output<typeof targetCommandSchema> | z.output<typeof updateFoodRecordSchema>,
    kind: "update" | "delete" | "restore",
    fields: Record<string, FoodRecordFieldDecision>,
    nutrients: AppendFoodRecordChangeInput["nutrients"],
    deleted: boolean | null,
  ): Promise<FoodRecordMutationResult> {
    const { requestId: _requestId, ...hashedCommand } = command;
    const hash = requestHash({ kind, actor: this.#actor, payload: hashedCommand });
    try {
      const outcome = await this.#withUserWriteFence(
        this.#database,
        this.#userId,
        async (transaction) => {
          const repository = this.#repositoryFactory(transaction, this.#userId);
          if (
            this.#accessWindow?.kind === "limited" &&
            !(await repository.get(command.recordId, this.#accessWindow))
          ) {
            throw new FoodRecordNotFoundError(command.recordId);
          }
          const evidence =
            "zeroCalorieEvidence" in command ? command.zeroCalorieEvidence : undefined;
          if (kind === "update" && evidence) {
            const descriptionDecision = fields.food_description;
            let description: unknown;
            if (descriptionDecision?.operation === "set") {
              description = descriptionDecision.value;
            } else {
              const existing =
                descriptionDecision?.operation === "clear"
                  ? await repository.getAtVersion(command.recordId, null)
                  : await repository.get(command.recordId);
              if (!existing) throw new FoodRecordNotFoundError(command.recordId);
              description = existing.foodDescription;
            }
            fields.food_description = {
              operation: "set",
              value: withZeroCalorieEvidence(
                typeof description === "string" ? description : null,
                evidence,
              ),
            };
          }
          const head = await repository.appendChange({
            identityId: command.recordId,
            expectedVersion: command.expectedVersion,
            requestId: command.requestId,
            requestHash: hash,
            kind,
            actor: this.#actor,
            fields,
            nutrients,
            deleted,
          });
          const record = requireRecord(
            await repository.get(head.identityId),
            head.identityId,
            head.version,
          );
          const access = this.#accessWindow;
          if (
            access?.kind === "limited" &&
            (record.date < access.startDate || record.date >= access.endDateExclusive)
          ) {
            throw new FoodRecordError(
              "PRECONDITION_FAILED",
              "The entry must stay within your available history.",
            );
          }
          if (!head.replayed && kind === "update") {
            validateNutrition(record.nutrients, false, evidence);
          }
          const affectedDates = head.replayed
            ? []
            : kind === "update"
              ? sortedDates(
                  requireRecord(
                    await repository.getAtVersion(head.identityId, head.predecessorVersion),
                    head.identityId,
                    head.predecessorVersion,
                  ).date,
                  record.date,
                )
              : [record.date];
          return {
            result: {
              operation: {
                changeId: head.changeId,
                resultingVersion: head.version,
                replayed: head.replayed,
              },
              record,
              affectedDates,
            },
            replayed: head.replayed,
          };
        },
      );
      if (!outcome.replayed) await this.#invalidateNutritionCaches(this.#userId);
      return outcome.result;
    } catch (error: unknown) {
      return mapDomainError(error, kind);
    }
  }
}
