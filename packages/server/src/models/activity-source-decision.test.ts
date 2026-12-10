import type { ActivityOrigin } from "@dofek/providers/activity-origin";
import { describe, expect, it } from "vitest";
import type { SourceLink } from "./activity-source-attribution.ts";
import {
  buildActivityListSource,
  buildActivitySourceDecision,
} from "./activity-source-decision.ts";

const origin: ActivityOrigin = {
  status: "resolved",
  memberActivityId: "00000000-0000-4000-8000-000000000001",
  providerId: "garmin",
  sourceName: "Garmin Edge 530",
};
const links: SourceLink[] = ["garmin", "strava"].map((providerId) => ({
  providerId,
  externalId: "external",
  subsource: null,
  label: providerId,
  url: null,
  providerAbsentAt: null,
}));
describe("provenance-based source attribution", () => {
  it("counts source sessions rather than raw observations for list and detail decisions", () => {
    const sourceLinks = ["p1", "p2", "p3"].map((id) => ({
      ...links[0],
      memberActivityId: id,
      externalId: id,
      providerId: "kilter",
    }));
    const sessions = [
      {
        id: "p1",
        providerId: "kilter",
        memberActivityIds: ["p1", "p2"],
        firstLoggedAt: "2026-11-10T01:00:00Z",
        lastLoggedAt: "2026-11-10T01:04:00Z",
      },
    ];
    expect(buildActivitySourceDecision(origin, sourceLinks, undefined, sessions)?.sourceCount).toBe(
      2,
    );
    expect(buildActivityListSource(origin, sourceLinks, undefined, [], sessions)).toMatchObject({
      sourceCount: 2,
      overlapSummary: "2 matched source records",
    });
  });

  it("explains the actual closest available record independently of field providers", () => {
    expect(buildActivitySourceDecision(origin, links)).toEqual({
      origin,
      sourceCount: 2,
      primarySourceLabel: "Garmin",
      explanation:
        "Garmin is the closest available record to the original recording. Individual details may come from other matched sources.",
    });
  });
  it("leaves primary attribution unresolved instead of using source priority", () => {
    const unresolved: ActivityOrigin = {
      status: "unresolved",
      candidateMemberActivityIds: [origin.memberActivityId],
    };
    expect(buildActivityListSource(unresolved, links, undefined, [])).toMatchObject({
      origin: unresolved,
      sourceCount: 2,
      primarySourceLabel: null,
      overlapSummary: "2 matched source records",
      tree: { primary: null, otherSources: [{ providerId: "garmin" }, { providerId: "strava" }] },
    });
    expect(buildActivitySourceDecision(unresolved, links)?.explanation).toBe(
      "The available source information does not establish which record is closest to the original recording.",
    );
  });
  it("labels an Apple Health copy with its actual provider, not an unavailable source app", () => {
    expect(
      buildActivityListSource(
        { ...origin, providerId: "apple_health", sourceName: "Garmin" },
        undefined,
        undefined,
        [],
      ),
    ).toMatchObject({
      origin: { ...origin, providerId: "apple_health", sourceName: "Garmin" },
      sourceCount: 1,
      primarySourceLabel: "Apple Health",
      overlapSummary: null,
      tree: { primary: null, otherSources: [] },
    });
  });
  it("has no multi-source explanation for one source", () => {
    expect(buildActivitySourceDecision(origin, links.slice(0, 1))).toBeNull();
  });
  it("uses the actual provider display name supplied by the provider registry", () => {
    expect(
      buildActivityListSource(origin, links, () => ({ name: "Garmin Connect" }), [])
        .primarySourceLabel,
    ).toBe("Garmin Connect");
  });
  it("forwards the recording type context to the resolved original source node", () => {
    const sourceLinks: SourceLink[] = [
      {
        providerId: "garmin",
        externalId: "original",
        memberActivityId: origin.memberActivityId,
        subsource: null,
        label: "Garmin",
        url: "https://connect.garmin.com/modern/activity/original",
      },
      {
        providerId: "strava",
        externalId: "copy",
        memberActivityId: "00000000-0000-4000-8000-000000000002",
        subsource: null,
        label: "Strava",
        url: "https://www.strava.com/activities/copy",
      },
    ];
    const result = buildActivityListSource(
      origin,
      sourceLinks,
      undefined,
      [
        {
          upstreamMemberActivityId: origin.memberActivityId,
          downstreamMemberActivityId: "00000000-0000-4000-8000-000000000002",
          field: "garminActivityId",
          value: "original",
        },
      ],
      [],
      { activityType: "walking", primaryActivityType: "running" },
    );
    expect(result.tree.primary).toMatchObject({
      id: origin.memberActivityId,
      details: [{ label: "Recording type", value: "Running" }],
    });
    expect(result.tree.primary?.children[0]?.details).toBeUndefined();
  });
  it("uses supplied origin evidence to nest matched copies beneath their recording source", () => {
    const sourceLinks: SourceLink[] = [
      {
        providerId: "garmin",
        externalId: "original",
        memberActivityId: origin.memberActivityId,
        subsource: null,
        label: "Garmin",
        url: "https://connect.garmin.com/modern/activity/original",
      },
      {
        providerId: "strava",
        externalId: "copy",
        memberActivityId: "00000000-0000-4000-8000-000000000002",
        subsource: null,
        label: "Strava",
        url: "https://www.strava.com/activities/copy",
      },
    ];

    expect(
      buildActivityListSource(origin, sourceLinks, undefined, [
        {
          upstreamMemberActivityId: origin.memberActivityId,
          downstreamMemberActivityId: "00000000-0000-4000-8000-000000000002",
          field: "garminActivityId",
          value: "original",
        },
      ]).tree,
    ).toEqual({
      primary: {
        id: "00000000-0000-4000-8000-000000000001",
        providerId: "garmin",
        sourceName: "Garmin Edge 530",
        label: "Garmin Edge 530",
        description: null,
        url: "https://connect.garmin.com/modern/activity/original",
        children: [
          {
            id: "00000000-0000-4000-8000-000000000002",
            providerId: "strava",
            sourceName: null,
            label: "Strava",
            description: null,
            url: "https://www.strava.com/activities/copy",
            children: [],
          },
        ],
      },
      otherSources: [],
    });
  });
});
