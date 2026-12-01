import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gunzipSync, gzipSync } from "node:zlib";
import { HttpResponse, http } from "msw";
import { setupServer } from "msw/node";
import { afterAll, afterEach, beforeAll, expect, it, vi } from "vitest";
import { runArchiveCommand } from "./offline-wearable-archive.ts";

const server = setupServer();
const firstAccount = "00000000-0000-4000-8000-000000000001";
const secondAccount = "00000000-0000-4000-8000-000000000002";
const outsideAccount = "00000000-0000-4000-8000-000000000003";
const key = "metric-stream/v1/date=2026-11-26/hour=20/metric-stream-live-v1-0-4-6.jsonl.gz";
const etag = '"same-object"';

beforeAll(() => server.listen({ onUnhandledRequest: "error" }));
afterEach(() => {
  server.resetHandlers();
  vi.unstubAllEnvs();
});
afterAll(() => server.close());

it("conditionally fetches the frozen version and retains identical identities in separate accounts", async () => {
  const directory = await mkdtemp(join(tmpdir(), "wearable-archive-test-"));
  try {
    const snapshot = join(directory, "snapshot.ndjson");
    const roster = join(directory, "accounts.json");
    const output = join(directory, "chunks");
    const base = {
      version: 2,
      id: firstAccount,
      providerId: "watch",
      sourceType: "wearable",
      channel: "heart_rate",
      recordedAt: "2026-11-26T20:00:00Z",
      operationRevision: "10",
    };
    const compressed = gzipSync(
      [firstAccount, secondAccount, outsideAccount]
        .map((userId, index) =>
          JSON.stringify({
            ...base,
            userId,
            scalar: 65 + index,
            metadata:
              index === 1
                ? {
                    workout_uuids: [firstAccount],
                    interval_end: "2026-11-26T20:02:00Z",
                  }
                : undefined,
          }),
        )
        .join("\n"),
    );
    const body = new Uint8Array(compressed);
    let downloads = 0;
    server.use(
      http.get(`http://wearable-archive.test/bucket/${key}`, ({ request }) => {
        downloads += 1;
        expect(request.headers.get("if-match")).toBe(etag);
        return new HttpResponse(body, { headers: { etag, "content-length": String(body.length) } });
      }),
    );
    vi.stubEnv("R2_ENDPOINT", "http://wearable-archive.test");
    vi.stubEnv("R2_ACCESS_KEY_ID", "fixture-key");
    vi.stubEnv("R2_SECRET_ACCESS_KEY", "fixture-secret");
    vi.stubEnv("METRIC_STREAM_R2_BUCKET", "bucket");
    await writeFile(
      snapshot,
      JSON.stringify({ key, etag, size: body.length, lastModified: base.recordedAt }),
    );
    await writeFile(roster, JSON.stringify([firstAccount, secondAccount]));
    const command = ["scan", snapshot, roster, output, "2"];

    await runArchiveCommand(command);
    await runArchiveCommand(command);

    expect(downloads).toBe(1);
    const records = gunzipSync(await readFile(join(output, "group-00000.jsonl.gz")))
      .toString()
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    expect(records.map((record) => [record.event.userId, record.event.scalar])).toEqual([
      [firstAccount, 65],
      [secondAccount, 66],
    ]);
    expect(records[1]).toMatchObject({
      workoutConditioned: true,
      availableAt: "2026-11-26T20:02:00Z",
    });
    expect(records[1].event.metadata).toBeUndefined();
    await writeFile(roster, JSON.stringify([secondAccount]));
    await expect(runArchiveCommand(command)).rejects.toThrow(
      "different archive snapshot or account list",
    );
    await writeFile(roster, JSON.stringify([firstAccount, secondAccount]));
    await writeFile(join(output, "group-00000.jsonl.gz"), gzipSync(""));
    await expect(runArchiveCommand(command)).rejects.toThrow("does not match its checkpoint");
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
