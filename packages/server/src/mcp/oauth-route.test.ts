import { get as httpGet, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import type { Database } from "dofek/db";
import express from "express";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { MCP_OAUTH_SCOPES } from "./oauth-provider.ts";
import { createMcpOAuthRouter } from "./oauth-route.ts";
import { markOidcTimingOutcome } from "./oidc/timing.ts";

type MockOidcHandler = (req: express.Request, res: express.Response) => void | Promise<void>;

const oidcMocks = vi.hoisted(() => {
  const mocks: {
    handler: MockOidcHandler | undefined;
    create: ReturnType<typeof vi.fn>;
  } = {
    handler: undefined,
    create: vi.fn(() => ({
      provider: {
        callback: () => (req: express.Request, res: express.Response) => {
          if (mocks.handler) {
            void mocks.handler(req, res);
            return;
          }
          res.statusCode = 404;
          res.end();
        },
      },
    })),
  };
  return mocks;
});

const timingLogger = vi.hoisted(() => ({ info: vi.fn() }));

vi.mock("./oidc/config.ts", () => ({
  createOidcProvider: oidcMocks.create,
}));

vi.mock("../logger.ts", () => ({
  logger: { info: timingLogger.info, warn: vi.fn(), error: vi.fn() },
}));

vi.mock("./oidc/interactions.ts", () => ({
  createInteractionHandler: () => (_req: unknown, res: { statusCode: number; end: () => void }) => {
    res.statusCode = 200;
    res.end();
  },
}));

const protectedResourceMetadataSchema = z.object({
  authorization_servers: z.array(z.string()),
  resource: z.string(),
  scopes_supported: z.array(z.string()),
});

interface MountedApp {
  baseUrl: string;
  close: () => Promise<void>;
}

function mockDb(): Pick<Database, "execute"> {
  return { execute: vi.fn() };
}

function getPort(server: Server): number {
  const address = server.address();
  if (address !== null && typeof address === "object") {
    return (address satisfies AddressInfo).port;
  }
  throw new Error("Server address is not an object");
}

function mount(rateLimit: false | Record<string, unknown> = false): Promise<MountedApp> {
  const app = express();
  app.use(createMcpOAuthRouter(mockDb(), rateLimit, ["test-key"]).router);
  return new Promise((resolve, reject) => {
    const server = app.listen(0, () => {
      resolve({
        baseUrl: `http://localhost:${getPort(server)}`,
        close: () =>
          new Promise((res, rej) => server.close((error) => (error ? rej(error) : res()))),
      });
    });
    server.on("error", reject);
  });
}

describe("createMcpOAuthRouter", () => {
  let app: MountedApp;

  beforeEach(() => {
    oidcMocks.create.mockClear();
    oidcMocks.handler = undefined;
    timingLogger.info.mockClear();
  });

  afterEach(async () => {
    await app?.close();
  });

  function timingLogs(): Array<Record<string, unknown>> {
    return timingLogger.info.mock.calls
      .filter((call) => call[0] === "mcp.oidc.timing")
      .map((call) => call[1]);
  }

  describe("interaction cookie key", () => {
    it("derives a local key from the issuer outside production", () => {
      const previousNodeEnv = process.env.NODE_ENV;
      const previousKey = process.env.MCP_OIDC_COOKIE_KEY;
      process.env.NODE_ENV = "test";
      delete process.env.MCP_OIDC_COOKIE_KEY;
      try {
        createMcpOAuthRouter(mockDb());

        expect(oidcMocks.create).toHaveBeenCalledWith(expect.anything(), {
          cookiesKeys: ["https://app.example.test/"],
        });
      } finally {
        process.env.NODE_ENV = previousNodeEnv;
        if (previousKey === undefined) delete process.env.MCP_OIDC_COOKIE_KEY;
        else process.env.MCP_OIDC_COOKIE_KEY = previousKey;
      }
    });

    it("uses a trimmed configured key", () => {
      const previousNodeEnv = process.env.NODE_ENV;
      const previousKey = process.env.MCP_OIDC_COOKIE_KEY;
      process.env.NODE_ENV = "test";
      process.env.MCP_OIDC_COOKIE_KEY = "  durable-test-key  ";
      try {
        createMcpOAuthRouter(mockDb());

        expect(oidcMocks.create).toHaveBeenCalledWith(expect.anything(), {
          cookiesKeys: ["durable-test-key"],
        });
      } finally {
        process.env.NODE_ENV = previousNodeEnv;
        if (previousKey === undefined) delete process.env.MCP_OIDC_COOKIE_KEY;
        else process.env.MCP_OIDC_COOKIE_KEY = previousKey;
      }
    });

    it("hard-fails in production when MCP_OIDC_COOKIE_KEY is not set", () => {
      const previousNodeEnv = process.env.NODE_ENV;
      const previousKey = process.env.MCP_OIDC_COOKIE_KEY;
      process.env.NODE_ENV = "production";
      delete process.env.MCP_OIDC_COOKIE_KEY;
      try {
        expect(() => createMcpOAuthRouter(mockDb())).toThrow(
          "MCP_OIDC_COOKIE_KEY environment variable is required in production",
        );
      } finally {
        process.env.NODE_ENV = previousNodeEnv;
        if (previousKey === undefined) {
          delete process.env.MCP_OIDC_COOKIE_KEY;
        } else {
          process.env.MCP_OIDC_COOKIE_KEY = previousKey;
        }
      }
    });
  });

  describe("OAuth protected-resource metadata", () => {
    it("advertises every supported scope from the protected-resource metadata", async () => {
      app = await mount();
      const response = await fetch(`${app.baseUrl}/.well-known/oauth-protected-resource/api/mcp`);
      expect(response.headers.get("access-control-allow-origin")).toBe("*");
      const metadata = protectedResourceMetadataSchema.parse(await response.json());
      for (const scope of MCP_OAUTH_SCOPES) {
        expect(metadata.scopes_supported).toContain(scope);
      }
      expect(metadata.scopes_supported).toContain("nutrition:write");
    });

    it("publishes the Dofek resource and issuer URLs in the protected-resource metadata", async () => {
      app = await mount();
      const response = await fetch(`${app.baseUrl}/.well-known/oauth-protected-resource/api/mcp`);
      const metadata = protectedResourceMetadataSchema.parse(await response.json());

      expect(metadata.resource).toBe("https://app.example.test/api/mcp");
      expect(metadata.authorization_servers).toEqual(["https://app.example.test/"]);
    });
  });

  describe("OIDC route protections", () => {
    it("rate limits nested authorization-server paths", async () => {
      app = await mount({ max: 1, windowMs: 60_000 });

      const first = await fetch(`${app.baseUrl}/authorize/nested`, { method: "POST" });
      const second = await fetch(`${app.baseUrl}/authorize/nested`, { method: "POST" });

      expect(first.status).toBe(404);
      expect(second.status).toBe(429);
    });

    it("rate limits interaction requests", async () => {
      app = await mount({ max: 1, windowMs: 60_000 });

      const first = await fetch(`${app.baseUrl}/interaction/test-uid`);
      const second = await fetch(`${app.baseUrl}/interaction/test-uid`);

      expect(first.status).toBe(200);
      expect(second.status).toBe(429);
    });

    it("does not rate limit interaction requests when rate limiting is disabled", async () => {
      app = await mount(false);

      const responses = await Promise.all(
        Array.from({ length: 6 }, () => fetch(`${app.baseUrl}/interaction/test-uid`)),
      );

      expect(responses.map((response) => response.status)).toEqual([200, 200, 200, 200, 200, 200]);
    });

    it("prevents the consent page from being framed", async () => {
      app = await mount();

      const response = await fetch(`${app.baseUrl}/interaction/test-uid`);

      expect(response.status).toBe(200);
      expect(response.headers.get("content-security-policy")).toContain("frame-ancestors 'none'");
      expect(response.headers.get("x-frame-options")).toBe("DENY");
    });
  });

  describe("rate limiting", () => {
    it("applies rate limiting to protected-resource metadata when configured with a limit", async () => {
      app = await mount({ max: 1, windowMs: 60_000 });

      const first = await fetch(`${app.baseUrl}/.well-known/oauth-protected-resource/api/mcp`);
      const second = await fetch(`${app.baseUrl}/.well-known/oauth-protected-resource/api/mcp`);

      expect(first.status).toBe(200);
      expect(second.status).toBe(429);
    });

    it("does not rate limit protected-resource metadata when rate limiting is disabled", async () => {
      app = await mount(false);

      const responses = await Promise.all(
        Array.from({ length: 6 }, () =>
          fetch(`${app.baseUrl}/.well-known/oauth-protected-resource/api/mcp`),
        ),
      );

      expect(responses.map((response) => response.status)).toEqual([200, 200, 200, 200, 200, 200]);
    });
  });

  describe("OIDC issuer callback timing", () => {
    it.each([
      ["/authorize?code=synthetic-secret", "GET", "interaction_started", "authorize"],
      ["/authorize/resume-uid?state=synthetic-secret", "GET", "authorization_success", "resume"],
      ["/token", "POST", "grant_success", "token"],
      ["/authorize?code=synthetic-secret", "GET", null, "authorize"],
    ] as const)("logs %s timing without query data", async (path, method, outcome, route) => {
      oidcMocks.handler = (_req, res) => {
        if (outcome) markOidcTimingOutcome(outcome);
        res.statusCode = 200;
        res.end();
      };
      app = await mount();

      const response = await fetch(`${app.baseUrl}${path}`, { method });
      expect(response.status).toBe(200);

      const logs = timingLogs();
      expect(logs).toHaveLength(1);
      expect(logs[0]).toMatchObject({
        oidc_route: route,
        oidc_outcome: outcome ?? "other",
      });
      expect(Object.keys(logs[0] ?? {}).sort()).toEqual(
        route === "authorize"
          ? [
              "oidc_duration_ms",
              "oidc_navigation",
              "oidc_outcome",
              "oidc_persistence_ms",
              "oidc_route",
            ]
          : ["oidc_duration_ms", "oidc_outcome", "oidc_persistence_ms", "oidc_route"],
      );
      const serialized = JSON.stringify(timingLogger.info.mock.calls);
      expect(serialized).not.toContain("synthetic-secret");
      expect(serialized).not.toContain("resume-uid");
    });

    it("does not log timing for non-targeted issuer paths", async () => {
      oidcMocks.handler = (_req, res) => {
        markOidcTimingOutcome("grant_success");
        res.statusCode = 200;
        res.end();
      };
      app = await mount();

      const revoke = await fetch(`${app.baseUrl}/revoke`, { method: "POST" });
      expect(revoke.status).toBe(200);
      expect(timingLogs()).toHaveLength(0);
    });
  });

  describe("authorize navigation metadata", () => {
    const browserUserAgent =
      "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/140.0 Safari/537.36";
    const navigationHeaders: Record<string, string> = {
      "user-agent": browserUserAgent,
      "sec-fetch-mode": "navigate",
      "sec-fetch-dest": "document",
      "sec-fetch-user": "?1",
    };

    async function authorizeWith(headers: Record<string, string>): Promise<void> {
      oidcMocks.handler = (_req, res) => {
        res.statusCode = 200;
        res.end();
      };
      app = await mount();
      const url = new URL(`${app.baseUrl}/authorize?code=synthetic-secret`);
      const statusCode = await new Promise<number>((resolve, reject) => {
        const req = httpGet(url, { headers }, (res) => {
          res.resume();
          res.on("end", () => resolve(res.statusCode ?? 0));
        });
        req.on("error", reject);
      });
      expect(statusCode).toBe(200);
    }

    it("labels matching fetch metadata as navigation without storing raw header values", async () => {
      await authorizeWith(navigationHeaders);

      const logs = timingLogs();
      expect(logs).toHaveLength(1);
      expect(logs[0]).toMatchObject({ oidc_route: "authorize", oidc_navigation: "navigation" });
      expect(Object.keys(logs[0] ?? {}).sort()).toEqual([
        "oidc_duration_ms",
        "oidc_navigation",
        "oidc_outcome",
        "oidc_persistence_ms",
        "oidc_route",
      ]);
      const serialized = JSON.stringify(timingLogger.info.mock.calls);
      expect(serialized).not.toContain(browserUserAgent);
      expect(serialized).not.toContain("navigate");
      expect(serialized).not.toContain("?1");
      expect(serialized).not.toContain("synthetic-secret");
    });

    it.each([
      ["crawler user agent", { "user-agent": "ExampleCrawler/1.0" }],
      ["spider user agent", { "user-agent": "ExampleSpider/2.0" }],
      ["bot user agent", { "user-agent": "ExampleBot/3.0" }],
      ["program user agent", { "user-agent": "node/26.0.0" }],
      ["fetch purpose prefetch", { "sec-purpose": "prefetch" }],
      ["legacy purpose prefetch", { purpose: "prefetch" }],
    ])("labels %s as automation even with navigation metadata", async (_name, extra) => {
      await authorizeWith({ ...navigationHeaders, ...extra });

      expect(timingLogs()[0]).toMatchObject({ oidc_navigation: "automation" });
    });

    it.each([
      ["no fetch metadata", { "user-agent": browserUserAgent }],
      [
        "missing user gesture",
        {
          "user-agent": browserUserAgent,
          "sec-fetch-mode": "navigate",
          "sec-fetch-dest": "document",
        },
      ],
      ["wrong destination", { ...navigationHeaders, "sec-fetch-dest": "iframe" }],
      ["wrong mode", { ...navigationHeaders, "sec-fetch-mode": "cors" }],
    ])("labels %s as unknown", async (_name, headers) => {
      await authorizeWith(headers);

      expect(timingLogs()[0]).toMatchObject({ oidc_navigation: "unknown" });
    });
  });
});
