import { getPublicUrlBase } from "../lib/public-url.ts";

export function getMcpResourceUrl(): URL {
  return new URL("/api/mcp", `${getPublicUrlBase()}/`);
}

export function getActivityResourceUrl(): URL {
  return new URL("/api/v1", `${getPublicUrlBase()}/`);
}

export function getMcpIssuerUrl(): URL {
  return new URL(`${getPublicUrlBase()}/`);
}
