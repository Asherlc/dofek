import { type ConnectionOptions, Queue, QueueEvents } from "bullmq";
import {
  type WhoopAlarmJobData,
  type WhoopAlarmJobResult,
  whoopAlarmJobResultSchema,
} from "./process-whoop-alarm-job.ts";
import { getRedisCommandConnection, getRedisConnection } from "./queues.ts";

export const WHOOP_ALARM_QUEUE = "whoop-alarm";
const REQUEST_TIMEOUT_MS = 20_000;

let queue: Queue<WhoopAlarmJobData, WhoopAlarmJobResult> | undefined;
let events: QueueEvents | undefined;

export function createWhoopAlarmQueue(
  connection: ConnectionOptions = getRedisCommandConnection(),
): Queue<WhoopAlarmJobData, WhoopAlarmJobResult> {
  return new Queue(WHOOP_ALARM_QUEUE, { connection });
}

function getWhoopAlarmQueue(): Queue<WhoopAlarmJobData, WhoopAlarmJobResult> {
  queue ??= createWhoopAlarmQueue();
  return queue;
}

export async function enqueueWhoopAlarm(
  userId: string,
  operation: WhoopAlarmJobData["operation"],
): Promise<WhoopAlarmJobResult> {
  events ??= new QueueEvents(WHOOP_ALARM_QUEUE, { connection: getRedisConnection() });
  const alarmQueue = getWhoopAlarmQueue();
  // The upstream override is account-wide and depends on the preceding schedule state.
  await alarmQueue.setGlobalConcurrency(1);
  const job = await alarmQueue.add(
    operation.action,
    { userId, operation, expiresAt: Date.now() + REQUEST_TIMEOUT_MS },
    { removeOnComplete: { age: 60 }, removeOnFail: { age: 60 } },
  );
  return whoopAlarmJobResultSchema.parse(await job.waitUntilFinished(events, REQUEST_TIMEOUT_MS));
}
