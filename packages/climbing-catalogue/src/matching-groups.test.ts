// cspell:words Calanques drilldown Eastside Verdon
import { expect, it } from "vitest";
import type { CatalogueLocation } from "./contracts.ts";
import {
  catalogueAreasAreNearby,
  groupCatalogueAreas,
  groupClimbs,
  type LocatedArea,
  normalizeClimbIdentity,
} from "./matching-groups.ts";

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

const outdoorArea = (
  id: string,
  providerId: string,
  name: string,
  parents: string[],
  options: {
    parentExternalId?: string;
    longitude?: number;
    latitude?: number;
    childAreasCount?: number;
    childNames?: ReadonlySet<string>;
  } = {},
): LocatedArea =>
  locatedArea(id, providerId, {
    area: {
      id,
      providerId,
      name,
      parentExternalId: options.parentExternalId,
      coordinates: { latitude: options.latitude ?? 40, longitude: options.longitude ?? -121.4 },
      ...(options.childAreasCount !== undefined
        ? { childAreasCount: options.childAreasCount }
        : {}),
    },
    ...(options.childNames ? { childNames: options.childNames } : {}),
    parents: parents.map((parent) => ({ name: parent })),
  });

const childGroups = (...items: LocatedArea[]) =>
  new Set(
    groupCatalogueAreas(new Map(items.map((item) => [item.area.id, item])), "children").values(),
  ).size;

const distinctiveChildNames = new Set([
  "moonstone beach",
  "marble mountain",
  "footsteps rock",
  "strawberry rock",
]);

const regionalPair = (leftChildNames: ReadonlySet<string>, rightChildNames: ReadonlySet<string>) =>
  childGroups(
    outdoorArea("a", "openbeta", "Northwest California", ["California"], {
      longitude: -121.4,
      latitude: 40.8,
      childNames: leftChildNames,
    }),
    outdoorArea("b", "mountain-project", "Redwood Coast", ["California"], {
      longitude: -121.41,
      latitude: 40.81,
      childNames: rightChildNames,
    }),
  );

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

it("groups repeated display listings only at an exact distinctive pin and ancestry", () => {
  const parent = { parentExternalId: "42" };
  const first = outdoorArea("one", "kaya", "Granite Gardens", ["USA", "Boulder"], parent);
  const second = outdoorArea("two", "kaya", "Granite Gardens", ["USA", "Boulder"], parent);
  for (const parentExternalId of [undefined, "43"]) {
    expect(childGroups(first, { ...second, area: { ...second.area, parentExternalId } })).toBe(2);
  }
  const third = outdoorArea("three", "openbeta", "Granite Gardens", ["Colorado", "Boulder"]);
  for (const context of ["children", "search"] as const) {
    const groups = groupCatalogueAreas(
      new Map([first, second, third].map((item) => [item.area.id, item])),
      context,
    );
    expect([...groups.values()]).toEqual(["one", "one", "one"]);
  }
  expect(childGroups(first, second)).toBe(1);
  expect(childGroups(first, { ...second, parents: [{ name: "Boulder" }] })).toBe(2);
  expect(childGroups(first, { ...second, area: { ...second.area, coordinates: null } })).toBe(2);
  expect(
    childGroups(
      first,
      outdoorArea("two", "kaya", "Granite Gardens", ["USA", "Boulder"], {
        ...parent,
        longitude: -121.40001,
      }),
    ),
  ).toBe(2);
  expect(
    childGroups(first, second, outdoorArea("other", "kaya", "Other Place", ["USA", "Boulder"])),
  ).toBe(3);
  expect(
    childGroups(
      ...["one", "two"].map((id) =>
        outdoorArea(id, "kaya", "Main Wall", ["USA", "Boulder"], parent),
      ),
    ),
  ).toBe(2);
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

it("matches directional area aliases and compatible immediate parent aliases for children", () => {
  expect(
    childGroups(
      outdoorArea("ob", "openbeta", "Sierra Eastside", ["California"], {
        longitude: -118.4,
        latitude: 37.4,
        childAreasCount: 20,
      }),
      outdoorArea("mp", "mountain-project", "Eastern Sierra", ["California"], {
        longitude: -118.5,
        latitude: 37.55,
        childAreasCount: 20,
      }),
    ),
  ).toBe(1);

  expect(
    childGroups(
      outdoorArea("ob-child", "openbeta", "Bishop", ["California", "Sierra Eastside"]),
      outdoorArea("mp-child", "mountain-project", "Bishop", ["California", "Eastern Sierra"]),
    ),
  ).toBe(1);
});

it("rejects contradictory directional labels and keeps one-sided regional aliases compatible", () => {
  const cases = [
    ["Eastern Sierra", "Western Sierra", 2],
    ["Northeast California", "Northwest California", 2],
    ["Upper Sierra", "Lower Sierra", 2],
    ["North Wall", "South Wall", 2],
    ["Northeastern California", "Northwestern California", 2],
    ["Sierra Eastern", "Sierra Western", 2],
    ["North Ridge", "South Ridge", 2],
    ["Northeast Ridge", "Southeast Ridge", 2],
    ["Northwest Ridge", "Southwest Ridge", 2],
    ["Southeast Ridge", "Southwest Ridge", 2],
    ["Upper Ridge", "Blue Ridge", 1],
    ["North Ridge", "Blue Ridge", 1],
  ] as const;
  const pairAreas = (leftName: string, rightName: string) => [
    outdoorArea("left", "openbeta", leftName, ["California"], {
      longitude: -121.4,
      latitude: 40.8,
      childNames: distinctiveChildNames,
    }),
    outdoorArea("right", "mountain-project", rightName, ["California"], {
      longitude: -121.41,
      latitude: 40.81,
      childNames: distinctiveChildNames,
    }),
  ];

  for (const [leftName, rightName, expected] of cases) {
    expect(childGroups(...pairAreas(leftName, rightName))).toBe(expected);
    expect(childGroups(...pairAreas(rightName, leftName))).toBe(expected);
  }
});

it("requires four distinct shared child names across different regional labels", () => {
  const threeChildNames = new Set([...distinctiveChildNames].slice(0, 3));
  expect(regionalPair(distinctiveChildNames, distinctiveChildNames)).toBe(1);
  expect(regionalPair(threeChildNames, threeChildNames)).toBe(2);
  const drilldown = (otherParent: string, names: ReadonlySet<string>) =>
    [...names].flatMap((name) => [
      outdoorArea(`ob-${name}`, "openbeta", name, ["Northwest California"]),
      outdoorArea(`mp-${name}`, "mountain-project", name, [otherParent]),
    ]);
  expect(childGroups(...drilldown("Redwood Coast", distinctiveChildNames))).toBe(4);
  expect(childGroups(...drilldown("Northeast California", distinctiveChildNames))).toBe(8);
  expect(childGroups(...drilldown("Redwood Coast", threeChildNames))).toBe(6);
});

it("rejects weak overlap of three distinctive and one generic child name", () => {
  for (const generic of [
    "the sector blue",
    "sector blue",
    "north face",
    "wall 2",
    "area a",
    "unknown",
    "boulder green",
    "main wall",
  ]) {
    const weakChildNames = new Set([...distinctiveChildNames].slice(0, 3).concat(generic));
    expect(regionalPair(weakChildNames, weakChildNames)).toBe(2);
  }
});

it("relaxes the distance allowance only for repeated pins of three or more siblings", () => {
  const at = (id: string, providerId: string, name: string, longitude: number) =>
    outdoorArea(id, providerId, name, ["France"], { longitude, latitude: 40 });
  const base = [
    at("r1", "p1", "Distant Rock", -121.4),
    at("c1", "p1", "Distant Cliff", -121.4),
    at("r2", "p2", "Distant Rock", -122.6),
    at("f1", "p2", "Distant Face", -122.6),
  ];
  const extra = at("g1", "p1", "Distant Gully", -121.4);
  expect(childGroups(...base)).toBe(4);
  expect(childGroups(...base, extra)).toBe(4);
  expect(childGroups(extra, ...[...base].reverse())).toBe(4);
});

it("relaxes the distance allowance only for counted areas", () => {
  const areaAt = (id: string, providerId: string, count: number, latitude: number) =>
    outdoorArea(id, providerId, "Distant Area", ["France"], {
      longitude: -121.4,
      latitude,
      childAreasCount: count,
    });
  expect(childGroups(areaAt("a", "p1", 2, 40), areaAt("b", "p2", 1, 40.1))).toBe(1);
  expect(childGroups(areaAt("a", "p1", 1, 40), areaAt("b", "p2", 1, 40.1))).toBe(2);
});

it("does not relax the distance allowance for wall-like labels without overlap", () => {
  for (const name of ["Granite Wall", "Wall Street"]) {
    const left = outdoorArea("a", "openbeta", name, ["France"], { latitude: 40 });
    const right = outdoorArea("b", "mountain-project", name, ["France"], {
      latitude: 40.1,
      childAreasCount: 2,
    });
    expect(childGroups(left, right)).toBe(2);
  }
});

it("allows a far exact broad Colorado area with strong shared child evidence", () => {
  const shared = new Set(Array.from({ length: 22 }, (_, index) => `distinctive crag ${index}`));
  const leftNames = new Set([...shared, ...Array.from({ length: 5 }, (_, i) => `left crag ${i}`)]);
  const rightNames = new Set([
    ...shared,
    ...Array.from({ length: 3 }, (_, i) => `right crag ${i}`),
  ]);
  const pair = (
    firstNames: ReadonlySet<string>,
    secondNames: ReadonlySet<string>,
    {
      firstCount = 2,
      secondCount = 2,
      secondLatitude = 40.2565,
      secondName = "Alpine Rock",
      secondParent = "Colorado",
    }: {
      firstCount?: number;
      secondCount?: number;
      secondLatitude?: number;
      secondName?: string;
      secondParent?: string;
    } = {},
  ) => [
    outdoorArea("a", "openbeta", "Alpine Rock", ["Colorado"], {
      longitude: -106.26237,
      latitude: 39.34146,
      childAreasCount: firstCount,
      childNames: firstNames,
    }),
    outdoorArea("b", "mountain-project", secondName, [secondParent], {
      longitude: -105.6569,
      latitude: secondLatitude,
      childAreasCount: secondCount,
      childNames: secondNames,
    }),
  ];
  expect(childGroups(...pair(leftNames, rightNames))).toBe(1);
  expect(childGroups(...[...pair(leftNames, rightNames)].reverse())).toBe(1);
  expect(childGroups(...pair(leftNames, rightNames, { secondName: "Eastern Sierra" }))).toBe(2);

  const thresholdPair = (sharedCount: number, largerCount: number) => {
    const common = new Set(Array.from({ length: sharedCount }, (_, i) => `shared crag ${i}`));
    const larger = new Set([
      ...common,
      ...Array.from({ length: largerCount - sharedCount }, (_, i) => `unique crag ${i}`),
    ]);
    return pair(larger, common);
  };
  expect(childGroups(...thresholdPair(8, 10))).toBe(1);
  expect(childGroups(...thresholdPair(7, 7))).toBe(2);
  expect(childGroups(...thresholdPair(9, 12))).toBe(1);
  expect(childGroups(...thresholdPair(9, 13))).toBe(2);
  expect(childGroups(...pair(leftNames, rightNames, { firstCount: 1, secondCount: 1 }))).toBe(2);
  expect(childGroups(...pair(leftNames, rightNames, { secondName: "Alpine Rock, Colorado" }))).toBe(
    2,
  );
  expect(childGroups(...pair(leftNames, rightNames, { secondParent: "Utah" }))).toBe(2);
  expect(childGroups(...pair(leftNames, rightNames, { secondLatitude: 40.6 }))).toBe(1);
  expect(childGroups(...pair(leftNames, rightNames, { secondLatitude: 40.61 }))).toBe(2);
});

it("uses shared distinctive child names for nearby different-label regional areas with both input orders", () => {
  const names = (count: number, prefix: string) =>
    new Set(Array.from({ length: count }, (_, index) => `${prefix} distinctive area ${index + 1}`));
  const shared = names(4, "shared");
  const left = (id: string, providerId: string, childNames: ReadonlySet<string>) =>
    outdoorArea(id, providerId, "Northwest California", ["California"], {
      longitude: -121.4,
      latitude: 40.8,
      childAreasCount: 12,
      childNames,
    });
  const right = (id: string, providerId: string, childNames: ReadonlySet<string>) =>
    outdoorArea(id, providerId, "Redwood Coast", ["California"], {
      longitude: -121.41,
      latitude: 40.81,
      childAreasCount: 12,
      childNames,
    });
  const mergeLeft = new Set([...shared, ...names(4, "merge left")]); // 8
  const mergeRight = new Set([...shared, ...names(6, "merge right")]); // 10
  const splitLeft = new Set([...shared, ...names(5, "split left")]); // 9
  const splitRight = new Set([...shared, ...names(6, "split right")]); // 10

  expect(
    childGroups(left("ml", "openbeta", mergeLeft), right("mr", "mountain-project", mergeRight)),
  ).toBe(1);
  expect(
    childGroups(right("mr", "mountain-project", mergeRight), left("ml", "openbeta", mergeLeft)),
  ).toBe(1);
  expect(
    childGroups(left("sl", "openbeta", splitLeft), right("sr", "mountain-project", splitRight)),
  ).toBe(2);
  expect(
    childGroups(right("sr", "mountain-project", splitRight), left("sl", "openbeta", splitLeft)),
  ).toBe(2);
});

it("does not merge generic regional labels from repeated pins or identical descendants", () => {
  const identicalChildren = new Set(["castle crags", "doyle area", "lassen area", "mount shasta"]);
  const genericNames = ["Main Area", "Unknown", "Boulder 1", "North Wall"] as const;

  for (const name of genericNames) {
    expect(
      childGroups(
        outdoorArea("a", "openbeta", name, ["California"], {
          longitude: -121.4,
          childAreasCount: 8,
          childNames: identicalChildren,
        }),
        outdoorArea("b", "mountain-project", name, ["California"], {
          longitude: -121.41,
          childAreasCount: 8,
          childNames: identicalChildren,
        }),
      ),
    ).toBe(2);
  }

  // Same label and same parent is still not enough when the label is generic.
  expect(
    childGroups(
      outdoorArea("same-parent-a", "openbeta", "Main Area", ["California"], {
        longitude: -121.4,
        latitude: 40,
        childAreasCount: 8,
        childNames: identicalChildren,
      }),
      outdoorArea("same-parent-b", "mountain-project", "Main Area", ["California"], {
        longitude: -121.5,
        latitude: 40.05,
        childAreasCount: 8,
        childNames: identicalChildren,
      }),
    ),
  ).toBe(2);

  expect(
    childGroups(
      outdoorArea("generic-a1", "openbeta", "Main Area", ["California"], { longitude: -121.4 }),
      outdoorArea("generic-a2", "openbeta", "Another Area", ["California"], { longitude: -121.4 }),
      outdoorArea("generic-a3", "openbeta", "Third Area", ["California"], { longitude: -121.4 }),
      outdoorArea("generic-b", "mountain-project", "Main Area", ["California"], {
        longitude: -121.41,
      }),
    ),
  ).toBe(4);
});
it("does not let repeated same-provider placeholder pins veto a strong unique exact child match", () => {
  const child = (
    id: string,
    providerId: string,
    name: string,
    parents: string[],
    longitude = 2,
    latitude = 46,
  ) =>
    locatedArea(id, providerId, {
      area: { id, providerId, name, coordinates: { latitude, longitude } },
      parents: parents.map((parent) => ({ name: parent })),
    });
  const areas = new Map([
    ["ob-a", child("a", "openbeta", "A", ["France"])],
    ["ob-b", child("b", "openbeta", "B", ["France"])],
    ["ob-c", child("c", "openbeta", "C", ["France"])],
    ["ob-d", child("d", "openbeta", "Calanques", ["France"])],
    ["crag-d", child("d2", "thecrag", "Calanques", ["France"], 5.4, 43.2)],
  ]);
  const grouped = groupCatalogueAreas(areas, "children");
  expect(grouped.get("ob-d")).toBe(grouped.get("crag-d"));
});

it("uses child evidence only under one parent, preserving unrelated and ambiguous siblings", () => {
  const parent = (
    id: string,
    providerId: string,
    name: string,
    longitude: number,
    count?: number,
  ) =>
    locatedArea(id, providerId, {
      area: {
        id,
        providerId,
        name,
        coordinates: { latitude: 40, longitude },
        childAreasCount: count,
      },
    });
  const mountainProjectParent = parent("a", "mountain-project", "Northeast California", -121.4, 9);
  const openBetaParent = parent("b", "openbeta", mountainProjectParent.area.name, -121.6);
  const rows = (...entries: LocatedArea[]) =>
    new Map(entries.map((entry) => [entry.area.id, entry]));
  const countGroups = (...entries: LocatedArea[]) =>
    new Set(groupCatalogueAreas(rows(...entries), "children").values()).size;

  expect(countGroups(mountainProjectParent, openBetaParent)).toBe(1);
  expect(
    new Set(groupCatalogueAreas(rows(mountainProjectParent, openBetaParent), "search").values())
      .size,
  ).toBe(2);
  expect(
    countGroups(mountainProjectParent, parent("c", "openbeta", "Northwest California", -121.4)),
  ).toBe(2);
  expect(
    countGroups(
      mountainProjectParent,
      openBetaParent,
      parent("d", "openbeta", mountainProjectParent.area.name, -121.61),
    ),
  ).toBe(3);
  expect(
    countGroups(
      mountainProjectParent,
      parent("f", "openbeta", mountainProjectParent.area.name, -115),
    ),
  ).toBe(2);
  expect(
    countGroups(mountainProjectParent, { ...openBetaParent, parents: [{ name: "Nevada" }] }),
  ).toBe(2);
  expect(
    countGroups(parent("g", "kaya", mountainProjectParent.area.name, -121.4), openBetaParent),
  ).toBe(2);
  expect(
    countGroups(
      parent("wall", "kaya", "North Wall", -121.4, 5),
      parent("wall2", "thecrag", "North Wall", -121.6),
    ),
  ).toBe(2);

  const sharedChildNames = new Set(["castle crags", "doyle area", "lassen area", "mount shasta"]);
  const kayaRedwoodCoast = parent("h", "kaya", "Redwood Coast", -121.6);
  expect(
    countGroups(
      { ...mountainProjectParent, childNames: sharedChildNames },
      { ...kayaRedwoodCoast, childNames: sharedChildNames },
    ),
  ).toBe(1);
  expect(
    countGroups(
      { ...mountainProjectParent, childNames: sharedChildNames },
      { ...kayaRedwoodCoast, childNames: new Set(["castle crags"]) },
    ),
  ).toBe(2);
});

it("recognizes regional names with articles, inflections or an explicit parent suffix", () => {
  const pair = (left: string, right: string, parent: string) => {
    const members = [left, right].map((name, index) =>
      locatedArea(name, String(index), {
        area: {
          id: name,
          providerId: String(index),
          name,
          coordinates: null,
          childAreasCount: index === 0 ? 8 : undefined,
        },
        parents: [{ name: parent }],
      }),
    );
    return new Set(
      groupCatalogueAreas(
        new Map(members.map((member) => [member.area.id, member])),
        "children",
      ).values(),
    ).size;
  };
  expect(pair("Calanques", "Les Calanques", "France")).toBe(1);
  expect(pair("Gorge du Verdon", "Gorges du Verdon", "France")).toBe(1);
  expect(pair("Empire", "Empire, Colorado", "Colorado")).toBe(1);
  expect(pair("Empire", "Empire, Nevada", "Colorado")).toBe(2);
  expect(pair("Western Sierra", "Eastern Sierra", "California")).toBe(2);
});
