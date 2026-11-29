export const peerDbMetadataColumnDefinitions = `  _peerdb_synced_at DateTime64(9) DEFAULT now(),
  _peerdb_is_deleted Int8 DEFAULT 0,
  _peerdb_version Int64 DEFAULT 0`;

export function replacingMergeTreeTable(orderBy: string): string {
  return `ENGINE = ReplacingMergeTree(_peerdb_version)
ORDER BY ${orderBy}
SETTINGS allow_nullable_key = 1`;
}

export function standardViewHeader(viewName: string): string {
  assertClickHouseQualifiedName(viewName);
  return `CREATE VIEW IF NOT EXISTS ${viewName}
AS`;
}

function assertClickHouseQualifiedName(value: string): void {
  if (!/^[A-Za-z0-9_]+\.[A-Za-z0-9_]+$/.test(value)) {
    throw new Error(`Invalid ClickHouse qualified name: ${value}`);
  }
}
