import { expect, it } from "vitest";
import { ClimbingCatalogue } from "./catalogue.ts";
import type { CatalogueAreaResult, ClimbingCatalogueAdapter } from "./contracts.ts";

type Area = CatalogueAreaResult["areas"][number];
const pin = { latitude: 61.0183, longitude: -149.7375 };
const mountain: Area = {
  externalId: "108167356",
  name: "Boy Scout Rocks",
  scope: "area",
  coordinates: pin,
  ancestors: ["Alaska", "South Central Alaska", "Seward Highway"],
  url: "https://www.mountainproject.com/area/108167356",
};
const openBeta: Area = {
  ...mountain,
  externalId: "c49671f3-78e2-55a5-9798-e8794eb5eea4",
  ancestors: ["USA", "Alaska", "Anchorage & South Central Alaska", "Seward Highway"],
  url: "https://openbeta.io/area/c49671f3-78e2-55a5-9798-e8794eb5eea4",
};

function adapter(
  providerId: "mountain-project" | "openbeta",
  areas: Area[],
  children: Area[] = [],
): ClimbingCatalogueAdapter {
  return {
    providerId,
    search: async () => ({ candidates: [], complete: true }),
    searchAreas: async () => ({ areas, complete: true }),
    getAreaRoutes: async (externalId) => ({
      candidates: [],
      complete: true,
      searchArea: { externalId, name: "Boy Scout Rocks", scope: "area", coordinates: pin },
      childAreas: { areas: children, complete: true },
    }),
  };
}

function child(parent: Area, name: string, externalId: string): Area {
  return {
    ...parent,
    externalId,
    name,
    ancestors: [...parent.ancestors, parent.name],
    coordinates: parent === mountain ? null : pin,
    url: parent.url.replace(parent.externalId, externalId),
  };
}

async function search(openBetaAreas: Area[]) {
  return new ClimbingCatalogue({
    adapters: [adapter("mountain-project", [mountain]), adapter("openbeta", openBetaAreas)],
  }).searchAreas("Boy Scout");
}

it("groups Alaska and California sources and pairs direct children", async () => {
  const californiaMountain: Area = {
    ...mountain,
    externalId: "105734066",
    coordinates: { latitude: 37.8469, longitude: -121.9267 },
    ancestors: ["California", "San Francisco Bay Area", "East Bay Area", "Mount Diablo State Park"],
    url: "https://www.mountainproject.com/area/105734066/boy-scout-rocks",
  };
  const californiaOpenBeta: Area = {
    ...openBeta,
    externalId: "26fee91f-b3ef-5fcf-8d3b-489b0d1c4945",
    coordinates: { latitude: 37.846916666666665, longitude: -121.92639000000001 },
    ancestors: ["USA", "California", "San Francisco Bay Area", "Mount Diablo State Park"],
    url: "https://openbeta.io/area/26fee91f-b3ef-5fcf-8d3b-489b0d1c4945",
  };
  const mountainChildren = [
    child(mountain, "Main Area", "108167366"),
    child(mountain, "Upper Boy Scout Rock", "108167426"),
  ];
  const openBetaChildren = [
    child(openBeta, "Upper Boy Scout Rock", "45df425a-29bf-59c7-9069-de1b0c631c17"),
    child(openBeta, "Main Area", "3eabd531-271e-5dd5-ba34-03fd62d0ba2d"),
  ];
  const catalogue = new ClimbingCatalogue({
    adapters: [
      adapter("mountain-project", [mountain, californiaMountain], mountainChildren),
      adapter("openbeta", [openBeta, californiaOpenBeta], openBetaChildren),
    ],
  });
  const { areas } = await catalogue.searchAreas("Boy Scout");
  expect(areas.map((item) => item.sources.map((source) => source.area))).toEqual([
    [mountain, openBeta],
    [californiaMountain, californiaOpenBeta],
  ]);
  const alaska = areas[0];
  if (!alaska) throw new Error("Missing Alaska");
  const { childAreas } = await catalogue.getAreaRoutes(alaska);
  expect(childAreas.map((item) => item.sources.map((source) => source.area))).toEqual([
    [mountainChildren[0], openBetaChildren[1]],
    [mountainChildren[1], openBetaChildren[0]],
  ]);
});

it("keeps Alaska separate when either search pin is missing", async () => {
  expect((await search([{ ...openBeta, coordinates: null }])).areas).toHaveLength(2);
});

it("keeps same-provider duplicate names separate", async () => {
  const duplicate = {
    ...openBeta,
    externalId: "00000000-0000-4000-8000-000000000021",
    url: "https://openbeta.io/area/00000000-0000-4000-8000-000000000021",
  };
  expect((await search([openBeta, duplicate])).areas).toHaveLength(3);
});

it("keeps nearby areas with different immediate parents separate", async () => {
  expect(
    (await search([{ ...openBeta, ancestors: ["Alaska", "Different Highway"] }])).areas,
  ).toHaveLength(2);
});

it("keeps same-parent areas more than 100 metres apart separate", async () => {
  expect(
    (await search([{ ...openBeta, coordinates: { ...pin, latitude: 60 } }])).areas,
  ).toHaveLength(2);
});
