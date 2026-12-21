import { signInToZepp } from "@dofek/zepp-client";
import { HttpResponse, http } from "msw";
import { setupServer } from "msw/node";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { planZeppStoreDryRun } from "./zepp-store-dry-run.ts";

vi.mock("@dofek/zepp-client", () => ({ signInToZepp: vi.fn() }));

const server = setupServer();
beforeAll(() => server.listen({ onUnhandledFrame: "error" }));
afterEach(() => {
  server.resetHandlers();
  server.events.removeAllListeners("request:start");
});
beforeEach(() => signInMock.mockReset());
afterAll(() => server.close());

const signInMock = vi.mocked(signInToZepp);
const release = {
  tag: "zepp-v0.0.1797821572",
  watchFile: "1118306-Dofek-0.0.1797821572-20261221025313.zab",
  extensionFile: "1120920-Dofek_Workout-0.0.1797821572-20261221025325.zab",
};

function mockApi(options?: {
  quota?: unknown;
  watch?: { id: number; appid: number; status: number; version: string };
  extension?: { id: number; appid: number; status: number; version: string };
}) {
  server.use(
    http.get("https://api-mifit-us2.zepp.com/custom/app/review/counts", () =>
      HttpResponse.json(options?.quota ?? { left: 2, total: 5 }),
    ),
    http.get("https://api-mifit-us2.zepp.com/custom/app/14709/review", () =>
      HttpResponse.json(
        options?.watch ?? { id: 14709, appid: 1118306, status: 2, version: "0.0.1797821571" },
      ),
    ),
    http.get("https://api-mifit-us2.zepp.com/custom/app/14971/review", () =>
      HttpResponse.json(
        options?.extension ?? { id: 14971, appid: 1120920, status: 2, version: "0.0.1797821571" },
      ),
    ),
  );
}

describe("planZeppStoreDryRun", () => {
  it("authenticates freshly and plans only newer approved releases in watch-first quota order", async () => {
    signInMock.mockResolvedValue({ appToken: "private", userId: "user-1", loginToken: null });
    mockApi({ quota: { left: 1, total: 3 } });
    const requests: Request[] = [];
    const requestListener = ({ request }: { request: Request }) => requests.push(request);
    server.events.on("request:start", requestListener);

    const report = await planZeppStoreDryRun(release, {
      ZEPP_DEVELOPER_EMAIL: "dev@example.test",
      ZEPP_DEVELOPER_PASSWORD: "private-password",
    });

    expect(signInMock).toHaveBeenCalledWith("dev@example.test", "private-password");
    expect(report.listings.map(({ action }) => action)).toEqual(["would-submit", "quota-deferred"]);
    expect(report.listings.map(({ version }) => version)).toEqual([
      "0.0.1797821572",
      "0.0.1797821572",
    ]);
    expect(requests).toHaveLength(3);
    expect(requests.every((request) => request.method === "GET")).toBe(true);
    expect(
      requests.every((request) => new URL(request.url).searchParams.get("userid") === "user-1"),
    ).toBe(true);
    expect(requests.every((request) => request.headers.get("apptoken") === "private")).toBe(true);
    server.events.removeListener("request:start", requestListener);
  });

  it("defers pending review statuses and blocks unchanged or non-approved listings", async () => {
    signInMock.mockResolvedValue({ appToken: "private", userId: "user-1", loginToken: null });
    mockApi({
      watch: { id: 14709, appid: 1118306, status: 6, version: "0.0.1" },
      extension: { id: 14971, appid: 1120920, status: 4, version: "0.0.1" },
    });
    const report = await planZeppStoreDryRun(release, {
      ZEPP_DEVELOPER_EMAIL: "dev@example.test",
      ZEPP_DEVELOPER_PASSWORD: "private-password",
    });
    expect(report.listings.map(({ action }) => action)).toEqual(["pending", "blocked"]);
  });

  it.each(["0.0.1797821572", "0.0.1797821573"])(
    "marks equal or older approved versions up-to-date (%s)",
    async (currentVersion) => {
      signInMock.mockResolvedValue({ appToken: "private", userId: "user-1", loginToken: null });
      mockApi({
        watch: { id: 14709, appid: 1118306, status: 2, version: currentVersion },
      });
      const report = await planZeppStoreDryRun(release, {
        ZEPP_DEVELOPER_EMAIL: "dev@example.test",
        ZEPP_DEVELOPER_PASSWORD: "private-password",
      });
      expect(report.listings[0]?.action).toBe("up-to-date");
    },
  );

  it("fails closed when quota left exceeds total", async () => {
    signInMock.mockResolvedValue({ appToken: "private", userId: "user-1", loginToken: null });
    mockApi({ quota: { left: 3, total: 2 } });
    await expect(
      planZeppStoreDryRun(release, {
        ZEPP_DEVELOPER_EMAIL: "dev@example.test",
        ZEPP_DEVELOPER_PASSWORD: "private-password",
      }),
    ).rejects.toThrow("Zepp quota response was malformed");
  });

  it("fails closed on mismatched review app ID", async () => {
    signInMock.mockResolvedValue({ appToken: "private", userId: "user-1", loginToken: null });
    mockApi({ watch: { id: 14709, appid: 999, status: 2, version: "0.0.1" } });
    await expect(
      planZeppStoreDryRun(release, {
        ZEPP_DEVELOPER_EMAIL: "dev@example.test",
        ZEPP_DEVELOPER_PASSWORD: "private-password",
      }),
    ).rejects.toThrow("Zepp review response listing identity did not match");
  });

  it("reports only safe HTTP stage and status", async () => {
    signInMock.mockResolvedValue({ appToken: "private", userId: "user-1", loginToken: null });
    server.use(
      http.get("https://api-mifit-us2.zepp.com/custom/app/review/counts", () =>
        HttpResponse.json({ message: "sensitive" }, { status: 503 }),
      ),
    );
    await expect(
      planZeppStoreDryRun(release, {
        ZEPP_DEVELOPER_EMAIL: "dev@example.test",
        ZEPP_DEVELOPER_PASSWORD: "private-password",
      }),
    ).rejects.toThrow("Zepp quota request failed (HTTP 503)");
  });

  it("suppresses sign-in error details", async () => {
    signInMock.mockRejectedValueOnce(new Error("sensitive upstream response and token"));
    await expect(
      planZeppStoreDryRun(release, {
        ZEPP_DEVELOPER_EMAIL: "dev@example.test",
        ZEPP_DEVELOPER_PASSWORD: "private-password",
      }),
    ).rejects.toThrow(/^Zepp sign-in failed; upstream details are suppressed$/);
  });

  it("fails closed when the GitHub tag and two filenames disagree", async () => {
    await expect(
      planZeppStoreDryRun(
        { ...release, extensionFile: release.extensionFile.replace("1797821572", "9") },
        {
          ZEPP_DEVELOPER_EMAIL: "dev@example.test",
          ZEPP_DEVELOPER_PASSWORD: "private-password",
        },
      ),
    ).rejects.toThrow("release tag and both package filenames must agree");
    expect(signInMock).not.toHaveBeenCalled();
  });

  it("fails safely when required credentials are missing", async () => {
    await expect(planZeppStoreDryRun(release, {})).rejects.toThrow(
      "Missing required environment keys: ZEPP_DEVELOPER_EMAIL, ZEPP_DEVELOPER_PASSWORD",
    );
  });
});
