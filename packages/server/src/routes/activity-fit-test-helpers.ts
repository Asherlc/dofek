import { Encoder, Profile, Utils } from "@garmin/fitsdk";

export function syntheticFit(
  type: "activity" | "weight" = "activity",
  heartRate = 110,
  includeSampleTimestamp = true,
): Buffer {
  const timestamp = Utils.convertDateToDateTime(new Date("2026-07-01T12:00:00Z"));
  const sampleTimestamp = includeSampleTimestamp ? { timestamp } : {};
  const encoder = new Encoder();
  encoder.writeMesg({ mesgNum: Profile.MesgNum.FILE_ID, type, timeCreated: timestamp });
  if (type === "activity") {
    encoder.writeMesg({ mesgNum: Profile.MesgNum.RECORD, ...sampleTimestamp, heartRate });
    encoder.writeMesg({
      mesgNum: Profile.MesgNum.SESSION,
      startTime: timestamp,
      timestamp: timestamp + 60,
      totalElapsedTime: 60,
      sport: "cycling",
    });
  } else {
    encoder.writeMesg({ mesgNum: Profile.MesgNum.WEIGHT_SCALE, ...sampleTimestamp, weight: 72 });
  }
  return Buffer.from(encoder.close());
}
