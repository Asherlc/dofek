import CoreBluetooth
import Foundation

enum WhoopBleFindSource: String {
    case activeConnection = "active_connection"
    case systemConnected = "system_connected"
    case scan
}

struct WhoopBleServiceDiscovery {
    let result: String
    let serviceCount: Int?
    let requestedServiceUUIDs: [String]
    let lastFindSource: WhoopBleFindSource?

    init(services: [CBService]?, lastFindSource: WhoopBleFindSource?) {
        self.lastFindSource = lastFindSource
        serviceCount = services?.count
        result = serviceCount.map { $0 == 0 ? "empty" : "returned" } ?? "unavailable"
        requestedServiceUUIDs = WhoopBleConstants.connectionServiceUUIDs
            .filter { uuid in services?.contains { $0.uuid == uuid } == true }
            .map(\.uuidString)
            .sorted()
    }
}

/// Queue-confined metadata journal. No samples, packet bytes, or credentials are accepted.
final class WhoopBleConnectionDiagnostics {
    private static let historyKey = "com.dofek.whoop-ble.connection-diagnostics"
    private static let capacity = 64
    private let diagnosticDefaults: UserDefaults
    private let now: () -> Date
    private let nativeSessionId = UUID().uuidString
    private let processId = Int(ProcessInfo.processInfo.processIdentifier)
    private let formatter: ISO8601DateFormatter
    private var events: [[String: Any]]
    private var overflowCount: Int
    var lastFindResult: (id: UUID, source: WhoopBleFindSource)?

    init(diagnosticDefaults: UserDefaults = .standard, now: @escaping () -> Date = Date.init) {
        self.diagnosticDefaults = diagnosticDefaults
        self.now = now
        formatter = ISO8601DateFormatter()
        formatter.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        let retained = diagnosticDefaults.dictionary(forKey: Self.historyKey)
        events = retained?["events"] as? [[String: Any]] ?? []
        overflowCount = retained?["overflowCount"] as? Int ?? 0
    }

    var payload: [String: Any] {
        ["events": events, "overflowCount": overflowCount]
    }

    func record(
        event: String,
        connectionState: String,
        centralState: String,
        reconnectIntent: Bool,
        peripheralId: String? = nil,
        error: Error? = nil,
        reason: String? = nil,
        previousConnectionState: String? = nil,
        restoredPeripheralCount: Int? = nil,
        serviceDiscovery: WhoopBleServiceDiscovery? = nil
    ) {
        var entry: [String: Any] = [
            "eventId": UUID().uuidString,
            "occurredAt": formatter.string(from: now()),
            "nativeSessionId": nativeSessionId,
            "processId": processId,
            "event": event,
            "connectionState": connectionState,
            "centralState": centralState,
            "reconnectIntent": reconnectIntent,
        ]
        entry["peripheralId"] = peripheralId.flatMap { UUID(uuidString: $0)?.uuidString }
        entry["reason"] = reason
        entry["previousConnectionState"] = previousConnectionState
        entry["restoredPeripheralCount"] = restoredPeripheralCount
        entry["serviceDiscoveryResult"] = serviceDiscovery?.result
        entry["discoveredServiceCount"] = serviceDiscovery?.serviceCount
        entry["discoveredRequestedServiceUUIDs"] = serviceDiscovery?.requestedServiceUUIDs
        entry["lastFindSource"] = serviceDiscovery?.lastFindSource?.rawValue
        if let error = error as NSError? {
            entry["errorDomain"] = error.domain
            entry["errorCode"] = error.code
            entry["errorDescription"] = error.localizedDescription
        }
        events.append(entry)
        if events.count > Self.capacity {
            let excess = events.count - Self.capacity
            events.removeFirst(excess)
            overflowCount += excess
        }
        diagnosticDefaults.set(payload, forKey: Self.historyKey)
    }

    func clear() {
        events.removeAll()
        overflowCount = 0
        lastFindResult = nil
        diagnosticDefaults.removeObject(forKey: Self.historyKey)
    }
}
