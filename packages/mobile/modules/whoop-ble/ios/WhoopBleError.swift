import Foundation

/// Errors reported by the native WHOOP BLE client.
public enum WhoopBleError: Error, LocalizedError, Sendable {
    case bluetoothUnavailable(state: String)
    case deviceNotFound(id: UUID)
    case connectionTimedOut
    case serviceDiscoveryFailed(String)
    case characteristicDiscoveryFailed(String)
    case serviceNotFound
    case characteristicsNotFound
    case notificationSubscriptionFailed(String)
    case disconnected(String?)
    case notReady(state: WhoopBleClientState)
    case connectionFailed(String)

    public var errorDescription: String? {
        switch self {
        case .bluetoothUnavailable(let state):
            "Bluetooth is not available (current state: \(state))."
        case .deviceNotFound(let id):
            "The WHOOP strap \(id.uuidString) is no longer available."
        case .connectionTimedOut:
            "The WHOOP strap connection timed out."
        case .serviceDiscoveryFailed(let detail):
            "WHOOP service discovery failed: \(detail)"
        case .characteristicDiscoveryFailed(let detail):
            "WHOOP characteristic discovery failed: \(detail)"
        case .serviceNotFound:
            "The connected device does not expose a supported WHOOP service."
        case .characteristicsNotFound:
            "The WHOOP strap is missing required command or data characteristics."
        case .notificationSubscriptionFailed(let detail):
            "WHOOP notification subscription failed: \(detail)"
        case .disconnected(let detail):
            detail.map { "The WHOOP strap disconnected: \($0)" }
                ?? "The WHOOP strap disconnected."
        case .notReady(let state):
            "The WHOOP strap is not ready to stream (current state: \(state.rawValue))."
        case .connectionFailed(let detail):
            "The WHOOP strap connection failed: \(detail)"
        }
    }

    public var recoverySuggestion: String? {
        switch self {
        case .bluetoothUnavailable:
            "Turn on Bluetooth and grant this app Bluetooth access, then try again."
        case .deviceNotFound:
            "Keep the strap nearby and connected to your iPhone, discover it again, then reconnect."
        case .connectionTimedOut, .disconnected, .connectionFailed:
            "Keep the strap nearby, verify Bluetooth is on, then reconnect."
        case .serviceDiscoveryFailed, .characteristicDiscoveryFailed:
            "Disconnect the strap, reconnect it, and try again."
        case .serviceNotFound, .characteristicsNotFound:
            "Verify that the selected device is a supported WHOOP strap and its firmware is current."
        case .notificationSubscriptionFailed:
            "Disconnect the strap, reconnect it, and start streaming again."
        case .notReady:
            "Wait for the connection to become ready, then start streaming again."
        }
    }
}
