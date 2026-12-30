extension WhoopBleSampleStore {
    func prepareChunkSchema() throws {
        try transactionLocked {
            let batchTable = try rows("SELECT wr FROM pragma_table_list WHERE schema = 'main' AND name = 'batches'")
            if batchTable.first?["wr"] as? Int != 1 {
                try execute("DROP TRIGGER IF EXISTS sample_chunks_cutoff")
                try execute("DROP TRIGGER IF EXISTS sample_chunks_retire")
                if !batchTable.isEmpty { try execute("ALTER TABLE batches RENAME TO batches_legacy") }
                try execute("""
                    CREATE TABLE batches (
                        id TEXT PRIMARY KEY, generation TEXT NOT NULL, stream TEXT NOT NULL UNIQUE,
                        device TEXT NOT NULL, body BLOB NOT NULL, count INTEGER NOT NULL
                    ) WITHOUT ROWID
                    """)
                if !batchTable.isEmpty {
                    try execute("""
                        INSERT INTO batches (id, generation, stream, device, body, count)
                        SELECT id, generation, stream, device, body, count FROM batches_legacy
                        """)
                    try execute("DROP TABLE batches_legacy")
                }
            }
            let legacy = try rows("SELECT name FROM sqlite_schema WHERE name = 'incoming_samples' AND type = 'table'")
            if !legacy.isEmpty {
                // Apple SQLite may leave trigger bodies untouched on ALTER TABLE.
                try execute("DROP TRIGGER IF EXISTS incoming_samples_clear_on_generation")
                try execute("ALTER TABLE incoming_samples RENAME TO sample_chunks")
                try execute("ALTER TABLE sample_chunks ADD COLUMN batch TEXT")
            }
            try execute("""
                CREATE TABLE IF NOT EXISTS sample_chunks (
                    id INTEGER PRIMARY KEY, stream TEXT NOT NULL, device TEXT NOT NULL,
                    count INTEGER NOT NULL, oldest REAL NOT NULL, newest REAL NOT NULL, payload BLOB NOT NULL, batch TEXT)
                """)
            try execute("DROP INDEX IF EXISTS sample_chunks_stream")
            try execute("""
                CREATE INDEX IF NOT EXISTS sample_chunks_stream_device ON sample_chunks(stream, device, id)
                """)
            try execute("CREATE INDEX IF NOT EXISTS sample_chunks_batch ON sample_chunks(batch) WHERE batch IS NOT NULL")
            try prepareStagedCount()
            try prepareLegacyChunkView()
            try prepareChunkBatchTriggers()
        }
    }

    private func prepareStagedCount() throws {
        let columns = try rows("PRAGMA table_info(stats)")
        if !columns.contains(where: { $0["name"] as? String == "staged" }) {
            try execute("ALTER TABLE stats ADD COLUMN staged INTEGER NOT NULL DEFAULT 0")
            try execute("""
                UPDATE stats SET staged = COALESCE((
                    SELECT SUM(count) FROM sample_chunks WHERE stream = stats.stream AND batch IS NULL
                ), 0)
                """)
        }

        // Maintain the unreserved count on the physical table so writes through
        // the previous binary's inbox view participate in the same transactions.
        try execute("""
            CREATE TRIGGER IF NOT EXISTS sample_chunks_staged_insert
            AFTER INSERT ON sample_chunks WHEN NEW.batch IS NULL
            BEGIN UPDATE stats SET staged = staged + NEW.count WHERE stream = NEW.stream; END
            """)
        try prepareStagedDeleteTrigger()
        try execute("""
            CREATE TRIGGER IF NOT EXISTS sample_chunks_staged_update
            AFTER UPDATE OF stream, count, batch ON sample_chunks
            WHEN OLD.stream <> NEW.stream OR OLD.count <> NEW.count OR (OLD.batch IS NULL) <> (NEW.batch IS NULL)
            BEGIN
                UPDATE stats SET staged = staged - OLD.count WHERE stream = OLD.stream AND OLD.batch IS NULL;
                UPDATE stats SET staged = staged + NEW.count WHERE stream = NEW.stream AND NEW.batch IS NULL;
            END
            """)
    }

    /// A whole-queue clear can use SQLite's bulk delete with the row trigger
    /// removed. The caller's transaction covers the DDL, data and counter.
    func clearAllChunksLocked() throws {
        try execute("DROP TRIGGER sample_chunks_staged_delete")
        try execute("DELETE FROM sample_chunks")
        try execute("UPDATE stats SET staged = 0")
        try prepareStagedDeleteTrigger()
    }

    private func prepareStagedDeleteTrigger() throws {
        try execute("""
            CREATE TRIGGER IF NOT EXISTS sample_chunks_staged_delete
            AFTER DELETE ON sample_chunks WHEN OLD.batch IS NULL
            BEGIN UPDATE stats SET staged = staged - OLD.count WHERE stream = OLD.stream; END
            """)
    }

    private func prepareLegacyChunkView() throws {
        try execute("""
            CREATE VIEW IF NOT EXISTS incoming_samples AS
            SELECT id, stream, device, count, oldest, newest, payload FROM sample_chunks WHERE batch IS NULL
            """)
        try execute("""
            CREATE TRIGGER IF NOT EXISTS incoming_samples_insert INSTEAD OF INSERT ON incoming_samples
            BEGIN
                INSERT INTO sample_chunks(id, stream, device, count, oldest, newest, payload)
                VALUES (NEW.id, NEW.stream, NEW.device, NEW.count, NEW.oldest, NEW.newest, NEW.payload);
            END
            """)
        try execute("""
            CREATE TRIGGER IF NOT EXISTS incoming_samples_update INSTEAD OF UPDATE ON incoming_samples
            BEGIN
                UPDATE sample_chunks SET id = NEW.id, stream = NEW.stream, device = NEW.device,
                    count = NEW.count, oldest = NEW.oldest, newest = NEW.newest, payload = NEW.payload
                WHERE id = OLD.id;
            END
            """)
        try execute("""
            CREATE TRIGGER IF NOT EXISTS incoming_samples_delete INSTEAD OF DELETE ON incoming_samples
            BEGIN DELETE FROM sample_chunks WHERE id = OLD.id; END
            """)
        // The prior binary keeps this trigger name and writes generation with INSERT OR REPLACE.
        try execute("""
            CREATE TRIGGER IF NOT EXISTS incoming_samples_clear_on_generation
            AFTER INSERT ON metadata WHEN NEW.key = 'generation'
            BEGIN DELETE FROM sample_chunks; END
            """)
    }

    private func prepareChunkBatchTriggers() throws {
        try execute("""
            CREATE TRIGGER IF NOT EXISTS sample_chunks_cutoff AFTER INSERT ON metadata WHEN NEW.key = 'cutoff'
            BEGIN
                DELETE FROM batches WHERE id IN (
                    SELECT batch FROM sample_chunks WHERE batch IS NOT NULL AND oldest <= CAST(NEW.value AS REAL)
                );
            END
            """)
        // An acknowledgment retires the chunks. A cutoff leaves the entire
        // reservation available for partial erasure with its original row IDs.
        try execute("""
            CREATE TRIGGER IF NOT EXISTS sample_chunks_retire AFTER DELETE ON batches
            BEGIN
                DELETE FROM sample_chunks WHERE batch = OLD.id AND NOT EXISTS (
                    SELECT 1 FROM sample_chunks WHERE batch = OLD.id
                      AND oldest <= (SELECT CAST(value AS REAL) FROM metadata WHERE key = 'cutoff')
                );
                UPDATE stats SET received = received - (SELECT SUM(count) FROM sample_chunks WHERE batch = OLD.id)
                    WHERE stream = OLD.stream AND EXISTS (SELECT 1 FROM sample_chunks WHERE batch = OLD.id);
                UPDATE sample_chunks SET batch = NULL WHERE batch = OLD.id;
            END
            """)
    }
}
