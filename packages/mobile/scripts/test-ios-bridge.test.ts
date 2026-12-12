import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

const script = join(dirname(fileURLToPath(import.meta.url)), "test-ios-bridge.ts");
const tsx = createRequire(import.meta.url).resolve("tsx/cli");
const roots: string[] = [];
interface Invocation {
  tool: string;
  args: string[];
  cwd: string;
  sourceModules: string;
}

function fixture() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "whoop-bridge-runner-")));
  roots.push(root);
  const mobile = join(root, "mobile");
  const ios = join(mobile, "ios");
  const bin = join(root, "bin");
  mkdirSync(join(mobile, "scripts"), { recursive: true });
  mkdirSync(ios);
  mkdirSync(bin);
  const helper = join(root, "native-helper");
  mkdirSync(join(helper, "ios"), { recursive: true });
  writeFileSync(
    join(helper, "package.json"),
    JSON.stringify({ name: "expo-modules-test-core", version: "58.0.5" }),
  );
  mkdirSync(join(mobile, "node_modules"));
  symlinkSync(helper, join(mobile, "node_modules/expo-modules-test-core"));
  const zodPackage = createRequire(import.meta.url).resolve("zod/package.json");
  symlinkSync(dirname(zodPackage), join(mobile, "node_modules/zod"));
  const runner = join(mobile, "scripts/test-ios-bridge.ts");
  writeFileSync(runner, readFileSync(script));
  const podfile = join(ios, "Podfile");
  writeFileSync(podfile, "platform :ios, '16.4'\ntarget 'Dofek' do\nend\n");
  const log = join(root, "calls.jsonl");
  const state = join(root, "state.json");
  writeFileSync(
    state,
    JSON.stringify({
      devices: {
        "com.apple.CoreSimulator.SimRuntime.iOS-27-0": [
          {
            deviceTypeIdentifier: "com.apple.CoreSimulator.SimDeviceType.iPhone-17",
            isAvailable: true,
            name: "iPhone Fresh",
            udid: "fresh",
            state: "Shutdown",
          },
          {
            deviceTypeIdentifier: "com.apple.CoreSimulator.SimDeviceType.iPhone-17",
            isAvailable: true,
            name: "iPhone Running",
            udid: "running",
            state: "Booted",
          },
        ],
      },
    }),
  );
  for (const tool of ["pod", "xcrun", "xcodebuild"]) {
    const path = join(bin, tool);
    writeFileSync(
      path,
      `#!${process.execPath}
const fs = require('node:fs');
const state = JSON.parse(fs.readFileSync(${JSON.stringify(state)}, 'utf8'));
const tool = ${JSON.stringify(tool)};
fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify({tool, args: process.argv.slice(2), cwd: process.cwd(), sourceModules: process.env.EXPO_USE_PRECOMPILED_MODULES}) + '\\n');
if (state.fail === tool) { console.error(tool + ' fixture fatal'); process.exit(17); }
if (tool === 'xcrun') process.stdout.write(JSON.stringify({devices: state.devices}));
`,
    );
    chmodSync(path, 0o755);
  }
  return {
    ios,
    helper,
    podfile,
    configure: (value: unknown) => writeFileSync(state, JSON.stringify(value)),
    run: (args: string[] = []) =>
      spawnSync(process.execPath, [tsx, runner, ...args], {
        cwd: root,
        encoding: "utf8",
        env: { ...process.env, PATH: `${bin}:${process.env.PATH}` },
      }),
    calls: (): Invocation[] => {
      if (!existsSync(log)) return [];
      return readFileSync(log, "utf8")
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line));
    },
  };
}

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe("iOS bridge runner CLI", () => {
  it("fails with the prebuild remedy before running tools when the native project is missing", () => {
    const setup = fixture();
    rmSync(setup.podfile);
    const result = setup.run();
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("pnpm prebuild");
    expect(setup.calls()).toEqual([]);
  });

  it("installs the test specification once and runs the real test scheme on the booted phone", () => {
    const setup = fixture();
    const result = setup.run();
    expect(result.status, result.stderr).toBe(0);
    const calls = setup.calls();
    expect(calls.map((call) => call.tool)).toEqual(["pod", "xcrun", "xcodebuild"]);
    expect(calls[0]).toMatchObject({ args: ["install"], cwd: setup.ios, sourceModules: "0" });
    expect(calls[2]?.args).toEqual(
      expect.arrayContaining([
        "test",
        "Pods/Pods.xcodeproj",
        "ExpoWhoopBle-Unit-BridgeTests",
        "platform=iOS Simulator,id=running",
      ]),
    );
    const prepared = readFileSync(setup.podfile, "utf8");
    expect(prepared).toContain(":testspecs => ['BridgeTests']");
    expect(prepared).toContain("pod 'ExpoModulesTestCore'");
    expect(prepared).toContain(join(setup.helper, "ios"));
    expect(setup.run().status).toBe(0);
    expect(readFileSync(setup.podfile, "utf8")).toBe(prepared);
  });

  it("selects an available phone when none is booted", () => {
    const setup = fixture();
    setup.configure({
      devices: {
        "com.apple.CoreSimulator.SimRuntime.iOS-27-0": [
          {
            deviceTypeIdentifier: "com.apple.CoreSimulator.SimDeviceType.iPhone-17",
            isAvailable: true,
            name: "iPhone Fresh",
            udid: "fresh",
            state: "Shutdown",
          },
        ],
      },
    });
    expect(setup.run().status).toBe(0);
    expect(setup.calls()[2]?.args).toContain("platform=iOS Simulator,id=fresh");
  });

  it("selects the requested iOS 27.2 runtime over a booted older runtime", () => {
    const setup = fixture();
    setup.configure({
      devices: {
        "com.apple.CoreSimulator.SimRuntime.iOS-27-0": [
          {
            deviceTypeIdentifier: "com.apple.CoreSimulator.SimDeviceType.iPhone-18-Pro",
            isAvailable: true,
            name: "iPhone 18 Pro",
            udid: "older-running",
            state: "Booted",
          },
        ],
        "com.apple.CoreSimulator.SimRuntime.iOS-27-2": [
          {
            deviceTypeIdentifier: "com.apple.CoreSimulator.SimDeviceType.iPhone-18-Pro",
            isAvailable: true,
            name: "iPhone 18 Pro",
            udid: "requested",
            state: "Shutdown",
          },
        ],
      },
    });
    const result = setup.run(["27.2"]);
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain("iOS 27.2");
    expect(setup.calls()[2]?.args).toContain("platform=iOS Simulator,id=requested");
  });

  it("matches a requested runtime against a stock inventory identifier with a patch suffix", () => {
    const setup = fixture();
    setup.configure({
      devices: {
        "com.apple.CoreSimulator.SimRuntime.iOS-27-2-1": [
          {
            deviceTypeIdentifier: "com.apple.CoreSimulator.SimDeviceType.iPhone-18-Pro",
            isAvailable: true,
            name: "iPhone 18 Pro",
            udid: "requested",
            state: "Shutdown",
          },
        ],
      },
    });
    const result = setup.run(["27.2"]);
    expect(result.status, result.stderr).toBe(0);
    expect(setup.calls()[2]?.args).toContain("platform=iOS Simulator,id=requested");
  });

  it("fails without falling back when the requested runtime has no available iPhone", () => {
    const setup = fixture();
    setup.configure({
      devices: {
        "com.apple.CoreSimulator.SimRuntime.iOS-27-0": [
          {
            deviceTypeIdentifier: "com.apple.CoreSimulator.SimDeviceType.iPhone-18-Pro",
            isAvailable: true,
            name: "iPhone 18 Pro",
            udid: "older-running",
            state: "Booted",
          },
        ],
        "com.apple.CoreSimulator.SimRuntime.iOS-27-20": [
          {
            deviceTypeIdentifier: "com.apple.CoreSimulator.SimDeviceType.iPhone-18-Pro",
            isAvailable: true,
            name: "iPhone 18 Pro",
            udid: "newer-minor",
            state: "Booted",
          },
        ],
      },
    });
    const result = setup.run(["27.2"]);
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("No available iPhone Simulator");
    expect(result.stderr).toContain("iOS 27.2");
    expect(result.stderr).toContain("xcrun --sdk iphonesimulator --show-sdk-version");
    expect(setup.calls().map((call) => call.tool)).toEqual(["pod", "xcrun"]);
  });

  it("rejects an invalid runtime version before running tools", () => {
    const setup = fixture();
    const result = setup.run(["27.x"]);
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("Invalid iOS Simulator runtime version");
    expect(setup.calls()).toEqual([]);
    const extraResult = setup.run(["27.2", "extra"]);
    expect(extraResult.status).not.toBe(0);
    expect(extraResult.stderr).toContain("at most one iOS Simulator runtime version");
    expect(setup.calls()).toEqual([]);
  });

  it("rejects a requested runtime below iOS 16.4 before touching the Podfile or running tools", () => {
    const setup = fixture();
    const podfileBefore = readFileSync(setup.podfile, "utf8");
    const result = setup.run(["16.3"]);
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("16.3");
    expect(result.stderr).toContain("iOS 16.4");
    expect(setup.calls()).toEqual([]);
    expect(readFileSync(setup.podfile, "utf8")).toBe(podfileBefore);
  });

  it.each(["Booted", "Shutdown"])(
    "skips an older %s iPhone runtime before selecting a compatible phone",
    (state) => {
      const setup = fixture();
      setup.configure({
        devices: {
          "com.apple.CoreSimulator.SimRuntime.iOS-16-3": [
            {
              name: "iPhone Old",
              udid: "old",
              state,
              isAvailable: true,
              deviceTypeIdentifier: "com.apple.CoreSimulator.SimDeviceType.iPhone-14",
            },
          ],
          "com.apple.CoreSimulator.SimRuntime.iOS-16-4": [
            {
              name: "Bridge test phone",
              udid: "compatible",
              state: "Shutdown",
              isAvailable: true,
              deviceTypeIdentifier: "com.apple.CoreSimulator.SimDeviceType.iPhone-14",
            },
          ],
        },
      });
      const result = setup.run();
      expect(result.status, result.stderr).toBe(0);
      expect(setup.calls()[2]?.args).toContain("platform=iOS Simulator,id=compatible");
    },
  );

  it("fails with the minimum runtime remedy when every iPhone is too old", () => {
    const setup = fixture();
    setup.configure({
      devices: {
        "com.apple.CoreSimulator.SimRuntime.iOS-16-3": [
          {
            name: "iPhone Old",
            udid: "old",
            state: "Booted",
            isAvailable: true,
            deviceTypeIdentifier: "com.apple.CoreSimulator.SimDeviceType.iPhone-14",
          },
        ],
      },
    });
    const result = setup.run();
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("Install an iPhone Simulator runtime for iOS 16.4 or later");
    expect(setup.calls().map((call) => call.tool)).toEqual(["pod", "xcrun"]);
  });

  it.each([
    ["missing devices", {}],
    ["non-map devices", { devices: [] }],
    [
      "non-array runtime devices",
      { devices: { "com.apple.CoreSimulator.SimRuntime.iOS-27-0": {} } },
    ],
    [
      "invalid simulator fields",
      {
        devices: {
          "com.apple.CoreSimulator.SimRuntime.iOS-27-0": [
            {
              udid: "phone",
              state: "Booted",
              isAvailable: true,
            },
          ],
        },
      },
    ],
  ])("rejects %s with an actionable simulator inventory error", (_description, inventory) => {
    const setup = fixture();
    setup.configure(inventory);
    const result = setup.run();
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("xcrun simctl returned an invalid simulator inventory");
    expect(result.stderr).toContain("xcrun simctl list devices available --json");
    expect(setup.calls().map((call) => call.tool)).toEqual(["pod", "xcrun"]);
  });

  it("fails with the simulator prerequisite instead of invoking tests on a different device", () => {
    const setup = fixture();
    setup.configure({
      devices: {
        "com.apple.CoreSimulator.SimRuntime.tvOS-27-0": [
          {
            name: "Apple TV",
            udid: "tv",
            state: "Booted",
            isAvailable: true,
            deviceTypeIdentifier: "com.apple.CoreSimulator.SimDeviceType.Apple-TV-4K",
          },
        ],
      },
    });
    const result = setup.run();
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("Install an iPhone Simulator runtime for iOS 16.4 or later");
    expect(setup.calls().map((call) => call.tool)).toEqual(["pod", "xcrun"]);
  });

  it.each(["pod", "xcodebuild"])("propagates %s failure without continuing", (tool) => {
    const setup = fixture();
    setup.configure({
      fail: tool,
      devices: {
        "com.apple.CoreSimulator.SimRuntime.iOS-27-0": [
          {
            deviceTypeIdentifier: "com.apple.CoreSimulator.SimDeviceType.iPhone-17",
            isAvailable: true,
            name: "iPhone Test",
            udid: "phone",
            state: "Booted",
          },
        ],
      },
    });
    const result = setup.run();
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain(`${tool} fixture fatal`);
    expect(setup.calls().at(-1)?.tool).toBe(tool);
  });

  it("rejects an unexpected Podfile rather than installing without the test specification", () => {
    const setup = fixture();
    writeFileSync(setup.podfile, "target 'DifferentApp' do\nend\n");
    const result = setup.run();
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("pnpm prebuild");
    expect(setup.calls()).toEqual([]);
  });
});
