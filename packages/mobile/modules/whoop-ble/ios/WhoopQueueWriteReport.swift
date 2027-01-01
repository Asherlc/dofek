struct WhoopQueueWriteUnavailable: Hashable {
    enum Reason: String, Hashable {
        case mixedVersions = "mixed_versions"
        case noMatchingStage = "no_matching_stage"
        case missingWrites = "missing_writes"
        case invalidWrites = "invalid_writes"
    }
    let reason: Reason
    let stage: String?
}

struct WhoopQueueWriteReport {
    static let category = "WhoopQueueWrites"
    private static let stages = Set(WhoopQueueWriteStage.allCases.map(\.name))
    private let mixedVersions: Bool
    let appLogicalWriteBytes: Double?
    private(set) var unavailableReasons: Set<WhoopQueueWriteUnavailable>

    init(mixedVersions: Bool = false, appLogicalWriteBytes: Double? = nil) {
        self.mixedVersions = mixedVersions
        if !mixedVersions, let appLogicalWriteBytes, appLogicalWriteBytes.isFinite, appLogicalWriteBytes >= 0 {
            self.appLogicalWriteBytes = appLogicalWriteBytes
        } else {
            self.appLogicalWriteBytes = nil
        }
        unavailableReasons = [
            .init(reason: mixedVersions ? .mixedVersions : .noMatchingStage, stage: nil)
        ]
    }

    mutating func accept(category: String, stage: String, bytes: Double?) -> Bool {
        guard !mixedVersions, category == Self.category, Self.stages.contains(stage) else { return false }
        unavailableReasons.remove(.init(reason: .noMatchingStage, stage: nil))
        guard let bytes else {
            unavailableReasons.insert(.init(reason: .missingWrites, stage: stage))
            return false
        }
        guard bytes.isFinite, bytes >= 0 else {
            unavailableReasons.insert(.init(reason: .invalidWrites, stage: stage))
            return false
        }
        return true
    }
}
