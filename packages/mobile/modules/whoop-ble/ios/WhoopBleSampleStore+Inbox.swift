import Foundation
import SQLite3

/// One staged sample inside a compressed inbox row. The payload is the existing
/// validated JSON body; only the inbox representation uses this Codable form.
private struct WhoopInboxEntry: Codable {
    let timestamp: Double
    let payload: Data
}

/// Metadata-only outcome for selected historical IMU rows of one append. Built
/// inside the existing transaction and returned only after it commits; no sample
/// values or packet bytes cross this boundary.
struct WhoopBleHistoricalAppendResult: Equatable {
    let queuedSampleCount: Int
    let oldestTime: Double?
    let newestTime: Double?
    let oldestTimestamp: String?
    let newestTimestamp: String?
}

extension WhoopBleSampleStore {
    @discardableResult
    func append(
        deviceId: String,
        samplesByStream: [WhoopUploadStream: [[String: Any]]],
        sensorRecords: [WhoopBleSensorRecord] = [],
        historicalImuIndices: IndexSet = [],
        reportWrites: ((WhoopSQLiteWriteMeasurement?, Int, Int) -> Void)? = nil
    ) throws -> WhoopBleHistoricalAppendResult? {
        var compressedInboxBytes = 0
        var insertedChunkCount = 0
        let measurementCallback = reportWrites.map { callback in
            { measurement in callback(measurement, compressedInboxBytes, insertedChunkCount) }
        }
        return try transaction(reportWrites: measurementCallback) {
            guard try readBinding() != nil else { throw StoreError("Configure an authenticated WHOOP account before capture") }
            var historicalResult: WhoopBleHistoricalAppendResult?
            for stream in WhoopUploadStream.allCases {
                let samples = samplesByStream[stream] ?? []
                let records = stream == .sensorRecords ? sensorRecords : []
                guard !samples.isEmpty || !records.isEmpty else { continue }
                let result = try appendLocked(
                    stream: stream, deviceId: deviceId, samples: samples,
                    sensorRecords: records, historicalImuIndices: stream == .imu ? historicalImuIndices : []
                )
                compressedInboxBytes += result.compressedInboxBytes
                insertedChunkCount += result.insertedChunkCount
                historicalResult = result.history ?? historicalResult
            }
            return historicalResult
        }
    }

    /// Validate and stage one stream of a notification inside its FULL transaction.
    private func appendLocked(
        stream: WhoopUploadStream, deviceId: String, samples: [[String: Any]],
        sensorRecords: [WhoopBleSensorRecord], historicalImuIndices: IndexSet
    ) throws -> (history: WhoopBleHistoricalAppendResult?, compressedInboxBytes: Int, insertedChunkCount: Int) {
        let cutoff = try metadata("cutoff").flatMap(Double.init)
        var retained: [(time: Double, payload: Data)] = []
        retained.reserveCapacity(samples.count + sensorRecords.count)
        var erased = 0
        var selectedCount = 0
        var selectedOldest: (time: Double, timestamp: String)?
        var selectedNewest: (time: Double, timestamp: String)?

        for (position, sample) in samples.enumerated() {
            try stage(sample, sourceTime: nil, isHistoricalImu: historicalImuIndices.contains(position))
        }
        for record in sensorRecords {
            try stage(record.payload, sourceTime: record.sourceTime, isHistoricalImu: false)
        }

        func stage(_ sample: [String: Any], sourceTime: TimeInterval?, isHistoricalImu: Bool) throws {
            guard let timestamp = sample["timestamp"] as? String,
                  let date = formatter.date(from: timestamp) ?? ISO8601DateFormatter().date(from: timestamp) else {
                throw StoreError("WHOOP sample requires a valid ISO8601 timestamp")
            }
            guard JSONSerialization.isValidJSONObject(sample) else { throw StoreError("WHOOP sample is not valid JSON") }
            let receiptTime = date.timeIntervalSince1970
            let erasureTime = min(receiptTime, sourceTime ?? receiptTime)
            if let cutoff, erasureTime <= cutoff { erased += 1; return }
            let payload = try JSONSerialization.data(withJSONObject: sample, options: [.sortedKeys])
            guard payload.count <= stream.bodyLimit - 2048 else {
                throw StoreError("WHOOP sensor record exceeds the upload body limit")
            }
            if isHistoricalImu {
                selectedCount += 1
                if let oldest = selectedOldest {
                    if erasureTime < oldest.time { selectedOldest = (erasureTime, timestamp) }
                } else {
                    selectedOldest = (erasureTime, timestamp)
                }
                if let newest = selectedNewest {
                    if erasureTime > newest.time { selectedNewest = (erasureTime, timestamp) }
                } else {
                    selectedNewest = (erasureTime, timestamp)
                }
            }
            retained.append((erasureTime, payload))
        }
        // Immediately erased arrivals are counted without a stored body.
        // Retained samples accrue received when reserved, indexed, or erased.
        if erased > 0 {
            try execute(
                "UPDATE stats SET received = received + ?, erased = erased + ? WHERE stream = ?",
                [erased, erased, stream.rawValue]
            )
        }
        let chunkBytes = retained.isEmpty ? 0 : try appendInboxLocked(
            stream: stream, deviceId: deviceId, retained: retained
        )
        let insertedChunkCount = retained.isEmpty ? 0 : 1
        guard !historicalImuIndices.isEmpty else { return (nil, chunkBytes, insertedChunkCount) }
        let history = WhoopBleHistoricalAppendResult(
            queuedSampleCount: selectedCount,
            oldestTime: selectedOldest?.time,
            newestTime: selectedNewest?.time,
            oldestTimestamp: selectedOldest?.timestamp,
            newestTimestamp: selectedNewest?.timestamp
        )
        return (history, chunkBytes, insertedChunkCount)
    }

    /// Stage one notification's retained samples for a single stream. Called
    /// inside the notification's existing FULL transaction, before any commit.
    func appendInboxLocked(stream: WhoopUploadStream, deviceId: String,
                           retained: [(time: Double, payload: Data)]) throws -> Int {
        let entries = retained.map { WhoopInboxEntry(timestamp: $0.time, payload: $0.payload) }
        let encoded = try inboxEncoder.encode(entries)
        let payload = try (encoded as NSData).compressed(using: .lzfse) as Data
        let oldest = retained.reduce(Double.greatestFiniteMagnitude) { min($0, $1.time) }
        let newest = retained.reduce(-Double.greatestFiniteMagnitude) { max($0, $1.time) }
        try execute(
            """
            INSERT INTO sample_chunks(stream, device, count, oldest, newest, payload)
            VALUES (?, ?, ?, ?, ?, ?)
            """,
            [stream.rawValue, deviceId, retained.count, oldest, newest, payload]
        )
        return payload.count
    }

    func reserveChunks(
        stream: WhoopUploadStream, limit: Int, binding: WhoopUploadBinding
    ) throws -> WhoopReservation? {
        guard let head = try unreservedChunkHeads(stream: stream.rawValue).min(by: { $0.id < $1.id }) else {
            return nil
        }
        let device = head.device
        let selection = try selectChunks(stream: stream, device: device, limit: limit)
        if selection.payloads.isEmpty {
            try materializeHeadChunk(stream: stream, device: device)
            return try reserveIndexed(stream: stream, device: device, limit: limit, binding: binding)
        }

        let reservation = try saveBatch(stream: stream, device: device, payloads: selection.payloads, binding: binding)
        for id in selection.ids { try execute("UPDATE sample_chunks SET batch = ? WHERE id = ?", [reservation.batch.id, id]) }
        try execute("UPDATE stats SET received = received + ? WHERE stream = ?", [reservation.batch.sampleCount, stream.rawValue])
        return reservation
    }

    /// Rebuild the body of a pending reservation inside its existing
    /// transaction, so the store lock covers the reference and count checks.
    /// A legacy nonempty body is returned verbatim; a reference-only body uses
    /// exactly one of the ordered indexed or chunk paths and never includes
    /// samples that arrived after the reservation.
    func resolveBody(for batch: WhoopStoredBatch) throws -> Data {
        guard let row = try rows("SELECT body FROM batches WHERE id = ? AND generation = ?", [batch.id, batch.generation]).first else {
            throw StoreError("WHOOP reservation is missing")
        }
        let stored: Data = try field("body", in: row)
        if !stored.isEmpty { return stored }

        // Validate the stored count before reading or allocating for sources.
        guard (1...batch.stream.batchLimit).contains(batch.sampleCount) else {
            throw StoreError("WHOOP reservation has an invalid count")
        }
        let bound = batch.sampleCount + 1
        let chunkRows = try rows("""
            SELECT id, stream, device, count, oldest, newest, payload FROM sample_chunks
            WHERE batch = ? ORDER BY id LIMIT ?
            """, [batch.id, bound])
        let sampleRows = try rows("""
            SELECT stream, device, payload FROM samples WHERE batch = ? ORDER BY id LIMIT ?
            """, [batch.id, bound])
        guard !chunkRows.isEmpty || !sampleRows.isEmpty else {
            throw StoreError("WHOOP reservation has no source rows")
        }
        guard chunkRows.isEmpty || sampleRows.isEmpty else {
            throw StoreError("WHOOP reservation sources are ambiguous")
        }
        guard chunkRows.count <= batch.sampleCount, sampleRows.count <= batch.sampleCount else {
            throw StoreError("WHOOP reservation source count does not match its body")
        }
        let payloads: [Data]
        if chunkRows.isEmpty {
            payloads = try sampleRows.map { row in
                guard (try field("stream", in: row) as String) == batch.stream.rawValue,
                      (try field("device", in: row) as String) == batch.deviceId else {
                    throw StoreError("WHOOP reservation source identity does not match")
                }
                return try field("payload", in: row)
            }
        } else {
            var collected: [Data] = []
            collected.reserveCapacity(batch.sampleCount)
            for chunk in chunkRows {
                guard (try field("stream", in: chunk) as String) == batch.stream.rawValue,
                      (try field("device", in: chunk) as String) == batch.deviceId else {
                    throw StoreError("WHOOP reservation source identity does not match")
                }
                collected.append(contentsOf: try chunkEntries(chunk).map(\.payload))
            }
            payloads = collected
        }
        guard payloads.count == batch.sampleCount else {
            throw StoreError("WHOOP reservation source count does not match its body")
        }
        return try encodeRequestBody(
            stream: batch.stream, device: batch.deviceId, payloads: payloads,
            id: batch.id, generation: batch.generation
        )
    }

    private func selectChunks(
        stream: WhoopUploadStream, device: String, limit: Int
    ) throws -> (ids: [Int], payloads: [Data]) {
        let cursor = try prepare("""
            SELECT id, count, oldest, newest, payload FROM sample_chunks
            WHERE stream = ? AND device = ? AND batch IS NULL ORDER BY id LIMIT ?
            """)
        defer { sqlite3_finalize(cursor) }
        try bind([stream.rawValue, device, limit], to: cursor)
        var ids: [Int] = []
        var payloads: [Data] = []
        var bodyBytes = 2048
        while payloads.count < limit {
            let step = sqlite3_step(cursor)
            if step == SQLITE_DONE { break }
            guard step == SQLITE_ROW else { throw databaseError() }
            let count = Int(sqlite3_column_int64(cursor, 1))
            guard count <= limit - payloads.count else { break }
            let row = try currentRow(cursor)
            let entries = try chunkEntries(row)
            let bytes = entries.reduce(0) { $0 + $1.payload.count + 1 }
            guard bytes <= stream.bodyLimit - bodyBytes else { break }
            ids.append(try field("id", in: row))
            payloads.append(contentsOf: entries.map(\.payload))
            bodyBytes += bytes
        }
        return (ids, payloads)
    }

    private func unreservedChunkHeads(stream: String) throws -> [(device: String, id: Int)] {
        // Keyset seeks follow the stream/device index without sorting every queued chunk.
        let firstSQL = """
            SELECT device, id FROM sample_chunks
            WHERE stream = ? AND batch IS NULL ORDER BY device, id LIMIT 1
            """
        let nextSQL = """
            SELECT device, id FROM sample_chunks
            WHERE stream = ? AND batch IS NULL AND device > ? ORDER BY device, id LIMIT 1
            """
        var heads: [(device: String, id: Int)] = []
        var next = try rows(firstSQL, [stream]).first
        while let row = next {
            let device: String = try field("device", in: row)
            heads.append((device, try field("id", in: row)))
            next = try rows(nextSQL, [stream, device]).first
        }
        return heads
    }

    private func materializeHeadChunk(stream: WhoopUploadStream, device: String) throws {
        let head = try rows("""
            SELECT id, count, oldest, newest, payload FROM sample_chunks
            WHERE stream = ? AND device = ? AND batch IS NULL ORDER BY id LIMIT 1
            """, [stream.rawValue, device])
        guard let row = head.first else { throw StoreError("WHOOP queue head chunk is missing") }
        let entries = try chunkEntries(row)
        let insert = try prepare("INSERT INTO samples(stream, device, timestamp, payload) VALUES (?, ?, ?, ?)")
        defer { sqlite3_finalize(insert) }
        for entry in entries {
            sqlite3_reset(insert)
            sqlite3_clear_bindings(insert)
            try bind([stream.rawValue, device, entry.timestamp, entry.payload], to: insert)
            try finish(insert)
        }
        try execute("UPDATE stats SET received = received + ? WHERE stream = ?", [entries.count, stream.rawValue])
        try execute("DELETE FROM sample_chunks WHERE id = ?", [try field("id", in: row) as Int])
    }

    private func chunkEntries(_ row: [String: Any]) throws -> [WhoopInboxEntry] {
        let entries = try decodeInboxPayload(field("payload", in: row))
        let count: Int = try field("count", in: row)
        let oldest: Double = try field("oldest", in: row)
        let newest: Double = try field("newest", in: row)
        guard count > 0, entries.count == count, entries.map(\.timestamp).min() == oldest,
              entries.map(\.timestamp).max() == newest else {
            throw StoreError("WHOOP chunk metadata does not match its payload")
        }
        return entries
    }

    /// Whole-account erasure invalidates even reservations newer than the cutoff.
    func discardChunksLocked() throws {
        let reservations = try rows("SELECT DISTINCT batch FROM sample_chunks WHERE batch IS NOT NULL")
        try execute("""
            UPDATE stats SET
                received = received + COALESCE((
                    SELECT SUM(count) FROM sample_chunks WHERE stream = stats.stream AND batch IS NULL
                ), 0),
                erased = erased + COALESCE((SELECT SUM(count) FROM sample_chunks WHERE stream = stats.stream), 0)
            """)
        try clearAllChunksLocked()
        for reservation in reservations {
            try execute("DELETE FROM batches WHERE id = ?", [try field("batch", in: reservation) as String])
        }
    }

    /// Apply a cutoff to staged rows and move their counts into stats atomically.
    func applyInboxErasure(cutoff: Double) throws {
        for stream in WhoopUploadStream.allCases {
            let erased = try eraseInboxLocked(stream: stream.rawValue, cutoff: cutoff)
            if erased > 0 {
                try execute(
                    "UPDATE stats SET received = received + ?, erased = erased + ? WHERE stream = ?",
                    [erased, erased, stream.rawValue]
                )
            }
        }
    }

    /// Remove staged samples at or before the cutoff. Wholly covered chunks use
    /// their stored summaries without decompression; only true partial overlaps
    /// are decoded and rewritten. Returns the number of staged samples erased.
    func eraseInboxLocked(stream: String, cutoff: Double) throws -> Int {
        var erased = 0
        let covered = try rows(
            """
            SELECT COALESCE(SUM(count), 0) AS total FROM sample_chunks
            WHERE stream = ? AND batch IS NULL AND newest <= ?
            """,
            [stream, cutoff]
        )
        erased += try field("total", in: covered[0])
        try execute("DELETE FROM sample_chunks WHERE stream = ? AND batch IS NULL AND newest <= ?", [stream, cutoff])

        // Generated rowids are positive, so zero is below the first key. Each
        // query finishes before its UPDATE/DELETE, and the keyset advances past
        // the captured row so a rewrite cannot select it again.
        for head in try unreservedChunkHeads(stream: stream) {
            var lastID = 0
            while true {
                let partial = try rows(
                    """
                    SELECT id, count, oldest, newest, payload FROM sample_chunks
                    WHERE stream = ? AND device = ? AND batch IS NULL
                      AND oldest <= ? AND newest > ? AND id > ?
                    ORDER BY id LIMIT 1
                    """,
                    [stream, head.device, cutoff, cutoff, lastID]
                )
                guard let row = partial.first else { break }
                let id: Int = try field("id", in: row)
                lastID = id
                let entries = try chunkEntries(row)
                let kept = entries.filter { $0.timestamp > cutoff }
                erased += entries.count - kept.count
                if kept.isEmpty {
                    try execute("DELETE FROM sample_chunks WHERE id = ?", [id])
                } else {
                    let encoded = try inboxEncoder.encode(kept)
                    let payload = try (encoded as NSData).compressed(using: .lzfse) as Data
                    let oldest = kept.reduce(Double.greatestFiniteMagnitude) { min($0, $1.timestamp) }
                    let newest = kept.reduce(-Double.greatestFiniteMagnitude) { max($0, $1.timestamp) }
                    try execute(
                        """
                        UPDATE sample_chunks SET count = ?, oldest = ?, newest = ?, payload = ? WHERE id = ?
                        """,
                        [kept.count, oldest, newest, payload, id]
                    )
                }
            }
        }
        return erased
    }

    private func decodeInboxPayload(_ compressed: Data) throws -> [WhoopInboxEntry] {
        let encoded: Data
        do {
            encoded = try (compressed as NSData).decompressed(using: .lzfse) as Data
        } catch {
            throw StoreError("WHOOP inbox payload could not be decompressed")
        }
        do {
            return try inboxDecoder.decode([WhoopInboxEntry].self, from: encoded)
        } catch {
            throw StoreError("WHOOP inbox payload could not be decoded")
        }
    }
}
