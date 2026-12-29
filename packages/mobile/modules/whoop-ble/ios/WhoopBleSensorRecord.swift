import Foundation

/// Retain the wire record once; new measurement interpretation belongs to the server.
struct WhoopBleSensorRecord {
    let payload: [String: Any]
    let sourceTime: TimeInterval?

    private static let hexDigits = Array("0123456789abcdef".utf8)

    /// This history layout can be retained in the outbox with a verified source clock for erasure.
    static func hasCapturedR18Layout(_ frame: WhoopFrame) -> Bool {
        frame.rawData.count == 124 && frame.packetType == WhoopBleConstants.packetTypeHistoricalData
            && frame.recordType == 18 && frame.payload[2] == 0x80
    }

    static func hasCapturedHistoricalLayout(_ frame: WhoopFrame) -> Bool {
        frame.hasFormatOneHeader && (hasCapturedR18Layout(frame) || frame.isHistoricalR21
            || (frame.packetType == WhoopBleConstants.packetTypeHistoricalData && frame.recordType == 26
                && frame.rawData.count == 88 && frame.payload[2] == 0x80))
    }

    private static func isImuPacket(_ frame: WhoopFrame) -> Bool {
        frame.rawData.count >= 13 && frame.hasFormatOneHeader
            && (frame.packetType == WhoopBleConstants.packetTypeRealtimeIMU
                || frame.isHistoricalImuPacket
                || (frame.packetType == WhoopBleConstants.packetTypeRealtimeRawData && frame.recordType == 21))
    }

    static func serialize(
        frame: WhoopFrame, deviceInfo: [String: String], receivedAt: Date = Date()
    ) -> Self? {
        let isImu = isImuPacket(frame)
        let fullRealtime = frame.packetType == 40 && frame.payload.count >= WhoopBleConstants.realtimeDataMinPayloadSize
        let additionalSensor = [UInt8(43), 47].contains(frame.packetType) && ![UInt8(16), 17, 21].contains(frame.recordType)
        guard isImu || ((fullRealtime || additionalSensor) && frame.rawData.count >= 14),
              let frameHex = encodeHex(frame.rawData) else {
            return nil
        }
        let formatter = ISO8601DateFormatter()
        formatter.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        // The parsed payload includes the checksum. Both clock fields must precede it.
        let hasImuClock = isImu && frame.payload.count >= 17
        let sourceTime = frame.dataTimestamp > 0 && (hasCapturedHistoricalLayout(frame) || hasImuClock)
            ? TimeInterval(frame.dataTimestamp) + TimeInterval(frame.subSeconds) / 32_768
            : nil
        return Self(payload: [
            "captureId": UUID().uuidString,
            "timestamp": formatter.string(from: receivedAt),
            "frameHex": frameHex,
            "deviceInfo": deviceInfo,
        ], sourceTime: sourceTime)
    }

    private static func encodeHex(_ frame: Data) -> String? {
        var bytes: [UInt8] = []
        bytes.reserveCapacity(frame.count * 2)
        for byte in frame {
            bytes.append(hexDigits[Int(byte >> 4)])
            bytes.append(hexDigits[Int(byte & 0x0F)])
        }
        return String(bytes: bytes, encoding: .ascii)
    }
}
