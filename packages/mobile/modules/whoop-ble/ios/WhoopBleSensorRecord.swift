import Foundation

/// Retain the wire record once; new measurement interpretation belongs to the server.
enum WhoopBleSensorRecord {
    private static let hexDigits = Array("0123456789abcdef".utf8)

    /// This history layout can be retained in the outbox with a verified source clock for erasure.
    static func hasCapturedR18Layout(_ frame: WhoopFrame) -> Bool {
        frame.rawData.count == 124 && frame.packetType == WhoopBleConstants.packetTypeHistoricalData
            && frame.recordType == 18 && frame.payload[2] == 0x80
    }

    private static func isImuPacket(_ frame: WhoopFrame) -> Bool {
        guard frame.rawData.count >= 13, frame.rawData[1] == 1 else { return false }
        return frame.packetType == WhoopBleConstants.packetTypeRealtimeIMU
            || frame.packetType == WhoopBleConstants.packetTypeHistoricalIMU
            || (frame.packetType == WhoopBleConstants.packetTypeRealtimeRawData && frame.recordType == 21)
    }

    /// Erasure covers both observation time and a capture-backed source clock.
    static func erasureTime(sample: [String: Any], receivedAt: Date) -> TimeInterval {
        let receiptTime = receivedAt.timeIntervalSince1970
        guard let hex = sample["frameHex"] as? String else { return receiptTime }
        // A complete source clock needs the 8-byte header, 13-byte body prefix and 4-byte checksum.
        let hexCount = hex.count
        guard hexCount >= 50, hexCount.isMultiple(of: 2) else { return receiptTime }
        let packet = hex.dropFirst(16).prefix(4)
        guard hexCount == 248 || packet.hasPrefix("33") || packet.hasPrefix("34") || packet == "2b15" else {
            return receiptTime
        }
        var data = Data()
        data.reserveCapacity(hexCount / 2)
        var index = hex.startIndex
        while index < hex.endIndex {
            let end = hex.index(index, offsetBy: 2)
            guard let byte = UInt8(hex[index..<end], radix: 16) else { return receiptTime }
            data.append(byte)
            index = end
        }
        guard let frame = WhoopBleFrameParser.parseFrame(data), frame.rawData.count == data.count else {
            return receiptTime
        }
        // The parser's payload includes the checksum. Only use the clock if both fields precede it.
        guard hasCapturedR18Layout(frame) || (isImuPacket(frame) && frame.payload.count >= 17 && frame.dataTimestamp > 0) else {
            return receiptTime
        }
        let sourceTime = TimeInterval(frame.dataTimestamp) + TimeInterval(frame.subSeconds) / 32_768
        return min(receiptTime, sourceTime)
    }

    static func serialize(frame: WhoopFrame, deviceInfo: [String: String], receivedAt: Date = Date()) -> [String: Any]? {
        let fullRealtime = frame.packetType == 40 && frame.payload.count >= WhoopBleConstants.realtimeDataMinPayloadSize
        let additionalSensor = [UInt8(43), 47].contains(frame.packetType) && ![UInt8(16), 17, 21].contains(frame.recordType)
        guard isImuPacket(frame) || ((fullRealtime || additionalSensor) && frame.rawData.count >= 14),
              let frameHex = encodeHex(frame.rawData) else {
            return nil
        }
        let formatter = ISO8601DateFormatter()
        formatter.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        return [
            "captureId": UUID().uuidString,
            "timestamp": formatter.string(from: receivedAt),
            "frameHex": frameHex,
            "deviceInfo": deviceInfo,
        ]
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
