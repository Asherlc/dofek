import CoreBluetooth
import Foundation
import SQLite3
import XCTest
@testable import WhoopBLE

final class TestWhoopCentralManager: WhoopBleCentralManaging {
    var state: CBManagerState = .poweredOn
    private(set) var isScanning = false
    private(set) var scanCount = 0

    func scanForPeripherals(withServices serviceUUIDs: [CBUUID]?, options: [String: Any]?) {
        isScanning = true
        scanCount += 1
    }
    func stopScan() { isScanning = false }
    func retrievePeripherals(withIdentifiers identifiers: [UUID]) -> [CBPeripheral] { [] }
    func retrieveConnectedPeripherals(withServices serviceUUIDs: [CBUUID]) -> [CBPeripheral] { [] }
    func connect(_ peripheral: CBPeripheral, options: [String: Any]?) { XCTFail("Unexpected peripheral connection") }
    func cancelPeripheralConnection(_ peripheral: CBPeripheral) { XCTFail("Unexpected peripheral cancellation") }
}

extension WhoopBleBackgroundUploaderTests {
    func setup(
        reportError: @escaping (Error) -> Void = { _ in },
        reportUploadOutcome: @escaping (WhoopUploadOutcome) -> Void = { _ in },
        removeBodyFile: @escaping (URL) throws -> Void = { try FileManager.default.removeItem(at: $0) },
        now: @escaping () -> Date = Date.init,
        monotonicNow: @escaping () -> ContinuousClock.Instant = { .now },
        writeIntervalBegin: WhoopQueueWriteBegin? = nil
    ) throws -> (WhoopBleBackgroundUploader, WhoopBleSampleStore, TestWhoopUploadTransport) {
        let directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        addTeardownBlock { try FileManager.default.removeItem(at: directory) }
        let store = try WhoopBleSampleStore(directory: directory)
        let transport = TestWhoopUploadTransport()
        let uploader = try WhoopBleBackgroundUploader(
            store: store, directory: directory.appendingPathComponent("bodies"), transport: transport,
            reportError: reportError, reportUploadOutcome: reportUploadOutcome,
            removeBodyFile: removeBodyFile, now: now, monotonicNow: monotonicNow,
            writeIntervalBegin: writeIntervalBegin
        )
        try uploader.configure(userId: "alice", serverURL: "https://example.com", token: "secret", headers: [:])
        return (uploader, store, transport)
    }

    func settle(_ uploader: WhoopBleBackgroundUploader) throws {
        // Reconciliation and delegate work return to the serial queue.
        for _ in 0..<4 { _ = try uploader.diagnostics() }
    }

    func restoredSetup(samples: [[String: Any]], prepareBodies: (URL) throws -> Void = { _ in }) throws
        -> (WhoopBleBackgroundUploader, WhoopBleSampleStore, TestWhoopUploadTransport) {
        let directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        addTeardownBlock { try FileManager.default.removeItem(at: directory) }
        let store = try WhoopBleSampleStore(directory: directory)
        try store.configure(WhoopUploadBinding(userId: "alice", serverURL: "https://example.com"))
        try store.append(deviceId: "a", samplesByStream: [.realtime: samples])
        let (batch, _) = try XCTUnwrap(store.reserve(stream: .realtime))
        let transport = TestWhoopUploadTransport()
        transport.tasks = [batch.generation + "." + batch.id]
        let uploader = try WhoopBleBackgroundUploader(
            store: store, directory: directory.appendingPathComponent("bodies"), transport: transport, reportError: { _ in })
        try prepareBodies(directory.appendingPathComponent("bodies"))
        return (uploader, store, transport)
    }
}

func assertUploaderCutoffStageOrder(_ stages: [String]) throws {
    let cancel = try XCTUnwrap(stages.firstIndex(of: "uploader_cancel_tasks"))
    let advance = try XCTUnwrap(stages.firstIndex(of: "uploader_advance_erasure_cutoff"))
    let purge = try XCTUnwrap(stages.firstIndex(of: "uploader_store_purge"))
    XCTAssertLessThan(cancel, advance)
    XCTAssertLessThan(advance, purge)
}

func uploaderCutoffBoundaryRows(_ cutoff: Date) -> [[String: Any]] {
    let formatter = ISO8601DateFormatter()
    return [-1.0, 0.0, 1.0].map {
        ["timestamp": formatter.string(from: cutoff.addingTimeInterval($0)), "heartRateBpm": 70]
    }
}

final class CleanupStageRecorder {
    private let lock = NSLock()
    private var stages: [WhoopCleanupStage] = []

    func append(_ stage: WhoopCleanupStage) { lock.withLock { stages.append(stage) } }
    var snapshot: [String] { lock.withLock { stages.map(\.name) } }
}

final class TestWhoopUploadTransport: WhoopUploadTransport {
    var onCompletion: WhoopUploadCompletion?
    var onFinishEvents: (() -> Void)?
    var tasks: [String] = []
    var attempts: [String: Int] = [:]
    var requests: [(URLRequest, URL, String)] = []
    var reconciliationCount = 0
    var delayCancellation = false
    var delayedCancellations: [() -> Void] = []
    var cancellations: [String] = []
    var beforeAllTasks: (() -> Void)?
    var afterAllTasks: (() -> Void)?
    var holdTaskSnapshot: ((@escaping () -> Void) -> Void)?
    var terminalResultPending = false
    func allTasks(_ completion: @escaping (Set<String>) -> Void) {
        reconciliationCount += 1
        beforeAllTasks?()
        let identities = Set(tasks)
        if let holdTaskSnapshot {
            holdTaskSnapshot { completion(identities) }
        } else {
            completion(identities)
        }
        afterAllTasks?()
    }
    func start(request: URLRequest, file: URL, identity: String, attempt: Int) -> Bool {
        guard !terminalResultPending else { return false }
        attempts[identity] = attempt
        if tasks.contains(identity),
           let previous = requests.last(where: { $0.2 == identity }), previous.0 == request { return true }
        if !tasks.contains(identity) { tasks.append(identity) }
        requests.append((request, file, identity))
        return true
    }
    func cancel(identity: String) {
        cancellations.append(identity)
        let cancel = { self.tasks.removeAll { $0 == identity }; self.attempts[identity] = nil }
        if delayCancellation { delayedCancellations.append(cancel) } else { cancel() }
    }
    func complete(
        _ index: Int,
        status: Int = 200,
        body: String = "{\"result\":{\"data\":{\"inserted\":0}}}",
        responseURL: URL? = nil,
        acceptsGzip: Bool = false,
        timing: WhoopUploadTiming? = nil,
        uploadAttempt: WhoopUploadAttempt? = nil,
        cloudflareMarker: WhoopUploadConflictEvidence? = nil,
        error: Error? = nil
    ) {
        let task = requests[index]
        guard requests.last(where: { $0.2 == task.2 })?.0 == task.0 else { return }
        tasks.removeAll { $0 == task.2 }
        onCompletion?(
            task.2,
            status,
            Data(body.utf8),
            WhoopUploadCompletionContext(
                attempt: attempts[task.2], responseURL: responseURL ?? task.0.url,
                taskIdentifier: index + 1, transportPath: "test", acceptsGzip: acceptsGzip,
                sentGzip: task.0.value(forHTTPHeaderField: "Content-Encoding") == "gzip",
                timing: timing, uploadAttempt: uploadAttempt, cloudflareMarker: cloudflareMarker
            ),
            error
        )
    }
    func fail(_ index: Int, error: Error = URLError(.unknown), uploadAttempt: WhoopUploadAttempt? = nil) {
        let task = requests[index]
        tasks.removeAll { $0 == task.2 }
        onCompletion?(
            task.2,
            nil,
            Data(),
            WhoopUploadCompletionContext(
                attempt: attempts[task.2], responseURL: nil, taskIdentifier: index + 1, transportPath: "test",
                uploadAttempt: uploadAttempt
            ),
            error
        )
    }
}

final class TestWhoopPeripheralConnection: WhoopBlePeripheralConnection {
    let identifier: UUID
    let name: String?
    var state: CBPeripheralState = .connected
    weak var delegate: CBPeripheralDelegate?
    var services: [CBService]?
    private let nativeSource: AnyObject?
    var notificationSource: AnyObject { nativeSource ?? self }
    private(set) var connections = 0
    private(set) var cancellations = 0
    private(set) var discoveredServices: [CBUUID]?
    private(set) var characteristicDiscoveries: [([CBUUID]?, CBService)] = []
    private(set) var notificationRequests: [(Bool, CBCharacteristic)] = []
    var onCancel: () -> Void = {}
    private(set) var reads: [CBCharacteristic] = []
    private(set) var writes: [(Data, CBCharacteristic, CBCharacteristicWriteType)] = []

    init(
        identifier: UUID = UUID(),
        name: String? = "WHOOP test peripheral",
        notificationSource: AnyObject? = nil
    ) {
        self.identifier = identifier
        self.name = name
        nativeSource = notificationSource
    }

    func connect() { connections += 1 }
    func cancelConnection() {
        cancellations += 1
        onCancel()
    }
    func discoverServices(_ serviceUUIDs: [CBUUID]?) { discoveredServices = serviceUUIDs }
    func discoverCharacteristics(_ characteristicUUIDs: [CBUUID]?, for service: CBService) {
        characteristicDiscoveries.append((characteristicUUIDs, service))
    }
    func setNotifyValue(_ enabled: Bool, for characteristic: CBCharacteristic) {
        notificationRequests.append((enabled, characteristic))
    }
    func readValue(for characteristic: CBCharacteristic) { reads.append(characteristic) }
    func writeValue(_ data: Data, for characteristic: CBCharacteristic, type: CBCharacteristicWriteType) {
        writes.append((data, characteristic, type))
    }
}

func capturedWhoopR18Data() throws -> Data {
    let url = try XCTUnwrap(Bundle.module.url(forResource: "imu-activation-capture", withExtension: "tsv", subdirectory: "fixtures"))
    let text = try String(contentsOf: url, encoding: .utf8)
    let hex = try XCTUnwrap(text.split(separator: "\n").compactMap { line -> String? in
        let value = String(line.split(separator: "\t").last ?? "")
        return value.count == 248 && value.dropFirst(16).hasPrefix("2f12") ? value : nil
    }.first)
    return try XCTUnwrap(Data(hexString: hex))
}

extension Data {
    init?(hexString: String) {
        let byteCount = hexString.count / 2
        var data = Data(capacity: byteCount)
        var index = hexString.startIndex
        for _ in 0..<byteCount {
            let nextIndex = hexString.index(index, offsetBy: 2)
            guard let byte = UInt8(hexString[index..<nextIndex], radix: 16) else { return nil }
            data.append(byte)
            index = nextIndex
        }
        self = data
    }
}

func makeRealtimeSample(timestampSeconds: UInt32) -> WhoopRealtimeDataSample {
    WhoopRealtimeDataSample(
        timestampSeconds: timestampSeconds,
        subSeconds: 0,
        heartRate: 60,
        rrIntervalMs: 1_000,
        quaternionW: 1,
        quaternionX: 0,
        quaternionY: 0,
        quaternionZ: 0,
        opticalBytes: Data(count: 18)
    )
}
/// Observe the real store connection without adding a test-only production API.
final class SQLiteWorkProbe {
    private let database: OpaquePointer

    private init(database: OpaquePointer) { self.database = database }

    var errorCode: Int32 { sqlite3_errcode(database) }

    var cacheWrites: Int {
        var current: Int32 = 0
        var highwater: Int32 = 0
        XCTAssertEqual(sqlite3_db_status(database, SQLITE_DBSTATUS_CACHE_WRITE, &current, &highwater, 0), SQLITE_OK)
        return Int(current)
    }

    func executeFixture(_ sql: String) throws {
        let result = sqlite3_exec(database, sql, nil, nil, nil)
        guard result == SQLITE_OK else {
            throw NSError(domain: "SQLiteFixture", code: Int(result), userInfo: [
                NSLocalizedDescriptionKey: String(cString: sqlite3_errmsg(database)),
            ])
        }
    }

    func integer(_ sql: String) throws -> Int {
        var statement: OpaquePointer?
        XCTAssertEqual(sqlite3_prepare_v2(database, sql, -1, &statement, nil), SQLITE_OK)
        let prepared = try XCTUnwrap(statement)
        defer { sqlite3_finalize(prepared) }
        XCTAssertEqual(sqlite3_step(prepared), SQLITE_ROW)
        return Int(sqlite3_column_int64(prepared, 0))
    }

    static func opening<T>(_ open: () throws -> T) throws -> (T, SQLiteWorkProbe) {
        let value = try open()
        // Borrow the handle only to instrument public calls. Apple does not
        // support process-global SQLite auto extensions for observing opens.
        let handle = Mirror(reflecting: value).children.first { $0.label == "database" }?.value
        let database = try XCTUnwrap(handle as? OpaquePointer)
        return (value, SQLiteWorkProbe(database: database))
    }

    func withDeniedVacuum<T>(_ operation: () throws -> T) rethrows -> T {
        XCTAssertEqual(sqlite3_set_authorizer(database, { _, action, _, _, _, _ in
            action == SQLITE_ATTACH ? SQLITE_DENY : SQLITE_OK
        }, nil), SQLITE_OK)
        defer { XCTAssertEqual(sqlite3_set_authorizer(database, nil, nil), SQLITE_OK) }
        return try operation()
    }

    func withDeniedSecureDeleteRestoration<T>(_ operation: () throws -> T) rethrows -> T {
        XCTAssertEqual(sqlite3_set_authorizer(database, { _, action, name, value, _, _ in
            guard action == SQLITE_PRAGMA, let name, let value else { return SQLITE_OK }
            return String(cString: name) == "secure_delete" && String(cString: value).uppercased() != "FAST"
                ? SQLITE_DENY : SQLITE_OK
        }, nil), SQLITE_OK)
        defer { XCTAssertEqual(sqlite3_set_authorizer(database, nil, nil), SQLITE_OK) }
        return try operation()
    }

    static func withReadSnapshot<T>(directory: URL, _ operation: () throws -> T) throws -> T {
        var handle: OpaquePointer?
        XCTAssertEqual(sqlite3_open_v2(directory.appendingPathComponent("samples.sqlite").path,
                                      &handle, SQLITE_OPEN_READONLY, nil), SQLITE_OK)
        let reader = try XCTUnwrap(handle)
        defer {
            XCTAssertEqual(sqlite3_exec(reader, "ROLLBACK", nil, nil, nil), SQLITE_OK)
            XCTAssertEqual(sqlite3_close(reader), SQLITE_OK)
        }
        try SQLiteWorkProbe(database: reader).executeFixture("BEGIN; SELECT COUNT(*) FROM samples")
        return try operation()
    }

    func withInstructionLimit<T>(_ limit: Int, _ operation: () throws -> T) rethrows -> T {
        let remaining = UnsafeMutablePointer<Int>.allocate(capacity: 1)
        remaining.initialize(to: limit)
        sqlite3_progress_handler(database, 1, { context in
            guard let context else { return 1 }
            let remaining = context.assumingMemoryBound(to: Int.self)
            remaining.pointee -= 1
            return remaining.pointee < 0 ? 1 : 0
        }, remaining)
        defer {
            sqlite3_progress_handler(database, 0, nil, nil)
            remaining.deinitialize(count: 1)
            remaining.deallocate()
        }
        return try operation()
    }
}

extension WhoopBleSampleStoreTests {
    var owner: WhoopUploadBinding { WhoopUploadBinding(userId: "alice", serverURL: "https://example.com") }
    func directory() throws -> URL {
        let url = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        addTeardownBlock { try FileManager.default.removeItem(at: url) }
        return url
    }
    func samples(_ seconds: [Int]) -> [[String: Any]] {
        seconds.map { ["timestamp": String(format: "2026-10-28T00:00:%02d.000Z", $0), "heartRateBpm": 70] }
    }

    func seedPersistedSamples(_ count: Int, stream: WhoopUploadStream, second: Int, probe: SQLiteWorkProbe) throws {
        let sample = samples([second])[0]
        let formatter = ISO8601DateFormatter()
        formatter.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        let timestamp = try XCTUnwrap(formatter.date(from: XCTUnwrap(sample["timestamp"] as? String)))
        let payload = try JSONSerialization.data(withJSONObject: sample, options: [.sortedKeys])
            .map { String(format: "%02x", $0) }.joined()
        // Restore a real persisted backlog without replaying its ingestion in
        // every query test and every isolated mutation. Public append is tested separately.
        try probe.executeFixture("""
            BEGIN IMMEDIATE;
            WITH RECURSIVE sequence(value) AS (
                VALUES(1) UNION ALL SELECT value + 1 FROM sequence LIMIT \(count)
            )
            INSERT INTO samples(stream, device, timestamp, payload)
                SELECT '\(stream.rawValue)', 'a', \(timestamp.timeIntervalSince1970), X'\(payload)' FROM sequence;
            UPDATE stats SET received = received + \(count) WHERE stream = '\(stream.rawValue)';
            COMMIT;
            """)
    }
}

extension WhoopBleBackgroundUploaderTests {
    func assertQueuedCredentialFailure(attemptFailure: Bool, replacementToken: String = "new") throws {
        let (uploader, _, transport) = try setup()
        try uploader.append(deviceId: "a", samplesByStream: [.realtime: rows])
        try uploader.flush(); try settle(uploader)
        transport.afterAllTasks = {
            transport.afterAllTasks = nil
            if attemptFailure {
                transport.fail(0, error: URLError(.networkConnectionLost))
            } else { transport.complete(0, status: 401) }
        }
        try uploader.configure(userId: "alice", serverURL: "https://example.com", token: replacementToken, headers: [:])
        try settle(uploader)
        XCTAssertEqual(transport.requests.count, 2)
        XCTAssertEqual(transport.requests.last?.0.value(forHTTPHeaderField: "Authorization"), "Bearer " + replacementToken)
        XCTAssertEqual(try uploader.diagnostics()["blockedUploadStreams"] as? [String], [])
        XCTAssertNil(try uploader.diagnostics()["lastUploadError"] as? String)
        transport.complete(1); try settle(uploader)
        XCTAssertEqual(try uploader.sampleCount(stream: .realtime), 0)
    }

    func obstructRemoval(at path: URL) throws {
        let manager = FileManager.default
        if manager.fileExists(atPath: path.path) { try manager.removeItem(at: path) }
        try manager.createDirectory(at: path, withIntermediateDirectories: true)
        try Data("retained projection".utf8).write(to: path.appendingPathComponent("body"))
        try manager.setAttributes([.posixPermissions: 0o500], ofItemAtPath: path.path)
        addTeardownBlock {
            if manager.fileExists(atPath: path.path) {
                try manager.setAttributes([.posixPermissions: 0o700], ofItemAtPath: path.path)
            }
        }
    }
}
