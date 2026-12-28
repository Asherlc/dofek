import Foundation

public enum WhoopBleConnectionEvent: String, Sendable {
    case connected
    case disconnected
    case intentionallyDisconnected

    public static let name = Notification.Name("WhoopBle.connectionStateChanged")

    func post() {
        NotificationCenter.default.post(
            name: Self.name,
            object: nil,
            userInfo: ["state": rawValue]
        )
    }
}
