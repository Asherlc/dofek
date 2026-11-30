import { readFileSync } from "node:fs";
import { encodeActivityRefreshScope } from "./activity-refresh-scope.ts";

export function readModelSql(modelFileName: string): string {
  try {
    return readFileSync(
      new URL(`../../analytics/models/read_models/${modelFileName}`, import.meta.url),
      "utf8",
    );
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new Error(`Failed to read read model SQL file ${modelFileName}: ${reason}`);
  }
}

export function compactWhitespace(value: string): string {
  return value.replace(/\s+/g, " ");
}

export function renderDbtModelSql(
  modelSql: string,
  options: {
    isIncremental: boolean;
    activityRefreshScoped?: boolean;
    activityRefreshIds?: readonly string[];
    activityStepCadenceRepairScoped?: boolean;
  },
): string {
  const withLocationSample = modelSql.replace(
    "{{ activity_location_sample_query(ghost_eligible=false) }}",
    () => {
      const macro = readFileSync(
        new URL("../../analytics/macros/activity_location_sample_query.sql", import.meta.url),
        "utf8",
      );
      const body = macro.match(
        /\{% macro activity_location_sample_query\(ghost_eligible=false\) %\}([\s\S]*?)\{% endmacro %\}/,
      )?.[1];
      if (!body) throw new Error("Could not find activity location sample macro body");
      // Keep whitespace around the SQL when normalizing Jinja trim markers.
      return body.replaceAll("{%-", "{%").replaceAll("-%}", "%}");
    },
  );
  // Focused fixtures supply their already-resolved scope. Actual dbt integration tests
  // exercise the user-fenced HealthKit expansion against the complete source schema.
  const withScope = withLocationSample
    .replace("{{ activity_refresh_scope_ctes() }}", () => {
      if (!options.activityRefreshScoped) return "";
      if (!options.activityRefreshIds)
        throw new Error("Scoped model rendering requires activity IDs");
      const macro = readFileSync(
        new URL("../../analytics/macros/activity_refresh_scope.sql", import.meta.url),
        "utf8",
      );
      const body = macro.match(
        /\{% macro activity_refresh_requested_id_ctes\(\) %\}([\s\S]*?)\{% endmacro %\}/,
      )?.[1];
      if (!body) throw new Error("Could not find packed activity scope macro body");
      return `${body.replace(
        '{{ var("activity_refresh_activity_ids_base64") }}',
        encodeActivityRefreshScope(options.activityRefreshIds),
      )}dofek_refresh_requested_ids AS dofek_refresh_ids,`;
    })
    .replaceAll("{{ activity_refresh_ids() }}", "dofek_refresh_ids");
  const withOrigin = withScope.replace(/\{\{\s*activity_origin\(\)\s*\}\}/g, () => {
    const macro = readFileSync(
      new URL("../../analytics/macros/activity_origin.sql", import.meta.url),
      "utf8",
    );
    const body = macro.match(/\{% macro activity_origin\(\) %\}([\s\S]*?)\{% endmacro %\}/)?.[1];
    if (!body) throw new Error("Could not find activity origin macro body");
    return body;
  });
  const expandedSql = withOrigin.replace(
    /\{\{\s*apple_health_workout_revisions\(activity_refresh_scoped\)\s*\}\}/g,
    () => {
      const macroSql = readFileSync(
        new URL("../../analytics/macros/apple_health_workout_revisions.sql", import.meta.url),
        "utf8",
      );
      const body = macroSql.match(
        /\{% macro apple_health_workout_revisions\(activity_refresh_scoped\) %\}([\s\S]*?)\{% endmacro %\}/,
      )?.[1];
      if (!body) throw new Error("Could not find Apple Health workout revision macro body");
      return body;
    },
  );
  const withoutWrappers = expandedSql
    .replace(/(\{\{\s*ref\([^)]*\))\.render\(\)(\s*\}\})/g, "$1$2")
    .replace(/\{%\s*set[\s\S]*?%\}\s*/g, "")
    .replace(/\{\{\s*config\([\s\S]*?\)\s*\}\}\s*/g, "")
    .trimStart();
  return renderDbtBooleanBranches(withoutWrappers, options);
}

interface DbtBooleanFrame {
  condition: string;
  enabledSql: string;
  disabledSql: string;
  inDisabledBranch: boolean;
}

function renderDbtBooleanBranches(
  modelSql: string,
  options: {
    isIncremental: boolean;
    activityRefreshScoped?: boolean;
    activityStepCadenceRepairScoped?: boolean;
  },
): string {
  const frames: DbtBooleanFrame[] = [];
  let renderedSql = "";
  let previousIndex = 0;

  const append = (value: string): void => {
    const frame = frames.at(-1);
    if (!frame) {
      renderedSql += value;
    } else if (frame.inDisabledBranch) {
      frame.disabledSql += value;
    } else {
      frame.enabledSql += value;
    }
  };

  for (const match of modelSql.matchAll(/\{%\s*(if\s+(.+?)|else|endif)\s*%\}/g)) {
    append(modelSql.slice(previousIndex, match.index));
    previousIndex = (match.index ?? 0) + match[0].length;

    const directive = match[1] ?? "";
    if (/^if\s+/.test(directive)) {
      frames.push({
        condition: (match[2] ?? "").trim(),
        enabledSql: "",
        disabledSql: "",
        inDisabledBranch: false,
      });
      continue;
    }

    const frame = frames.at(-1);
    if (!frame) throw new Error(`Unexpected dbt ${directive} directive`);
    if (directive === "else") {
      if (frame.inDisabledBranch) throw new Error("Unexpected duplicate dbt else directive");
      frame.inDisabledBranch = true;
      continue;
    }

    frames.pop();
    const booleanConditions = new Map<string, boolean | undefined>([
      ["is_incremental()", options.isIncremental],
      ["activity_step_cadence_repair_scoped", options.activityStepCadenceRepairScoped ?? false],
      ["activity_refresh_scoped", options.activityRefreshScoped],
      ["replay_canonical_changes", false],
      ["ghost_eligible", false],
      [
        "not activity_refresh_scoped",
        options.activityRefreshScoped == null ? undefined : !options.activityRefreshScoped,
      ],
    ]);
    const enabled = booleanConditions.get(frame.condition);
    append(
      enabled == null
        ? `{% if ${frame.condition} %}${frame.enabledSql}${frame.disabledSql ? `{% else %}${frame.disabledSql}` : ""}{% endif %}`
        : enabled
          ? frame.enabledSql
          : frame.disabledSql,
    );
  }

  append(modelSql.slice(previousIndex));
  if (frames.length > 0) throw new Error("Unclosed dbt if directive");
  return renderedSql;
}

function skipSqlLineComment(sql: string, startIndex: number): number {
  let cursorIndex = startIndex + 2;
  while (cursorIndex < sql.length && sql[cursorIndex] !== "\n") {
    cursorIndex += 1;
  }
  return cursorIndex;
}

function skipSqlBlockComment(sql: string, startIndex: number): number {
  let cursorIndex = startIndex + 2;
  while (cursorIndex < sql.length - 1) {
    if (sql[cursorIndex] === "*" && sql[cursorIndex + 1] === "/") {
      return cursorIndex + 2;
    }
    cursorIndex += 1;
  }
  return sql.length;
}

function skipSqlStringLiteral(sql: string, startIndex: number): number {
  let cursorIndex = startIndex + 1;
  while (cursorIndex < sql.length) {
    if (sql[cursorIndex] === "'" && sql[cursorIndex + 1] === "'") {
      cursorIndex += 2;
      continue;
    }
    if (sql[cursorIndex] === "'") {
      return cursorIndex + 1;
    }
    cursorIndex += 1;
  }
  return sql.length;
}

function isSqlIdentifierChar(value: string | undefined): boolean {
  return value !== undefined && /[A-Za-z0-9_]/.test(value);
}

function skipWhitespace(sql: string, startIndex: number): number {
  let cursorIndex = startIndex;
  while (cursorIndex < sql.length && /\s/.test(sql[cursorIndex] ?? "")) {
    cursorIndex += 1;
  }
  return cursorIndex;
}

function skipSqlTrivia(sql: string, startIndex: number): number {
  let cursorIndex = startIndex;
  let nextIndex = skipWhitespace(sql, cursorIndex);

  while (nextIndex !== cursorIndex) {
    cursorIndex = nextIndex;
    if (sql[cursorIndex] === "-" && sql[cursorIndex + 1] === "-") {
      cursorIndex = skipSqlLineComment(sql, cursorIndex);
      nextIndex = skipWhitespace(sql, cursorIndex);
      continue;
    }
    if (sql[cursorIndex] === "/" && sql[cursorIndex + 1] === "*") {
      cursorIndex = skipSqlBlockComment(sql, cursorIndex);
      nextIndex = skipWhitespace(sql, cursorIndex);
      continue;
    }
    nextIndex = cursorIndex;
  }

  if (sql[cursorIndex] === "-" && sql[cursorIndex + 1] === "-") {
    return skipSqlTrivia(sql, skipSqlLineComment(sql, cursorIndex));
  }
  if (sql[cursorIndex] === "/" && sql[cursorIndex + 1] === "*") {
    return skipSqlTrivia(sql, skipSqlBlockComment(sql, cursorIndex));
  }

  return cursorIndex;
}

function matchCteHeaderEndIndex(sql: string, name: string, startIndex: number): number | null {
  if (isSqlIdentifierChar(sql[startIndex - 1])) {
    return null;
  }

  const nameEndIndex = startIndex + name.length;
  if (sql.slice(startIndex, nameEndIndex).toLowerCase() !== name.toLowerCase()) {
    return null;
  }
  if (isSqlIdentifierChar(sql[nameEndIndex])) {
    return null;
  }

  let cursorIndex = skipSqlTrivia(sql, nameEndIndex);
  if (sql.slice(cursorIndex, cursorIndex + 2).toLowerCase() !== "as") {
    return null;
  }
  cursorIndex += 2;
  if (isSqlIdentifierChar(sql[cursorIndex])) {
    return null;
  }

  cursorIndex = skipSqlTrivia(sql, cursorIndex);
  const materializedEndIndex = cursorIndex + "materialized".length;
  if (
    sql.slice(cursorIndex, materializedEndIndex).toLowerCase() === "materialized" &&
    !isSqlIdentifierChar(sql[materializedEndIndex])
  ) {
    cursorIndex = skipSqlTrivia(sql, materializedEndIndex);
  }
  return sql[cursorIndex] === "(" ? cursorIndex + 1 : null;
}

function findCteBodyStartIndex(modelSql: string, name: string): number | null {
  let cursorIndex = 0;

  while (cursorIndex < modelSql.length) {
    const currentChar = modelSql[cursorIndex];
    const nextChar = modelSql[cursorIndex + 1];

    if (currentChar === "-" && nextChar === "-") {
      cursorIndex = skipSqlLineComment(modelSql, cursorIndex);
      continue;
    }

    if (currentChar === "/" && nextChar === "*") {
      cursorIndex = skipSqlBlockComment(modelSql, cursorIndex);
      continue;
    }

    if (currentChar === "'") {
      cursorIndex = skipSqlStringLiteral(modelSql, cursorIndex);
      continue;
    }

    const headerEndIndex = matchCteHeaderEndIndex(modelSql, name, cursorIndex);
    if (headerEndIndex !== null) {
      return headerEndIndex;
    }

    cursorIndex += 1;
  }

  return null;
}

/** Extract a CTE body, skipping parentheses inside quotes and SQL comments. */
export function extractCteSql(modelSql: string, name: string): string {
  const bodyStartIndex = findCteBodyStartIndex(modelSql, name);
  if (bodyStartIndex === null) {
    throw new Error(`Could not find ${name} CTE`);
  }

  let cursorIndex = bodyStartIndex;
  let parenthesisDepth = 1;

  while (cursorIndex < modelSql.length && parenthesisDepth > 0) {
    const currentChar = modelSql[cursorIndex];
    const nextChar = modelSql[cursorIndex + 1];

    if (currentChar === "-" && nextChar === "-") {
      cursorIndex = skipSqlLineComment(modelSql, cursorIndex);
      continue;
    }

    if (currentChar === "/" && nextChar === "*") {
      cursorIndex = skipSqlBlockComment(modelSql, cursorIndex);
      continue;
    }

    if (currentChar === "'") {
      cursorIndex = skipSqlStringLiteral(modelSql, cursorIndex);
      continue;
    }

    if (currentChar === "(") parenthesisDepth += 1;
    if (currentChar === ")") parenthesisDepth -= 1;
    cursorIndex += 1;
  }

  if (parenthesisDepth !== 0) {
    throw new Error(`Could not find ${name} CTE end`);
  }

  return modelSql.slice(bodyStartIndex, cursorIndex - 1);
}
