import { S3Client } from "@aws-sdk/client-s3";
import { recordUpstreamHttpFailure } from "./lib/upstream-http-metrics.ts";

export interface R2ClientConfig {
  accessKeyId: string;
  endpoint: string;
  secretAccessKey: string;
}

export function requiredR2EnvironmentVariable(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`${name} environment variable is required`);
  return value;
}

export function readR2ClientConfig(): R2ClientConfig {
  return {
    accessKeyId: requiredR2EnvironmentVariable("R2_ACCESS_KEY_ID"),
    endpoint: requiredR2EnvironmentVariable("R2_ENDPOINT"),
    secretAccessKey: requiredR2EnvironmentVariable("R2_SECRET_ACCESS_KEY"),
  };
}

export function createR2Client(config = readR2ClientConfig()): S3Client {
  const client = new S3Client({
    credentials: {
      accessKeyId: config.accessKeyId,
      secretAccessKey: config.secretAccessKey,
    },
    endpoint: config.endpoint,
    forcePathStyle: config.endpoint.startsWith("http://"),
    region: "auto",
  });
  const wireStatuses = new WeakMap<object, number>();
  client.middlewareStack.add(
    (next) => async (args) => {
      const result = await next(args);
      const response: unknown = result.response;
      if (
        typeof response === "object" &&
        response !== null &&
        "statusCode" in response &&
        typeof response.statusCode === "number"
      ) {
        // Capture the wire status before the S3 SDK can turn an XML error in a 2xx into a 503.
        wireStatuses.set(response, response.statusCode);
      }
      return result;
    },
    { step: "deserialize", priority: "low", name: "observeR2WireStatus" },
  );
  client.middlewareStack.add(
    (next, context) => async (args) => {
      try {
        return await next(args);
      } catch (error) {
        if (
          error instanceof Error &&
          "$response" in error &&
          typeof error.$response === "object" &&
          error.$response !== null
        ) {
          recordUpstreamHttpFailure(
            error,
            "cloudflare-r2",
            context.commandName ?? "request",
            wireStatuses.get(error.$response),
          );
        }
        throw error;
      }
    },
    { step: "initialize", name: "recordR2ServerErrors" },
  );
  return client;
}
