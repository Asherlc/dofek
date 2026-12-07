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
      const response = result.response;
      if (typeof response === "object" && response !== null) {
        const status: unknown = Reflect.get(response, "statusCode");
        // Capture the wire status before the S3 SDK can turn an XML error in a 2xx into a 503.
        if (typeof status === "number") wireStatuses.set(response, status);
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
        if (error instanceof Error) {
          // Smithy attaches the response as an own data property on deserialization errors.
          const response = Reflect.getOwnPropertyDescriptor(error, "$response")?.value;
          recordUpstreamHttpFailure(
            error,
            "cloudflare-r2",
            context.commandName ?? "request",
            wireStatuses.get(response),
          );
        }
        throw error;
      }
    },
    { step: "initialize", name: "recordR2ServerErrors" },
  );
  return client;
}
