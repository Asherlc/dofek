import { PROVIDER_HTTP_REQUEST_TIMEOUT_MS } from "@dofek/provider-http/rate-limit";
import { HttpResponse, http } from "msw";
import { setupServer } from "msw/node";
import { afterAll, afterEach, beforeAll, expect, it, vi } from "vitest";
import { isRecordedUpstreamHttpServerError } from "./lib/upstream-http-metrics.ts";
import { ZohoDeskClient, type ZohoDeskConfig, ZohoDeskError } from "./zoho-desk.ts";

const server = setupServer();
const config: ZohoDeskConfig = {
  clientId: "test-id",
  clientSecret: "test-secret",
  refreshToken: "test-refresh",
  orgId: "test-org",
  departmentId: "test-department",
  dataCenter: "us",
};

beforeAll(() => server.listen({ onUnhandledFrame: "error" }));
afterEach(() => server.resetHandlers());
afterAll(() => server.close());

it.each([
  [502, true],
  [403, false],
])("classifies a confirmed Zoho Desk HTTP %i response", async (status, metricOnly) => {
  server.use(
    http.post("https://accounts.zoho.com/oauth/v2/token", () =>
      HttpResponse.json({ access_token: "test-token", expires_in: 3600 }),
    ),
    http.get(
      "https://desk.zoho.com/api/v1/tickets/search",
      () => new HttpResponse(null, { status }),
    ),
  );
  const client = new ZohoDeskClient(config);
  const error = await client
    .listTicketIdsByDofekUserId("a0b1c2d3-e4f5-4678-9234-567890abcdef")
    .catch((failure: unknown) => failure);

  expect(error).toBeInstanceOf(ZohoDeskError);
  expect(error).toMatchObject({ status });
  expect(isRecordedUpstreamHttpServerError(error)).toBe(metricOnly);
});

it.each([
  ["active", ["lookup", "trash", "delete"]],
  ["trashed", ["lookup", "recycle-bin", "delete"]],
  ["missing", ["lookup", "recycle-bin"]],
])("erases a Zoho ticket in %s state through the cancellable request path", async (state, path) => {
  const calls: string[] = [];
  const desk = "https://desk.zoho.com/api/v1";
  server.use(
    http.post("https://accounts.zoho.com/oauth/v2/token", () =>
      HttpResponse.json({ access_token: "test-token", expires_in: 3600 }),
    ),
    http.get(`${desk}/tickets/123`, ({ request }) => {
      expect(request.headers.get("authorization")).toBe("Zoho-oauthtoken test-token");
      calls.push("lookup");
      return new HttpResponse(null, { status: state === "active" ? 200 : 404 });
    }),
    http.get(`${desk}/recycleBin`, () => {
      calls.push("recycle-bin");
      return HttpResponse.json({ data: state === "trashed" ? [{ id: "123" }] : [] });
    }),
    http.post(`${desk}/tickets/moveToTrash`, () => {
      calls.push("trash");
      return new HttpResponse(null, { status: 204 });
    }),
    http.post(`${desk}/recycleBin/delete`, () => {
      calls.push("delete");
      return HttpResponse.json({ results: [{ id: "123", success: true }] });
    }),
  );

  const timeout = vi.spyOn(AbortSignal, "timeout");
  try {
    await new ZohoDeskClient(config).deleteTicket("123");
    expect(calls).toEqual(path);
    expect(
      timeout.mock.calls.filter(([ms]) => ms === PROVIDER_HTTP_REQUEST_TIMEOUT_MS),
    ).toHaveLength(path.length + 1);
  } finally {
    timeout.mockRestore();
  }
});
