import { describe, expect, it } from "vitest";
import { climbingLogEntryFixture } from "../repositories/climbing-test-helpers.ts";
import { climbingChartAnnotations } from "./climbing-chart-annotations.ts";

describe("climbing chart annotations", () => {
  it.each([
    ["2026-11-01 10:00:00", "2026-11-01T10:00:00.000Z"],
    ["2026-11-01T10:00:00-07:00", "2026-11-01T17:00:00.000Z"],
  ])("plots BoardSesh's recorded climb time %s", (climbedAt, startedAt) => {
    const entry = climbingLogEntryFixture({
      providerId: "boardsesh",
      externalId: "boardsesh:tick:123",
      title: "Moon Dust",
      raw: { climbedAt },
    });
    expect(climbingChartAnnotations(entry)).toEqual([
      { id: entry.id, label: "Moon Dust", startedAt, endedAt: null },
    ]);
  });
  it.each(["2026-11-01", "2026-02-31 10:00:00", "not a time"])(
    "does not plot incomplete or invalid BoardSesh timing %s",
    (climbedAt) => {
      expect(
        climbingChartAnnotations(
          climbingLogEntryFixture({
            providerId: "boardsesh",
            externalId: "boardsesh:tick:123",
            raw: { climbedAt },
          }),
        ),
      ).toEqual([]);
    },
  );
  it.each([
    ["Twist by Two", "2026-11-10T01:48:51.544160Z", "2026-11-10T01:48:51.544Z"],
    ["warm 1", "2026-11-10T01:53:24.245074Z", "2026-11-10T01:53:24.245Z"],
  ])("plots Kilter log time for %s", (title, createdAt, startedAt) => {
    const entry = climbingLogEntryFixture({
      providerId: "kilter",
      externalId: "kilter:log:123",
      title,
      displayGrade: "V3",
      raw: { createdAt, attempts: 1 },
    });
    expect(climbingChartAnnotations(entry)).toEqual([
      { id: entry.id, label: `${title} · V3`, startedAt, endedAt: null },
    ]);
  });
  it.each([null, [], {}, { createdAt: "not a time" }, { createdAt: "2026-11-10" }])(
    "leaves Kilter logs with incomplete source timing without markers: %j",
    (raw) => {
      expect(
        climbingChartAnnotations(
          climbingLogEntryFixture({ providerId: "kilter", externalId: "kilter:log:123", raw }),
        ),
      ).toEqual([]);
    },
  );
  it("plots the actual timestamp format retained by KAYA CSV exports", () => {
    const entry = climbingLogEntryFixture({
      providerId: "kaya-export",
      externalId: "kaya:entry:123",
      title: "Pink climb",
      raw: { date: " Mon Jul 06 2026 22:21:59 GMT+0000 (GMT+00:00) " },
    });
    expect(climbingChartAnnotations(entry)).toEqual([
      { id: entry.id, label: "Pink climb", startedAt: "2026-07-06T22:21:59.000Z", endedAt: null },
    ]);
  });
  it.each(["Mon Jul 06 2026 22:21:59", "Mon Jul 06 2026 22:21:59 GMT+9999", "invalid GMT+0000"])(
    "rejects an ambiguous or invalid CSV timestamp: %s",
    (date) => {
      expect(
        climbingChartAnnotations(
          climbingLogEntryFixture({
            providerId: "kaya-export",
            externalId: "kaya:entry:123",
            raw: { date },
          }),
        ),
      ).toEqual([]);
    },
  );
  it.each([null, [], {}, { date: "not a time" }, { date: "2026-10-01" }])(
    "leaves incomplete source timing without chart markers: %j",
    (raw) => {
      expect(
        climbingChartAnnotations(
          climbingLogEntryFixture({ providerId: "kaya", externalId: "kaya:ascent:123", raw }),
        ),
      ).toEqual([]);
    },
  );
  it("labels unnamed ascents with their recorded color without inventing a grade", () => {
    const entry = climbingLogEntryFixture({
      providerId: "kaya",
      externalId: "kaya:ascent:123",
      raw: { date: "2026-10-01T17:15:00+02:00", climb: { color: { name: "blue" } } },
    });
    expect(climbingChartAnnotations(entry)).toEqual([
      { id: entry.id, label: "Blue climb", startedAt: "2026-10-01T15:15:00.000Z", endedAt: null },
    ]);
  });
});

it.each([
  ["2026-11-10T12:00:00Z", "2026-11-10T12:00:15Z", true],
  ["2026-11-10T12:00:15Z", "2026-11-10T12:00:00Z", false],
  ["invalid", "2026-11-10T12:00:15Z", false],
] as const)("plots precise ordered FIT intervals (%s, %s)", (start_time, end_time, valid) => {
  const entry = climbingLogEntryFixture({
    providerId: "garmin",
    externalId: "fit:climb:233f492b-29f7-4c4e-8aa1-1a1fdffd7e26:1",
    title: "Climb 1",
    displayGrade: "V5",
    raw: { start_time, end_time },
  });
  expect(climbingChartAnnotations(entry)).toEqual(
    valid
      ? [
          {
            id: entry.id,
            label: "Climb 1 · V5",
            startedAt: "2026-11-10T12:00:00.000Z",
            endedAt: "2026-11-10T12:00:15.000Z",
          },
        ]
      : [],
  );
});
