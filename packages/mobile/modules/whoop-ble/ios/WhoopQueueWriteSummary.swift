import Foundation

/// Result of one post-commit NOOP WAL checkpoint read. A successful read
/// with log > 0 is known. It is fully checkpointed when log frames equal
/// checkpointed frames and known not-full when log > checkpointed >= 0.
/// Errors, unsupported runtimes, invalid pairs, and an empty 0/0 pair are
/// unavailable.
enum WhoopCheckpointObservation: Equatable {
    case fullyCheckpointed
    case notFullyCheckpointed
    case unavailable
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
    private struct Stage {
        var transactionCount = 0
        var sampleCount = 0
        var walPagesWritten = 0
        var walPagesSpilled = 0
        var maxWalPagesWritten = 0
        var measurementFailureCount = 0
        var checkpointFullObservations = 0
        var checkpointNotFullObservations = 0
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
            case .unavailable:
                checkpointUnavailableReads = Self.saturatingAdd(checkpointUnavailableReads, 1)
            case nil:
                break
            }
        }

        private static func saturatingAdd(_ lhs: Int, _ rhs: Int) -> Int {
            let (sum, overflow) = lhs.addingReportingOverflow(rhs)
            return overflow ? Int.max : sum
        }
    }

    private var append = Stage()
    private var acknowledge = Stage()
    private var reservation = Stage()

    mutating func recordAppend(
        measurement: WhoopSQLiteWriteMeasurement?, sampleCount: Int,
        checkpointObservation: WhoopCheckpointObservation?
    ) {
        append.record(
            measurement: measurement, sampleCount: sampleCount,
            checkpointObservation: checkpointObservation)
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
        result["\(prefix)CheckpointUnavailableReads"] = stage.checkpointUnavailableReads
    }
}
