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
