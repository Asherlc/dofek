export function extractClickHouseTableColumnNames(createTableSql: string): string[] {
  const bodyMatch = createTableSql.match(/\(\s*([\s\S]+?)\s*\)\s*ENGINE/im);
  if (!bodyMatch?.[1]) {
    throw new Error("Could not parse ClickHouse CREATE TABLE column list");
  }

  const columnNames: string[] = [];
  for (const line of bodyMatch[1].split("\n")) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("--")) {
      continue;
    }

    const name = trimmed.replace(/,$/, "").split(/\s+/)[0];
    if (name) {
      columnNames.push(name);
    }
  }

  return columnNames;
}
