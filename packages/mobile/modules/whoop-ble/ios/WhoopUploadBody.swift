import Foundation

enum WhoopUploadBody {
    static func write(
        _ body: Data, to path: URL, gzipSupported: Bool, writeIntervalBegin: WhoopQueueWriteBegin?,
        reportCompressionError: (Error) -> Void
    ) throws -> (file: URL, isGzip: Bool) {
        var uploadBytes = body
        var isGzip = false
        if gzipSupported, body.count <= WhoopUploadStream.maxCompressedBodyBytes {
            do {
                let encoded = try WhoopUploadGzip.encode(body)
                if encoded.count < body.count {
                    uploadBytes = encoded
                    isGzip = true
                }
            } catch {
                reportCompressionError(error)
            }
        }
        let file = path.appendingPathExtension(isGzip ? "gz" : "json")
        // Always regenerate atomically from the immutable SQLite reservation.
        try measureWhoopQueueWrite(.writeUploadBody, begin: writeIntervalBegin) {
            try uploadBytes.write(to: file, options: .atomic)
            #if os(iOS)
            try FileManager.default.setAttributes(
                [.protectionKey: FileProtectionType.completeUntilFirstUserAuthentication], ofItemAtPath: file.path)
            #endif
        }
        return (file, isGzip)
    }

    static func existingCleanupFiles(in directory: URL, identity: String) -> [URL] {
        ["json", "gz"]
            .map { directory.appendingPathComponent(identity + "." + $0) }
            .filter { FileManager.default.fileExists(atPath: $0.path) }
    }
}
