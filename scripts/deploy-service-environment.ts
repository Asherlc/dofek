import { chmodSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseEnv } from "node:util";
import { readGhostRouteLabelsWorkerConfig } from "../src/analytics/ghost-route-label-config.ts";
import { parseTheCragCatalogueConfig } from "../src/thecrag-catalogue-config.ts";

const KAFKA_TIERED_STORAGE_KEYS = [
  "KAFKA_TIERED_STORAGE_BUCKET",
  "KAFKA_TIERED_STORAGE_ENDPOINT",
  "KAFKA_TIERED_STORAGE_REGION",
  "KAFKA_TIERED_STORAGE_ACCESS_KEY_ID",
  "KAFKA_TIERED_STORAGE_SECRET_ACCESS_KEY",
] as const;
const KAFKA_BROKER_ENV_RENAMES = new Map<string, string>([
  ["KAFKA_CLUSTER_ID", "CLUSTER_ID"],
  ["KAFKA_TIERED_STORAGE_BUCKET", "KAFKA_RSM_CONFIG_STORAGE_S3_BUCKET_NAME"],
  ["KAFKA_TIERED_STORAGE_ENDPOINT", "KAFKA_RSM_CONFIG_STORAGE_S3_ENDPOINT_URL"],
  ["KAFKA_TIERED_STORAGE_REGION", "KAFKA_RSM_CONFIG_STORAGE_S3_REGION"],
  ["KAFKA_TIERED_STORAGE_ACCESS_KEY_ID", "AWS_ACCESS_KEY_ID"],
  ["KAFKA_TIERED_STORAGE_SECRET_ACCESS_KEY", "AWS_SECRET_ACCESS_KEY"],
]);

const DEPLOY_SERVICE_NAMES = [
  "analyticsWorker",
  "cdcHealth",
  "cdcOperations",
  "collector",
  "databaseOperations",
  "r2Operations",
  "pipedash",
  "web",
  "webPreMigration",
  "worker",
  "kafka",
  "metricStreamClickhouseSink",
  "metricStreamLiveClickhouseSink",
  "metricStreamHistoryClickhouseSink",
  "metricStreamR2Archive",
  "metricStreamLiveR2Archive",
  "metricStreamHistoryR2Archive",
] as const;

type DeployServiceName = (typeof DEPLOY_SERVICE_NAMES)[number];

export const DEPLOY_SERVICE_ENVIRONMENT_FILE_NAMES = {
  analyticsWorker: "analytics-worker.env",
  cdcHealth: "cdc-health.env",
  cdcOperations: "cdc-operations.env",
  collector: "collector.env",
  databaseOperations: "database-operations.env",
  r2Operations: "r2-operations.env",
  pipedash: "pipedash.env",
  web: "web.env",
  webPreMigration: "web-pre-migration.env",
  worker: "worker.env",
  kafka: "kafka.env",
  metricStreamClickhouseSink: "metric-stream-clickhouse-sink.env",
  metricStreamLiveClickhouseSink: "metric-stream-live-clickhouse-sink.env",
  metricStreamHistoryClickhouseSink: "metric-stream-history-clickhouse-sink.env",
  metricStreamR2Archive: "metric-stream-r2-archive.env",
  metricStreamLiveR2Archive: "metric-stream-live-r2-archive.env",
  metricStreamHistoryR2Archive: "metric-stream-history-r2-archive.env",
} satisfies Record<DeployServiceName, string>;

const APPLICATION_ENVIRONMENT_KEYS = [
  "ACCOUNT_ERASURE_LEDGER_KEYRING_JSON",
  "APPLE_BUNDLE_ID",
  "APPLE_CLIENT_ID",
  "APPLE_KEY_ID",
  "APPLE_REDIRECT_URI",
  "APPLE_TEAM_ID",
  "BODYSPEC_CLIENT_ID",
  "BODYSPEC_CLIENT_SECRET",
  "BREVO_API_KEY",
  "CONCEPT2_CLIENT_ID",
  "CONCEPT2_CLIENT_SECRET",
  "COROS_CLIENT_ID",
  "COROS_CLIENT_SECRET",
  "CREDENTIAL_ENCRYPTION_KEY_BASE64",
  "CREDENTIAL_ENCRYPTION_KEY_NAME",
  "CREDENTIAL_ENCRYPTION_KEY_NAMESPACE",
  "CYCLING_ANALYTICS_CLIENT_ID",
  "CYCLING_ANALYTICS_CLIENT_SECRET",
  "DECATHLON_CLIENT_ID",
  "DECATHLON_CLIENT_SECRET",
  "EXPORT_EMAIL_FROM",
  "FATSECRET_CONSUMER_KEY",
  "FATSECRET_CONSUMER_SECRET",
  "FITBIT_CLIENT_ID",
  "FITBIT_CLIENT_SECRET",
  "GARMIN_CLIENT_ID",
  "GARMIN_CLIENT_SECRET",
  "GARMIN_WEBHOOK_SECRET",
  "GOOGLE_CLIENT_ID",
  "GOOGLE_CLIENT_SECRET",
  "GOOGLE_REDIRECT_URI",
  "INTERVALS_ICU_CLIENT_ID",
  "INTERVALS_ICU_CLIENT_SECRET",
  "KOMOOT_CLIENT_ID",
  "KOMOOT_CLIENT_SECRET",
  "MAPMYFITNESS_CLIENT_ID",
  "MAPMYFITNESS_CLIENT_SECRET",
  "OAUTH_REDIRECT_URI",
  "OURA_CLIENT_ID",
  "OURA_CLIENT_SECRET",
  "POLAR_CLIENT_ID",
  "POLAR_CLIENT_SECRET",
  "R2_ACCESS_KEY_ID",
  "R2_ENDPOINT",
  "R2_SECRET_ACCESS_KEY",
  "RWGPS_CLIENT_ID",
  "RWGPS_CLIENT_SECRET",
  "SENTRY_DSN",
  "SENTRY_DSN_unencrypted",
  "STRAVA_CLIENT_ID",
  "STRAVA_CLIENT_SECRET",
  "STRIPE_PRICE_ID",
  "STRIPE_SECRET_KEY",
  "STRIPE_WEBHOOK_SECRET",
  "SUUNTO_CLIENT_ID",
  "SUUNTO_CLIENT_SECRET",
  "SUUNTO_SUBSCRIPTION_KEY",
  "ULTRAHUMAN_API_TOKEN",
  "ULTRAHUMAN_EMAIL",
  "WAHOO_CLIENT_ID",
  "WAHOO_CLIENT_SECRET",
  "WGER_CLIENT_ID",
  "WGER_CLIENT_SECRET",
  "WITHINGS_CLIENT_ID",
  "WITHINGS_CLIENT_SECRET",
  "XERT_CLIENT_ID",
  "XERT_CLIENT_SECRET",
  "ZEPP_API_BASE_URL",
  "TRAILFORKS_CLIENT_ID",
  "ZIVA_CLIENT_ID",
  "ZIVA_CLIENT_SECRET",
  "ZOHO_DESK_CLIENT_ID",
  "ZOHO_DESK_CLIENT_SECRET",
  "ZOHO_DESK_DATA_CENTER",
  "ZOHO_DESK_DEPARTMENT_ID",
  "ZOHO_DESK_ORG_ID",
  "ZOHO_DESK_REFRESH_TOKEN",
] as const;

const WEB_ONLY_ENVIRONMENT_KEYS = [
  "INTERVALS_ICU_WEBHOOK_SECRET",
  "MCP_OIDC_COOKIE_KEY",
  "OPENAI_APPS_CHALLENGE_TOKEN",
] as const;

const APP_STORE_ENVIRONMENT_KEYS = [
  "APP_STORE_ISSUER_ID",
  "APP_STORE_KEY_ID",
  "APP_STORE_PRIVATE_KEY",
  "APP_STORE_APP_ID",
  "APP_STORE_BUNDLE_ID",
  "APP_STORE_SUBSCRIPTION_PRODUCT_ID",
  "APP_STORE_ROOT_CERTIFICATES_PEM",
] as const;

const METRIC_STREAM_ENVIRONMENT_KEYS = [
  "METRIC_STREAM_LIVE_TOPIC",
  "METRIC_STREAM_HISTORY_TOPIC",
  "REDPANDA_BROKERS",
] as const;

const METRIC_STREAM_ARCHIVE_ENVIRONMENT_KEYS = [
  "REDPANDA_BROKERS",
  "METRIC_STREAM_R2_BUCKET",
  "R2_ENDPOINT",
  "R2_ACCESS_KEY_ID",
  "R2_SECRET_ACCESS_KEY",
] as const;

const CDC_ENVIRONMENT_KEYS = [
  "PEERDB_CDC_CLICKHOUSE_HOST",
  "PEERDB_CDC_CLICKHOUSE_PORT",
  "PEERDB_CDC_HOST",
  "PEERDB_CDC_PASSWORD",
  "PEERDB_CDC_PORT",
  "PEERDB_CDC_POSTGRES_HOST",
  "PEERDB_CDC_POSTGRES_PORT",
  "PEERDB_CDC_SQL_TEMPLATE_PATH",
  "PEERDB_SQL_PASSWORD",
  "PEERDB_UI_PORT",
  "POSTGRES_PASSWORD",
] as const;

interface DeployServiceEnvironmentPolicy {
  allowedKeys: readonly string[];
  requiredKeys: readonly string[];
  activitySearchKeys?: readonly string[];
  metricStreamRoute?: {
    topicKey:
      | "METRIC_STREAM_LEGACY_TOPIC"
      | "METRIC_STREAM_LIVE_TOPIC"
      | "METRIC_STREAM_HISTORY_TOPIC";
    group?: string;
  };
}

const COMMON_APPLICATION_REQUIRED_KEYS = [
  "ACCOUNT_ERASURE_LEDGER_KEYRING_JSON",
  "BREVO_API_KEY",
  "CREDENTIAL_ENCRYPTION_KEY_BASE64",
  "EXPORT_EMAIL_FROM",
  "R2_ACCESS_KEY_ID",
  "R2_ENDPOINT",
  "R2_SECRET_ACCESS_KEY",
  "STRIPE_PRICE_ID",
  "STRIPE_SECRET_KEY",
  "STRIPE_WEBHOOK_SECRET",
] as const;

const WEB_ENVIRONMENT_POLICY = {
  allowedKeys: [
    ...APPLICATION_ENVIRONMENT_KEYS,
    ...APP_STORE_ENVIRONMENT_KEYS,
    ...METRIC_STREAM_ENVIRONMENT_KEYS,
    ...WEB_ONLY_ENVIRONMENT_KEYS,
  ],
  requiredKeys: [
    ...COMMON_APPLICATION_REQUIRED_KEYS,
    ...APP_STORE_ENVIRONMENT_KEYS,
    ...METRIC_STREAM_ENVIRONMENT_KEYS,
    "MCP_OIDC_COOKIE_KEY",
    "OPENAI_APPS_CHALLENGE_TOKEN",
  ],
} satisfies DeployServiceEnvironmentPolicy;

const DEPLOY_SERVICE_ENVIRONMENT_POLICIES: Record<
  DeployServiceName,
  DeployServiceEnvironmentPolicy
> = {
  pipedash: {
    allowedKeys: ["PIPEDASH_VAULT_PASSWORD", "PIPEDASH_GITHUB_TOKEN"],
    requiredKeys: ["PIPEDASH_VAULT_PASSWORD", "PIPEDASH_GITHUB_TOKEN"],
  },
  kafka: {
    allowedKeys: ["KAFKA_CLUSTER_ID", ...KAFKA_TIERED_STORAGE_KEYS],
    requiredKeys: ["KAFKA_CLUSTER_ID", ...KAFKA_TIERED_STORAGE_KEYS],
  },
  analyticsWorker: {
    allowedKeys: [
      "CLICKHOUSE_PASSWORD",
      "GHOST_MAP_LABELS_REGION",
      "SENTRY_DSN",
      "SENTRY_DSN_unencrypted",
    ],
    requiredKeys: ["CLICKHOUSE_PASSWORD"],
    activitySearchKeys: ["ACTIVITY_SEARCH_ENABLED", "ACTIVITY_SEARCH_WRITE_URL"],
  },
  cdcHealth: {
    allowedKeys: [...CDC_ENVIRONMENT_KEYS, "SENTRY_DSN", "SENTRY_DSN_unencrypted"],
    requiredKeys: ["PEERDB_SQL_PASSWORD", "POSTGRES_PASSWORD"],
  },
  cdcOperations: {
    allowedKeys: CDC_ENVIRONMENT_KEYS,
    requiredKeys: ["PEERDB_SQL_PASSWORD", "POSTGRES_PASSWORD"],
  },
  collector: {
    allowedKeys: ["AXIOM_API_TOKEN"],
    requiredKeys: ["AXIOM_API_TOKEN"],
  },
  databaseOperations: {
    allowedKeys: [
      "CREDENTIAL_ENCRYPTION_KEY_BASE64",
      "CREDENTIAL_ENCRYPTION_KEY_NAME",
      "CREDENTIAL_ENCRYPTION_KEY_NAMESPACE",
      "POSTGRES_PASSWORD",
    ],
    requiredKeys: ["CREDENTIAL_ENCRYPTION_KEY_BASE64", "POSTGRES_PASSWORD"],
  },
  r2Operations: {
    allowedKeys: ["R2_ACCESS_KEY_ID", "R2_ENDPOINT", "R2_SECRET_ACCESS_KEY"],
    requiredKeys: ["R2_ACCESS_KEY_ID", "R2_ENDPOINT", "R2_SECRET_ACCESS_KEY"],
  },
  web: {
    ...WEB_ENVIRONMENT_POLICY,
    allowedKeys: [
      ...WEB_ENVIRONMENT_POLICY.allowedKeys,
      "GEOAPIFY_API_KEY",
      "GHOST_MAP_LABELS_REGION",
    ],
    activitySearchKeys: ["ACTIVITY_SEARCH_ENABLED", "ACTIVITY_SEARCH_READ_URL"],
  },
  webPreMigration: {
    ...WEB_ENVIRONMENT_POLICY,
    requiredKeys: [...WEB_ENVIRONMENT_POLICY.requiredKeys, "METRIC_STREAM_LEGACY_TOPIC"],
    metricStreamRoute: { topicKey: "METRIC_STREAM_LEGACY_TOPIC" },
  },
  worker: {
    activitySearchKeys: ["ACTIVITY_SEARCH_ERASE_URL", "ACTIVITY_SEARCH_RETENTION_TOKEN"],
    allowedKeys: [
      "KAFKA_CLUSTER_ID",
      ...KAFKA_TIERED_STORAGE_KEYS,
      "METRIC_STREAM_LEGACY_TOPIC",
      ...APPLICATION_ENVIRONMENT_KEYS,
      "AXIOM_API_TOKEN",
      "AXIOM_LOG_DATASET",
      "AXIOM_ORG_ID",
      "CLICKHOUSE_PASSWORD",
      "GHOST_MAP_LABELS_REGION",
      ...METRIC_STREAM_ENVIRONMENT_KEYS,
      "PEERDB_STAGE_S3_ACCESS_KEY_ID",
      "PEERDB_STAGE_S3_BUCKET",
      "PEERDB_STAGE_S3_ENDPOINT",
      "PEERDB_STAGE_S3_SECRET_ACCESS_KEY",
      "POSTHOG_API_HOST",
      "POSTHOG_PERSONAL_API_KEY",
      "POSTHOG_PROJECT_ID",
      "SENTRY_API_HOST",
      "SENTRY_AUTH_TOKEN",
      "SENTRY_ORG",
      "THECRAG_CATALOGUE",
    ],
    requiredKeys: [
      "KAFKA_CLUSTER_ID",
      ...KAFKA_TIERED_STORAGE_KEYS,
      "METRIC_STREAM_LEGACY_TOPIC",
      ...COMMON_APPLICATION_REQUIRED_KEYS,
      "AXIOM_API_TOKEN",
      "CLICKHOUSE_PASSWORD",
      ...METRIC_STREAM_ENVIRONMENT_KEYS,
      "PEERDB_STAGE_S3_SECRET_ACCESS_KEY",
      "POSTHOG_PERSONAL_API_KEY",
      "POSTHOG_PROJECT_ID",
      "SENTRY_AUTH_TOKEN",
      "SENTRY_ORG",
    ],
  },
  metricStreamClickhouseSink: {
    allowedKeys: ["REDPANDA_BROKERS"],
    requiredKeys: ["REDPANDA_BROKERS", "METRIC_STREAM_LEGACY_TOPIC"],
    metricStreamRoute: {
      topicKey: "METRIC_STREAM_LEGACY_TOPIC",
      group: "metric-stream-clickhouse-sink",
    },
  },
  metricStreamLiveClickhouseSink: {
    allowedKeys: ["REDPANDA_BROKERS"],
    requiredKeys: ["REDPANDA_BROKERS", "METRIC_STREAM_LIVE_TOPIC"],
    metricStreamRoute: {
      topicKey: "METRIC_STREAM_LIVE_TOPIC",
      group: "metric-stream-live-clickhouse-sink",
    },
  },
  metricStreamHistoryClickhouseSink: {
    allowedKeys: ["REDPANDA_BROKERS"],
    requiredKeys: ["REDPANDA_BROKERS", "METRIC_STREAM_HISTORY_TOPIC"],
    metricStreamRoute: {
      topicKey: "METRIC_STREAM_HISTORY_TOPIC",
      group: "metric-stream-history-clickhouse-sink",
    },
  },
  metricStreamR2Archive: {
    allowedKeys: METRIC_STREAM_ARCHIVE_ENVIRONMENT_KEYS,
    requiredKeys: [...METRIC_STREAM_ARCHIVE_ENVIRONMENT_KEYS, "METRIC_STREAM_LEGACY_TOPIC"],
    metricStreamRoute: {
      topicKey: "METRIC_STREAM_LEGACY_TOPIC",
      group: "metric-stream-r2-archive",
    },
  },
  metricStreamLiveR2Archive: {
    allowedKeys: METRIC_STREAM_ARCHIVE_ENVIRONMENT_KEYS,
    requiredKeys: [...METRIC_STREAM_ARCHIVE_ENVIRONMENT_KEYS, "METRIC_STREAM_LIVE_TOPIC"],
    metricStreamRoute: {
      topicKey: "METRIC_STREAM_LIVE_TOPIC",
      group: "metric-stream-live-r2-archive",
    },
  },
  metricStreamHistoryR2Archive: {
    allowedKeys: METRIC_STREAM_ARCHIVE_ENVIRONMENT_KEYS,
    requiredKeys: [...METRIC_STREAM_ARCHIVE_ENVIRONMENT_KEYS, "METRIC_STREAM_HISTORY_TOPIC"],
    metricStreamRoute: {
      topicKey: "METRIC_STREAM_HISTORY_TOPIC",
      group: "metric-stream-history-r2-archive",
    },
  },
};

export interface DeployServiceEnvironmentPaths {
  kafka: string;
  analyticsWorker: string;
  cdcHealth: string;
  cdcOperations: string;
  collector: string;
  databaseOperations: string;
  r2Operations: string;
  pipedash: string;
  web: string;
  webPreMigration: string;
  worker: string;
  metricStreamClickhouseSink: string;
  metricStreamLiveClickhouseSink: string;
  metricStreamHistoryClickhouseSink: string;
  metricStreamR2Archive: string;
  metricStreamLiveR2Archive: string;
  metricStreamHistoryR2Archive: string;
}

function readRawAssignments(source: string): ReadonlyMap<string, string> {
  const assignments = new Map<string, string>();
  for (const line of source.split(/\r?\n/)) {
    if (line.length === 0 || line.startsWith("#")) continue;
    const separatorIndex = line.indexOf("=");
    if (separatorIndex <= 0) {
      throw new Error("Rendered Infisical dotenv contains a malformed assignment");
    }
    assignments.set(line.slice(0, separatorIndex), line);
  }
  return assignments;
}

function resolvePaths(outputDirectory: string): DeployServiceEnvironmentPaths {
  return {
    kafka: join(outputDirectory, DEPLOY_SERVICE_ENVIRONMENT_FILE_NAMES.kafka),
    analyticsWorker: join(outputDirectory, DEPLOY_SERVICE_ENVIRONMENT_FILE_NAMES.analyticsWorker),
    cdcHealth: join(outputDirectory, DEPLOY_SERVICE_ENVIRONMENT_FILE_NAMES.cdcHealth),
    cdcOperations: join(outputDirectory, DEPLOY_SERVICE_ENVIRONMENT_FILE_NAMES.cdcOperations),
    collector: join(outputDirectory, DEPLOY_SERVICE_ENVIRONMENT_FILE_NAMES.collector),
    databaseOperations: join(
      outputDirectory,
      DEPLOY_SERVICE_ENVIRONMENT_FILE_NAMES.databaseOperations,
    ),
    r2Operations: join(outputDirectory, DEPLOY_SERVICE_ENVIRONMENT_FILE_NAMES.r2Operations),
    pipedash: join(outputDirectory, DEPLOY_SERVICE_ENVIRONMENT_FILE_NAMES.pipedash),
    web: join(outputDirectory, DEPLOY_SERVICE_ENVIRONMENT_FILE_NAMES.web),
    webPreMigration: join(outputDirectory, DEPLOY_SERVICE_ENVIRONMENT_FILE_NAMES.webPreMigration),
    worker: join(outputDirectory, DEPLOY_SERVICE_ENVIRONMENT_FILE_NAMES.worker),
    metricStreamClickhouseSink: join(
      outputDirectory,
      DEPLOY_SERVICE_ENVIRONMENT_FILE_NAMES.metricStreamClickhouseSink,
    ),
    metricStreamLiveClickhouseSink: join(
      outputDirectory,
      DEPLOY_SERVICE_ENVIRONMENT_FILE_NAMES.metricStreamLiveClickhouseSink,
    ),
    metricStreamHistoryClickhouseSink: join(
      outputDirectory,
      DEPLOY_SERVICE_ENVIRONMENT_FILE_NAMES.metricStreamHistoryClickhouseSink,
    ),
    metricStreamR2Archive: join(
      outputDirectory,
      DEPLOY_SERVICE_ENVIRONMENT_FILE_NAMES.metricStreamR2Archive,
    ),
    metricStreamLiveR2Archive: join(
      outputDirectory,
      DEPLOY_SERVICE_ENVIRONMENT_FILE_NAMES.metricStreamLiveR2Archive,
    ),
    metricStreamHistoryR2Archive: join(
      outputDirectory,
      DEPLOY_SERVICE_ENVIRONMENT_FILE_NAMES.metricStreamHistoryR2Archive,
    ),
  };
}

export function renderDeployServiceEnvironmentFiles(
  sourcePath: string,
  outputDirectory: string,
): DeployServiceEnvironmentPaths {
  const source = readFileSync(sourcePath, "utf8");
  const environment = parseEnv(source);
  const assignments = readRawAssignments(source);
  const theCragSetting = environment.THECRAG_CATALOGUE;
  parseTheCragCatalogueConfig(theCragSetting);
  const ghostMapLabelsEnabled = readGhostRouteLabelsWorkerConfig(environment) !== undefined;
  const searchEnabled = environment.ACTIVITY_SEARCH_ENABLED;
  if (searchEnabled !== undefined && searchEnabled !== "true" && searchEnabled !== "false") {
    throw new Error("ACTIVITY_SEARCH_ENABLED must be true or false.");
  }
  const searchErasureConfigured = Boolean(
    environment.ACTIVITY_SEARCH_ERASE_URL || environment.ACTIVITY_SEARCH_RETENTION_TOKEN,
  );

  for (const serviceName of DEPLOY_SERVICE_NAMES) {
    const { requiredKeys, activitySearchKeys = [] } =
      DEPLOY_SERVICE_ENVIRONMENT_POLICIES[serviceName];
    const requireSearchKeys =
      searchEnabled === "true" || (serviceName === "worker" && searchErasureConfigured);
    const missingKeys = [...requiredKeys, ...(requireSearchKeys ? activitySearchKeys : [])].filter(
      (key) => !environment[key]?.trim(),
    );
    if (missingKeys.length > 0) {
      throw new Error(
        `${serviceName} deploy environment is missing required keys: ${missingKeys.join(", ")}`,
      );
    }
  }

  if (!/^[A-Za-z0-9_-]{22}$/.test(environment.KAFKA_CLUSTER_ID ?? "")) {
    throw new Error("KAFKA_CLUSTER_ID must be a 22-character Kafka UUID");
  }
  if (environment.KAFKA_TIERED_STORAGE_REGION !== "auto") {
    throw new Error("KAFKA_TIERED_STORAGE_REGION must be auto for the qualified R2 endpoint");
  }

  mkdirSync(outputDirectory, { mode: 0o700, recursive: true });
  chmodSync(outputDirectory, 0o700);
  const paths = resolvePaths(outputDirectory);

  for (const serviceName of DEPLOY_SERVICE_NAMES) {
    const {
      allowedKeys,
      activitySearchKeys = [],
      metricStreamRoute: route,
    } = DEPLOY_SERVICE_ENVIRONMENT_POLICIES[serviceName];
    const keys = [...allowedKeys, ...activitySearchKeys];
    if (serviceName === "worker" && ghostMapLabelsEnabled) keys.push("GEOAPIFY_API_KEY");
    const lines = keys.flatMap((key) => {
      if (key === "THECRAG_CATALOGUE" && (!theCragSetting || theCragSetting === "disabled"))
        return [];
      if (key === "KAFKA_CLUSTER_ID") {
        const targetKey = serviceName === "kafka" ? "CLUSTER_ID" : key;
        return [`${targetKey}=${environment.KAFKA_CLUSTER_ID}`];
      }
      const assignment = assignments.get(key);
      const targetKey = serviceName === "kafka" ? KAFKA_BROKER_ENV_RENAMES.get(key) : key;
      if (!targetKey) throw new Error(`Missing Kafka environment mapping: ${key}`);
      return assignment === undefined ? [] : [`${targetKey}${assignment.slice(key.length)}`];
    });
    if (serviceName === "kafka") {
      lines.push(`KAFKA_RSM_CONFIG_KEY_PREFIX=${environment.KAFKA_CLUSTER_ID}/`);
    }
    if (route) {
      const assignment = assignments.get(route.topicKey);
      if (!assignment) throw new Error(`Missing validated assignment: ${route.topicKey}`);
      lines.push(`METRIC_STREAM_TOPIC${assignment.slice(route.topicKey.length)}`);
      if (route.group) lines.push(`METRIC_STREAM_CONSUMER_GROUP=${route.group}`);
    }
    writeFileSync(paths[serviceName], lines.length === 0 ? "" : `${lines.join("\n")}\n`, {
      mode: 0o600,
    });
    chmodSync(paths[serviceName], 0o600);
  }

  return paths;
}
