// @vitest-environment jsdom
import type { ClimbingCatalogueContext as Context } from "@dofek/training/climbing-catalogue";
import { act, fireEvent, render, screen } from "@testing-library/react";
import { Linking } from "react-native";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ClimbingCatalogueContext } from "./ClimbingCatalogueContext";

it.each([false, true])(
  "renders mixed confidence candidates in the supplied server order (reversed=%s)",
  (reversed) => {
    const source = ready.sources[0];
    const match = source?.matches[0];
    if (!source || !match) throw new Error("Missing fixture match");
    const mixed = [
      { confidence: "corroborated" as const, name: "Swiss Cheese at Goat Rock" },
      { confidence: "possible" as const, name: "Swiss Cheese at Distant Wall" },
      { confidence: "possible" as const, name: "Swiss Cheese at Other Crag" },
    ];
    if (reversed) mixed.reverse();
    useQuery.mockReturnValue({
      isFetchedAfterMount: true,
      refetch,
      error: null,
      isLoading: false,
      data: {
        ...ready,
        sources: [
          {
            ...source,
            matches: mixed.map((item, index) => ({
              ...match,
              confidence: item.confidence,
              evidence: [
                item.confidence === "corroborated"
                  ? "Local areas align within 100 m: Goat Rock / Goat Rock."
                  : "Nearest local areas conflict.",
              ],
              candidate: { ...match.candidate, externalId: String(index), name: item.name },
            })),
          },
        ],
      },
    });
    render(<ClimbingCatalogueContext id="log-1" />);
    open();
    expect(screen.getAllByRole("link").map((link) => link.textContent)).toEqual(
      reversed
        ? [
            "Swiss Cheese at Other Crag",
            "Swiss Cheese at Distant Wall",
            "Swiss Cheese at Goat Rock",
          ]
        : [
            "Swiss Cheese at Goat Rock",
            "Swiss Cheese at Distant Wall",
            "Swiss Cheese at Other Crag",
          ],
    );
    expect(screen.getByText("Location corroborated")).toBeTruthy();
    expect(screen.getAllByText("Possible match")).toHaveLength(2);
    expect(screen.getByText("Local areas align within 100 m: Goat Rock / Goat Rock.")).toBeTruthy();
  },
);

// Exercise the same Pressable/View implementation as mobile Storybook; the
// global native mock translates accessibilityState more broadly than RN Web.
vi.mock("react-native", () => vi.importActual<typeof import("react-native")>("react-native-web"));

const { useQuery, useMutation, mutate, setData, refetch } = vi.hoisted(() => ({
  useQuery: vi.fn(),
  useMutation: vi.fn(),
  mutate: vi.fn(),
  setData: vi.fn(),
  refetch: vi.fn(),
}));
vi.mock("../lib/trpc", () => ({
  trpc: {
    useUtils: () => ({ climbing: { catalogueContext: { setData } } }),
    climbing: { catalogueContext: { useQuery }, refreshCatalogueContext: { useMutation } },
  },
}));
const missing: Context = {
  status: "missing",
  fetchedAt: null,
  expiresAt: null,
  error: null,
  sources: [],
};
const ready: Context = {
  ...missing,
  status: "ready",
  sources: [
    {
      providerId: "kaya",
      searchComplete: false,
      matches: [
        {
          confidence: "possible",
          candidate: {
            providerId: "kaya",
            externalId: "1",
            url: "https://kaya-app.kayaclimb.com/climb/1",
            name: "The Arete",
            kind: "boulder",
            setting: "outdoor",
            locations: [],
            grade: "V4",
            angle: { value: 25, unit: null },
            tags: [
              {
                kind: "steepness",
                sourceKey: "slab",
                label: "Slab",
                category: null,
                scope: "direct",
                inheritedFrom: null,
              },
              {
                kind: "steepness",
                sourceKey: "overhang",
                label: "Overhang",
                category: null,
                scope: "direct",
                inheritedFrom: null,
              },
              {
                kind: "hold",
                sourceKey: "crimp",
                label: "Crimps",
                category: null,
                scope: "inherited",
                inheritedFrom: "The Valley",
              },
              {
                kind: "other",
                sourceKey: "movement-1",
                label: "Source movement",
                category: "Movement",
                scope: "direct",
                inheritedFrom: null,
              },
              {
                kind: "other",
                sourceKey: "arete",
                label: "Arête",
                category: null,
                scope: "inherited",
                inheritedFrom: "The Valley",
              },
            ],
          },
        },
      ],
    },
  ],
};
beforeEach(() => {
  vi.clearAllMocks();
  useQuery.mockReturnValue({
    isFetchedAfterMount: true,
    refetch,
    data: missing,
    error: null,
    isLoading: false,
  });
  useMutation.mockReturnValue({ mutate, error: null, isPending: false });
});
function open() {
  fireEvent.click(screen.getByRole("button", { name: "Catalogue information" }));
}
it("opens cached context only on disclosure and explicitly requests discovery", () => {
  render(<ClimbingCatalogueContext id="log-1" />);
  expect(useQuery).not.toHaveBeenCalled();
  open();
  expect(useQuery.mock.lastCall?.[1].enabled).toBe(true);
  expect(useQuery.mock.lastCall?.[1].staleTime).toBe(0);
  expect(
    screen.getByRole("button", { name: "Catalogue information" }).getAttribute("aria-expanded"),
  ).toBe("true");
  fireEvent.click(screen.getByRole("button", { name: "Look up climb" }));
  expect(mutate).toHaveBeenCalledWith({ id: "log-1" });
});
it("qualifies possible matches, inherited tags, multiple steepness and unknown angle units", () => {
  useQuery.mockReturnValue({
    isFetchedAfterMount: true,
    refetch,
    data: ready,
    error: null,
    isLoading: false,
  });
  render(<ClimbingCatalogueContext id="log-1" />);
  open();
  expect(screen.getByText(/Possible match/)).toBeTruthy();
  expect(screen.getByText("Catalogue grade: V4")).toBeTruthy();
  expect(screen.getByText(/Slab/)).toBeTruthy();
  expect(screen.getByText(/Overhang/)).toBeTruthy();
  expect(screen.getByText(/Crimps \(inherited from The Valley\)/)).toBeTruthy();
  expect(screen.getByText("Movement: Source movement")).toBeTruthy();
  expect(screen.getByText("Tag: Arête (inherited from The Valley)")).toBeTruthy();
  expect(screen.getByText("Source angle: 25 (units not supplied)")).toBeTruthy();
  expect(screen.getByText(/Search incomplete/)).toBeTruthy();
});
it("retains cached context and exact errors when refresh fails", () => {
  useQuery.mockReturnValue({
    isFetchedAfterMount: true,
    refetch,
    data: ready,
    error: new Error("Catalogue lookup unavailable."),
    isLoading: false,
  });
  render(<ClimbingCatalogueContext id="log-1" />);
  open();
  expect(screen.getByText("Catalogue lookup unavailable.")).toBeTruthy();
  expect(screen.getByText("Catalogue grade: V4")).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Update climb information" }));
  expect(mutate).toHaveBeenCalledWith({ id: "log-1" });
});
it("polls pending lookups and stops on terminal status or errors", () => {
  useQuery.mockReturnValue({
    isFetchedAfterMount: true,
    refetch,
    data: { ...missing, status: "pending" },
    error: null,
    isLoading: false,
  });
  render(<ClimbingCatalogueContext id="log-1" />);
  open();
  expect(screen.getByText("Looking up catalogue info…")).toBeTruthy();
  const interval = useQuery.mock.lastCall?.[1].refetchInterval;
  expect(interval({ state: { data: { status: "pending" }, error: null } })).toBe(1500);
  expect(interval({ state: { data: { status: "ready" }, error: null } })).toBe(false);
  expect(interval({ state: { data: { status: "pending" }, error: new Error("failed") } })).toBe(
    false,
  );
  const pending = { ...missing, status: "pending" };
  useMutation.mock.lastCall?.[0].onSuccess(pending);
  expect(setData).toHaveBeenCalledWith({ id: "log-1" }, pending);
});
it("renders the empty state when no catalogue sources were searched", () => {
  useQuery.mockReturnValue({
    isFetchedAfterMount: true,
    refetch,
    data: { ...missing, status: "ready" },
    error: null,
    isLoading: false,
  });
  render(<ClimbingCatalogueContext id="log-1" />);
  open();
  expect(screen.getByText("No catalogue candidates to display.")).toBeTruthy();
});
it("renders the empty state after a completed source search", () => {
  useQuery.mockReturnValue({
    isFetchedAfterMount: true,
    refetch,
    data: {
      ...ready,
      sources: ready.sources.map((source) => ({ ...source, searchComplete: true, matches: [] })),
    },
    error: null,
    isLoading: false,
  });
  render(<ClimbingCatalogueContext id="log-1" />);
  open();
  expect(screen.getByText("No catalogue candidates to display.")).toBeTruthy();
});

it.each([
  ["source", "Own source"],
  ["reference", "Provider reference"],
  ["corroborated", "Location corroborated"],
] as const)("labels %s evidence separately from possible matches", (confidence, label) => {
  const source = ready.sources[0];
  if (!source) throw new Error("Missing fixture source");
  const match = source.matches[0];
  if (!match) throw new Error("Missing fixture match");
  useQuery.mockReturnValue({
    isFetchedAfterMount: true,
    refetch,
    data: {
      ...ready,
      sources: [
        {
          ...source,
          matches: [
            {
              ...match,
              confidence,
              candidate: {
                ...match.candidate,
                angle: { value: 0, unit: "degrees" },
                tags: [
                  {
                    kind: "hold",
                    sourceKey: "sloper",
                    label: "Slopers",
                    category: null,
                    scope: "inherited",
                    inheritedFrom: null,
                  },
                ],
              },
            },
          ],
        },
      ],
    },
    error: null,
  });
  render(<ClimbingCatalogueContext id="log-1" />);
  open();
  expect(screen.getByText(label)).toBeTruthy();
  expect(screen.getByText("Source angle: 0°")).toBeTruthy();
  expect(screen.getByText("Holds: Slopers (inherited)")).toBeTruthy();
});
it("offers recovery when polling fails during a pending lookup", () => {
  useQuery.mockReturnValue({
    isFetchedAfterMount: true,
    refetch,
    data: { ...missing, status: "pending" },
    error: new Error("Reconnect to check catalogue status."),
  });
  render(<ClimbingCatalogueContext id="log-1" />);
  open();
  expect(screen.getByText("Reconnect to check catalogue status.")).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Update climb information" }));
  expect(mutate).toHaveBeenCalledWith({ id: "log-1" });
});

afterEach(() => vi.useRealTimers());
it.each(["NOT_FOUND", "UNAUTHORIZED", "FORBIDDEN", "PRECONDITION_FAILED"])(
  "hides retained cache after %s authorization failure",
  (code) => {
    useQuery.mockReturnValue({
      data: ready,
      isFetchedAfterMount: true,
      refetch,
      error: { message: "Climbing log not found", data: { code } },
    });
    render(<ClimbingCatalogueContext id="log-1" />);
    open();
    expect(screen.queryByText("Catalogue grade: V4")).toBeNull();
    expect(screen.getByText("Climbing log not found")).toBeTruthy();
  },
);
it("withholds prior context until ownership is revalidated after mount", () => {
  useQuery.mockReturnValue({
    data: ready,
    isFetchedAfterMount: false,
    refetch,
    isFetching: true,
    error: null,
  });
  const view = render(<ClimbingCatalogueContext id="log-1" />);
  open();
  expect(screen.queryByText("Catalogue grade: V4")).toBeNull();
  expect(screen.getByText("Loading climb information…")).toBeTruthy();
  useQuery.mockReturnValue({
    data: ready,
    isFetchedAfterMount: true,
    refetch,
    isFetching: false,
    error: null,
  });
  view.rerender(<ClimbingCatalogueContext id="log-1" />);
  expect(screen.getByText("Catalogue grade: V4")).toBeTruthy();
});
it.each(["ready", "error"] as const)(
  "hides %s context and revalidates once at expiry while mounted",
  (status) => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-10-27T12:00:00Z"));
    useQuery.mockReturnValue({
      data: { ...ready, status, expiresAt: "2026-10-27T12:00:01Z" },
      isFetchedAfterMount: true,
      refetch,
      error: null,
    });
    render(<ClimbingCatalogueContext id="log-1" />);
    open();
    expect(screen.getByText("Catalogue grade: V4")).toBeTruthy();
    act(() => {
      vi.advanceTimersByTime(1000);
    });
    expect(screen.queryByText("Catalogue grade: V4")).toBeNull();
    expect(refetch).toHaveBeenCalledOnce();
    act(() => {
      vi.advanceTimersByTime(30000);
    });
    expect(refetch).toHaveBeenCalledOnce();
  },
);
it("keeps unexpired context when only refresh mutation fails", () => {
  useQuery.mockReturnValue({
    data: { ...ready, expiresAt: new Date(Date.now() + 60_000).toISOString() },
    isFetchedAfterMount: true,
    refetch,
    error: null,
  });
  useMutation.mockReturnValue({
    mutate,
    error: new Error("Catalogue refresh could not be queued."),
    isPending: false,
  });
  render(<ClimbingCatalogueContext id="log-1" />);
  open();
  expect(screen.getByText("Catalogue grade: V4")).toBeTruthy();
  expect(screen.getByText("Catalogue refresh could not be queued.")).toBeTruthy();
});

it("shows all catalogue climb types separately from wall and personal ascent facts", () => {
  const source = ready.sources[0];
  const match = source?.matches[0];
  if (!source || !match) throw new Error("Missing fixture match");
  const labels = ["Trad", "Sport", "Top rope", "Mixed trad", "Aid"];
  useQuery.mockReturnValue({
    isFetchedAfterMount: true,
    refetch,
    error: null,
    data: {
      ...ready,
      sources: [
        {
          ...source,
          matches: [
            {
              ...match,
              candidate: {
                ...match.candidate,
                tags: labels.map((label) => ({
                  kind: "climb_type",
                  sourceKey: "type",
                  label,
                  category: null,
                  scope: "direct",
                  inheritedFrom: null,
                })),
              },
            },
          ],
        },
      ],
    },
  });
  render(<ClimbingCatalogueContext id="log-1" />);
  open();
  for (const label of labels) expect(screen.getByText(`Climb type: ${label}`)).toBeTruthy();
});

it.each([
  [
    "reference",
    [
      "Explicit Mountain Project reference 105736399.",
      "Catalogue name differs from the logged name.",
    ],
  ],
  [
    "possible",
    [
      "Explicit Mountain Project reference 105736399.",
      "Conflict: local areas differ: Goat Rock and Chew Tooth.",
    ],
  ],
] as const)(
  "displays server evidence for a %s match within the local search area",
  (confidence, evidence) => {
    const source = ready.sources[0];
    const match = source?.matches[0];
    if (!source || !match) throw new Error("Missing fixture match");
    useQuery.mockReturnValue({
      isFetchedAfterMount: true,
      refetch,
      error: null,
      data: {
        ...ready,
        sources: [
          {
            ...source,
            searchArea: {
              externalId: "goat-rock",
              name: "Goat Rock",
              scope: "area",
              coordinates: null,
            },
            matches: [
              {
                ...match,
                confidence,
                evidence: [...evidence],
                candidate: { ...match.candidate, name: "Corner Route" },
              },
            ],
          },
        ],
      },
    });
    render(<ClimbingCatalogueContext id="log-1" />);
    open();
    expect(screen.getByText("Search area: Goat Rock")).toBeTruthy();
    expect(screen.getByRole("link", { name: "Corner Route" })).toBeTruthy();
    for (const reason of evidence) expect(screen.getByText(reason)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Catalogue information" }));
    expect(
      screen.getByRole("button", { name: "Catalogue information" }).getAttribute("aria-expanded"),
    ).toBe("false");
    expect(screen.queryByText(evidence[0])).toBeNull();
  },
);

it.each(["unverified", "truncated", "confirmed"] as const)(
  "describes %s search coverage",
  (searchCoverage) => {
    useQuery.mockReturnValue({
      isFetchedAfterMount: true,
      refetch,
      error: null,
      data: {
        ...ready,
        sources: [
          {
            providerId: "openbeta",
            searchComplete: searchCoverage === "confirmed",
            searchCoverage,
            searchArea: {
              externalId: "goat-rock",
              name: "Goat Rock",
              scope: "area",
              coordinates: null,
            },
            matches: [],
          },
        ],
      },
    });
    render(<ClimbingCatalogueContext id="log-1" />);
    open();
    expect(screen.getByText("No catalogue candidates to display.")).toBeTruthy();
    expect(screen.getByText("Search area: Goat Rock")).toBeTruthy();
    expect(Boolean(screen.queryByText(/Search incomplete/))).toBe(searchCoverage === "truncated");
  },
);

it("qualifies empty results when local discovery is incomplete", () => {
  useQuery.mockReturnValue({
    isFetchedAfterMount: true,
    refetch,
    error: null,
    data: {
      ...ready,
      sources: [
        {
          providerId: "openbeta",
          searchComplete: false,
          searchArea: {
            externalId: "goat-rock",
            name: "Goat Rock",
            scope: "area",
            coordinates: null,
          },
          matches: [],
        },
      ],
    },
  });
  render(<ClimbingCatalogueContext id="log-1" />);
  open();
  expect(screen.getByText("No catalogue candidates to display.")).toBeTruthy();
  expect(screen.getByText("Search area: Goat Rock")).toBeTruthy();
  expect(screen.getByText("Search incomplete; more candidates may exist.")).toBeTruthy();
});

it("announces collapsed, expanded and collapsed disclosure state through React Native Web", () => {
  useQuery.mockReturnValue({
    isFetchedAfterMount: true,
    refetch,
    data: ready,
    error: null,
    isLoading: false,
  });
  render(<ClimbingCatalogueContext id="log-1" />);
  expect(
    screen.getByRole("button", { name: "Catalogue information", expanded: false }),
  ).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Catalogue information" }));
  expect(
    screen.getByRole("button", { name: "Catalogue information", expanded: true }),
  ).toBeTruthy();
  expect(screen.getByText("Catalogue grade: V4")).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Catalogue information" }));
  expect(
    screen.getByRole("button", { name: "Catalogue information", expanded: false }),
  ).toBeTruthy();
  expect(screen.queryByText("Catalogue grade: V4")).toBeNull();
});

it("keeps unnamed source climbs accessible through their catalogue link", () => {
  const context = structuredClone(ready);
  const candidate = context.sources[0]?.matches[0]?.candidate;
  if (!candidate) throw new Error("Expected catalogue candidate");
  candidate.name = null;
  useQuery.mockReturnValue({
    isFetchedAfterMount: true,
    refetch,
    data: context,
    error: null,
    isLoading: false,
  });
  render(<ClimbingCatalogueContext id="log-1" />);
  open();
  const openURL = vi.spyOn(Linking, "openURL").mockResolvedValue(undefined);
  fireEvent.click(screen.getByRole("link", { name: "View climb" }));
  expect(openURL).toHaveBeenCalledWith(candidate.url);
  openURL.mockRestore();
});

it("discloses source-owned area information with literal counts and inheritance", () => {
  const context = structuredClone(ready);
  const candidate = context.sources[0]?.matches[0]?.candidate;
  if (!candidate) throw new Error("Expected catalogue candidate");
  candidate.locations = [
    { externalId: "country", name: "Country", scope: "area", coordinates: null },
    {
      externalId: "area",
      name: "The Valley",
      scope: "area",
      coordinates: null,
      context: {
        url: "https://kaya-app.kayaclimb.com/location/area",
        type: "Crag",
        sections: [
          {
            sourceKey: "description",
            label: "Description",
            text: "Shaded granite walls.",
            inheritedFrom: null,
          },
          {
            sourceKey: "access",
            label: "Access",
            text: "Check seasonal restrictions.",
            inheritedFrom: "National Park",
          },
        ],
        tags: [
          {
            sourceKey: "slab",
            label: "Slab",
            kind: "steepness",
            category: "slab",
            count: 0,
            scope: "inherited",
            inheritedFrom: "Upper Valley",
          },
          {
            sourceKey: "unknown",
            label: "Local character",
            kind: "other",
            category: null,
            count: null,
            scope: "direct",
            inheritedFrom: null,
          },
        ],
        statistics: [{ sourceKey: "routes", label: "Routes", value: 13 }],
      },
    },
  ];
  useQuery.mockReturnValue({ isFetchedAfterMount: true, refetch, data: context, error: null });
  render(<ClimbingCatalogueContext id="log-1" />);
  open();
  const disclosure = screen.getByRole("button", { name: "Area information: The Valley" });
  expect(disclosure.getAttribute("aria-expanded")).toBe("false");
  expect(screen.queryByText("Shaded granite walls.")).toBeNull();
  fireEvent.click(disclosure);
  expect(disclosure.getAttribute("aria-expanded")).toBe("true");
  expect(screen.getByText("Area type: Crag")).toBeTruthy();
  expect(screen.getByText("Shaded granite walls.")).toBeTruthy();
  const contentId = disclosure.getAttribute("aria-controls");
  expect(contentId && document.getElementById(contentId)?.textContent).toContain(
    "Shaded granite walls.",
  );
  expect(screen.getByText("Check seasonal restrictions.")).toBeTruthy();
  expect(screen.getByText("Slab (0)")).toBeTruthy();
  expect(screen.getByText("Local character")).toBeTruthy();
  expect(screen.getByText("↳ Inherited from National Park")).toBeTruthy();
  expect(screen.getByText("↳ Inherited from Upper Valley")).toBeTruthy();
  expect(screen.getByText("Routes: 13")).toBeTruthy();
  expect(screen.getAllByText("The Valley")).toHaveLength(1);
  const source = screen.getByRole("link", { name: "View area on source" });
  const openURL = vi.spyOn(Linking, "openURL").mockResolvedValue(undefined);
  fireEvent.click(source);
  expect(openURL).toHaveBeenCalledWith("https://kaya-app.kayaclimb.com/location/area");
  openURL.mockRestore();
  fireEvent.click(disclosure);
  expect(disclosure.getAttribute("aria-expanded")).toBe("false");
  expect(screen.queryByText("Shaded granite walls.")).toBeNull();
});

it("surfaces area source-link failures through the existing error message", async () => {
  const context = structuredClone(ready);
  const candidate = context.sources[0]?.matches[0]?.candidate;
  if (!candidate) throw new Error("Expected catalogue candidate");
  candidate.locations = [
    {
      externalId: "area",
      name: "The Valley",
      scope: "area",
      coordinates: null,
      context: {
        url: "https://kaya-app.kayaclimb.com/location/area",
        type: "Crag",
        sections: [],
        tags: [],
        statistics: [],
      },
    },
  ];
  useQuery.mockReturnValue({ isFetchedAfterMount: true, refetch, data: context, error: null });
  const openURL = vi
    .spyOn(Linking, "openURL")
    .mockRejectedValue(new Error("The area source could not be opened."));
  render(<ClimbingCatalogueContext id="log-1" />);
  open();
  fireEvent.click(screen.getByRole("button", { name: "Area information: The Valley" }));
  fireEvent.click(screen.getByRole("link", { name: "View area on source" }));
  expect(await screen.findByRole("alert")).toHaveProperty(
    "textContent",
    "The area source could not be opened.",
  );
  openURL.mockRestore();
});
