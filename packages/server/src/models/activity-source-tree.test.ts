import { formatDateTime } from "@dofek/format/format";
import type { ActivityOrigin, ActivityOriginEvidence } from "@dofek/providers/activity-origin";
import { activitySourceTreeSchema } from "@dofek/providers/activity-source-tree";
import { describe, expect, it } from "vitest";
import type { SourceLink } from "./activity-source-attribution.ts";
import { buildActivitySourceTree } from "./activity-source-tree.ts";

const origin: ActivityOrigin = {
  status: "resolved",
  memberActivityId: "a",
  providerId: "wahoo",
  sourceName: null,
};
function link(id: string, providerId = "strava", subsource: string | null = null): SourceLink {
  return {
    memberActivityId: id,
    externalId: id,
    providerId,
    subsource,
    label: providerId,
    url: `https://example.com/${id}`,
  };
}
function edge(
  upstreamMemberActivityId: string,
  downstreamMemberActivityId: string,
): ActivityOriginEvidence {
  return {
    upstreamMemberActivityId,
    downstreamMemberActivityId,
    field: "external_id",
    value: "recorded-reference",
  };
}
describe("buildActivitySourceTree", () => {
  it("shows an inferred match as another source without drawing a transfer", () => {
    const tree = buildActivitySourceTree(
      origin,
      [link("a", "wahoo"), link("copy")],
      [{ ...edge("a", "copy"), field: "recording_app_match", value: "synthetic recorder" }],
    );

    expect(tree.primary).toMatchObject({ id: "a", children: [] });
    expect(tree.otherSources.map((node) => node.id)).toEqual(["copy"]);
  });

  it("collapses observations per source session while preserving primary placement and evidence endpoints", () => {
    const sessions = [
      {
        id: "p1",
        providerId: "kilter",
        memberActivityIds: ["p1", "p2"],
        firstLoggedAt: "2026-11-10T01:00:00Z",
        lastLoggedAt: "2026-11-10T01:04:00Z",
      },
      {
        id: "p3",
        providerId: "kilter",
        memberActivityIds: ["p3"],
        firstLoggedAt: "2026-11-10T01:05:00Z",
        lastLoggedAt: "2026-11-10T01:05:00Z",
      },
    ];
    const links = [
      link("p1", "kilter"),
      link("p2", "kilter"),
      link("p3", "kilter"),
      link("w", "whoop"),
      link("copy"),
    ];
    const original = structuredClone(links);
    const tree = buildActivitySourceTree(
      { ...origin, memberActivityId: "p2", providerId: "kilter" },
      links,
      [edge("p2", "copy"), edge("p1", "p2")],
      sessions,
    );
    expect(tree.primary).toMatchObject({
      id: "p1",
      providerId: "kilter",
      url: null,
      children: [{ id: "copy" }],
    });
    expect(tree.otherSources.map((node) => node.id)).toEqual(["p3", "w"]);
    expect(links).toEqual(original);
  });

  it("uses a readable Garmin model label while preserving source identity", () => {
    const tree = buildActivitySourceTree(
      { ...origin, providerId: "garmin", sourceName: "fr955" },
      [link("a", "garmin", "fr955")],
      [],
    );
    expect(tree.primary).toMatchObject({
      id: "a",
      providerId: "garmin",
      sourceName: "fr955",
      label: "Forerunner 955",
    });
  });
  it("orders same-provider held copies by member identity independently of external IDs", () => {
    const tree = buildActivitySourceTree(
      { status: "unresolved", candidateMemberActivityIds: ["a", "b"] },
      [
        { ...link("0"), memberActivityId: "b" },
        { ...link("z"), memberActivityId: "a" },
      ],
      [],
    );
    expect(tree.otherSources.map((node) => ({ id: node.id, url: node.url }))).toEqual([
      { id: "a", url: "https://example.com/z" },
      { id: "b", url: "https://example.com/0" },
    ]);
  });

  it("orders legacy sources by external ID and retains their complete fallback identity", () => {
    const tree = buildActivitySourceTree(
      { status: "unresolved", candidateMemberActivityIds: [] },
      [
        { providerId: "wahoo", externalId: "z", subsource: null, label: "Wahoo", url: null },
        { providerId: "wahoo", externalId: "a", subsource: null, label: "Wahoo", url: null },
      ],
      [],
    );
    expect(tree).toEqual({
      primary: null,
      otherSources: [
        {
          id: "wahoo:a:",
          providerId: "wahoo",
          sourceName: null,
          label: "Wahoo",
          description: null,
          url: null,
          children: [],
        },
        {
          id: "wahoo:z:",
          providerId: "wahoo",
          sourceName: null,
          label: "Wahoo",
          description: null,
          url: null,
          children: [],
        },
      ],
    });
  });

  it("uses origin model metadata only for its own held record when copy metadata is absent", () => {
    const tree = buildActivitySourceTree(
      { ...origin, providerId: "garmin", sourceName: "  Forerunner 965  " },
      [link("a", "garmin"), link("b", "garmin")],
      [],
    );
    expect(tree.primary).toMatchObject({
      id: "a",
      sourceName: "  Forerunner 965  ",
      label: "Forerunner 965",
    });
    expect(tree.otherSources).toMatchObject([{ id: "b", sourceName: null, label: "Garmin" }]);
  });

  it("retains the provider label when Garmin model metadata contains only whitespace", () => {
    const tree = buildActivitySourceTree(
      { ...origin, providerId: "garmin" },
      [link("a", "garmin", "   ")],
      [],
    );
    expect(tree.primary).toMatchObject({
      providerId: "garmin",
      sourceName: "   ",
      label: "Garmin",
    });
  });

  it("retains exact Garmin model metadata and canonical logo identity on a direct record", () => {
    const tree = buildActivitySourceTree(
      { ...origin, providerId: "garmin", sourceName: "Forerunner 965" },
      [link("a", "garmin", "Forerunner 965")],
      [],
    );
    expect(tree.primary).toMatchObject({
      id: "a",
      providerId: "garmin",
      sourceName: "Forerunner 965",
      label: "Forerunner 965",
      children: [],
    });
    expect(activitySourceTreeSchema.parse(tree)).toEqual(tree);
  });

  it("retains Garmin model thumbnails on held descendants without decorating Apple Health copies", () => {
    const tree = buildActivitySourceTree(
      origin,
      [
        link("a", "wahoo"),
        link("b", "garmin", "Forerunner 965"),
        link("c", "apple_health", "Garmin"),
      ],
      [edge("a", "b"), edge("b", "c")],
    );
    expect(tree.primary?.children[0]).toMatchObject({
      providerId: "garmin",
      sourceName: "Forerunner 965",
      children: [{ providerId: "apple_health", sourceName: null }],
    });
  });

  it("projects branches and retains separate same-provider copies with stable identities", () => {
    const links = [link("d"), link("c", "apple_health"), link("b"), link("a", "wahoo")];
    const tree = buildActivitySourceTree(origin, links, [
      edge("a", "c"),
      edge("a", "b"),
      edge("b", "d"),
    ]);
    expect(tree.primary).toMatchObject({
      id: "a",
      providerId: "wahoo",
      description: null,
      children: [
        { id: "c", description: null, children: [] },
        {
          id: "b",
          description: null,
          children: [{ id: "d", description: null }],
        },
      ],
    });
    expect(tree.otherSources).toEqual([]);
    expect(activitySourceTreeSchema.parse(tree)).toEqual(tree);
    expect(
      buildActivitySourceTree(origin, [...links].reverse(), [
        edge("b", "d"),
        edge("a", "b"),
        edge("a", "c"),
      ]),
    ).toEqual(tree);
  });
  it("keeps disconnected components as other matching sources instead of inferring membership edges", () => {
    const tree = buildActivitySourceTree(
      origin,
      [link("a", "wahoo"), link("b"), link("c", "apple_health"), link("d", "garmin")],
      [edge("b", "c")],
    );
    expect(tree.primary?.children).toEqual([]);
    expect(tree.otherSources).toMatchObject([
      { id: "d", description: null },
      { id: "b", children: [{ id: "c" }] },
    ]);
  });
  it("labels the promoted ancestor as primary when the resolved origin is downstream", () => {
    const tree = buildActivitySourceTree(
      { ...origin, memberActivityId: "c", providerId: "apple_health" },
      [link("a", "wahoo"), link("b"), link("c", "apple_health"), link("d", "garmin")],
      [edge("a", "b"), edge("b", "c")],
    );
    expect(tree).toEqual({
      primary: {
        id: "a",
        providerId: "wahoo",
        sourceName: null,
        label: "Wahoo",
        description: null,
        url: "https://example.com/a",
        children: [
          {
            id: "b",
            providerId: "strava",
            sourceName: null,
            label: "Strava",
            description: null,
            url: "https://example.com/b",
            children: [
              {
                id: "c",
                providerId: "apple_health",
                sourceName: null,
                label: "Apple Health",
                description: null,
                url: "https://example.com/c",
                children: [],
              },
            ],
          },
        ],
      },
      otherSources: [
        {
          id: "d",
          providerId: "garmin",
          sourceName: null,
          label: "Garmin",
          description: null,
          url: "https://example.com/d",
          children: [],
        },
      ],
    });
  });
  it("retains cyclic records without fabricating ancestry or a recording root", () => {
    const tree = buildActivitySourceTree(
      { status: "unresolved", candidateMemberActivityIds: ["a", "b"] },
      [link("a", "wahoo"), link("b")],
      [edge("a", "b"), edge("b", "a")],
    );
    expect(tree.primary).toBeNull();
    expect(tree.otherSources).toHaveLength(2);
    expect(tree.otherSources.every((node) => node.children.length === 0)).toBe(true);
  });
  it("does not present a cyclic resolved member as the recording root", () => {
    const tree = buildActivitySourceTree(
      { ...origin, providerId: "garmin", sourceName: "Forerunner 965" },
      [link("a", "garmin"), link("b")],
      [edge("a", "b"), edge("b", "a")],
    );
    expect(tree.primary).toBeNull();
    expect(tree.otherSources).toMatchObject([
      { id: "a", label: "Garmin", sourceName: null, children: [] },
      { id: "b", label: "Strava", sourceName: null, children: [] },
    ]);
  });

  it("uses Apple Health app metadata as attribution without joining another held copy", () => {
    const tree = buildActivitySourceTree(
      { ...origin, providerId: "apple_health", sourceName: "Hang Ten Training" },
      [link("a", "apple_health", "Hang Ten Training"), link("b", "hang-ten")],
      [],
    );
    expect(tree.primary).toMatchObject({
      providerId: "hang-ten",
      sourceName: null,
      label: "Hang Ten",
      children: [{ id: "a", providerId: "apple_health", sourceName: null, label: "Apple Health" }],
    });
    expect(tree.otherSources).toMatchObject([{ id: "b", providerId: "hang-ten", children: [] }]);
  });
  it("does not choose one of multiple asserted parents", () => {
    const tree = buildActivitySourceTree(
      origin,
      [link("a", "wahoo"), link("b"), link("c", "garmin")],
      [edge("a", "b"), edge("c", "b")],
    );
    expect(tree.primary?.children).toEqual([]);
    expect(tree.otherSources).toHaveLength(2);
  });
  it.each([
    origin,
    { status: "unresolved", candidateMemberActivityIds: ["a", "b", "c"] } satisfies ActivityOrigin,
  ])(
    "retains records without ancestry when an ambiguous parent also participates in a cycle ($status)",
    (recordingOrigin) => {
      const tree = buildActivitySourceTree(
        recordingOrigin,
        [link("a", "wahoo"), link("b"), link("c", "garmin")],
        [edge("a", "b"), edge("b", "a"), edge("c", "b")],
      );
      expect(tree.primary).toBeNull();
      expect(tree.otherSources.map((node) => ({ id: node.id, children: node.children }))).toEqual([
        { id: "c", children: [] },
        { id: "b", children: [] },
        { id: "a", children: [] },
      ]);
    },
  );
  it("does not promote a cyclic ancestor of a resolved downstream member", () => {
    const tree = buildActivitySourceTree(
      { ...origin, memberActivityId: "d", providerId: "strava" },
      [link("a", "wahoo"), link("b"), link("c", "garmin"), link("d")],
      [edge("a", "b"), edge("b", "a"), edge("c", "b"), edge("b", "d")],
    );
    expect(tree.primary).toBeNull();
    expect(tree.otherSources).toMatchObject([
      { id: "c", children: [] },
      { id: "b", children: [{ id: "d", children: [] }] },
      { id: "a", children: [] },
    ]);
  });
  it("shows missing device attribution above a held Strava record without linking another Garmin copy", () => {
    const tree = buildActivitySourceTree(
      { ...origin, providerId: "strava", sourceName: "Garmin Edge 530" },
      [link("a", "strava", "Garmin Edge 530"), link("b", "garmin")],
      [],
    );
    expect(tree.primary).toMatchObject({
      providerId: "garmin",
      sourceName: "Garmin Edge 530",
      label: "Garmin Edge 530",
      url: null,
      description: null,
      children: [{ id: "a", label: "Strava", description: null }],
    });
    expect(tree.otherSources).toMatchObject([{ id: "b", providerId: "garmin" }]);
  });
  it("retains tombstoned records and ignores references to unavailable member records", () => {
    const tree = buildActivitySourceTree(
      origin,
      [link("a", "wahoo"), { ...link("b"), providerAbsentAt: "2026-10-02T00:00:00Z" }],
      [edge("a", "b"), edge("missing", "a")],
    );
    expect(tree.primary?.children[0]).toMatchObject({
      id: "b",
      description: `Removed from provider ${formatDateTime("2026-10-02T00:00:00Z")}`,
      url: null,
    });
  });
  it("suppresses links on removed recording-attribution copies while retaining their identity", () => {
    const tree = buildActivitySourceTree(
      { ...origin, providerId: "strava", sourceName: "Garmin Edge 530" },
      [{ ...link("a", "strava", "Garmin Edge 530"), providerAbsentAt: "2026-10-02T00:00:00Z" }],
      [],
    );
    expect(tree.primary).toMatchObject({
      label: "Garmin Edge 530",
      url: null,
      children: [
        {
          id: "a",
          providerId: "strava",
          label: "Strava",
          url: null,
          description: `Removed from provider ${formatDateTime("2026-10-02T00:00:00Z")}`,
        },
      ],
    });
  });

  it("adds a recording type detail only to the resolved original when it differs from the group type", () => {
    const tree = buildActivitySourceTree(
      origin,
      [link("a", "wahoo"), link("b")],
      [edge("a", "b")],
      [],
      { activityType: "walking", primaryActivityType: "running" },
    );
    expect(tree.primary).toMatchObject({
      id: "a",
      details: [{ label: "Recording type", value: "Running" }],
      children: [{ id: "b" }],
    });
    expect(tree.primary?.children[0]?.details).toBeUndefined();
    expect(activitySourceTreeSchema.parse(tree)).toEqual(tree);
  });

  it.each([
    {
      name: "same type",
      recordingType: { activityType: "running", primaryActivityType: "running" },
    },
    {
      name: "null primary type",
      recordingType: { activityType: "walking", primaryActivityType: null },
    },
    { name: "no recording context", recordingType: undefined },
  ])("adds no recording type detail for $name", ({ recordingType }) => {
    const tree = buildActivitySourceTree(
      origin,
      [link("a", "wahoo"), link("b")],
      [edge("a", "b")],
      [],
      recordingType,
    );
    expect(tree.primary?.details).toBeUndefined();
    expect(tree.primary?.children[0]?.details).toBeUndefined();
  });

  it("adds no recording type detail when the origin is unresolved", () => {
    const tree = buildActivitySourceTree(
      { status: "unresolved", candidateMemberActivityIds: ["a", "b"] },
      [link("a", "wahoo"), link("b")],
      [],
      [],
      { activityType: "walking", primaryActivityType: "running" },
    );
    expect(tree.primary).toBeNull();
    expect(tree.otherSources.every((node) => node.details === undefined)).toBe(true);
  });

  it("attaches the recording type detail to the session-projected primary node", () => {
    const sessions = [
      {
        id: "p1",
        providerId: "kilter",
        memberActivityIds: ["p1", "p2"],
        firstLoggedAt: "2026-11-10T01:00:00Z",
        lastLoggedAt: "2026-11-10T01:04:00Z",
      },
    ];
    const tree = buildActivitySourceTree(
      { ...origin, memberActivityId: "p2", providerId: "kilter" },
      [link("p1", "kilter"), link("p2", "kilter"), link("copy")],
      [edge("p2", "copy")],
      sessions,
      { activityType: "walking", primaryActivityType: "running" },
    );
    expect(tree.primary).toMatchObject({
      id: "p1",
      details: [{ label: "Recording type", value: "Running" }],
    });
  });

  it("attaches the recording type detail to the resolved downstream member, not the promoted ancestor", () => {
    const tree = buildActivitySourceTree(
      { ...origin, memberActivityId: "c", providerId: "apple_health" },
      [link("a", "wahoo"), link("b"), link("c", "apple_health")],
      [edge("a", "b"), edge("b", "c")],
      [],
      { activityType: "walking", primaryActivityType: "running" },
    );
    expect(tree.primary?.id).toBe("a");
    expect(tree.primary?.details).toBeUndefined();
    expect(tree.primary?.children[0]?.details).toBeUndefined();
    expect(tree.primary?.children[0]?.children[0]).toMatchObject({
      id: "c",
      details: [{ label: "Recording type", value: "Running" }],
    });
  });

  it("attaches the recording type detail to the child source node beneath an attribution wrapper", () => {
    const tree = buildActivitySourceTree(
      { ...origin, providerId: "apple_health", sourceName: "Hang Ten Training" },
      [link("a", "apple_health", "Hang Ten Training")],
      [],
      [],
      { activityType: "walking", primaryActivityType: "running" },
    );
    expect(tree.primary).toMatchObject({ id: "a:recording-attribution", providerId: "hang-ten" });
    expect(tree.primary?.details).toBeUndefined();
    expect(tree.primary?.children[0]).toMatchObject({
      id: "a",
      details: [{ label: "Recording type", value: "Running" }],
    });
  });
});
