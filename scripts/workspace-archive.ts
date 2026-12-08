import { spawnSync } from "node:child_process";
import { realpathSync } from "node:fs";
import { basename } from "node:path";
import {
  type ComposeContainerRow,
  listComposeContainers,
  listComposeResources,
} from "./compose-container-inventory.ts";
import { resolveComposeProjectIdentity } from "./compose-project.ts";

const workspaceDirectory = realpathSync(process.cwd());
const workspaceProject = basename(workspaceDirectory);
const defaultComposeFiles = ["-f", "docker-compose.yml", "-f", "docker-compose.peerdb.yml"];
const shutdownOptions = ["--profile", "*", "down", "--remove-orphans", "--volumes"];
const standardProjects = new Map([
  [workspaceProject, defaultComposeFiles],
  [`${workspaceProject}-e2e`, ["--project-suffix", "e2e", "-f", "docker-compose.e2e.yml"]],
  [
    `${workspaceProject}-peerdb-integration`,
    ["--project-suffix", "peerdb-integration", ...defaultComposeFiles],
  ],
]);

function ownedContainers(
  rows: ComposeContainerRow[],
  knownProjects: Iterable<string>,
): ComposeContainerRow[] {
  const owned = rows.filter((row) => row.directory === workspaceDirectory);
  const projects = new Set([...knownProjects, ...owned.map((row) => row.project)]);
  const conflict = rows.find(
    (row) => projects.has(row.project) && row.directory !== workspaceDirectory,
  );
  if (conflict?.directory === "") {
    throw new Error(
      `Compose project ${conflict.project} has containers with an empty working-directory label.`,
    );
  }
  if (conflict) {
    throw new Error(
      `Compose project ${conflict.project} is shared across directories: ${conflict.directory} and ${workspaceDirectory}`,
    );
  }
  return owned;
}

function customProjectArguments(owned: ComposeContainerRow[]): Map<string, string[]> {
  // Standard projects use fixed Compose files. Their containers can have
  // different config_files labels when an overlay adds services later.
  const configLabels = new Map<string, string>();
  for (const { project, configFiles } of owned) {
    if (standardProjects.has(project)) {
      continue;
    }
    const recorded = configLabels.get(project);
    if (recorded !== undefined && recorded !== configFiles) {
      throw new Error(`Compose project ${project} has conflicting config file labels.`);
    }
    configLabels.set(project, configFiles);
  }
  const prefix = `${workspaceProject}-`;
  return new Map(
    [...configLabels].map(([project, configFiles]) => {
      if (!project.startsWith(prefix)) {
        throw new Error(`Compose project ${project} requires the workspace prefix ${prefix}.`);
      }
      const files = configFiles.split(",");
      if (files.some((file) => file.length === 0)) {
        throw new Error(`Compose project ${project} is missing recorded config files.`);
      }
      const suffixArguments = ["--project-suffix", project.slice(prefix.length)];
      resolveComposeProjectIdentity(workspaceDirectory, suffixArguments);
      return [project, [...suffixArguments, ...files.flatMap((file) => ["-f", file])]];
    }),
  );
}

function runShutdown(projectArguments: string[]): void {
  const arguments_ = ["compose", "--", ...projectArguments, ...shutdownOptions];
  const result = spawnSync("pnpm", arguments_, {
    cwd: workspaceDirectory,
    env: { ...process.env, PWD: workspaceDirectory },
    stdio: "inherit",
  });

  if (result.error) {
    throw result.error;
  }
  if (result.status !== 0) {
    const failure = result.signal
      ? `signal ${result.signal}`
      : `status ${result.status ?? "unknown"}`;
    throw new Error(`pnpm ${arguments_.join(" ")} exited with ${failure}`);
  }
}

function verifyShutdown(projects: ReadonlyMap<string, string[]>): void {
  const containers = ownedContainers(listComposeContainers(), projects.keys());
  const remaining = containers.map(({ project, name }) => `container ${project}/${name}`);
  for (const kind of ["network", "volume"] as const) {
    for (const { project, name } of listComposeResources(kind)) {
      if (projects.has(project)) {
        remaining.push(`${kind} ${project}/${name}`);
      }
    }
  }
  if (remaining.length > 0) {
    throw new Error(`Workspace teardown left Compose resources.\n${remaining.sort().join("\n")}`);
  }
}

function quoteShellArgument(argument: string): string {
  return `'${argument.replaceAll("'", "'\\''")}'`;
}

function writeRetryInstructions(customProjects: ReadonlyMap<string, string[]>): void {
  process.stderr.write(
    `Workspace teardown failed in ${workspaceDirectory}. After resolving the error, retry in this worktree.\n` +
      `  cd ${quoteShellArgument(workspaceDirectory)} && mise exec -- pnpm tsx scripts/workspace-archive.ts\n`,
  );
  for (const [project, arguments_] of customProjects) {
    process.stderr.write(
      `Recorded Compose arguments for ${project} if its containers are already gone.\n` +
        `  ${arguments_.map(quoteShellArgument).join(" ")}\n`,
    );
  }
}

function archiveWorkspace(): void {
  let customProjects = new Map<string, string[]>();
  let verified = false;
  try {
    customProjects = customProjectArguments(
      ownedContainers(listComposeContainers(), standardProjects.keys()),
    );
    const projects = new Map([...standardProjects, ...customProjects]);
    for (const arguments_ of projects.values()) {
      runShutdown(arguments_);
    }
    verifyShutdown(projects);
    verified = true;
  } finally {
    if (!verified) {
      writeRetryInstructions(customProjects);
    }
  }
}

archiveWorkspace();
