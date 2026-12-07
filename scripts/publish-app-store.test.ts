import { describe, expect, it, vi } from "vitest";
import { publishAppStore } from "./publish-app-store.ts";

const version = "1.2.3312";
const build = "1796681070";
const live = {
  id: "live",
  attributes: {
    versionString: "1.01",
    appVersionState: "READY_FOR_DISTRIBUTION",
    copyright: "2026 Dofek",
  },
};

function appStore({
  versions = [live],
  builds = [{ id: "build", attributes: { version: build, processingState: "VALID" } }],
  whatsNew = null,
  releaseType = "AFTER_APPROVAL",
  hasEnglishListing = true,
}: {
  versions?: (typeof live)[];
  builds?: { id: string; attributes: { version: string; processingState: string } }[];
  whatsNew?: string | null;
  releaseType?: string;
  hasEnglishListing?: boolean;
} = {}) {
  return vi.fn((args: string[]): unknown => {
    switch (args.slice(0, 2).join(" ")) {
      case "versions list":
        return { data: versions };
      case "versions create":
        return { id: "new-version", versionString: version, platform: "IOS" };
      case "versions view":
        return { data: { id: "new-version", attributes: { versionString: version, releaseType } } };
      case "builds list":
        return { data: builds };
      case "localizations list":
        return {
          data: hasEnglishListing
            ? [{ id: "english", attributes: { locale: "en-US", whatsNew } }]
            : [],
        };
      case "review submit":
        return { submissionId: "review-submission" };
      default:
        return {};
    }
  });
}

describe("publishAppStore", () => {
  it.each(["WAITING_FOR_REVIEW", "IN_REVIEW", "PROCESSING_FOR_DISTRIBUTION"])(
    "defers while another release is %s without changing it",
    (appVersionState) => {
      const run = appStore({
        versions: [
          live,
          {
            ...live,
            attributes: { ...live.attributes, versionString: "1.2.3311", appVersionState },
          },
        ],
      });
      expect(publishAppStore(version, build, true, run).outcome).toBe("deferred");
      expect(run).toHaveBeenCalledTimes(1);
    },
  );

  it("recognizes the exact submitted version on retry", () => {
    const run = appStore({
      versions: [
        live,
        {
          ...live,
          attributes: { ...live.attributes, versionString: version, appVersionState: "IN_REVIEW" },
        },
      ],
    });
    expect(publishAppStore(version, build, true, run).outcome).toBe("already-submitted");
    expect(run).toHaveBeenCalledTimes(1);
  });

  it("skips an older source once a newer version is live", () => {
    const run = appStore({
      versions: [{ ...live, attributes: { ...live.attributes, versionString: "1.2.10000" } }],
    });
    expect(publishAppStore(version, build, true, run).outcome).toBe("superseded");
    expect(run).toHaveBeenCalledTimes(1);
  });

  it("fails before staging when the requested build identity does not match", () => {
    const run = appStore({
      builds: [{ id: "other-build", attributes: { version: "42", processingState: "VALID" } }],
    });
    expect(() => publishAppStore(version, build, true, run)).toThrow("exact processed build");
    expect(run.mock.calls.some(([args]) => args.includes("--confirm"))).toBe(false);
  });

  it("previews staging without creating a version or submitting", () => {
    const run = appStore();
    expect(publishAppStore(version, build, false, run).outcome).toBe("preview");
    expect(run).toHaveBeenCalledWith([
      "release",
      "stage",
      "--app",
      "6760842046",
      "--platform",
      "IOS",
      "--version",
      version,
      "--build-id",
      "build",
      "--copy-metadata-from",
      "1.01",
      "--exclude-fields",
      "whatsNew",
      "--dry-run",
    ]);
    expect(
      run.mock.calls.some(([args]) => args.includes("--confirm") || args.includes("create")),
    ).toBe(false);
  });

  it("supplies the required first update notes and submits the exact processed build", () => {
    const run = appStore();
    const result = publishAppStore(version, build, true, run);
    expect(result).toMatchObject({
      outcome: "submitted",
      message: expect.stringContaining("review-submission"),
    });
    const calls = run.mock.calls.map(([args]) => args);
    expect(calls).toContainEqual([
      "localizations",
      "update",
      "--id",
      "english",
      "--whats-new",
      "Maintenance update.",
    ]);
    expect(calls.slice(-2)).toEqual([
      [
        "review",
        "submit",
        "--app",
        "6760842046",
        "--version-id",
        "new-version",
        "--build-id",
        "build",
        "--dry-run",
      ],
      [
        "review",
        "submit",
        "--app",
        "6760842046",
        "--version-id",
        "new-version",
        "--build-id",
        "build",
        "--confirm",
      ],
    ]);
  });

  it("preserves release notes already present on a draft", () => {
    const run = appStore({
      versions: [
        live,
        {
          id: "new-version",
          attributes: {
            ...live.attributes,
            versionString: version,
            appVersionState: "PREPARE_FOR_SUBMISSION",
          },
        },
      ],
      whatsNew: "Improves activity sync.",
    });
    expect(publishAppStore(version, build, true, run).outcome).toBe("submitted");
    expect(
      run.mock.calls.some(([args]) => args.slice(0, 2).join(" ") === "localizations update"),
    ).toBe(false);
  });

  it("creates the Dofek listing locale when Apple did not copy it to the new version", () => {
    const run = appStore({ hasEnglishListing: false });
    expect(publishAppStore(version, build, true, run).outcome).toBe("submitted");
    expect(run).toHaveBeenCalledWith([
      "localizations",
      "create",
      "--version",
      "new-version",
      "--locale",
      "en-US",
      "--whats-new",
      "Maintenance update.",
    ]);
  });

  it("refuses review submission when the version is still set to manual release", () => {
    const run = appStore({ releaseType: "MANUAL" });
    expect(() => publishAppStore(version, build, true, run)).toThrow("automatic release");
    expect(run.mock.calls.some(([args]) => args[0] === "review")).toBe(false);
  });
});
