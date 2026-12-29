import CoreBluetooth
import Foundation

extension WhoopBleConnectionManager {
    func recordConnectionEvent(
        _ event: String,
        peripheralId: String? = nil,
        error: Error? = nil,
        reason: String? = nil,
        previousConnectionState: String? = nil,
        restoredPeripheralCount: Int? = nil,
        serviceDiscovery: WhoopBleServiceDiscovery? = nil,
        scan: WhoopBleScanDiagnostics? = nil,
        historySummary: [String: Any]? = nil,
        captureSummary: [String: Any]? = nil
    ) {
        connectionDiagnostics.record(
            event: event, connectionState: state.rawValue, centralState: centralState,
            reconnectIntent: autoReconnect,
            peripheralId: peripheralId ?? connectedPeripheral?.identifier.uuidString,
            error: error, reason: reason, previousConnectionState: previousConnectionState,
            restoredPeripheralCount: restoredPeripheralCount,
            serviceDiscovery: serviceDiscovery,
            scan: scan,
            historySummary: historySummary,
            captureSummary: captureSummary
        )
    }
}

enum WhoopBleFindSource: String {
    case activeConnection = "active_connection"
    case retainedPeripheral = "retained_peripheral"
    case systemConnected = "system_connected"
    case scan
}

struct WhoopBleScanDiagnostics {
    let serviceUUIDs = WhoopBleConstants.allServiceUUIDs.map(\.uuidString)
    let advertisedWhoopServiceUUIDs: [String]?

    init(advertisedServices: [CBUUID]? = nil) {
        advertisedWhoopServiceUUIDs = advertisedServices.map { services in
            WhoopBleConstants.allServiceUUIDs.filter { services.contains($0) }.map(\.uuidString)
        }
    }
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
    #if os(watchOS)
    private static let receiver = "apple_watch"
    #else
    private static let receiver = "iphone"
    #endif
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
        serviceDiscovery: WhoopBleServiceDiscovery? = nil,
        scan: WhoopBleScanDiagnostics? = nil,
        historySummary: [String: Any]? = nil,
        captureSummary: [String: Any]? = nil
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
            "receiver": Self.receiver,
        ]
        entry["peripheralId"] = peripheralId.flatMap { UUID(uuidString: $0)?.uuidString }
        entry["reason"] = reason
        entry["previousConnectionState"] = previousConnectionState
        entry["restoredPeripheralCount"] = restoredPeripheralCount
        entry["serviceDiscoveryResult"] = serviceDiscovery?.result
        entry["discoveredServiceCount"] = serviceDiscovery?.serviceCount
        entry["discoveredRequestedServiceUUIDs"] = serviceDiscovery?.requestedServiceUUIDs
        entry["lastFindSource"] = serviceDiscovery?.lastFindSource?.rawValue
        entry["scanServiceUUIDs"] = scan?.serviceUUIDs
        entry["advertisedWhoopServiceUUIDs"] = scan?.advertisedWhoopServiceUUIDs
        if let historySummary {
            entry["historySummary"] = historySummary
        }
        if let captureSummary {
            entry["captureSummary"] = Self.propertyListSummary(captureSummary)
        }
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

    /// Drop retained reconnect summaries without discarding generic connection
    /// events. Used when the account/server binding is replaced or history is
    /// disabled; full account erasure still uses `clear()`.
    func removeHistorySummaries() {
        let retained = events.filter {
            let event = $0["event"] as? String
            return event != "history_reconnect_summary" && event != "capture_kind_summary"
        }
        guard retained.count != events.count else { return }
        events = retained
        diagnosticDefaults.set(payload, forKey: Self.historyKey)
    }

    func clear() {
        events.removeAll()
        overflowCount = 0
        lastFindResult = nil
        diagnosticDefaults.removeObject(forKey: Self.historyKey)
    }

    private static func propertyListSummary(_ summary: [String: Any]) -> [String: Any] {
        summary.filter { _, value in !(value is NSNull) }
    }
}
