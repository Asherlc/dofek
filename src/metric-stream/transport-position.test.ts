import { beforeEach, describe, expect, it, vi } from "vitest";
import type { MetricStreamPosition } from "./transport-position.ts";

let subject: typeof import("./transport-position.ts");
beforeEach(async () => {
  vi.resetModules();
  subject = await import("./transport-position.ts");
});

const base: MetricStreamPosition = {
  transport: "kafka",
  epoch: "epoch-1",
  topic: "metric-stream-live-v2",
  partition: 0,
  offset: "10",
};

describe("metricStreamPositionSchema", () => {
  it("accepts kafka offset positions", () => {
    expect(subject.metricStreamPositionSchema.parse(base)).toEqual(base);
  });

  it.each(["0", "123", "9223372036854775807"])(
    "accepts the canonical signed64 offset %s",
    (offset) => {
      expect(
        subject.metricStreamPositionSchema.parse({ ...base, offset, partition: 2147483647 }),
      ).toEqual({ ...base, offset, partition: 2147483647 });
    },
  );
  it.each(["", "-1", "+1", "01", "a1", "1a", " 1", "1 ", "1.5", "1e3", "9223372036854775808"])(
    "rejects noncanonical or out-of-range offset %s",
    (offset) => {
      expect(() => subject.metricStreamPositionSchema.parse({ ...base, offset })).toThrow();
    },
  );
  it.each([{ epoch: "" }, { topic: "" }, { partition: 2147483648 }, { partition: 0.5 }])(
    "rejects invalid stream identity %j",
    (invalid) => {
      expect(() => subject.metricStreamPositionSchema.parse({ ...base, ...invalid })).toThrow();
    },
  );
  it("rejects unexpected coordinate fields", () => {
    expect(() => subject.metricStreamPositionSchema.parse({ ...base, extra: "unbound" })).toThrow();
  });
  it("rejects non-kafka transport coordinates", () => {
    expect(() =>
      subject.metricStreamPositionSchema.parse({
        ...base,
        transport: "pulsar",
      }),
    ).toThrow();
  });

  it("rejects negative offsets and partitions", () => {
    expect(() => subject.metricStreamPositionSchema.parse({ ...base, offset: "-1" })).toThrow();
    expect(() => subject.metricStreamPositionSchema.parse({ ...base, partition: -1 })).toThrow();
  });
});
