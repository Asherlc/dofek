/// Logical-write stages in the durable uploader. The Expo runtime supplies
/// the MetricKit recorder, and the standalone package can exercise the same intervals.
enum WhoopQueueWriteStage: CaseIterable {
    case stageSamples, drainInbox, reserveBatch, writeUploadBody, acknowledgeBatch

    var signpostName: StaticString {
        switch self {
        case .stageSamples: return "stage_samples"
        case .drainInbox: return "drain_inbox"
        case .reserveBatch: return "reserve_batch"
        case .writeUploadBody: return "write_upload_body"
        case .acknowledgeBatch: return "acknowledge_batch"
        }
    }

    var name: String { String(describing: signpostName) }
}

/// Begins one interval and returns the closure that ends it.
typealias WhoopQueueWriteBegin = (WhoopQueueWriteStage) -> (() -> Void)?

func measureWhoopQueueWrite<T>(
    _ stage: WhoopQueueWriteStage, begin: WhoopQueueWriteBegin?, _ operation: () throws -> T
) rethrows -> T {
    let end = begin?(stage)
    defer { end?() }
    return try operation()
}
