import { execFileSync, spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { relative, resolve } from "node:path";
import { gt, prerelease } from "semver";
import { z } from "zod";

const root = process.env.GITHUB_WORKSPACE;
if (
  !root ||
  execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim() !== process.env.GITHUB_SHA
) {
  throw new Error("npm publication must run from the checked out GitHub release revision");
}

const directory = process.cwd();
const location = relative(root, directory);
const manifest = z
  .object({
    name: z.string().min(1),
    version: z.string().min(1),
    dependencies: z.record(z.string(), z.string()).optional(),
  })
  .parse(JSON.parse(readFileSync(resolve(directory, "package.json"), "utf8")));
const tag = `${manifest.name}@${manifest.version}`;
const tagRef = `refs/tags/${tag}`;

function hasTag(ref: string): boolean {
  const result = spawnSync("git", ["show-ref", "--verify", "--quiet", ref], { stdio: "ignore" });
  if (result.error) throw result.error;
  if (result.status === 0) return true;
  if (result.status === 1) return false;
  throw new Error(`git show-ref failed with status ${result.status}`);
}

function tagPublishedVersion(): void {
  const escapedVersion = manifest.version.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const versionPattern = `"version"[[:space:]]*:[[:space:]]*"${escapedVersion}"`;
  const introduced = execFileSync(
    "git",
    [
      "log",
      "-1",
      "--first-parent",
      "--format=%H",
      "--pickaxe-regex",
      `-S${versionPattern}`,
      "--",
      `${location}/package.json`,
    ],
    {
      encoding: "utf8",
      cwd: root,
    },
  ).trim();
  if (!introduced) throw new Error(`No introducing commit found for ${tag}`);
  execFileSync("git", ["tag", "-a", tag, "-m", `Release ${tag}`, introduced], {
    cwd: root,
    stdio: "inherit",
  });
  try {
    execFileSync("git", ["push", "origin", tagRef], { cwd: root, stdio: "inherit" });
  } catch (error) {
    execFileSync("git", ["tag", "-d", tag], { cwd: root, stdio: "inherit" });
    throw error;
  }
}

if (hasTag(tagRef)) process.exit(0);

for (const [name, range] of Object.entries(manifest.dependencies ?? {})) {
  if (!range.startsWith("workspace:")) continue;
  const dependencyPath = resolve(directory, "node_modules", name, "package.json");
  const dependency = z
    .object({ version: z.string().min(1) })
    .parse(JSON.parse(readFileSync(dependencyPath, "utf8")));
  if (!hasTag(`refs/tags/${name}@${dependency.version}`)) {
    throw new Error(
      `Workspace dependency ${name}@${dependency.version} has no published release tag`,
    );
  }
}

const registryQuery = [
  "--registry=https://registry.npmjs.org/",
  "view",
  manifest.name,
  "versions",
  "--json",
];
const versionsOutput = execFileSync("pnpm", registryQuery, { encoding: "utf8" });
const versions = z
  .union([z.string(), z.array(z.string())])
  .transform((value) => (Array.isArray(value) ? value : [value]))
  .parse(JSON.parse(versionsOutput));
if (versions.length === 0)
  throw new Error(`Registry returned no published versions for ${manifest.name}`);
if (versions.includes(manifest.version)) {
  tagPublishedVersion();
  process.exit(0);
}
if (versions.some((version) => prerelease(version) === null && gt(version, manifest.version))) {
  console.log(`${tag} was superseded by a newer published stable version; skipping.`);
  process.exit(0);
}

const testProject = manifest.name === "@dofek/whoop-ble" ? "mobile" : "unit";
execFileSync("pnpm", ["exec", "vitest", "run", "--project", testProject, location], {
  cwd: root,
  stdio: "inherit",
});
execFileSync("pnpm", ["publish", "--access", "public", "--no-git-checks"], { stdio: "inherit" });
tagPublishedVersion();
