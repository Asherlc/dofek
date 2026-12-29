import CoreFoundation
import Foundation

struct WhoopUploadError: LocalizedError {
    let message: String
    var errorDescription: String? { message }
}

enum WhoopUploadExecutionError: String, LocalizedError {
    case denied = "execution_window_denied"
    case expired = "execution_window_expired"

    var errorDescription: String? {
        switch self {
        case .denied: return "iOS denied the WHOOP upload execution window"
        case .expired: return "The iOS WHOOP upload execution window expired"
        }
    }
}

enum WhoopUploadConflictEvidence: String {
    case unknown
    case cloudflareDns1001 = "cloudflare_dns_1001"
    case cloudflareError = "cloudflare_error"
    case trpcConflict = "trpc_conflict"

    static func extract(from response: HTTPURLResponse?) -> Self? {
        guard let response, response.statusCode == 409 else { return nil }
        let origin = response.value(forHTTPHeaderField: "cf-error-origin")?
            .trimmingCharacters(in: .whitespacesAndNewlines)
        let type = response.value(forHTTPHeaderField: "cf-error-type")?
            .trimmingCharacters(in: .whitespacesAndNewlines)
        guard origin != nil || type != nil else { return nil }
        guard let origin, !origin.isEmpty, let type, !type.isEmpty else { return .unknown }
        return type == "1001" ? .cloudflareDns1001 : .cloudflareError
    }
}

struct WhoopUploadResponse {
    let status: Int?
    let data: Data
    let responseURL: URL?
    let error: Error?

    private var acknowledgment: (data: [String: Any], insertedCount: Double)? {
        Self.parseAcknowledgment(data)
    }

    private static func parseAcknowledgment(
        _ data: Data
    ) -> (data: [String: Any], insertedCount: Double)? {
        guard data.count <= 65_536,
              let json = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any],
              let result = json["result"] as? [String: Any],
              let value = result["data"] as? [String: Any],
              let inserted = value["inserted"] as? NSNumber,
              CFGetTypeID(inserted) != CFBooleanGetTypeID(),
              inserted.doubleValue.isFinite, inserted.doubleValue >= 0,
              inserted.doubleValue.rounded() == inserted.doubleValue else { return nil }
        return (data: value, insertedCount: inserted.doubleValue)
    }

    var hasValidAcknowledgment: Bool {
        acknowledgment != nil
    }

    private func hasExactPercentEncodedRoute(_ expectedRoute: String) -> Bool {
        guard let responseURL,
              let parts = URLComponents(url: responseURL, resolvingAgainstBaseURL: false),
              parts.query == nil, parts.fragment == nil else { return false }
        return parts.percentEncodedPath == expectedRoute
    }

    private func matchesSensorRecordsReceipt(
        batchId: String, bufferInstanceId: String, expectedInsertedCount: Int
    ) -> Bool {
        guard expectedInsertedCount > 0,
              let acknowledgment,
              acknowledgment.insertedCount == Double(expectedInsertedCount),
              let receipt = acknowledgment.data["receipt"] as? [String: Any],
              receipt["batchId"] as? String == batchId,
              receipt["bufferInstanceId"] as? String == bufferInstanceId else { return false }
        return true
    }

    /// A complete matching receipt falls through to ordinary validation in
    /// the caller. Any other transport error retains the reservation for retry.
    func acceptsSensorRecordsReceipt(for batch: WhoopStoredBatch, validatedOrigin: String?) -> Bool {
        guard batch.stream == .sensorRecords,
              WhoopUploadOutcome.isNetworkConnectionLost(error),
              status == 200,
              validatedOrigin == batch.binding.serverURL,
              hasExactPercentEncodedRoute("/api/trpc/" + batch.stream.route),
              matchesSensorRecordsReceipt(
                batchId: batch.id, bufferInstanceId: batch.generation,
                expectedInsertedCount: batch.sampleCount)
        else { return false }
        return true
    }

    static func validatedOrigin(_ value: String) throws -> String {
        guard let parts = URLComponents(string: value), let host = parts.host, !host.isEmpty,
              parts.user == nil, parts.password == nil, parts.query == nil, parts.fragment == nil,
              parts.path.isEmpty || parts.path == "/" else {
            throw WhoopUploadError(message: "WHOOP server URL must be an HTTPS origin")
        }
        var allowed = parts.scheme?.lowercased() == "https"
        #if DEBUG
        allowed = allowed || (parts.scheme == "http" && ["localhost", "127.0.0.1", "::1"].contains(host))
        #endif
        guard allowed else { throw WhoopUploadError(message: "WHOOP server URL must use HTTPS") }
        var normalized = parts
        normalized.path = ""
        normalized.scheme = parts.scheme?.lowercased()
        normalized.host = host.lowercased()
        guard let origin = normalized.string else { throw WhoopUploadError(message: "Invalid WHOOP server origin") }
        return origin
    }

    var originString: String? {
        guard let responseURL,
              var parts = URLComponents(url: responseURL, resolvingAgainstBaseURL: false) else { return nil }
        parts.path = ""
        parts.query = nil
        parts.fragment = nil
        return parts.string
    }

    private var conflictErrorData: [String: Any]? {
        guard data.count <= 65_536,
              let json = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any],
              let error = json["error"] as? [String: Any],
              let dataObj = error["data"] as? [String: Any] else { return nil }
        return dataObj
    }

    func classifyConflictEvidence(
        expectedRoute: String,
        cloudflareMarker: WhoopUploadConflictEvidence?
    ) -> WhoopUploadConflictEvidence? {
        guard status == 409 else { return nil }
        let errorData = conflictErrorData
        if errorData?["code"] as? String == "CONFLICT" {
            guard cloudflareMarker == nil,
                  errorData?["path"] as? String == expectedRoute,
                  errorData?["httpStatus"] as? Int == 409,
                  hasExactPercentEncodedRoute("/api/trpc/" + expectedRoute) else {
                return .unknown
            }
            return .trpcConflict
        }
        return cloudflareMarker ?? .unknown
    }
}
