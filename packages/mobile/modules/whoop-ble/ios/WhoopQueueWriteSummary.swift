import Foundation

/// Result of one post-commit NOOP WAL checkpoint read. A successful read
/// with log > 0 is known. It is fully checkpointed when log frames equal
/// checkpointed frames and known not-full when log > checkpointed >= 0.
/// The four bounded unavailable reasons each also count toward the preserved
/// aggregate: an unsupported runtime, an empty 0/0 pair, a failed read, and
/// an invalid pair or missing handle.
enum WhoopCheckpointObservation: Equatable {
    case fullyCheckpointed
    case notFullyCheckpointed
    case unsupported
    case empty
    case error
    case invalid

    /// Classify only the frame pair from a successful NOOP read: log above
    /// zero with checkpointed between zero and log is known, 0/0 is empty,
    /// and every other pair is invalid.
    init(log: Int32, checkpointed: Int32) {
        if log > 0, checkpointed >= 0, checkpointed <= log {
            self = log == checkpointed ? .fullyCheckpointed : .notFullyCheckpointed
        } else if log == 0, checkpointed == 0 {
            self = .empty
        } else {
            self = .invalid
        }
    }
}

struct WhoopSQLiteWriteMeasurement: Equatable {
    let walPagesWritten: Int
    let walPagesSpilled: Int

    func delta(since previous: Self) -> Self? {
        guard walPagesWritten >= previous.walPagesWritten,
              walPagesSpilled >= previous.walPagesSpilled else { return nil }
        return Self(
            walPagesWritten: walPagesWritten - previous.walPagesWritten,
            walPagesSpilled: walPagesSpilled - previous.walPagesSpilled
        )
    }
}

/// Matched per-stage SQLite cache-write totals for the append, acknowledge,
/// and reservation transactions of one uploader lifetime, sharing one stage
/// counter (the former reservation accumulator, generalized). Sample counts
/// are recorded for every committed transaction, including ones with a
/// failed page measurement; page totals only cover measured transactions,
/// so missing measurements never read as zero pages.
struct WhoopQueueWriteSummary {
    private struct AppendGroup {
        var count = 0
        var pages = 0
        var bytes = 0

        mutating func record(_ measurement: WhoopSQLiteWriteMeasurement, compressedBytes: Int) {
            count = Stage.saturatingAdd(count, 1)
            pages = Stage.saturatingAdd(pages, measurement.walPagesWritten)
            bytes = Stage.saturatingAdd(bytes, compressedBytes)
        }
    }

    private struct Stage {
        var transactionCount = 0
        var sampleCount = 0
        var walPagesWritten = 0
        var walPagesSpilled = 0
        var maxWalPagesWritten = 0
        var measurementFailureCount = 0
        var checkpointFullObservations = 0
        var checkpointNotFullObservations = 0
        var checkpointUnsupportedReads = 0
        var checkpointEmptyReads = 0
        var checkpointErrorReads = 0
        var checkpointInvalidReads = 0
        var checkpointUnavailableReads = 0

        mutating func record(
            measurement: WhoopSQLiteWriteMeasurement?, sampleCount: Int,
            checkpointObservation: WhoopCheckpointObservation?
        ) {
            self.sampleCount = Self.saturatingAdd(self.sampleCount, sampleCount)
            guard let measurement else {
                measurementFailureCount = Self.saturatingAdd(measurementFailureCount, 1)
                return
            }
            transactionCount = Self.saturatingAdd(transactionCount, 1)
            walPagesWritten = Self.saturatingAdd(walPagesWritten, measurement.walPagesWritten)
            walPagesSpilled = Self.saturatingAdd(walPagesSpilled, measurement.walPagesSpilled)
            maxWalPagesWritten = max(maxWalPagesWritten, measurement.walPagesWritten)
            switch checkpointObservation {
            case .fullyCheckpointed:
                checkpointFullObservations = Self.saturatingAdd(checkpointFullObservations, 1)
            case .notFullyCheckpointed:
                checkpointNotFullObservations = Self.saturatingAdd(checkpointNotFullObservations, 1)
            case .unsupported:
                checkpointUnsupportedReads = Self.saturatingAdd(checkpointUnsupportedReads, 1)
                checkpointUnavailableReads = Self.saturatingAdd(checkpointUnavailableReads, 1)
            case .empty:
                checkpointEmptyReads = Self.saturatingAdd(checkpointEmptyReads, 1)
                checkpointUnavailableReads = Self.saturatingAdd(checkpointUnavailableReads, 1)
            case .error:
                checkpointErrorReads = Self.saturatingAdd(checkpointErrorReads, 1)
                checkpointUnavailableReads = Self.saturatingAdd(checkpointUnavailableReads, 1)
            case .invalid:
                checkpointInvalidReads = Self.saturatingAdd(checkpointInvalidReads, 1)
                checkpointUnavailableReads = Self.saturatingAdd(checkpointUnavailableReads, 1)
            case nil:
                break
            }
        }

        fileprivate static func saturatingAdd(_ lhs: Int, _ rhs: Int) -> Int {
            let (sum, overflow) = lhs.addingReportingOverflow(rhs)
            return overflow ? Int.max : sum
        }
    }

    private var append = Stage()
    private var acknowledge = Stage()
    private var reservation = Stage()
    private var appendCompressedInboxBytes = 0
    private var appendSingleSmallChunk = AppendGroup()
    private var appendSingleLargeChunk = AppendGroup()
    private var appendMultipleChunks = AppendGroup()
    private var newReservationBodyWriteCount = 0
    private var newReservationBodyBytes = 0
    private var existingReservationBodyWriteCount = 0
    private var existingReservationBodyBytes = 0

    mutating func recordUploadBodyWrite(isNewReservation: Bool, byteCount: Int) {
        if isNewReservation {
            newReservationBodyWriteCount = Stage.saturatingAdd(newReservationBodyWriteCount, 1)
            newReservationBodyBytes = Stage.saturatingAdd(newReservationBodyBytes, byteCount)
        } else {
            existingReservationBodyWriteCount = Stage.saturatingAdd(existingReservationBodyWriteCount, 1)
            existingReservationBodyBytes = Stage.saturatingAdd(existingReservationBodyBytes, byteCount)
        }
    }

    mutating func recordAppend(
        measurement: WhoopSQLiteWriteMeasurement?, sampleCount: Int,
        checkpointObservation: WhoopCheckpointObservation?, compressedInboxBytes: Int,
        insertedChunkCount: Int
    ) {
        append.record(
            measurement: measurement, sampleCount: sampleCount,
            checkpointObservation: checkpointObservation)
        if let measurement {
            appendCompressedInboxBytes = Stage.saturatingAdd(appendCompressedInboxBytes, compressedInboxBytes)
            if insertedChunkCount > 1 {
                appendMultipleChunks.record(measurement, compressedBytes: compressedInboxBytes)
            } else if insertedChunkCount == 1 && compressedInboxBytes <= 512 {
                appendSingleSmallChunk.record(measurement, compressedBytes: compressedInboxBytes)
            } else if insertedChunkCount == 1 {
                appendSingleLargeChunk.record(measurement, compressedBytes: compressedInboxBytes)
            }
        }
    }

    mutating func recordAcknowledge(
        measurement: WhoopSQLiteWriteMeasurement?, sampleCount: Int,
        checkpointObservation: WhoopCheckpointObservation?
    ) {
        acknowledge.record(
            measurement: measurement, sampleCount: sampleCount,
            checkpointObservation: checkpointObservation)
    }

    mutating func recordReservation(
        measurement: WhoopSQLiteWriteMeasurement?,
        checkpointObservation: WhoopCheckpointObservation?
    ) {
        reservation.record(
            measurement: measurement, sampleCount: 0,
            checkpointObservation: checkpointObservation)
    }

    /// The pre-existing reservation diagnostics contract, unchanged.
    var reservationAsDictionary: [String: Int] {
        [
            "measuredReservationCount": reservation.transactionCount,
            "walPagesWritten": reservation.walPagesWritten,
            "walPagesSpilled": reservation.walPagesSpilled,
            "maxWalPagesWritten": reservation.maxWalPagesWritten,
            "measurementFailureCount": reservation.measurementFailureCount,
        ]
    }

    var asDictionary: [String: Int] {
        var result: [String: Int] = [:]
        Self.flatten(append, prefix: "append", includeSampleCount: true, into: &result)
        Self.flatten(acknowledge, prefix: "acknowledge", includeSampleCount: true, into: &result)
        Self.flatten(reservation, prefix: "reservation", includeSampleCount: false, into: &result)
        result["appendCompressedInboxBytes"] = appendCompressedInboxBytes
        Self.flatten(appendSingleSmallChunk, prefix: "appendSingleSmallChunk", into: &result)
        Self.flatten(appendSingleLargeChunk, prefix: "appendSingleLargeChunk", into: &result)
        Self.flatten(appendMultipleChunks, prefix: "appendMultipleChunks", into: &result)
        result["newReservationBodyWriteCount"] = newReservationBodyWriteCount
        result["newReservationBodyBytes"] = newReservationBodyBytes
        result["existingReservationBodyWriteCount"] = existingReservationBodyWriteCount
        result["existingReservationBodyBytes"] = existingReservationBodyBytes
        return result
    }

    func dictionary() -> [String: Any] {
        var result: [String: Any] = asDictionary
        if let nativeBuild = Bundle.main.infoDictionary?["CFBundleVersion"] as? String, !nativeBuild.isEmpty {
            result["nativeBuild"] = nativeBuild
        }
        return result
    }

    private static func flatten(
        _ stage: Stage, prefix: String, includeSampleCount: Bool, into result: inout [String: Int]
    ) {
        result["\(prefix)TransactionCount"] = stage.transactionCount
        if includeSampleCount { result["\(prefix)SampleCount"] = stage.sampleCount }
        result["\(prefix)WalPagesWritten"] = stage.walPagesWritten
        result["\(prefix)WalPagesSpilled"] = stage.walPagesSpilled
        result["\(prefix)MeasurementFailureCount"] = stage.measurementFailureCount
        result["\(prefix)CheckpointFullObservations"] = stage.checkpointFullObservations
        result["\(prefix)CheckpointNotFullObservations"] = stage.checkpointNotFullObservations
        result["\(prefix)CheckpointUnsupportedReads"] = stage.checkpointUnsupportedReads
        result["\(prefix)CheckpointEmptyReads"] = stage.checkpointEmptyReads
        result["\(prefix)CheckpointErrorReads"] = stage.checkpointErrorReads
        result["\(prefix)CheckpointInvalidReads"] = stage.checkpointInvalidReads
        result["\(prefix)CheckpointUnavailableReads"] = stage.checkpointUnavailableReads
    }

    private static func flatten(_ group: AppendGroup, prefix: String, into result: inout [String: Int]) {
        result["\(prefix)Count"] = group.count
        result["\(prefix)WalPagesWritten"] = group.pages
        result["\(prefix)CompressedBytes"] = group.bytes
    }
}
