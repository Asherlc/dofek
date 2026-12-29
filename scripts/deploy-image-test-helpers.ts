import {
  execFileSync,
  type SpawnSyncOptionsWithStringEncoding,
  spawnSync,
} from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

export const deployTestRepository = "ghcr.io/asherlc/dofek";
export const deployTestDigest = `sha256:${"a".repeat(64)}`;
export const deployTestOldImage = `${deployTestRepository}:previous@sha256:${"b".repeat(64)}`;

export function runDeployImageFixture({
  script,
  args = [],
  desiredImage = deployTestOldImage,
  digest = deployTestDigest,
  release = execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim(),
  failure = "",
  filename = "resolve-deploy-image.ts",
  taskImages = [deployTestOldImage],
  taskState = "running",
  desiredReplicas = 1,
  environment = {},
}: {
  script?: string;
  args?: string[];
  desiredImage?: string;
  digest?: unknown;
  release?: string;
  failure?: string;
  filename?: string;
  taskImages?: string[];
  taskState?: string;
  desiredReplicas?: number | string;
  environment?: Record<string, string>;
} = {}) {
  const directory = mkdtempSync(join(tmpdir(), "deploy-image-"));
  const outputPath = join(directory, "output");
  const callsPath = join(directory, "calls");
  const dockerHostPath = join(directory, "docker-hosts");
  writeFileSync(outputPath, "");
  writeFileSync(callsPath, "");
  writeFileSync(dockerHostPath, "");
  const dotenvPath = join(directory, "deploy.env");
  writeFileSync(
    dotenvPath,
    `APP_IMAGE=wrong:mutable\nWEB_ENV_FILE=wrong.env\nPOSTGRES_PASSWORD=${environment.POSTGRES_PASSWORD ?? "fixture-postgres-password"}\nPEERDB_CATALOG_PASSWORD=${environment.PEERDB_CATALOG_PASSWORD ?? "fixture-catalog-password"}\n`,
  );
  const catalogPollPath = join(directory, "catalog-poll");
  writeFileSync(catalogPollPath, "0");
  const psqlLogPath = join(directory, "psql-log");
  writeFileSync(psqlLogPath, "");
  writeFileSync(
    join(directory, "psql"),
    String.raw`#!/usr/bin/env bash
if [[ "$*" == *"SELECT 1"* ]]; then
  echo "verify" >> "$FIXTURE_PSQL_LOG"
  [[ "$PGPASSWORD" == "$POSTGRES_PASSWORD" ]] || exit 2
  if [[ ("$FIXTURE_PSQL_BEHAVIOUR" == "auth-failure" || "$FIXTURE_PSQL_BEHAVIOUR" == "failed-reset" || "$FIXTURE_PSQL_BEHAVIOUR" == "verification-failure") && ! -f "$FIXTURE_PSQL_LOG.reset" ]]; then
    echo "password authentication failed for user postgres" >&2
    exit 1
  fi
  if [[ "$FIXTURE_PSQL_BEHAVIOUR" == "unrelated-error" ]]; then
    echo "connection failed" >&2
    exit 1
  fi
  if [[ "$FIXTURE_PSQL_BEHAVIOUR" == "verification-failure" && -f "$FIXTURE_PSQL_LOG.reset" ]]; then
    echo "password authentication failed" >&2
    exit 1
  fi
  exit 0
fi
if [[ "$*" == *"password postgres"* ]]; then
  echo "reset" >> "$FIXTURE_PSQL_LOG"
  touch "$FIXTURE_PSQL_LOG.reset"
  IFS= read -r first && IFS= read -r second && [[ "$first" == "$POSTGRES_PASSWORD" && "$second" == "$first" ]] || exit 2
  if [[ "$FIXTURE_PSQL_BEHAVIOUR" == "failed-reset" ]]; then
    echo "failed to reset password" >&2
    exit 1
  fi
  exit 0
fi
echo "unsupported psql invocation" >&2
exit 2
`,
    { mode: 0o755 },
  );
  const dockerPath = join(directory, "docker");
  writeFileSync(
    dockerPath,
    [
      "#!/usr/bin/env node",
      "const fs = require('node:fs');",
      "const args = process.argv.slice(2);",
      "fs.appendFileSync(process.env.FIXTURE_CALLS, JSON.stringify(args) + '\\n');",
      "fs.appendFileSync(process.env.FIXTURE_DOCKER_HOST_LOG, JSON.stringify(process.env.DOCKER_HOST || '') + '\\n');",
      "const command = args.slice(0, 2).join(' ');",
      "if (process.env.FIXTURE_FAILURE && command === process.env.FIXTURE_FAILURE) { console.error('Docker unavailable'); process.exit(1); }",
      "if (command === 'buildx imagetools') {",
      "  fs.writeFileSync(process.env.FIXTURE_MOVED, 'moved');",
      "  console.log(JSON.stringify({digest: JSON.parse(process.env.FIXTURE_DIGEST)}));",
      "} else if (args[0] === 'pull') { console.log('pulled ' + args[1]);",
      "} else if (command === 'image inspect') {",
      "  if (process.env.FIXTURE_MISSING_IMAGE_PREFIX && args[2].startsWith(process.env.FIXTURE_MISSING_IMAGE_PREFIX)) process.exit(1);",
      "  const pinned = args[2].endsWith('@' + process.env.FIXTURE_PINNED_DIGEST);",
      "  const release = pinned || !fs.existsSync(process.env.FIXTURE_MOVED) ? process.env.FIXTURE_RELEASE : 'wrong-release-after-tag-move';",
      "  if (args.includes('{{json .Config.Labels}}')) console.log(JSON.stringify({'org.opencontainers.image.revision': release}));",
      "  else console.log(args.includes('{{json .Config.Env}}') ? JSON.stringify(['SENTRY_RELEASE=' + release]) : 'SENTRY_RELEASE=' + release);",
      "} else if (command === 'service ls') { console.log(process.env.FIXTURE_DESIRED ? 'dofek_web' : '');",
      "} else if (command === 'service inspect') {",
      "  if (args[2].endsWith('peerdb-catalog')) {",
      '    if (args.includes(\'{{json .Spec.TaskTemplate}}\')) console.log(process.env.FIXTURE_CATALOG_DESIRED_SPEC || \'{"ContainerSpec":{"Image":"fixture-catalog"}}\');',
      "    else console.log(process.env.FIXTURE_CATALOG_UPDATE_STATE || '');",
      "  } else console.log(args.includes('{{.Spec.Mode.Replicated.Replicas}}') ? process.env.FIXTURE_REPLICAS : process.env.FIXTURE_DESIRED);",
      "} else if (command === 'service ps') {",
      "  if (args[2].endsWith('peerdb-catalog') && args.includes('{{.ID}}|{{.CurrentState}}')) {",
      "    const count = Number(fs.readFileSync(process.env.FIXTURE_CATALOG_POLL, 'utf8')) + 1;",
      "    fs.writeFileSync(process.env.FIXTURE_CATALOG_POLL, String(count));",
      "    console.log(process.env.FIXTURE_CATALOG_STALE_FIRST === '1' && count === 1 ? 'stale-task|Running 1 minute ago' : (process.env.FIXTURE_CATALOG_TASK_LINE || 'good-task|Running 1 minute ago'));",
      "  } else console.log(JSON.parse(process.env.FIXTURE_TASK_IMAGES).map((_, i) => 'task' + i).join('\\n'));",
      "} else if (command === 'inspect --type') {",
      '  if (args[5] === \'{{json .Spec}}\') console.log(args[3] === \'stale-task\' ? \'{"ContainerSpec":{"Image":"stale"}}\' : (process.env.FIXTURE_CATALOG_DESIRED_SPEC || \'{"ContainerSpec":{"Image":"fixture-catalog"}}\'));',
      "  else if (args[5] === '{{.Status.ContainerStatus.ContainerID}}') console.log(process.env.FIXTURE_CATALOG_CONTAINER_ID || 'e'.repeat(64));",
      '  else if (args[5] === \'{"image":{{json .Spec.ContainerSpec.Image}},"state":{{json .Status.State}}}\') console.log(JSON.stringify({image: JSON.parse(process.env.FIXTURE_TASK_IMAGES)[Number(args[3].slice(4))], state: process.env.FIXTURE_TASK_STATE}));',
      "  else { console.error('Unexpected task inspection format'); process.exit(2); }",
      "} else if (args[0] === 'run' && args.includes('pg_isready')) { process.exit(0);",
      "} else if (command === 'stack config') {",
      "  const web = {image: process.env.APP_IMAGE, env_file: [process.env.WEB_ENV_FILE], environment: {PASSWORD: 'fixture$token'}};",
      "  const services = {web, clickhouse: {image: 'fixture-clickhouse'}, worker: {deploy: {replicas: 0}}};",
      "  const quiesced = args.includes('deploy/stack.cdc-quiesce.yml');",
      "  const image = quiesced && process.env.FIXTURE_QUIESCED_CATALOG_IMAGE || process.env.FIXTURE_CATALOG_IMAGE;",
      "  const catalogPassword = quiesced && process.env.FIXTURE_QUIESCED_CATALOG_PASSWORD !== undefined ? process.env.FIXTURE_QUIESCED_CATALOG_PASSWORD : (process.env.FIXTURE_CATALOG_PASSWORD ?? process.env.PEERDB_CATALOG_PASSWORD ?? 'fixture-catalog-password');",
      "  if (image) services['peerdb-catalog'] = {image, environment: {POSTGRES_PASSWORD: catalogPassword}};",
      "  console.log(JSON.stringify({version: '3.8', services}));",
      "} else if (command === 'stack deploy') {",
      "  console.log('DEPLOY_IMAGE=' + process.env.APP_IMAGE);",
      "  console.log('WEB_ENV_FILE=' + process.env.WEB_ENV_FILE);",
      "  if (args.includes('-')) console.log('STACK_CONFIG=' + JSON.stringify(fs.readFileSync(0, 'utf8')));",
      "} else if (args[0] === 'exec') {",
      "  const { spawnSync } = require('node:child_process');",
      "  const result = spawnSync(args[3], args.slice(4), {stdio: 'inherit', env: {...process.env, POSTGRES_PASSWORD: process.env.FIXTURE_TASK_PASSWORD ?? 'fixture-catalog-password'}});",
      "  process.exit(result.status ?? 1);",
      "} else { console.error('Unexpected Docker invocation: ' + args.join(' ')); process.exit(2); }",
    ].join("\n"),
  );
  chmodSync(dockerPath, 0o755);
  const sshPath = join(directory, "ssh");
  writeFileSync(
    sshPath,
    `#!/usr/bin/env bash
case "\${@: -1}" in
  "bash -se"|"bash -se -- "*) exec bash -c "\${@: -1}" ;;
esac
`,
  );
  chmodSync(sshPath, 0o755);
  try {
    const options: SpawnSyncOptionsWithStringEncoding = {
      encoding: "utf8",
      env: {
        ...process.env,
        PATH: `${directory}:${process.env.PATH ?? ""}`,
        IMAGE_TAG: "requested",
        STACK_NAME: "dofek",
        SSH_USER: "fixture",
        DOCKER_HOST: "ssh://fixture@example.test",
        GITHUB_OUTPUT: outputPath,
        FIXTURE_CALLS: callsPath,
        FIXTURE_DOCKER_HOST_LOG: dockerHostPath,
        FIXTURE_MOVED: join(directory, "moved"),
        FIXTURE_DIGEST: JSON.stringify(digest),
        FIXTURE_PINNED_DIGEST: deployTestDigest,
        FIXTURE_DESIRED: desiredImage,
        FIXTURE_RELEASE: release,
        FIXTURE_FAILURE: failure,
        FIXTURE_TASK_IMAGES: JSON.stringify(taskImages),
        FIXTURE_TASK_STATE: taskState,
        FIXTURE_REPLICAS: String(desiredReplicas),
        FIXTURE_CATALOG_POLL: catalogPollPath,
        FIXTURE_PSQL_LOG: psqlLogPath,
        POSTGRES_PASSWORD: environment.POSTGRES_PASSWORD ?? "fixture-postgres-password",
        RUNNER_TEMP: directory,
        INFISICAL_ENV_FILE: dotenvPath,
        WEB_PRE_MIGRATION_ENV_FILE: "old-web.env",
        STACK_FILE_FLAGS: "-c deploy/docker-compose.yml",
        ...environment,
      },
    };
    const result = script
      ? spawnSync("bash", ["-e", "-o", "pipefail", "-c", script], options)
      : spawnSync(
          resolve("node_modules/.bin/tsx"),
          [resolve("scripts", filename), ...args],
          options,
        );
    return {
      status: result.status,
      stderr: result.stderr,
      stdout: result.stdout,
      output: readFileSync(outputPath, "utf8"),
      calls: readFileSync(callsPath, "utf8")
        .trim()
        .split("\n")
        .filter(Boolean)
        .map((line): string[] => JSON.parse(line)),
      dockerHosts: readFileSync(dockerHostPath, "utf8")
        .trim()
        .split("\n")
        .filter((line) => line.length > 0)
        .map((line) => JSON.parse(line)),
      psqlLog: readFileSync(psqlLogPath, "utf8").trim().split("\n").filter(Boolean),
    };
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}
