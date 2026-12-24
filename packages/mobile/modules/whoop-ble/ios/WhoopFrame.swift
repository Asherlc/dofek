import Foundation

/// A validated complete frame plus the existing parsed header fields.
struct WhoopFrame {
    let packetType: UInt8
    let recordType: UInt8
    let dataTimestamp: UInt32
    let subSeconds: UInt16
    let payload: Data
    let rawData: Data

    var hasFormatOneHeader: Bool {
        rawData.count >= WhoopBleConstants.maverickHeaderSize && rawData[rawData.startIndex + 1] == 1
    }

    var isHistoricalR21: Bool {
        packetType == WhoopBleConstants.packetTypeHistoricalData && recordType == 21
            && hasFormatOneHeader && payload.count == 1236 && payload[2] == 0x80
    }

    var isHistoricalImuPacket: Bool {
        packetType == WhoopBleConstants.packetTypeHistoricalIMU || isHistoricalR21
    }

    var isLiveImuPacket: Bool {
        packetType == WhoopBleConstants.packetTypeRealtimeIMU
            || (packetType == WhoopBleConstants.packetTypeRealtimeRawData && recordType == 21)
    }

    /// A metadata frame that passes the same length checks the history
    /// offload applies before acting on it. Classification only; it sends
    /// nothing and reads no replay state.
    enum MetadataMarker {
        case start
        case end
        case complete
    }

    var metadataMarker: MetadataMarker? {
        guard packetType == WhoopBleConstants.packetTypeMetadata,
              hasFormatOneHeader, payload.count >= 7 else { return nil }
        switch payload[2] {
        case 1: return payload.count == 44 ? .start : nil
        case 2: return payload.count == 28 ? .end : nil
        case 3: return .complete
        default: return nil
        }
    }

    init(packetType: UInt8, recordType: UInt8, dataTimestamp: UInt32, subSeconds: UInt16,
         payload: Data, rawData: Data = Data()) {
        self.packetType = packetType; self.recordType = recordType
        self.dataTimestamp = dataTimestamp; self.subSeconds = subSeconds
        self.payload = payload; self.rawData = rawData
    }
}
