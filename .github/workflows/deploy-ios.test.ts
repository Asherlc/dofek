import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import { z } from "zod";

const steps = z.array(
  z.object({ id: z.string().optional(), name: z.string().optional(), run: z.string().optional() }),
);
const deployWorkflow = z
  .object({
    jobs: z.object({
      deploy: z.object({ steps }),
      "submit-app-review": z.object({ if: z.string(), needs: z.array(z.string()) }).optional(),
    }),
  })
  .parse(parse(readFileSync(".github/workflows/deploy-ios.yml", "utf8")));
const archiveWorkflow = z
  .object({ jobs: z.object({ archive: z.object({ steps }) }) })
  .parse(parse(readFileSync(".github/workflows/build-ios-release.yml", "utf8")));

describe("TestFlight archive source validation", () => {
  it("validates the selected mobile source independently of the server source", () => {
    const script = deployWorkflow.jobs.deploy.steps[0]?.run;
    const mobileSha = "b".repeat(40);
    const result = spawnSync("bash", ["-e", "-o", "pipefail", "-c", script ?? ""], {
      encoding: "utf8",
      timeout: 10_000,
      env: {
        ...process.env,
        COMMIT_SHA: "a".repeat(40),
        MOBILE_COMMIT_SHA: mobileSha,
        ARCHIVE_COMMIT_SHA: mobileSha,
      },
    });
    expect(result.status, result.stdout + result.stderr).toBe(0);
  });

  it.each([
    ["matching mobile source", "a".repeat(40), "a".repeat(40), 0],
    ["different mobile source", "a".repeat(40), "b".repeat(40), 1],
    ["missing mobile source", "", "a".repeat(40), 1],
    ["short mobile source", "a".repeat(7), "a".repeat(40), 1],
    ["missing archive source", "a".repeat(40), "", 1],
    ["short archive source", "a".repeat(40), "a".repeat(7), 1],
    ["matching malformed sources", "z".repeat(40), "z".repeat(40), 1],
  ])("handles %s before upload setup", (_name, mobileSha, archiveSha, status) => {
    const script = deployWorkflow.jobs.deploy.steps[0]?.run;
    expect(script).toBeDefined();
    const result = spawnSync("bash", ["-e", "-o", "pipefail", "-c", script ?? ""], {
      encoding: "utf8",
      timeout: 10_000,
      env: {
        ...process.env,
        MOBILE_COMMIT_SHA: mobileSha,
        ARCHIVE_COMMIT_SHA: archiveSha,
      },
    });
    expect(result.status, result.stdout + result.stderr).toBe(status);
    if (status !== 0) expect(result.stdout + result.stderr).toContain("::error::");
  });
});

describe("signed iOS archive artifact validation", () => {
  const script = archiveWorkflow.jobs.archive.steps.find(
    (step) => step.name === "Validate signed archive identity",
  )?.run;

  it.each([
    [
      "matching source and complete artifact identity",
      "a".repeat(40),
      "1784160000",
      "1234",
      "1.2.345",
      0,
    ],
    ["missing archive source", "", "1784160000", "1234", "1.2.345", 1],
    ["different archive source", "b".repeat(40), "1784160000", "1234", "1.2.345", 1],
    ["missing build number", "a".repeat(40), "", "1234", "1.2.345", 1],
    ["missing artifact ID", "a".repeat(40), "1784160000", "", "1.2.345", 1],
    ["missing version", "a".repeat(40), "1784160000", "1234", "", 1],
    ["malformed version", "a".repeat(40), "1784160000", "1234", "1.2.beta", 1],
  ])(
    "handles %s before exposing archive outputs",
    (_name, actualSha, buildNumber, artifactId, marketingVersion, status) => {
      expect(script).toBeDefined();
      const result = spawnSync("bash", ["-e", "-o", "pipefail", "-c", script ?? ""], {
        encoding: "utf8",
        timeout: 10_000,
        env: {
          ...process.env,
          EXPECTED_SHA: "a".repeat(40),
          ARCHIVE_SHA: actualSha,
          BUILD_NUMBER: buildNumber,
          ARTIFACT_ID: artifactId,
          MARKETING_VERSION: marketingVersion,
        },
      });
      expect(result.status, result.stdout + result.stderr).toBe(status);
    },
  );
});

describe("signed archive bundle versions", () => {
  it.each([
    ["build", "", "", 0],
    ["build", "/Dofek.app/Info.plist", "CFBundleShortVersionString", 1],
    ["build", "/Watch/DofekWatch.app/Info.plist", "CFBundleVersion", 1],
    ["build", "/PlugIns/DofekSleepWidget.appex/Info.plist", "CFBundleShortVersionString", 1],
    ["deploy", "", "", 0],
    ["deploy", "/Dofek.app/Info.plist", "CFBundleVersion", 1],
    ["deploy", "/Dofek.app/Info.plist", "CFBundleShortVersionString", 1],
  ])("validates bundle versions in %s with mismatch %s %s", (stage, plist, key, status) => {
    const build = stage === "build";
    const archiveSteps = build
      ? archiveWorkflow.jobs.archive.steps
      : deployWorkflow.jobs.deploy.steps;
    const validation = archiveSteps.findIndex(
      (entry) => entry.name === "Verify signed bundle versions",
    );
    const mutation = archiveSteps.findIndex((entry) =>
      build ? entry.name === "Upload signed archive" : entry.id === "intent",
    );
    expect(validation).toBeGreaterThanOrEqual(0);
    expect(mutation).toBeGreaterThan(validation);
    const script = archiveSteps[validation]?.run;
    expect(script).toBeDefined();
    const result = spawnSync(
      "bash",
      [
        "-e",
        "-o",
        "pipefail",
        "-c",
        `function /usr/libexec/PlistBuddy {
          if [[ "$3" == *"$MISMATCH_PLIST" && "$2" == "Print :$MISMATCH_KEY" ]]; then
            echo 42
          elif [[ "$2" == "Print :CFBundleShortVersionString" ]]; then
            echo 1.2.345
          elif [[ "$2" == "Print :CFBundleVersion" ]]; then
            echo 1784160000
          else
            return 1
          fi
        }
        ${script}`,
      ],
      {
        encoding: "utf8",
        timeout: 10_000,
        env: {
          ...process.env,
          RUNNER_TEMP: "/tmp/ios-archive-fixture",
          MARKETING_VERSION: "1.2.345",
          BUILD_NUMBER: "1784160000",
          MISMATCH_PLIST: plist,
          MISMATCH_KEY: key,
        },
      },
    );
    expect(result.status, result.stdout + result.stderr).toBe(status);
    if (status !== 0) expect(result.stdout).toContain("::error::");
  });
});

describe("App Review eligibility", () => {
  it.each([
    [true, false, "success", "upload", "success", true],
    [true, false, "success", "unchanged", "skipped", true],
    [false, false, "success", "upload", "success", false],
    [true, true, "success", "upload", "success", false],
    [true, false, "failure", "upload", "success", false],
    [true, false, "cancelled", "upload", "success", false],
    [true, false, "success", "upload", "failure", false],
    [true, false, "success", "upload", "cancelled", false],
    [true, false, "success", "upload", "skipped", false],
    [true, false, "success", "superseded", "skipped", false],
  ])(
    "handles submit=%s, cancelled=%s, deploy=%s, decision=%s, receipt=%s",
    (submit, cancelled, deploy, decision, receipt, eligible) => {
      const review = deployWorkflow.jobs["submit-app-review"];
      expect(review?.needs).toEqual(["deploy", "record-upload"]);
      expect(
        runInNewContext(review?.if ?? "", {
          cancelled: () => cancelled,
          inputs: { submit_to_app_store: submit },
          needs: {
            deploy: { result: deploy, outputs: { decision } },
            "record-upload": { result: receipt },
          },
        }),
      ).toBe(eligible);
    },
  );
});
