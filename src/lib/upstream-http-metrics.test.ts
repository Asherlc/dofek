import { metrics } from "@opentelemetry/api";
import {
  AggregationTemporality,
  InMemoryMetricExporter,
  MeterProvider,
  PeriodicExportingMetricReader,
} from "@opentelemetry/sdk-metrics";
import { expect, it } from "vitest";
import { recordUpstreamHttpFailure } from "./upstream-http-metrics.ts";

it("records a terminal 5xx after telemetry starts later than the module import", async () => {
  const exporter = new InMemoryMetricExporter(AggregationTemporality.CUMULATIVE);
  const meterProvider = new MeterProvider({
    readers: [new PeriodicExportingMetricReader({ exporter })],
  });
  expect(metrics.setGlobalMeterProvider(meterProvider)).toBe(true);
  try {
    recordUpstreamHttpFailure(new Error("Upstream unavailable"), "fixture", "read", 503);
    await meterProvider.forceFlush();
    expect(exporter.getMetrics()[0]?.scopeMetrics[0]?.metrics[0]).toMatchObject({
      descriptor: { name: "external.http.server_errors" },
      dataPoints: [
        { value: 1, attributes: { service: "fixture", operation: "read", status_code: 503 } },
      ],
    });
  } finally {
    metrics.disable();
    await meterProvider.shutdown();
  }
});
