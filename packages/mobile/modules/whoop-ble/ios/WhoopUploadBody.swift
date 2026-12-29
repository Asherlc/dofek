import Foundation

enum WhoopUploadBody {
    static func removeAll(in directory: URL) throws {
        for file in try FileManager.default.contentsOfDirectory(at: directory, includingPropertiesForKeys: nil) {
            try FileManager.default.removeItem(at: file)
        }
    }

    static func write(
        _ body: Data, to path: URL, gzipSupported: Bool, writeIntervalBegin: WhoopQueueWriteBegin?,
        reportCompressionError: (Error) -> Void
    ) throws -> (file: URL, isGzip: Bool, uploadBytes: Int) {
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
        return (file, isGzip, uploadBytes.count)
    }

    static func removeRetiredBodies(in directory: URL, identity: String, remove: (URL) throws -> Void) -> Error? {
        var cleanupError: Error?
        for file in existingCleanupFiles(in: directory, identity: identity) {
            do { try remove(file) } catch { cleanupError = error }
        }
        return cleanupError
    }

    static func removeOrphanedBodies(in directory: URL, known: Set<String>, reportError: (Error) -> Void) {
        do {
            for file in try FileManager.default.contentsOfDirectory(at: directory, includingPropertiesForKeys: nil)
            where !known.contains(file.deletingPathExtension().lastPathComponent) {
                do { try FileManager.default.removeItem(at: file) } catch { reportError(error) }
            }
        } catch { reportError(error) }
    }

    static func existingCleanupFiles(in directory: URL, identity: String) -> [URL] {
        ["json", "gz"]
            .map { directory.appendingPathComponent(identity + "." + $0) }
            .filter { FileManager.default.fileExists(atPath: $0.path) }
    }
}
