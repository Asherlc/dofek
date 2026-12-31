import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import { z } from "zod";

const action = z
  .object({
    runs: z.object({
      steps: z.array(z.object({ id: z.string().optional(), run: z.string().optional() })),
    }),
  })
  .parse(parse(readFileSync(".github/actions/cache-sentry-pod/action.yml", "utf8")));
const script = action.runs.steps.find((step) => step.id === "key")?.run;
if (!script) throw new Error("Missing Sentry CocoaPods cache key script");

const commands = `
xcodebuild() {
  if [[ "\${FAIL_COMMAND:-}" == xcodebuild ]]; then return 31; fi
  printf '%s\\n' "\${TEST_XCODE_VERSION}"
}
pod() {
  if [[ "\${FAIL_COMMAND:-}" == pod ]]; then return 32; fi
  printf '%s\\n' "\${TEST_POD_VERSION}"
}
uname() {
  if [[ "\${FAIL_COMMAND:-}" == uname ]]; then return 33; fi
  printf '%s\\n' "\${TEST_ARCHITECTURE}"
}
`;

describe("Sentry CocoaPods cache key", () => {
  it("tracks native inputs and propagates toolchain command failures", () => {
    const directory = mkdtempSync(join(tmpdir(), "sentry-pod-cache-key-"));
    const workspace = join(directory, "workspace");
    const podspec = join(workspace, "packages/mobile/plugins/Sentry.podspec");
    const outputPath = join(directory, "output");
    mkdirSync(join(workspace, "packages/mobile/plugins"), { recursive: true });
    writeFileSync(podspec, "podspec v1\n");
    const execute = (
      xcode = "Xcode 27.2",
      pod = "1.16.2",
      architecture = "arm64",
      failCommand?: string,
    ) => {
      writeFileSync(outputPath, "");
      const result = spawnSync("bash", ["-e", "-o", "pipefail", "-c", `${commands}\n${script}`], {
        cwd: workspace,
        encoding: "utf8",
        timeout: 10_000,
        env: {
          ...process.env,
          GITHUB_OUTPUT: outputPath,
          TEST_XCODE_VERSION: xcode,
          TEST_POD_VERSION: pod,
          TEST_ARCHITECTURE: architecture,
          FAIL_COMMAND: failCommand,
        },
      });
      return { result, output: readFileSync(outputPath, "utf8") };
    };
    const expectKey = (result: ReturnType<typeof execute>) => {
      expect(result.result.status, result.result.stderr).toBe(0);
      expect(result.output).toMatch(/^cache-key=sentry-pod-v1-[a-f0-9]{64}\n$/);
      return result.output;
    };

    try {
      const baseline = expectKey(execute());
      writeFileSync(join(workspace, "pnpm-lock.yaml"), "unrelated lock change\n");
      expect(expectKey(execute())).toBe(baseline);
      writeFileSync(podspec, "podspec v2\n");
      expect(expectKey(execute())).not.toBe(baseline);
      writeFileSync(podspec, "podspec v1\n");
      expect(expectKey(execute("Xcode 27.3"))).not.toBe(baseline);
      expect(expectKey(execute("Xcode 27.2", "1.17.0"))).not.toBe(baseline);
      expect(expectKey(execute("Xcode 27.2", "1.16.2", "x86_64"))).not.toBe(baseline);
      for (const [command, status] of Object.entries({
        xcodebuild: 31,
        pod: 32,
        uname: 33,
      })) {
        const failed = execute("Xcode 27.2", "1.16.2", "arm64", command);
        expect(failed.result.status).toBe(status);
        expect(failed.output).toBe("");
      }
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });
});
