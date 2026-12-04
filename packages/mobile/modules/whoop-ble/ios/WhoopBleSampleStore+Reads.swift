import Foundation

extension WhoopBleSampleStore {
    func queuedCount(stream: WhoopUploadStream, limit: Int = 500) throws -> Int {
        guard limit > 0 else { return 0 }
        return try synchronized {
            let result = try rows("""
                SELECT received - confirmed - erased - cleared + staged AS count
                FROM stats WHERE stream = ?
                """, [stream.rawValue])
            guard let row = result.first else { throw StoreError("WHOOP queue count is missing") }
            return min(limit, try field("count", in: row) as Int)
        }
    }

    func statistics(stream: WhoopUploadStream) throws -> [String: Any] {
        try synchronized {
            // One statement yields a consistent snapshot: a reservation between two
            // queries could otherwise pair a new count with an old bound.
            let counts = try rows("""
                SELECT
                    stats.received + stats.staged AS received, stats.confirmed, stats.erased, stats.cleared, stats.lastConfirmed,
                    received - confirmed - erased - cleared + staged AS count,
                    inbox.oldest AS inboxOldest,
                    inbox.newest AS inboxNewest,
                    (SELECT MIN(timestamp) FROM samples WHERE stream = stats.stream) AS sampleOldest,
                    (SELECT MAX(timestamp) FROM samples WHERE stream = stats.stream) AS sampleNewest
                    FROM stats
                    LEFT JOIN (
                        SELECT stream, MIN(oldest) AS oldest, MAX(newest) AS newest
                        FROM sample_chunks WHERE stream = ? GROUP BY stream
                    ) AS inbox ON inbox.stream = stats.stream
                    WHERE stats.stream = ?
                """, [stream.rawValue, stream.rawValue])
            guard let row = counts.first else { throw StoreError("WHOOP queue diagnostics are missing") }
            func bound(_ first: Any?, _ second: Any?, earliest: Bool) -> Double? {
                let values = [first as? Double, second as? Double].compactMap { $0 }
                guard !values.isEmpty else { return nil }
                return earliest ? values.min() : values.max()
            }
            func date(_ value: Any?) -> Any {
                (value as? Double).map { formatter.string(from: Date(timeIntervalSince1970: $0)) } ?? (NSNull() as Any)
            }
            return [
                "count": try field("count", in: row) as Int,
                "oldestTimestamp": date(bound(row["inboxOldest"], row["sampleOldest"], earliest: true)),
                "newestTimestamp": date(bound(row["inboxNewest"], row["sampleNewest"], earliest: false)),
                "receivedCount": try field("received", in: row) as Int,
                "confirmedCount": try field("confirmed", in: row) as Int,
                "overflowDiscardedCount": 0,
                "erasureDiscardedCount": try field("erased", in: row) as Int,
                "clearedCount": try field("cleared", in: row) as Int,
                "legacyDrainedCount": 0,
                "lastConfirmedAt": date(row["lastConfirmed"]),
            ]
        }
    }
}
