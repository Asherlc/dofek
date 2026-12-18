import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

describe("integration MSW startup", () => {
  it("intercepts a retained Garmin client across successive files without leaking handlers", () => {
    const dir = mkdtempSync(path.join(process.cwd(), ".msw-lifecycle-"));
    try {
      const write = (name: string, content: string) => writeFileSync(path.join(dir, name), content);
      write(
        "sentinel.ts",
        `
import { createServer } from "node:http";
import { once } from "node:events";
if (!globalThis.sentinelInstalled) {
  globalThis.sentinelInstalled = true;
  globalThis.nativeCalls = 0;
  globalThis.sentinelFetch = globalThis.fetch;
  globalThis.listener = createServer((_request, response) => { globalThis.nativeCalls++; response.writeHead(401); response.end("synthetic unauthorized"); });
  globalThis.listener.listen(0, "127.0.0.1");
  await once(globalThis.listener, "listening");
  globalThis.base = "http://127.0.0.1:" + globalThis.listener.address().port;
}
if (globalThis.fetch !== globalThis.sentinelFetch) throw new Error("Previous file did not restore native fetch");
process.env.GARMIN_CLIENT_ID = "fixture-client";
process.env.GARMIN_CLIENT_SECRET = "fixture-secret";
`,
      );
      write(
        "first.test.ts",
        `
import { it } from "vitest";
import { channel } from "node:diagnostics_channel";
const request = { host: "localhost", path: "/_ping", method: "GET" };
channel("http.client.request.created").publish({ request });
channel("http.client.request.error").publish({ request, error: Object.assign(new Error("private"), { code: "EPIPE" }) });
import { GarminProvider } from ${JSON.stringify(path.join(process.cwd(), "src/providers/garmin/provider.ts"))};
globalThis.retainedProvider = new GarminProvider();
it("constructs the retained client", () => {});
`,
      );
      write(
        "second.test.ts",
        `
import { execFileSync } from "node:child_process";
import { beforeAll, expect, it } from "vitest";
import { http, HttpResponse } from "msw";
import { createIntegrationMswFixture } from ${JSON.stringify(path.join(process.cwd(), "src/test/early-msw-lifecycle.ts"))};
const server = createIntegrationMswFixture(http.get(globalThis.base + "/baseline", () => HttpResponse.text("baseline")));
beforeAll(() => server.activate({ onUnhandledFrame: "error" }));
it("uses current handlers and persists rotated authorization before revocation", async () => {
  if (process.platform === "linux") execFileSync(process.execPath, ["-e", "require('node:crypto').pbkdf2Sync('fixture', 'salt', 500000, 32, 'sha256')"]);
  let persisted;
  let refreshCalls = 0;
  let revokeCalls = 0;
  let persistenceCalls = 0;
  server.use(
    http.post("https://diauth.garmin.com/di-oauth2-service/oauth/token", () => { refreshCalls++; return HttpResponse.json({ access_token: "rotated", refresh_token: "rotated-refresh", expires_in: 86400 }); }),
    http.delete("https://apis.garmin.com/partner-gateway/rest/user/registration", () => {
      revokeCalls++;
      expect(persisted).toMatchObject({ accessToken: "rotated", refreshToken: "rotated-refresh", authorizationId: "fixture-auth" });
      return HttpResponse.text("outage", { status: 503 });
    }),
  );
  await expect(globalThis.retainedProvider.authSetup().revokeExistingTokens({ accessToken: "old", refreshToken: "old-refresh", expiresAt: new Date("2020-01-01"), providerAccountId: "account", authorizationId: "fixture-auth", scopes: "HEALTH_EXPORT ACTIVITY_EXPORT" }, async tokens => { persistenceCalls++; persisted = tokens; })).rejects.toThrow("service unavailable (503)");
  expect(refreshCalls).toBe(1);
  expect(revokeCalls).toBe(1);
  expect(persistenceCalls).toBe(1);
  expect(globalThis.nativeCalls).toBe(0);
  await expect(fetch("https://unexpected.example.test/")).rejects.toThrow();
});
it("restores the constructor baseline after clearing runtime handlers", async () => {
  let overrideCalls = 0;
  server.use(http.get(globalThis.base + "/baseline", () => { overrideCalls++; return HttpResponse.text("override"); }));
  expect(await (await fetch(globalThis.base + "/baseline")).text()).toBe("override");
  server.resetHandlers();
  expect(await (await fetch(globalThis.base + "/baseline")).text()).toBe("baseline");
  expect(overrideCalls).toBe(1);
});
`,
      );
      write(
        "third.test.ts",
        `
import { expect, it } from "vitest";
import { createIntegrationMswFixture } from ${JSON.stringify(path.join(process.cwd(), "src/test/early-msw-lifecycle.ts"))};
const server = createIntegrationMswFixture();
it("does not retain the previous file handlers or policy", async () => {
  expect((await fetch(globalThis.base + "/baseline")).status).toBe(401);
  expect(globalThis.nativeCalls).toBe(1);
  server.activate({ onUnhandledFrame: "error" });
  await expect(fetch("https://diauth.garmin.com/di-oauth2-service/oauth/token", { method: "POST" })).rejects.toThrow();
});
`,
      );
      write(
        "z-final.test.ts",
        `
import { afterAll, expect, it } from "vitest";
afterAll(async () => { await new Promise((resolve, reject) => globalThis.listener.close(error => error ? reject(error) : resolve())); });
it("defaults to bypass in a file without an API fixture", async () => {
  expect((await fetch(globalThis.base + "/baseline")).status).toBe(401);
  expect(globalThis.nativeCalls).toBe(2);
});
`,
      );
      write(
        "vitest.config.ts",
        `
import { defineConfig } from "vitest/config";
import { BaseSequencer } from "vitest/node";
import root from ${JSON.stringify(path.join(process.cwd(), "vitest.config.ts"))};
class Sequencer extends BaseSequencer { async sort(files) { return files.sort((a, b) => a.moduleId.localeCompare(b.moduleId)); } }
const integration = root.test.projects.find(project => project.test?.name === "integration").test;
export default defineConfig({ test: { ...integration, include: [${JSON.stringify(`${dir}/*.test.ts`)}], setupFiles: [${JSON.stringify(`${dir}/sentinel.ts`)}, ...(integration.setupFiles ?? [])], sequence: { sequencer: Sequencer }, retry: 0 } });
`,
      );
      const output = execFileSync(
        "pnpm",
        ["exec", "vitest", "run", "--config", path.join(dir, "vitest.config.ts"), "--retry=0"],
        { cwd: process.cwd(), encoding: "utf8", stdio: "pipe" },
      );
      expect(output).toContain("5 passed");
      expect(output).toContain('"event":"http.request.error"');
      expect(output).toContain('"operation":"docker.ping"');
      expect(output).toContain('"event":"http.request.summary"');
      if (process.platform === "linux") {
        const workerCpu = output
          .split("\n")
          .filter((line) => line.includes('"event":"worker.cpu"'))
          .map((line) => JSON.parse(line));
        expect(workerCpu).toHaveLength(4);
        for (const event of workerCpu) {
          expect(Object.keys(event).sort()).toEqual(
            ["childTicks", "elapsedMs", "event", "ticksPerSecond", "workerTicks"].sort(),
          );
          expect(event.ticksPerSecond).toEqual(expect.any(Number));
          expect(event.ticksPerSecond).toBeGreaterThan(0);
          for (const field of ["workerTicks", "childTicks", "elapsedMs"]) {
            expect(event[field]).toEqual(expect.any(Number));
            expect(event[field]).toBeGreaterThanOrEqual(0);
          }
        }
        expect(workerCpu[1].childTicks).toBeGreaterThan(0);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 30_000);
});
