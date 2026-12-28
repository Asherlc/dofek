import Foundation

enum WhoopUploadRequest {
    static func validatedOrigin(
        _ serverURL: String, userId: String, token: String, headers: [String: String]
    ) throws -> String {
        let origin = try WhoopUploadResponse.validatedOrigin(serverURL)
        guard !userId.isEmpty, !token.isEmpty, !token.contains("\r"), !token.contains("\n") else {
            throw WhoopUploadError(message: "WHOOP upload requires a user ID and session token")
        }
        let forbidden = Set([
            "authorization", "host", "cookie", "content-length", "content-type", "content-encoding", "connection", "transfer-encoding",
        ])
        guard headers.allSatisfy({
            !forbidden.contains($0.key.lowercased()) && !$0.key.contains("\r") && !$0.key.contains("\n") &&
                !$0.value.contains("\r") && !$0.value.contains("\n")
        }) else {
            throw WhoopUploadError(message: "WHOOP upload headers contain a reserved or invalid header")
        }
        return origin
    }

    struct Submission {
        let serverURL: String
        let route: String
        let token: String
        let headers: [String: String]
        let body: Data
        let directory: URL
        let identity: String
        let gzipSupported: Bool
        let writeIntervalBegin: WhoopQueueWriteBegin?
        let reportCompressionError: (Error) -> Void
    }

    static func prepare(_ submission: Submission) throws -> (request: URLRequest, file: URL, uploadBytes: Int) {
        guard let url = URL(string: submission.serverURL + "/api/trpc/" + submission.route) else {
            throw WhoopUploadError(message: "Invalid WHOOP upload URL")
        }
        var request = URLRequest(url: url)
        request.httpMethod = "POST"
        for (name, value) in submission.headers { request.setValue(value, forHTTPHeaderField: name) }
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.setValue("Bearer " + submission.token, forHTTPHeaderField: "Authorization")
        let (file, isGzip, uploadBytes) = try WhoopUploadBody.write(
            submission.body, to: submission.directory.appendingPathComponent(submission.identity),
            gzipSupported: submission.gzipSupported, writeIntervalBegin: submission.writeIntervalBegin,
            reportCompressionError: submission.reportCompressionError)
        if isGzip { request.setValue("gzip", forHTTPHeaderField: "Content-Encoding") }
        return (request, file, uploadBytes)
    }
}
