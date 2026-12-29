import { Kafka } from "kafkajs";
import { captureException } from "../lib/error-reporting.ts";
import {
  createMetricStreamBatchCompletedEvent,
  createMetricStreamBatchPartitionKey,
  createMetricStreamDeletedEvent,
  createMetricStreamEvent,
  type MetricStreamDeleteScopeInput,
  type MetricStreamEventV2,
  type MetricStreamProcessingContext,
  type MetricStreamRowInput,
} from "./events.ts";
import type {
  MetricStreamEventPublisher,
  MetricStreamPublishOptions,
  MetricStreamReplacementPublishResult,
} from "./publisher.ts";
import { type MetricStreamRoute, metricStreamTopicForRoute } from "./routes.ts";

export interface KafkaProducerMessage {
  key: string;
  value: string;
}

/**
 * Conservative bound for one encoded record batch, kept under Apache Kafka's
 * `max.message.bytes` (1 MiB default). One send can batch several records for a
 * partition, so count the fixed batch bytes and per-record framing as well as
 * UTF-8 key and value bytes.
 * See https://kafka.apache.org/44/implementation/message-format/.
 */
const MAX_RECORD_BATCH_BYTES = 900_000;
const KAFKA_BATCH_FIXED_BYTES = 61;
const KAFKA_RECORD_FRAMING_BYTES = 32;

export interface KafkaProducerSendInput {
  topic: string;
  messages: KafkaProducerMessage[];
}

export interface KafkaProducerLike {
  connect(): Promise<void>;
  disconnect(): Promise<void>;
  send(input: KafkaProducerSendInput): Promise<unknown>;
}

export class KafkaMetricStreamEventPublisher implements MetricStreamEventPublisher {
  readonly #producer: KafkaProducerLike;
  readonly #topic: string;

  constructor(producer: KafkaProducerLike, topic: string) {
    if (topic.length === 0) {
      throw new Error("METRIC_STREAM_TOPIC must not be empty");
    }
    this.#producer = producer;
    this.#topic = topic;
  }

  /**
   * Send messages in chunks that each stay under the batch byte bound. One send
   * can batch several records for a partition, so `max.message.bytes` applies to
   * the whole encoded batch, not one value. High-rate sources (e.g. HealthKit
   * IMU sample bursts) and the historical backfill can exceed that, so split
   * into ordered sends. Chunks preserve input order, so callers relying on
   * ordering (e.g. a delete before its replacements on the same partition key)
   * stay correct. Size-check every record before sending any chunk, so a late
   * oversized record cannot publish a partial replace.
   */
  async #sendChunked(messages: readonly KafkaProducerMessage[]): Promise<void> {
    const chunks: KafkaProducerMessage[][] = [];
    let chunk: KafkaProducerMessage[] = [];
    let chunkBytes = KAFKA_BATCH_FIXED_BYTES;
    for (const [index, message] of messages.entries()) {
      const messageBytes =
        KAFKA_RECORD_FRAMING_BYTES +
        Buffer.byteLength(message.key, "utf8") +
        Buffer.byteLength(message.value, "utf8");
      const singleRecordBatchBytes = KAFKA_BATCH_FIXED_BYTES + messageBytes;
      if (singleRecordBatchBytes > MAX_RECORD_BATCH_BYTES) {
        // A single Kafka message is atomic — it can't be split across sends, so
        // one over the cap can never be published. Fail before sending anything
        // with its measured size and a bounded key prefix for operators.
        throw new Error(
          `metric stream message #${index + 1} key ${JSON.stringify(message.key.slice(0, 120))} is ${singleRecordBatchBytes} bytes, over the ${MAX_RECORD_BATCH_BYTES}-byte produce limit`,
        );
      }
      if (chunk.length > 0 && chunkBytes + messageBytes > MAX_RECORD_BATCH_BYTES) {
        chunks.push(chunk);
        chunk = [];
        chunkBytes = KAFKA_BATCH_FIXED_BYTES;
      }
      chunk.push(message);
      chunkBytes += messageBytes;
    }
    if (chunk.length > 0) {
      chunks.push(chunk);
    }
    for (const queuedChunk of chunks) {
      await this.#producer.send({ topic: this.#topic, messages: queuedChunk });
    }
  }

  async publishRows(
    rows: readonly MetricStreamRowInput[],
    options: MetricStreamPublishOptions,
  ): Promise<MetricStreamEventV2[]> {
    const events = rows.map((row) => createMetricStreamEvent(row, options.operationRevision));
    if (events.length === 0) {
      return [];
    }

    const partitionKey = options.processing
      ? (options.partitionKey ?? createMetricStreamBatchPartitionKey(options.processing))
      : options.partitionKey;
    const processingMarker = options.processing
      ? createMetricStreamBatchCompletedEvent(options.processing, events.length, partitionKey)
      : undefined;

    await this.#sendChunked([
      ...events.map((event) => ({
        key: partitionKey ?? event.id,
        value: JSON.stringify(event),
      })),
      ...(processingMarker
        ? [{ key: processingMarker.partitionKey, value: JSON.stringify(processingMarker) }]
        : []),
    ]);

    return events;
  }

  async replaceRows(
    scope: MetricStreamDeleteScopeInput,
    rows: readonly MetricStreamRowInput[],
    operationRevision: string,
    processing?: MetricStreamProcessingContext,
  ): Promise<MetricStreamReplacementPublishResult> {
    const deleted = createMetricStreamDeletedEvent(scope, operationRevision);
    const events = rows.map((row) => createMetricStreamEvent(row, operationRevision));
    const processingMarker = processing
      ? createMetricStreamBatchCompletedEvent(processing, events.length + 1, deleted.partitionKey)
      : undefined;

    // Delete event first, then replacements — all on the same partition key, so
    // chunking into multiple ordered requests preserves delete-before-insert.
    await this.#sendChunked([
      { key: deleted.partitionKey, value: JSON.stringify(deleted) },
      ...events.map((event) => ({
        key: deleted.partitionKey,
        value: JSON.stringify(event),
      })),
      ...(processingMarker
        ? [{ key: deleted.partitionKey, value: JSON.stringify(processingMarker) }]
        : []),
    ]);

    return { deleted, rows: events };
  }

  async disconnect(): Promise<void> {
    await this.#producer.disconnect();
  }
}

const metricStreamPublisherPromises = new Map<string, Promise<KafkaMetricStreamEventPublisher>>();

export function getDefaultMetricStreamEventPublisher(): Promise<MetricStreamEventPublisher> {
  return createKafkaMetricStreamEventPublisherForRoute("live");
}

function readRequiredEnvironmentValue(env: NodeJS.ProcessEnv, key: "REDPANDA_BROKERS"): string {
  const value = env[key];
  if (!value) {
    throw new Error(`${key} is required`);
  }
  return value;
}

export async function createKafkaMetricStreamEventPublisherForRoute(
  route: MetricStreamRoute,
  env: NodeJS.ProcessEnv = process.env,
): Promise<KafkaMetricStreamEventPublisher> {
  const topic = metricStreamTopicForRoute(route, env);
  const brokers = readRequiredEnvironmentValue(env, "REDPANDA_BROKERS")
    .split(",")
    .map((broker) => broker.trim())
    .filter((broker) => broker.length > 0);
  if (brokers.length === 0) {
    throw new Error("REDPANDA_BROKERS must contain at least one broker");
  }

  const publisherCacheKey = JSON.stringify([route, topic, brokers]);
  let publisherPromise = metricStreamPublisherPromises.get(publisherCacheKey);
  if (!publisherPromise) {
    publisherPromise = (async () => {
      const kafka = new Kafka({
        brokers,
        clientId: "dofek-metric-stream-producer",
      });
      const producer = kafka.producer();
      await producer.connect();
      return new KafkaMetricStreamEventPublisher(producer, topic);
    })();
    metricStreamPublisherPromises.set(publisherCacheKey, publisherPromise);
    void publisherPromise.catch((error: unknown) => {
      if (metricStreamPublisherPromises.get(publisherCacheKey) === publisherPromise) {
        metricStreamPublisherPromises.delete(publisherCacheKey);
      }
      captureException(error, {
        tags: {
          metricStreamProducer: "redpanda",
          metricStreamFailure: "publisher-connect",
        },
      });
    });
  }
  return publisherPromise;
}
