import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";

const mobileDirectory = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const iosDirectory = resolve(mobileDirectory, "ios");
const requestedRuntimeArgument = process.argv[2];
if (process.argv.length > 3) {
  throw new Error(
    "Expected at most one iOS Simulator runtime version argument, for example 27.2, or omit it to auto-select an available iPhone.",
  );
}
// Stock simulator inventory identifiers encode major.minor (an optional patch
// suffix is separate), matching the granularity of the Simulator SDK version.
const requestedRuntimeMatch = requestedRuntimeArgument?.match(/^(\d+)\.(\d+)(?:\.\d+)?$/);
if (requestedRuntimeArgument !== undefined && !requestedRuntimeMatch) {
  throw new Error(
    `Invalid iOS Simulator runtime version "${requestedRuntimeArgument}". Pass the version reported by \`xcrun --sdk iphonesimulator --show-sdk-version\`, for example 27.2, or omit it to auto-select an available iPhone.`,
  );
}
const requestedRuntime = requestedRuntimeMatch
  ? {
      majorVersion: Number(requestedRuntimeMatch[1]),
      minorVersion: Number(requestedRuntimeMatch[2]),
    }
  : undefined;
// The WHOOP bridge test host's deployment target is iOS 16.4.
const minimumMajorVersion = 16;
const minimumMinorVersion = 4;
const isSupportedRuntime = (majorVersion: number, minorVersion: number) =>
  majorVersion > minimumMajorVersion ||
  (majorVersion === minimumMajorVersion && minorVersion >= minimumMinorVersion);
if (
  requestedRuntime !== undefined &&
  !isSupportedRuntime(requestedRuntime.majorVersion, requestedRuntime.minorVersion)
) {
  throw new Error(
    `Requested iOS Simulator runtime ${requestedRuntime.majorVersion}.${requestedRuntime.minorVersion} is below the minimum supported version iOS ${minimumMajorVersion}.${minimumMinorVersion}. The WHOOP bridge test host requires iOS ${minimumMajorVersion}.${minimumMinorVersion} or later; pass a supported version reported by \`xcrun --sdk iphonesimulator --show-sdk-version\`, or omit it to auto-select an available iPhone.`,
  );
}
const podfile = resolve(iosDirectory, "Podfile");
const marker = "  # WHOOP Expo bridge XCTest dependencies";
if (!existsSync(podfile))
  throw new Error("Generate ios with pnpm prebuild before running bridge tests");
const contents = readFileSync(podfile, "utf8");
if (!contents.includes(marker)) {
  const target = "target 'Dofek' do";
  if (!contents.includes(target)) throw new Error("Generate ios with pnpm prebuild first");
  const require = createRequire(import.meta.url);
  const testCorePackage = require.resolve("expo-modules-test-core/package.json");
  const testCorePodPath = resolve(dirname(testCorePackage), "ios")
    .replaceAll("\\", "\\\\")
    .replaceAll("'", "\\'");
  writeFileSync(
    podfile,
    contents.replace(
      target,
      `${target}\n${marker}\n  pod 'ExpoWhoopBle', :path => '../modules/whoop-ble/ios', :testspecs => ['BridgeTests']\n  pod 'ExpoModulesTestCore', :path => '${testCorePodPath}'`,
    ),
  );
}

// Expo's official TestAppContext imports the source module with @testable.
execFileSync("pod", ["install"], {
  cwd: iosDirectory,
  stdio: "inherit",
  env: { ...process.env, EXPO_USE_PRECOMPILED_MODULES: "0" },
});

const simulatorInventorySchema = z.object({
  devices: z.record(
    z.string(),
    z.array(
      z.object({
        deviceTypeIdentifier: z.string(),
        isAvailable: z.boolean(),
        udid: z.string(),
        state: z.string(),
      }),
    ),
  ),
});
const rawInventory: unknown = JSON.parse(
  execFileSync("xcrun", ["simctl", "list", "devices", "available", "--json"], {
    encoding: "utf8",
  }),
);
const parsedInventory = simulatorInventorySchema.safeParse(rawInventory);
if (!parsedInventory.success) {
  throw new Error(
    "xcrun simctl returned an invalid simulator inventory. Check `xcrun simctl list devices available --json` output and the selected Xcode installation before retrying bridge tests.",
    { cause: parsedInventory.error },
  );
}
const inventory = parsedInventory.data;
const phones = Object.entries(inventory.devices).flatMap(([runtime, devices]) => {
  const version = runtime.match(
    /^com\.apple\.CoreSimulator\.SimRuntime\.iOS-(\d+)-(\d+)(?:-\d+)?$/,
  );
  if (!version) return [];
  const majorVersion = Number(version[1]);
  const minorVersion = Number(version[2]);
  if (!isSupportedRuntime(majorVersion, minorVersion)) return [];
  return devices
    .filter(
      (device) =>
        device.isAvailable &&
        device.deviceTypeIdentifier.startsWith("com.apple.CoreSimulator.SimDeviceType.iPhone-"),
    )
    .map((device) => ({ device, majorVersion, minorVersion }));
});
const requestedPhones =
  requestedRuntime === undefined
    ? phones
    : phones.filter(
        (phone) =>
          phone.majorVersion === requestedRuntime.majorVersion &&
          phone.minorVersion === requestedRuntime.minorVersion,
      );
const selectedPhone =
  requestedPhones.find((phone) => phone.device.state === "Booted") ?? requestedPhones[0];
if (!selectedPhone) {
  if (requestedRuntime !== undefined) {
    throw new Error(
      `No available iPhone Simulator was found for the requested iOS ${requestedRuntime.majorVersion}.${requestedRuntime.minorVersion} runtime. Install the simulator runtime matching the selected Xcode's Simulator SDK version, reported by \`xcrun --sdk iphonesimulator --show-sdk-version\`, then retry. Bridge tests will not fall back to a different iOS runtime.`,
    );
  }
  throw new Error(
    "Install an iPhone Simulator runtime for iOS 16.4 or later before running bridge tests",
  );
}
const simulator = selectedPhone.device;
console.log(
  `Using iOS ${selectedPhone.majorVersion}.${selectedPhone.minorVersion} Simulator (id=${simulator.udid}) for bridge tests`,
);

execFileSync(
  "xcodebuild",
  [
    "test",
    "-quiet",
    "-project",
    "Pods/Pods.xcodeproj",
    "-scheme",
    "ExpoWhoopBle-Unit-BridgeTests",
    "-configuration",
    "Debug",
    "-destination",
    `platform=iOS Simulator,id=${simulator.udid}`,
    "-derivedDataPath",
    "build/bridge-tests",
  ],
  { cwd: iosDirectory, stdio: "inherit" },
);
