import { describe, expect, it } from "vitest";

import { Activity, type ActivityRow, type ProviderLookup } from "./activity.ts";

const mockLookup: ProviderLookup = (id: string) => {
  const providers: Record<string, { name: string; activityUrl?: (externalId: string) => string }> =
    {
      apple_health: {
        name: "Apple Health",
      },
      strava: {
        name: "Strava",
        activityUrl: (externalId: string) => `https://www.strava.com/activities/${externalId}`,
      },
      wahoo: {
        name: "Wahoo",
        activityUrl: (externalId: string) =>
          `https://systm.wahoofitness.com/history/activity-details/${externalId}`,
      },
      whoop: {
        name: "WHOOP (Cloud)",
      },
      garmin: {
        name: "Garmin",
        activityUrl: (externalId: string) =>
          `https://connect.garmin.com/modern/activity/${externalId}`,
      },
    };
  return providers[id];
};

const fullRow: ActivityRow = {
  primary_activity_id: null,
  primary_provider_id: null,
  primary_source_name: null,
  origin_candidate_member_ids: [],
  id: "abc-123",
  canonical_type: "cycling",
  primary_canonical_type: null,
  raw_type: "road_cycling",
  modality: null,
  started_at: "2026-03-01T10:00:00+00:00",
  displayed_date: "2026-03-01",
  ended_at: "2026-03-01T11:30:00+00:00",
  timezone: null,
  start_utc_offset_minutes: null,
  end_utc_offset_minutes: null,
  local_time_source: "unknown",
  perceived_exertion: 6,
  name: "Morning Ride",
  notes: "Felt good",
  provider_id: "wahoo",
  subsource: null,
  source_providers: ["wahoo", "strava"],
  origin_evidence: [],
  source_external_ids: [
    { providerId: "strava", externalId: "99999" },
    { providerId: "wahoo", externalId: "42" },
  ],
  avg_hr: 145,
  max_hr: 175,
  avg_power: 220,
  max_power: 450,
  avg_speed: 8.5,
  max_speed: 15.2,
  avg_cadence: 85,
  total_distance: 42000,
  elevation_gain_m: 350,
  elevation_loss_m: 340,
  sample_count: 5400,
  fit_recovery_error: false,
  provider_absent_at: null,
};

const emptyRunningForm = {
  cadence: null,
  cadenceBasis: "unknown",
  cadenceObservedSeconds: null,
  cadenceCoveragePercent: null,
  strideLengthMeters: null,
  stanceTimeMs: null,
  verticalOscillationMm: null,
};

describe("Activity", () => {
  it("maps a recovered FIT source to the fixed user-facing detail warning", () => {
    const detail = new Activity({ ...fullRow, fit_recovery_error: true }, mockLookup).toDetail();

    expect(detail.fitRecoveryWarning).toBe(
      "Some activity data could not be recovered from the original file. The available data was imported; this activity may be incomplete.",
    );
  });

  it("serializes server-computed run pace from positive average speed", () => {
    const detail = new Activity(
      { ...fullRow, canonical_type: "running", avg_speed: 3.328 },
      mockLookup,
    ).toDetail();
    expect(detail.avgPaceSecondsPerKm).toBe(300);
    expect(
      new Activity(
        { ...fullRow, canonical_type: "running", avg_speed: 3.32 },
        mockLookup,
      ).toDetail().avgPaceSecondsPerKm,
    ).toBe(301);
  });

  it.each([
    { name: "non-running activity", row: fullRow },
    { name: "zero average speed", row: { ...fullRow, canonical_type: "running", avg_speed: 0 } },
    {
      name: "missing average speed",
      row: { ...fullRow, canonical_type: "running", avg_speed: null },
    },
  ])("omits server-computed pace for $name", ({ row }) => {
    expect(new Activity(row, mockLookup).toDetail()).not.toHaveProperty("avgPaceSecondsPerKm");
  });

  it("serializes complete measured runningForm with cadence provenance", () => {
    const detail = new Activity(
      {
        ...fullRow,
        canonical_type: "running",
        avg_cadence: 178,
        cadence_basis: "cadence_samples",
        cadence_observed_seconds: 600,
        cadence_coverage_percent: 100,
        avg_stride_length: 1.24,
        avg_stance_time: 240,
        avg_vertical_osc: 8,
      },
      mockLookup,
    ).toDetail();

    expect(detail.runningForm).toEqual({
      cadence: 178,
      cadenceBasis: "cadence_samples",
      cadenceObservedSeconds: 600,
      cadenceCoveragePercent: 100,
      strideLengthMeters: 1.24,
      stanceTimeMs: 240,
      verticalOscillationMm: 8,
    });
  });

  it("serializes step-interval cadence provenance and coverage", () => {
    const detail = new Activity(
      {
        ...fullRow,
        canonical_type: "running",
        avg_cadence: 170,
        cadence_basis: "step_intervals",
        cadence_observed_seconds: 180,
        cadence_coverage_percent: 30,
      },
      mockLookup,
    ).toDetail();

    expect(detail.runningForm).toEqual({
      ...emptyRunningForm,
      cadence: 170,
      cadenceBasis: "step_intervals",
      cadenceObservedSeconds: 180,
      cadenceCoveragePercent: 30,
    });
  });

  it.each([
    { name: "recorded cadence", overrides: { avg_cadence: 178 }, expected: { cadence: 178 } },
    { name: "numeric zero cadence", overrides: { avg_cadence: 0 }, expected: { cadence: 0 } },
    {
      name: "stride length",
      overrides: { avg_stride_length: 1.2 },
      expected: { strideLengthMeters: 1.2 },
    },
    {
      name: "numeric zero stride length",
      overrides: { avg_stride_length: 0 },
      expected: { strideLengthMeters: 0 },
    },
    {
      name: "ground contact time",
      overrides: { avg_stance_time: 240 },
      expected: { stanceTimeMs: 240 },
    },
    {
      name: "numeric zero ground contact time",
      overrides: { avg_stance_time: 0 },
      expected: { stanceTimeMs: 0 },
    },
    {
      name: "vertical oscillation",
      overrides: { avg_vertical_osc: 8 },
      expected: { verticalOscillationMm: 8 },
    },
    {
      name: "numeric zero vertical oscillation",
      overrides: { avg_vertical_osc: 0 },
      expected: { verticalOscillationMm: 0 },
    },
  ])("keeps a run with only $name in runningForm", ({ overrides, expected }) => {
    const detail = new Activity(
      {
        ...fullRow,
        canonical_type: "running",
        avg_cadence: null,
        avg_stride_length: null,
        avg_stance_time: null,
        avg_vertical_osc: null,
        ...overrides,
      },
      mockLookup,
    ).toDetail();

    expect(detail.runningForm).toEqual({ ...emptyRunningForm, ...expected });
  });

  it("uses exact defaults for null form fields", () => {
    const detail = new Activity(
      {
        ...fullRow,
        canonical_type: "running",
        avg_cadence: 0,
        cadence_basis: null,
        cadence_observed_seconds: null,
        cadence_coverage_percent: null,
        avg_stride_length: null,
        avg_stance_time: null,
        avg_vertical_osc: null,
      },
      mockLookup,
    ).toDetail();

    expect(detail.runningForm).toEqual({ ...emptyRunningForm, cadence: 0 });
  });

  it.each([
    { name: "a run without measurements", canonicalType: "running", overrides: {} },
    {
      name: "a non-running activity despite form evidence",
      canonicalType: "cycling",
      overrides: { avg_stride_length: 1.2, avg_stance_time: 240, avg_vertical_osc: 8 },
    },
  ])("omits runningForm for $name", ({ canonicalType, overrides }) => {
    const detail = new Activity(
      {
        ...fullRow,
        canonical_type: canonicalType,
        avg_cadence: null,
        ...overrides,
      },
      mockLookup,
    ).toDetail();

    expect(detail).not.toHaveProperty("runningForm");
  });

  it("projects rounded measured duration and keeps an unknown end null", () => {
    expect(
      new Activity(
        {
          ...fullRow,
          started_at: "2026-03-01T10:00:00.490Z",
          ended_at: "2026-03-01T11:30:27.410Z",
        },
        mockLookup,
      ).toDetail().durationMin,
    ).toBe(90.4);
    expect(
      new Activity({ ...fullRow, ended_at: null }, mockLookup).toDetail().durationMin,
    ).toBeNull();
  });

  it("exposes logged-climb windows without replacing raw source links or workout bounds", () => {
    const sessions = [
      {
        id: "p1",
        providerId: "kilter",
        memberActivityIds: ["p1", "p2"],
        firstLoggedAt: "2026-11-10T01:00:00Z",
        lastLoggedAt: "2026-11-10T01:04:00Z",
      },
    ];
    const row = {
      ...fullRow,
      source_external_ids: ["p1", "p2"].map((id) => ({
        providerId: "kilter",
        memberActivityId: id,
        externalId: id,
      })),
    };
    const detail = new Activity(row, mockLookup).toDetail(sessions);
    expect(detail.climbingLogSessions).toEqual(sessions);
    expect(detail.sourceLinks).toHaveLength(2);
    expect(detail.sourceTree.otherSources).toHaveLength(1);
    expect(detail.sourceDecision).toBeNull();
    expect(detail.endedAt).toBe(fullRow.ended_at);
  });

  it("exposes the primary source type separately from the representative classification", () => {
    const row = {
      ...fullRow,
      canonical_type: "walking",
      primary_canonical_type: "running",
      name: null,
    };

    expect(new Activity(row, mockLookup).toDetail()).toMatchObject({
      activityType: "walking",
      primaryActivityType: "running",
      name: null,
    });
  });

  it("adds the differing recording type to the resolved original source node in the detail tree", () => {
    const recording = "00000000-0000-4000-8000-000000000001";
    const detail = new Activity(
      {
        ...fullRow,
        canonical_type: "walking",
        primary_canonical_type: "running",
        primary_activity_id: recording,
        primary_provider_id: "wahoo",
        source_external_ids: [
          { memberActivityId: recording, providerId: "wahoo", externalId: "42" },
        ],
      },
      mockLookup,
    ).toDetail();
    expect(detail).toMatchObject({
      activityType: "walking",
      primaryActivityType: "running",
    });
    expect(detail.sourceTree.primary).toMatchObject({
      id: recording,
      details: [{ label: "Recording type", value: "Running" }],
    });
  });

  it("serializes the server-resolved displayed calendar date", () => {
    const row: ActivityRow = { ...fullRow, displayed_date: "2026-03-01" };

    expect(new Activity(row, mockLookup).toDetail()).toMatchObject({
      displayedDate: "2026-03-01",
    });
  });

  it("exposes all scalar fields as getters", () => {
    const activity = new Activity(fullRow, mockLookup);

    expect(activity.id).toBe("abc-123");
    expect(activity.activityType).toBe("cycling");
    expect(activity.rawType).toBe("road_cycling");
    expect(activity.startedAt).toBe("2026-03-01T10:00:00+00:00");
    expect(activity.endedAt).toBe("2026-03-01T11:30:00+00:00");
    expect(activity.name).toBe("Morning Ride");
    expect(activity.notes).toBe("Felt good");
    expect(activity.providerId).toBe("wahoo");
    expect(activity.subsource).toBeNull();
    expect(activity.sourceProviders).toEqual(["strava", "wahoo"]);
    expect(activity.avgHr).toBe(145);
    expect(activity.maxHr).toBe(175);
    expect(activity.avgPower).toBe(220);
    expect(activity.maxPower).toBe(450);
    expect(activity.avgSpeed).toBe(8.5);
    expect(activity.maxSpeed).toBe(15.2);
    expect(activity.avgCadence).toBe(85);
    expect(activity.totalDistance).toBe(42000);
    expect(activity.elevationGain).toBe(350);
    expect(activity.elevationLoss).toBe(340);
    expect(activity.sampleCount).toBe(5400);
  });

  it("computes source links from provider lookup", () => {
    const activity = new Activity(fullRow, mockLookup);

    expect(activity.sourceLinks).toEqual([
      {
        providerId: "strava",
        externalId: "99999",
        subsource: null,
        label: "Strava",
        url: "https://www.strava.com/activities/99999",
        providerAbsentAt: null,
      },
      {
        providerId: "wahoo",
        externalId: "42",
        subsource: null,
        label: "Wahoo",
        url: "https://systm.wahoofitness.com/history/activity-details/42",
        providerAbsentAt: null,
      },
    ]);
  });

  it("includes absent providers in source links and source providers", () => {
    const row: ActivityRow = {
      ...fullRow,
      source_providers: ["garmin"],
      source_external_ids: [{ providerId: "garmin", externalId: "123" }],
      absent_source_external_ids: [
        {
          providerId: "strava",
          externalId: "99999",
          memberActivityId: "member-strava",
          providerAbsentAt: "2026-03-05T14:30:00.000Z",
        },
      ],
    };
    const activity = new Activity(row, mockLookup);

    expect(activity.sourceProviders).toEqual(["garmin", "strava"]);
    expect(activity.sourceLinks).toEqual([
      {
        providerId: "garmin",
        externalId: "123",
        subsource: null,
        label: "Garmin",
        url: "https://connect.garmin.com/modern/activity/123",
        providerAbsentAt: null,
      },
      {
        providerId: "strava",
        externalId: "99999",
        subsource: null,
        label: "Strava",
        url: "https://www.strava.com/activities/99999",
        providerAbsentAt: "2026-03-05T14:30:00.000Z",
        memberActivityId: "member-strava",
      },
    ]);
  });

  it("labels providers without activityUrl", () => {
    const row: ActivityRow = {
      ...fullRow,
      source_external_ids: [
        { providerId: "strava", externalId: "12345" },
        { providerId: "apple_health", externalId: "ah:workout:2024-01-01" },
      ],
    };
    const activity = new Activity(row, mockLookup);

    expect(activity.sourceLinks).toEqual([
      {
        providerId: "apple_health",
        externalId: "ah:workout:2024-01-01",
        subsource: null,
        label: "Apple Health",
        url: null,
        providerAbsentAt: null,
      },
      {
        providerId: "strava",
        externalId: "12345",
        subsource: null,
        label: "Strava",
        url: "https://www.strava.com/activities/12345",
        providerAbsentAt: null,
      },
    ]);
  });

  it("labels multiple Apple Health upstream apps in one deduped activity", () => {
    const row: ActivityRow = {
      ...fullRow,
      provider_id: "whoop",
      subsource: "WHOOP",
      source_providers: ["apple_health", "whoop"],
      source_external_ids: [
        {
          providerId: "apple_health",
          externalId: "hk:workout:strong",
          memberActivityId: "strong-member",
          subsource: "Strong",
        },
        {
          providerId: "apple_health",
          externalId: "hk:workout:whoop",
          memberActivityId: "whoop-apple-member",
          subsource: "WHOOP",
        },
        {
          providerId: "whoop",
          externalId: "whoop-cloud",
          memberActivityId: "whoop-cloud-member",
        },
      ],
    };
    const activity = new Activity(row, mockLookup);

    expect(activity.sourceLinks).toEqual([
      {
        providerId: "apple_health",
        externalId: "hk:workout:strong",
        subsource: "Strong",
        label: "Strong (via Apple Health)",
        url: null,
        providerAbsentAt: null,
        memberActivityId: "strong-member",
      },
      {
        providerId: "apple_health",
        externalId: "hk:workout:whoop",
        subsource: "WHOOP",
        label: "WHOOP (via Apple Health)",
        url: null,
        providerAbsentAt: null,
        memberActivityId: "whoop-apple-member",
      },
      {
        providerId: "whoop",
        externalId: "whoop-cloud",
        subsource: null,
        label: "WHOOP (Cloud)",
        url: null,
        providerAbsentAt: null,
        memberActivityId: "whoop-cloud-member",
      },
    ]);
  });

  it("keeps source providers when source_external_ids is null", () => {
    const row: ActivityRow = { ...fullRow, source_external_ids: null };
    const activity = new Activity(row, mockLookup);

    expect(activity.sourceLinks).toEqual([]);
    expect(activity.sourceProviders).toEqual(["strava", "wahoo"]);
  });

  it("returns null for all nullable fields when null", () => {
    const row: ActivityRow = {
      ...fullRow,
      ended_at: null,
      name: null,
      notes: null,
      source_external_ids: null,
      avg_hr: null,
      max_hr: null,
      avg_power: null,
      max_power: null,
      avg_speed: null,
      max_speed: null,
      avg_cadence: null,
      total_distance: null,
      elevation_gain_m: null,
      elevation_loss_m: null,
      sample_count: null,
    };
    const activity = new Activity(row, mockLookup);

    expect(activity.endedAt).toBeNull();
    expect(activity.name).toBeNull();
    expect(activity.notes).toBeNull();
    expect(activity.avgHr).toBeNull();
    expect(activity.maxHr).toBeNull();
    expect(activity.avgPower).toBeNull();
    expect(activity.maxPower).toBeNull();
    expect(activity.avgSpeed).toBeNull();
    expect(activity.maxSpeed).toBeNull();
    expect(activity.avgCadence).toBeNull();
    expect(activity.totalDistance).toBeNull();
    expect(activity.elevationGain).toBeNull();
    expect(activity.elevationLoss).toBeNull();
    expect(activity.sampleCount).toBeNull();
  });

  it("derives source providers from source links when source_providers is null", () => {
    const row: ActivityRow = { ...fullRow, source_providers: null };
    const activity = new Activity(row, mockLookup);

    expect(activity.sourceProviders).toEqual(["strava", "wahoo"]);
  });

  it("exposes the subsource when present", () => {
    const row: ActivityRow = { ...fullRow, provider_id: "apple_health", subsource: "Strong" };
    const activity = new Activity(row, mockLookup);

    expect(activity.subsource).toBe("Strong");
  });

  it("serializes provider tombstone metadata in toDetail", () => {
    const activity = new Activity(
      {
        ...fullRow,
        provider_absent_at: "2026-03-05T14:30:00.000Z",
      },
      mockLookup,
    );

    expect(activity.toDetail().providerAbsentAt).toBe("2026-03-05T14:30:00.000Z");
  });

  it("exposes the requested id only when it was resolved to a different stable group", () => {
    const activity = new Activity(
      {
        ...fullRow,
        id: "stable-group-id",
        resolved_from: "requested-member-id",
      },
      mockLookup,
    );

    expect(activity.resolvedFrom).toBe("requested-member-id");
    expect(activity.toDetail()).toMatchObject({
      id: "stable-group-id",
      resolvedFrom: "requested-member-id",
    });
    expect(new Activity(fullRow, mockLookup).toDetail()).not.toHaveProperty("resolvedFrom");
  });

  describe("toDetail", () => {
    it("projects explicit branches and keeps disconnected records in the required source tree", () => {
      const recording = "00000000-0000-4000-8000-000000000001";
      const stravaCopy = "00000000-0000-4000-8000-000000000002";
      const healthCopy = "00000000-0000-4000-8000-000000000003";
      const other = "00000000-0000-4000-8000-000000000004";
      const detail = new Activity(
        {
          ...fullRow,
          primary_activity_id: recording,
          primary_provider_id: "wahoo",
          source_external_ids: [
            { memberActivityId: recording, providerId: "wahoo", externalId: "42" },
            { memberActivityId: stravaCopy, providerId: "strava", externalId: "123" },
            { memberActivityId: healthCopy, providerId: "apple_health", externalId: "health" },
            { memberActivityId: other, providerId: "strava", externalId: "456" },
          ],
          origin_evidence: [stravaCopy, healthCopy].map((downstreamMemberActivityId) => ({
            upstreamMemberActivityId: recording,
            downstreamMemberActivityId,
            field: "external_id",
            value: "42",
          })),
        },
        mockLookup,
      ).toDetail();
      expect(detail.sourceTree).toMatchObject({
        primary: {
          id: recording,
          label: "Wahoo",
          url: "https://systm.wahoofitness.com/history/activity-details/42",
          children: [
            { id: healthCopy, providerId: "apple_health", children: [] },
            { id: stravaCopy, url: "https://www.strava.com/activities/123", children: [] },
          ],
        },
        otherSources: [{ id: other, description: null, children: [] }],
      });
    });

    it("includes a single-source tree independently of its absent source decision", () => {
      const memberId = "00000000-0000-4000-8000-000000000001";
      const detail = new Activity(
        {
          ...fullRow,
          primary_activity_id: memberId,
          primary_provider_id: "garmin",
          primary_source_name: "Forerunner 965",
          source_external_ids: [
            { memberActivityId: memberId, providerId: "garmin", externalId: "123" },
          ],
          origin_evidence: [],
        },
        mockLookup,
      ).toDetail();
      expect(detail.sourceDecision).toBeNull();
      expect(detail.sourceTree).toMatchObject({
        primary: {
          id: memberId,
          providerId: "garmin",
          sourceName: "Forerunner 965",
          label: "Forerunner 965",
          children: [],
        },
        otherSources: [],
      });
    });

    it("keeps unresolved detail records disconnected without inventing a primary", () => {
      const detail = new Activity({ ...fullRow, origin_evidence: [] }, mockLookup).toDetail();
      expect(detail.sourceTree).toMatchObject({
        primary: null,
        otherSources: [
          { id: "strava:99999:", providerId: "strava", children: [] },
          { id: "wahoo:42:", providerId: "wahoo", children: [] },
        ],
      });
    });

    it("serializes to ActivityDetail shape", () => {
      const activity = new Activity(fullRow, mockLookup);
      const detail = activity.toDetail();

      expect(detail).toEqual({
        climbingLogSessions: [],
        id: "abc-123",
        displayedDate: "2026-03-01",
        activityType: "cycling",
        primaryActivityType: null,
        rawType: "road_cycling",
        modality: null,
        startedAt: "2026-03-01T10:00:00+00:00",
        endedAt: "2026-03-01T11:30:00+00:00",
        durationMin: 90,
        localTimeContext: {
          timezone: null,
          startUtcOffsetMinutes: null,
          endUtcOffsetMinutes: null,
          source: "unknown",
        },
        name: "Morning Ride",
        notes: "Felt good",
        perceivedExertion: 6,
        providerId: "wahoo",
        subsource: null,
        sourceProviders: ["strava", "wahoo"],
        sourceLinks: [
          {
            providerId: "strava",
            externalId: "99999",
            subsource: null,
            label: "Strava",
            url: "https://www.strava.com/activities/99999",
            providerAbsentAt: null,
          },
          {
            providerId: "wahoo",
            externalId: "42",
            subsource: null,
            label: "Wahoo",
            url: "https://systm.wahoofitness.com/history/activity-details/42",
            providerAbsentAt: null,
          },
        ],
        sourceTree: {
          primary: null,
          otherSources: [
            {
              id: "strava:99999:",
              providerId: "strava",
              sourceName: null,
              label: "Strava",
              description: null,
              url: "https://www.strava.com/activities/99999",
              children: [],
            },
            {
              id: "wahoo:42:",
              providerId: "wahoo",
              sourceName: null,
              label: "Wahoo",
              description: null,
              url: "https://systm.wahoofitness.com/history/activity-details/42",
              children: [],
            },
          ],
        },
        avgHr: 145,
        avgHrState: { status: "available" },
        maxHr: 175,
        maxHrState: { status: "available" },
        avgPower: 220,
        avgPowerState: { status: "available" },
        maxPower: 450,
        maxPowerState: { status: "available" },
        avgSpeed: 8.5,
        avgSpeedState: { status: "available" },
        maxSpeed: 15.2,
        maxSpeedState: { status: "available" },
        avgCadence: 85,
        avgCadenceState: { status: "available" },
        totalDistance: 42000,
        totalDistanceState: { status: "available" },
        elevationGain: 350,
        elevationGainState: { status: "available" },
        elevationLoss: 340,
        elevationLossState: { status: "available" },
        sampleCount: 5400,
        sampleCountState: { status: "available" },
        providerAbsentAt: null,
        fitRecoveryWarning: null,
        sourceDecision: {
          origin: { status: "unresolved", candidateMemberActivityIds: [] },
          sourceCount: 2,
          primarySourceLabel: null,
          explanation:
            "The available source information does not establish which record is closest to the original recording.",
        },
      });
    });

    it("omits sourceDecision when there is only one source link", () => {
      const activity = new Activity(
        {
          ...fullRow,
          source_providers: ["wahoo"],
          source_external_ids: [{ providerId: "wahoo", externalId: "42" }],
        },
        mockLookup,
      );

      expect(activity.toDetail().sourceDecision).toBeNull();
    });
  });
});
