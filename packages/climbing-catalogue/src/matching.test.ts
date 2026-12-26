import { describe, expect, it } from "vitest";
import type {
  CatalogueCandidate,
  CatalogueLocation,
  CatalogueSearchResult,
  CatalogueSeed,
} from "./contracts.ts";
import {
  catalogueAreasAreNearby,
  catalogueLocalArea,
  catalogueNameMatch,
  catalogueSearchNames,
  groupCatalogueAreas,
  groupClimbs,
  type LocatedArea,
  matchCatalogueCandidates,
  normalizeCatalogueName,
  normalizeClimbIdentity,
} from "./matching.ts";

const locatedArea = (
  externalId: string,
  providerId: string,
  overrides: Partial<LocatedArea> = {},
): LocatedArea => ({
  area: {
    id: externalId,
    providerId,
    name: "Goat Rock",
    coordinates: { latitude: 37.23, longitude: -122.1 },
  },
  parents: [{ name: "California" }, { name: "Park" }],
  owner: "user",
  setting: "outdoor",
  conflictingSettings: false,
  ...overrides,
});

it("groups agreeing outdoor catalogue areas and retains the sorted anchor", () => {
  const areas = new Map([
    ["z", locatedArea("z", "openbeta")],
    ["a", locatedArea("a", "mountain-project")],
  ]);
  expect(groupCatalogueAreas(areas)).toEqual(
    new Map([
      ["z", "a"],
      ["a", "a"],
    ]),
  );
});

it("normalizes gym facility words but requires meaningful token overlap and matching parent gyms", () => {
  const gym = (id: string, providerId: string, name: string, parent: string, longitude = -122.1) =>
    locatedArea(id, providerId, {
      setting: "indoor",
      area: { id, providerId, name, coordinates: { latitude: 37.23, longitude } },
      parents: [{ name: parent }],
    });
  const cases = [
    [
      gym("a", "kaya", "The North Climbing Gym", "North Fitness Centre"),
      gym("b", "thecrag", "North Boulder Club", "North Gymnasium"),
      1,
    ],
    [
      gym("a", "kaya", "North Wall", "North Gym"),
      gym("b", "thecrag", "South Wall", "North Gym"),
      2,
    ],
    [
      gym("a", "kaya", "North Wall", "North Gym"),
      gym("b", "thecrag", "North Wall", "South Gym"),
      2,
    ],
    [
      gym("a", "kaya", "North Wall", "North Gym"),
      gym("b", "thecrag", "North Wall", "North Gym", -122.103),
      2,
    ],
  ] as const;
  for (const [first, second, expected] of cases)
    expect(
      new Set(
        groupCatalogueAreas(
          new Map([
            ["a", first],
            ["b", second],
          ]),
        ).values(),
      ),
    ).toHaveLength(expected);
});

it("requires two shared meaningful gym tokens when one name has extra words", () => {
  const gym = (providerId: string, name: string) =>
    locatedArea(providerId, providerId, {
      setting: "indoor",
      area: {
        id: providerId,
        providerId,
        name,
        coordinates: { latitude: 37.23, longitude: -122.1 },
      },
      parents: [{ name: "North Gym" }],
    });
  const groups = (firstName: string, secondName: string) =>
    new Set(
      groupCatalogueAreas(
        new Map([
          ["first", gym("kaya", firstName)],
          ["second", gym("thecrag", secondName)],
        ]),
      ).values(),
    ).size;
  expect(groups("North Wall", "North Wall Berkeley")).toBe(1);
  expect(groups("North Wall", "North Cave")).toBe(2);
  expect(groups("The Climbing Gym", "Bouldering Club")).toBe(2);
  expect(
    groupCatalogueAreas(
      new Map([
        [
          "indoor",
          locatedArea("indoor-anchor", "kaya", {
            setting: "indoor",
            area: {
              id: "indoor-anchor",
              providerId: "kaya",
              name: "North Wall",
              coordinates: { latitude: 37.23, longitude: -122.1 },
            },
            parents: [{ name: "North Gym" }],
          }),
        ],
        [
          "outdoor",
          locatedArea("outdoor-anchor", "thecrag", {
            setting: "outdoor",
            area: {
              id: "outdoor-anchor",
              providerId: "thecrag",
              name: "North Wall",
              coordinates: { latitude: 37.23, longitude: -122.1 },
            },
            parents: [{ name: "North Gym" }],
          }),
        ],
      ]),
    ),
  ).toEqual(
    new Map([
      ["indoor", "indoor-anchor"],
      ["outdoor", "outdoor-anchor"],
    ]),
  );
});

it("matches outdoor park suffixes only with compatible ancestry and known local pins", () => {
  const outdoor = (
    id: string,
    providerId: string,
    name: string,
    parents: string[],
    longitude: number | null,
  ) =>
    locatedArea(id, providerId, {
      area: {
        id,
        providerId,
        name,
        coordinates: longitude === null ? null : { latitude: 37.23, longitude },
      },
      parents: parents.map((parent) => ({ name: parent })),
    });
  const pairs = [
    [
      outdoor("a", "kaya", "Picnic Table Wall", ["California", "Indian Rock Park"], -122.1),
      outdoor("b", "thecrag", "Picnic Table Wall", ["California", "Indian Rock"], -122.1002),
      1,
    ],
    [
      outdoor("a", "kaya", "Picnic Table Wall", ["California", "Indian Rock Park"], -122.1),
      outdoor("b", "thecrag", "Picnic Table Wall", ["California", "Mortar Rock"], -122.1002),
      2,
    ],
    [
      outdoor("a", "kaya", "Picnic Table Wall", ["California"], -122.1),
      outdoor("b", "thecrag", "Picnic Table Wall", ["California"], -122.11),
      2,
    ],
    [
      outdoor("a", "kaya", "Picnic Table Wall", ["California", "Indian Rock Park"], null),
      outdoor("b", "thecrag", "Picnic Table Wall", ["California", "Indian Rock"], -122.1),
      1,
    ],
    [
      outdoor("a", "kaya", "Picnic Table Wall", ["California", "Indian Rock"], -122.1),
      outdoor("b", "thecrag", "Mortar Rock Wall", ["California", "Indian Rock"], -122.1001),
      2,
    ],
    [
      outdoor("a", "kaya", "Picnic Table Wall", ["California", "Indian Rock"], -122.1),
      outdoor("b", "thecrag", "Picnic Table Wall", ["California", "Indian Rock", "Upper"], -122.11),
      2,
    ],
    [
      outdoor("a", "kaya", "Picnic Table Wall", [], -122.1),
      outdoor("b", "thecrag", "Picnic Table Wall", ["California"], -122.1001),
      2,
    ],
  ] as const;
  for (const [first, second, expected] of pairs)
    expect(
      new Set(
        groupCatalogueAreas(
          new Map([
            ["a", first],
            ["b", second],
          ]),
        ).values(),
      ),
    ).toHaveLength(expected);
});

it("preserves same-provider, owner, and conflicting-setting boundaries", () => {
  const areas = new Map([
    ["first", locatedArea("first", "openbeta")],
    ["same-provider", locatedArea("same-provider", "openbeta")],
    ["other-owner", locatedArea("other-owner", "mountain-project", { owner: "other" })],
    [
      "setting-conflict",
      locatedArea("setting-conflict", "mountain-project", {
        setting: "indoor",
        conflictingSettings: true,
      }),
    ],
  ]);
  expect(groupCatalogueAreas(areas)).toEqual(
    new Map([
      ["first", "first"],
      ["same-provider", "same-provider"],
      ["other-owner", "other-owner"],
      ["setting-conflict", "setting-conflict"],
    ]),
  );
});

it("keeps proximity chains separate unless every member agrees pairwise", () => {
  const areaAt = (id: string, providerId: string, longitude: number) => ({
    ...locatedArea(id, providerId),
    area: { ...locatedArea(id, providerId).area, coordinates: { latitude: 37.23, longitude } },
  });
  const areas = new Map([
    ["first", areaAt("first", "openbeta", -122.1)],
    ["middle", areaAt("middle", "mountain-project", -122.1007)],
    ["last", areaAt("last", "thecrag", -122.1014)],
  ]);
  expect(groupCatalogueAreas(areas)).toEqual(
    new Map([
      ["first", "first"],
      ["middle", "middle"],
      ["last", "last"],
    ]),
  );
});

it("normalizes climb identity labels and groups cross-provider occurrences in input order", () => {
  expect(normalizeClimbIdentity("  Goat   Rock ")).toBe("goat rock");
  const first = {
    providerId: "a",
    name: " Corner ",
    grade: " 5.10a ",
    kind: "route",
    areaPath: ["Crag"],
    coordinates: null,
  };
  const second = { ...first, providerId: "b", name: "corner", grade: "5.10a" };
  const repeated = { ...first, providerId: "a", id: "repeat" };
  expect(groupClimbs([first, second, repeated], (item) => item)).toEqual([
    [first, second],
    [repeated],
  ]);
});

it("keeps missing identities separate and enforces every known area pin", () => {
  const item = (providerId: string, latitude: number | null, name: string | null = "Route") => ({
    providerId,
    name,
    grade: "V2",
    kind: "boulder",
    areaPath: ["Area"],
    coordinates: latitude === null ? null : { latitude: 37, longitude: latitude },
  });
  const noName = item("x", null, null);
  const first = item("a", -122);
  const nearby = item("b", -122.0009);
  const bridge = item("c", -122.0018);
  expect(groupClimbs([noName, noName, first, nearby, bridge], (value) => value)).toEqual([
    [noName],
    [noName],
    [first, nearby],
    [bridge],
  ]);
});

it("keeps blank identity parts separate and checks pins after an unknown first pin", () => {
  const base = {
    providerId: "one",
    name: "Route",
    grade: "V2",
    kind: "boulder",
    areaPath: ["Area"],
    coordinates: null,
  };
  const whitespaceName = { ...base, providerId: "a", name: "   " };
  const whitespaceNameOther = { ...base, providerId: "b", name: "   " };
  const whitespaceGrade = { ...base, providerId: "c", grade: "   " };
  const whitespaceGradeOther = { ...base, providerId: "d", grade: "   " };
  const emptyPath = { ...base, providerId: "e", areaPath: [] };
  const emptyPathOther = { ...base, providerId: "f", areaPath: [] };
  const whitespaceAncestor = { ...base, providerId: "g", areaPath: ["   "] };
  const whitespaceAncestorOther = { ...base, providerId: "h", areaPath: ["   "] };
  expect(
    groupClimbs(
      [
        whitespaceName,
        whitespaceNameOther,
        whitespaceGrade,
        whitespaceGradeOther,
        emptyPath,
        emptyPathOther,
        whitespaceAncestor,
        whitespaceAncestorOther,
      ],
      (item) => item,
    ),
  ).toEqual([
    [whitespaceName],
    [whitespaceNameOther],
    [whitespaceGrade],
    [whitespaceGradeOther],
    [emptyPath],
    [emptyPathOther],
    [whitespaceAncestor],
    [whitespaceAncestorOther],
  ]);

  const first = { ...base, providerId: "a" };
  const second = {
    ...base,
    providerId: "b",
    coordinates: { latitude: 37, longitude: -122 },
  };
  const far = {
    ...base,
    providerId: "c",
    coordinates: { latitude: 37, longitude: -122.01 },
  };
  expect(groupClimbs([first, second, far], (item) => item)).toEqual([[first, second], [far]]);
});

it("uses optional extra discriminators without merging distinct log occurrences", () => {
  const base = {
    providerId: "kaya",
    name: "Route",
    grade: "5.8",
    kind: "route",
    areaPath: ["Crag"],
    coordinates: null,
  };
  const first = { ...base, extra: [["rope", "lead"]] };
  const same = { ...base, providerId: "openbeta", extra: [["rope", "lead"]] };
  const different = { ...base, providerId: "mountain-project", extra: [["rope", "top_rope"]] };
  expect(groupClimbs([first, same, different], (item) => item)).toEqual([
    [first, same],
    [different],
  ]);
});

it("applies the shared 100 metre great-circle policy at high latitude and rejects unknown points", () => {
  const point = (longitude: number): CatalogueLocation => ({
    externalId: null,
    name: "Area",
    scope: "area",
    coordinates: { latitude: 60, longitude },
  });
  expect(catalogueAreasAreNearby(point(0), point(0.00179))).toBe(true);
  expect(catalogueAreasAreNearby(point(0), point(0.00181))).toBe(false);
  expect(catalogueAreasAreNearby(point(0), { ...point(0), coordinates: null })).toBe(false);
});

const area = (name = "Goat Rock", latitude = 37.2304): CatalogueLocation => ({
  externalId: null,
  name,
  scope: "area",
  coordinates: { latitude, longitude: -122.096 },
});
const seed: CatalogueSeed = {
  providerId: "mountain-project",
  externalId: "105734732",
  sourceUrl: null,
  name: "Swiss Cheese",
  kind: "route",
  setting: "outdoor",
  locations: [area()],
};
const candidate: CatalogueCandidate = {
  providerId: "openbeta",
  externalId: "openbeta-route",
  url: "https://openbeta.io/climb/openbeta-route",
  name: "Swiss Cheese",
  kind: "route",
  setting: null,
  locations: [area("Goat Rock", 37.2306)],
  grade: "5.5",
  angle: null,
  tags: [],
};
function matches(
  candidates: CatalogueCandidate[] = [candidate],
  recorded: CatalogueSeed = seed,
  discovery: Omit<CatalogueSearchResult, "candidates"> = { complete: true },
) {
  return matchCatalogueCandidates(recorded, { candidates, ...discovery }, recorded.locations);
}

describe("catalogue name discovery", () => {
  it.each(["Unknown", "Project", "Route 1", "V4", "Unnamed", "Unamed"])(
    "requires stronger proof for %s",
    (name) => {
      expect(matches([{ ...candidate, name }], { ...seed, name })[0]?.confidence).toBe("possible");
    },
  );
  it("ranks exact and alias ahead of suggestions without promoting ambiguous matches", () => {
    const rows = [
      { ...candidate, externalId: "1", name: "Swiss Cheese Left" },
      { ...candidate, externalId: "2", name: "Cheddar", aliases: ["Swiss Cheese"] },
      candidate,
    ];
    expect(matches(rows).map((row) => [row.candidate.name, row.confidence])).toEqual([
      ["Swiss Cheese", "possible"],
      ["Cheddar", "possible"],
      ["Swiss Cheese Left", "possible"],
    ]);
  });
  it("keeps unnamed climbs out of name discovery while retaining native ID matches", () => {
    const unnamed = { ...seed, name: null };
    expect(catalogueSearchNames(unnamed)).toEqual([]);
    expect(matches([{ ...candidate, name: null }], unnamed)).toEqual([]);
    expect(
      matches(
        [
          {
            ...candidate,
            name: null,
            providerId: "mountain-project",
            externalId: "105734732",
            url: "https://www.mountainproject.com/route/105734732",
          },
        ],
        unnamed,
      ),
    ).toMatchObject([{ confidence: "source" }]);
  });
  it("keeps meaningful alias punctuation and qualifiers while merging case/whitespace duplicates", () => {
    expect(
      catalogueSearchNames({
        ...seed,
        name: " The Great Roof ",
        aliases: [
          "",
          " THE  GREAT\tROOF ",
          "Great Roof, The",
          "The Great Roof extension",
          "The Great Roof left start",
        ],
      }),
    ).toEqual([
      "The Great Roof",
      "Great Roof, The",
      "The Great Roof extension",
      "The Great Roof left start",
    ]);
  });
  it.each([
    [" Great Roof, The ", "the great roof"],
    ["Great\nRoof, The", "the great roof"],
    ["Great\r\nRoof, The", "the great roof"],
    ["Café’s!", "cafés"],
    ["  SWISS\t CHEESE  ", "swiss cheese"],
    ["Ａ Crack", "a crack"],
    ["Corner (Left Start)", "corner left start"],
    ["Corner\n(Left Start), The", "the corner left start"],
  ])("normalizes %s without erasing qualifiers", (name, expected) => {
    expect(normalizeCatalogueName(name)).toBe(expected);
  });
  it.each([
    ["The Great Roof", { name: "Great Roof, The" }, "exact"],
    ["Great\nRoof, The", { name: "The Great Roof" }, "exact"],
    ["The Great Roof", { name: "Great\r\nRoof, The" }, "exact"],
    ["Corner Route", { name: "Cheddar Corner", aliases: ["Corner Route"] }, "alias"],
    ["Swiss Cheese", { name: "Swish Cheese" }, "approximate"],
    ["Corner", { name: "Corner route" }, "approximate"],
    ["Corner", { name: "Gouda Arete" }, null],
    ["A", { name: "Slab" }, null],
    ["Up", { name: "Upper" }, null],
    ["Cafe", { name: "Café" }, "approximate"],
    ["The Nose", { name: "Nose" }, "approximate"],
    ["V4+", { name: "V4-" }, null],
    ["Corner Left", { name: "Corner Right" }, null],
  ] as const)("classifies %s against %j as %s", (name, found, expected) => {
    expect(
      catalogueNameMatch(name, { ...found, aliases: "aliases" in found ? [...found.aliases] : [] }),
    ).toBe(expected);
  });
});

describe("evidence-based catalogue matching", () => {
  it("stably orders native and reference matches before possible suggestions without losing evidence", () => {
    const native = {
      ...candidate,
      providerId: "mountain-project" as const,
      externalId: seed.externalId ?? "",
      name: "Renamed",
    };
    const linked = {
      ...candidate,
      externalId: "linked",
      references: [{ providerId: "mountain-project" as const, externalId: seed.externalId ?? "" }],
    };
    const other = { ...candidate, externalId: "other", locations: [area("Distant", 40)] };
    const result = matches([
      other,
      linked,
      { ...other, externalId: "other-2" },
      native,
      { ...linked, providerId: "kaya", externalId: "linked-2" },
    ]);
    expect(result.map((match) => [match.candidate.externalId, match.confidence])).toEqual([
      ["105734732", "source"],
      ["linked", "reference"],
      ["linked-2", "reference"],
      ["other", "possible"],
      ["other-2", "possible"],
    ]);
    expect(result.every((match) => match.evidence.length > 0)).toBe(true);
  });
  it("places the corroborated local route before distant suggestions while preserving their order", () => {
    const distant = { ...candidate, externalId: "distant", locations: [area("Distant", 40)] };
    expect(
      matches([distant, candidate, { ...distant, externalId: "distant-2" }]).map((match) => [
        match.candidate.externalId,
        match.confidence,
      ]),
    ).toEqual([
      ["openbeta-route", "corroborated"],
      ["distant", "possible"],
      ["distant-2", "possible"],
    ]);
  });
  it("keeps an exact local complete match possible when its explicit native-provider ID conflicts", () => {
    const wrongReference = {
      ...candidate,
      references: [{ providerId: "mountain-project" as const, externalId: "wrong-id" }],
    };
    expect(matches([wrongReference])[0]).toMatchObject({
      confidence: "possible",
      evidence: expect.arrayContaining([
        expect.stringMatching(/conflict.*mountain-project.*105734732.*wrong-id/i),
      ]),
    });
  });
  it("does not let a positive reference override a contradictory reference to the same native provider", () => {
    const conflicting = {
      ...candidate,
      name: "Renamed",
      references: [
        { providerId: "mountain-project" as const, externalId: "105734732" },
        { providerId: "mountain-project" as const, externalId: "wrong-id" },
      ],
    };
    expect(matches([conflicting])[0]).toMatchObject({
      confidence: "possible",
      evidence: expect.arrayContaining([expect.stringMatching(/conflict.*id/i)]),
    });
  });
  it("treats a different candidate ID from the native provider as conflicting identity evidence", () => {
    const otherNative = {
      ...candidate,
      providerId: "mountain-project" as const,
      externalId: "different-route",
    };
    expect(matches([otherNative])[0]).toMatchObject({
      confidence: "possible",
      evidence: expect.arrayContaining([expect.stringMatching(/conflict.*id/i)]),
    });
  });
  it("keeps native source identity after a rename and even conflicting observations", () => {
    const native = {
      ...candidate,
      providerId: "mountain-project" as const,
      externalId: seed.externalId ?? "",
      name: "Renamed",
      kind: "boulder" as const,
    };
    expect(matches([native])[0]).toMatchObject({
      confidence: "source",
      candidate: native,
      evidence: expect.arrayContaining([expect.stringMatching(/source.*id/i)]),
    });
  });
  it.each([
    { externalId: "105734732", confidence: "source" },
    { externalId: null, confidence: "possible" },
  ])(
    "keeps nearby same-name native areas distinct with recorded climb ID $externalId",
    ({ externalId, confidence }) => {
      const native = {
        ...candidate,
        providerId: "mountain-project" as const,
        externalId: "105734732",
        locations: [{ ...area("Goat Rock", 37.2306), externalId: "other-native-area" }],
      };
      expect(
        matches([native], {
          ...seed,
          externalId,
          locations: [{ ...area(), externalId: "recorded-native-area" }],
        }),
      ).toMatchObject([
        {
          confidence,
          evidence: expect.arrayContaining([
            expect.stringMatching(/nearest local areas conflict/i),
          ]),
        },
      ]);
    },
  );
  it("preserves a recorded native area ID conflict after current discovery moves to a same-name area", () => {
    const currentArea = { ...area("Goat Rock", 37.2306), externalId: "current-area" };
    expect(
      matchCatalogueCandidates(
        { ...seed, externalId: null, locations: [currentArea] },
        {
          candidates: [{ ...candidate, providerId: "mountain-project", locations: [currentArea] }],
          complete: true,
        },
        [{ ...area(), externalId: "recorded-area" }],
      ),
    ).toMatchObject([
      {
        confidence: "possible",
        evidence: expect.arrayContaining([expect.stringMatching(/nearest local areas conflict/i)]),
      },
    ]);
  });
  it.each([
    { providerId: "mountain-project", leftId: null, rightId: "other-area" },
    { providerId: "mountain-project", leftId: "recorded-area", rightId: null },
    { providerId: "mountain-project", leftId: "", rightId: "other-area" },
    { providerId: "mountain-project", leftId: "recorded-area", rightId: "" },
    { providerId: "openbeta", leftId: "recorded-area", rightId: "other-area" },
  ] as const)(
    "retains nearby name fallback for $providerId area IDs $leftId / $rightId",
    ({ providerId, leftId, rightId }) => {
      expect(
        matches(
          [
            {
              ...candidate,
              providerId,
              locations: [{ ...area("Goat Rock", 37.2306), externalId: rightId }],
            },
          ],
          { ...seed, externalId: null, locations: [{ ...area(), externalId: leftId }] },
        )[0]?.confidence,
      ).toBe("corroborated");
    },
  );
  it("aligns a renamed native area through a legitimate additional nearby hierarchy level", () => {
    const parent = { ...area("Renamed Goat Rock", 37.2305), externalId: "native-area" };
    expect(
      matches(
        [
          {
            ...candidate,
            providerId: "mountain-project",
            locations: [parent, { ...area("Lower Wall", 37.2306), externalId: "lower-wall" }],
          },
        ],
        { ...seed, externalId: null, locations: [{ ...area(), externalId: "native-area" }] },
      )[0]?.confidence,
    ).toBe("corroborated");
  });
  it.each(["recorded", "current"])(
    "aligns a renamed native area ID against the %s source geography",
    (sourceGeography) => {
      const recordedArea = { ...area(), externalId: "native-area" };
      const currentArea = { ...area("Renamed Goat Rock", 37.2306), externalId: "native-area" };
      const native = {
        ...candidate,
        providerId: "mountain-project" as const,
        externalId: "105734732",
        locations: [currentArea],
      };
      const result = matchCatalogueCandidates(
        {
          ...seed,
          locations: [sourceGeography === "current" ? currentArea : recordedArea],
        },
        { candidates: [native], complete: true },
        [recordedArea],
      );
      expect(result).toMatchObject([
        {
          confidence: "source",
          evidence: ["Recorded source provider and ID match."],
        },
      ]);
    },
  );
  it("keeps conflicting nearby area names when their equal IDs belong to different providers", () => {
    const nativeArea = { ...area(), externalId: "shared-area-id" };
    const otherProviderArea = {
      ...area("Chew Tooth", 37.2306),
      externalId: "shared-area-id",
    };
    expect(
      matches([{ ...candidate, locations: [otherProviderArea] }], {
        ...seed,
        locations: [nativeArea],
      }),
    ).toMatchObject([
      {
        confidence: "possible",
        evidence: expect.arrayContaining([expect.stringMatching(/nearest local areas conflict/i)]),
      },
    ]);
  });
  it("keeps conflicting native area names when both area IDs are empty", () => {
    const native = {
      ...candidate,
      providerId: "mountain-project" as const,
      externalId: "105734732",
      locations: [{ ...area("Chew Tooth", 37.2306), externalId: "" }],
    };
    expect(
      matches([native], {
        ...seed,
        locations: [{ ...area(), externalId: "" }],
      }),
    ).toMatchObject([
      {
        confidence: "source",
        evidence: expect.arrayContaining([expect.stringMatching(/nearest local areas conflict/i)]),
      },
    ]);
  });
  it("preserves distant logged and current native area coordinates despite matching area IDs", () => {
    const recordedArea = { ...area(), externalId: "native-area" };
    const currentArea = { ...area("Renamed Goat Rock", 38), externalId: "native-area" };
    const native = {
      ...candidate,
      providerId: "mountain-project" as const,
      externalId: "105734732",
      locations: [currentArea],
    };
    expect(
      matchCatalogueCandidates(
        { ...seed, locations: [currentArea] },
        { candidates: [native], complete: true },
        [recordedArea],
      ),
    ).toMatchObject([
      {
        confidence: "source",
        evidence: expect.arrayContaining([expect.stringMatching(/nearest local areas conflict/i)]),
      },
    ]);
  });
  it("accepts a renamed explicit MP reference without name or grade equality", () => {
    const linked = {
      ...candidate,
      name: "Corner Route",
      references: [{ providerId: "mountain-project" as const, externalId: "105734732" }],
      tags: [
        {
          kind: "climb_type" as const,
          sourceKey: "sport",
          label: "Sport",
          category: null,
          scope: "direct" as const,
          inheritedFrom: null,
        },
      ],
    };
    expect(matches([linked])[0]).toMatchObject({
      confidence: "reference",
      candidate: linked,
      evidence: expect.arrayContaining([expect.stringMatching(/reference/i)]),
    });
  });
  it("admits local candidates by positive identity or name evidence before assessing conflicting IDs", () => {
    const linked = {
      ...candidate,
      name: "Corner Route",
      references: [{ providerId: "mountain-project" as const, externalId: "105736399" }],
    };
    const unrelated = {
      ...candidate,
      externalId: "unrelated",
      name: "The Yodel King",
      references: [{ providerId: "mountain-project" as const, externalId: "117907056" }],
    };
    const result = matches([linked, unrelated], {
      ...seed,
      externalId: "105736399",
      name: "Cheddar Corner",
    });
    expect(result).toMatchObject([{ candidate: linked, confidence: "reference" }]);
  });
  it("follows a reference carried by the seed", () => {
    expect(
      matches([{ ...candidate, name: "Renamed" }], {
        ...seed,
        references: [{ providerId: "openbeta", externalId: candidate.externalId }],
      })[0]?.confidence,
    ).toBe("reference");
  });
  it.each([
    { patch: { kind: "boulder" as const }, reason: /kind/i },
    { patch: { setting: "indoor" as const }, reason: /setting/i },
    { patch: { locations: [area("Chew Tooth", 37.24)] }, reason: /area/i },
  ])("keeps contradictory explicit references possible: $patch", ({ patch, reason }) => {
    const found = {
      ...candidate,
      ...patch,
      name: "Different name",
      references: [{ providerId: "mountain-project" as const, externalId: "105734732" }],
    };
    expect(matches([found])[0]).toMatchObject({
      confidence: "possible",
      evidence: expect.arrayContaining([expect.stringMatching(reason)]),
    });
  });
  it("does not infer a reference by matching names", () => {
    expect(
      matches([
        {
          ...candidate,
          locations: [],
          references: [{ providerId: "mountain-project", externalId: "wrong-id" }],
        },
      ])[0]?.confidence,
    ).toBe("possible");
  });
  it("corroborates presentation aliases and preserves independently attributed grade and style", () => {
    const aliased = {
      ...candidate,
      name: "Cheddar Corner",
      aliases: ["Swiss Cheese"],
      grade: "5.6",
    };
    expect(matches([aliased])[0]).toMatchObject({
      confidence: "corroborated",
      candidate: aliased,
      evidence: expect.arrayContaining([expect.stringMatching(/alias/i)]),
    });
  });
  it.each([
    "Swish Cheese",
    "Swiss Cheese Extension",
    "Swiss Cheese Left Start",
    "Swiss Cheese Traverse",
    "Swiss Cheese Pitch 2",
  ])("keeps approximate or qualified %s possible", (name) => {
    const result = matches([{ ...candidate, name }]);
    expect(result).toMatchObject([
      {
        confidence: "possible",
        evidence: expect.arrayContaining([expect.stringMatching(/approximate/i)]),
      },
    ]);
  });
  it("judges uniqueness within the compatible local area rather than distant or wrong-kind namesakes", () => {
    const result = matches([
      candidate,
      { ...candidate, externalId: "distant", locations: [area("Elsewhere", 40)] },
      { ...candidate, externalId: "boulder", kind: "boulder" },
    ]);
    expect(result.map((match) => match.confidence)).toEqual([
      "corroborated",
      "possible",
      "possible",
    ]);
  });
  it.each(["local", "unlocated"])(
    "keeps a match possible with a competing %s candidate",
    (competition) => {
      expect(
        matches([
          candidate,
          {
            ...candidate,
            externalId: "other",
            locations: competition === "local" ? candidate.locations : [],
          },
        ]).map((match) => match.confidence),
      ).toEqual(["possible", "possible"]);
    },
  );
  it("does not promote incomplete discovery or completeness for a different area", () => {
    expect(matches([candidate], seed, { complete: false })[0]?.confidence).toBe("possible");
    expect(
      matches([candidate], seed, { complete: true, searchArea: area("Other", 40) })[0]?.confidence,
    ).toBe("possible");
  });
  it("allows complete local-area coverage", () => {
    expect(matches([candidate], seed, { complete: true, searchArea: area() })[0]?.confidence).toBe(
      "corroborated",
    );
  });
  it("does not let shared park ancestry override conflicting nearest areas", () => {
    const park = area("Castle Rock State Park", 37.23);
    const result = matches([{ ...candidate, locations: [park, area("Chew Tooth", 37.2305)] }], {
      ...seed,
      locations: [park, area()],
    });
    expect(result[0]).toMatchObject({
      confidence: "possible",
      evidence: expect.arrayContaining([expect.stringMatching(/area/i)]),
    });
  });
  it("aligns an extra hierarchy level only when the nearer area does not contradict it", () => {
    const result = matches([{ ...candidate, locations: [area(), area("Lower Wall", 37.2306)] }]);
    expect(result[0]?.confidence).toBe("corroborated");
    expect(
      matches([{ ...candidate, locations: [area(), area("Lower Wall", 38)] }])[0]?.confidence,
    ).toBe("possible");
  });
  it.each([
    { seedSetting: null, foundSetting: "outdoor", confidence: "corroborated" },
    { seedSetting: "outdoor", foundSetting: null, confidence: "corroborated" },
    { seedSetting: null, foundSetting: null, confidence: "possible" },
    { seedSetting: "indoor", foundSetting: "indoor", confidence: "possible" },
    { seedSetting: "indoor", foundSetting: "outdoor", confidence: "possible" },
  ] as const)(
    "distinguishes unknown and contradictory settings: $seedSetting/$foundSetting",
    ({ seedSetting, foundSetting, confidence }) => {
      expect(
        matches([{ ...candidate, setting: foundSetting }], { ...seed, setting: seedSetting })[0]
          ?.confidence,
      ).toBe(confidence);
    },
  );
  it("requires known matching kinds and independent area geography", () => {
    expect(matches([{ ...candidate, kind: null }])[0]?.confidence).toBe("possible");
    expect(
      matches([{ ...candidate, locations: [area(), { ...area(), scope: "climb" }] }], {
        ...seed,
        locations: [{ ...area(), scope: "climb" }],
      })[0]?.confidence,
    ).toBe("possible");
    expect(
      matches([{ ...candidate, locations: [{ ...area(), coordinates: null }] }])[0]?.confidence,
    ).toBe("possible");
  });
  it.each([
    [0.0008, 0, "corroborated"],
    [0.0007, 0.0007, "possible"],
    [0.00091, 0, "possible"],
    [0, 0.0008, "corroborated"],
  ] as const)("uses great-circle metres for %s/%s offsets", (latitude, longitude, confidence) => {
    const origin = { ...area(), coordinates: { latitude: 0, longitude: 0 } };
    const nearby = { ...origin, coordinates: { latitude, longitude } };
    expect(
      matches([{ ...candidate, locations: [nearby] }], { ...seed, locations: [origin] })[0]
        ?.confidence,
    ).toBe(confidence);
  });
  it("does not turn duplicate source IDs or coincident climb/area points into independent evidence", () => {
    expect(matches([candidate, candidate])).toHaveLength(1);
    const unlocatedArea = { ...area(), coordinates: null };
    expect(
      matches([{ ...candidate, locations: [{ ...area(), scope: "climb" }, unlocatedArea] }])[0]
        ?.confidence,
    ).toBe("possible");
  });
  it("keeps conflicting duplicate rows order-independent without inferring confidence", () => {
    const local = { ...candidate, locations: [area("Goat Rock", 37.2306)] };
    const far = { ...candidate, locations: [area("Goat Rock", 39)] };
    for (const rows of [
      [local, far],
      [far, local],
      [local, local, far],
      [far, local, local],
    ]) {
      const result = matches(rows);
      expect(result.map((match) => match.confidence)).toEqual(["possible"]);
      for (const match of result)
        expect(match.evidence).toContain(
          "Conflicting duplicate observations for this provider ID.",
        );
    }
  });
  it("withholds reference promotion when multiple IDs in one provider claim the same reference", () => {
    const first = {
      ...candidate,
      providerId: "mountain-project" as const,
      externalId: "51",
      url: "https://www.mountainproject.com/route/51",
      references: [{ providerId: "kaya" as const, externalId: "123" }],
    };
    const second = {
      ...first,
      externalId: "52",
      url: "https://www.mountainproject.com/route/52",
    };
    for (const rows of [
      [first, second],
      [second, first],
    ]) {
      expect(
        matches(rows, {
          ...seed,
          providerId: "kaya",
          externalId: "123",
        }).map((match) => match.confidence),
      ).toEqual(["possible", "possible"]);
    }
  });
});

describe("nearest local area", () => {
  it("uses the final area in ancestry and never substitutes a route coordinate", () => {
    const nearest = { ...area("Nearest"), coordinates: null };
    expect(
      catalogueLocalArea([area("World"), nearest, { ...area("Route"), scope: "climb" }]),
    ).toEqual(nearest);
    expect(catalogueLocalArea([{ ...area(), scope: "climb" }])).toBeNull();
  });
});
