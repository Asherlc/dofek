import Foundation

extension WhoopBleSampleStore {
    static let managedHistoryKeyPrefix = "managed-history:"
    static let fullHistoryKeyPrefix = "full-history:"

    func fullHistoryPreference(for peripheralId: UUID) throws -> WhoopBleFullHistoryPreference? {
        try synchronized {
            try metadata(Self.fullHistoryKeyPrefix + peripheralId.uuidString)
                .flatMap(WhoopBleFullHistoryPreference.init(rawValue:))
        }
    }

    func setFullHistoryPreference(
        _ preference: WhoopBleFullHistoryPreference?, for peripheralId: UUID
    ) throws {
        try transaction {
            guard try readBinding() != nil else {
                throw StoreError("Configure an authenticated WHOOP account before changing motion recording")
            }
            let key = Self.fullHistoryKeyPrefix + peripheralId.uuidString
            if let preference {
                try setMetadata(key, preference.rawValue)
            } else {
                try execute("DELETE FROM metadata WHERE key = ?", [key])
            }
        }
    }

    func isManagedHistoryEnabled(for peripheralId: UUID) throws -> Bool {
        try synchronized {
            try metadata(Self.managedHistoryKeyPrefix + peripheralId.uuidString) == "1"
        }
    }

    func setManagedHistoryEnabled(_ enabled: Bool, for peripheralId: UUID) throws {
        try transaction {
            guard try readBinding() != nil else {
                throw StoreError("Configure an authenticated WHOOP account before changing history sync")
            }
            let key = Self.managedHistoryKeyPrefix + peripheralId.uuidString
            if enabled {
                try setMetadata(key, "1")
            } else {
                try execute("DELETE FROM metadata WHERE key = ?", [key])
            }
        }
    }
}
