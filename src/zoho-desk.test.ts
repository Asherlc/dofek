import { HttpResponse, http } from "msw";
import { setupServer } from "msw/node";
import { afterAll, afterEach, beforeAll, expect, it } from "vitest";
import { isRecordedUpstreamHttpServerError } from "./lib/upstream-http-metrics.ts";
import { ZohoDeskClient, ZohoDeskError } from "./zoho-desk.ts";

const server = setupServer();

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
  const client = new ZohoDeskClient({
    clientId: "test-id",
    clientSecret: "test-secret",
    refreshToken: "test-refresh",
    orgId: "test-org",
    departmentId: "test-department",
    dataCenter: "us",
  });
  const error = await client
    .listTicketIdsByDofekUserId("a0b1c2d3-e4f5-4678-9234-567890abcdef")
    .catch((failure: unknown) => failure);

  expect(error).toBeInstanceOf(ZohoDeskError);
  expect(error).toMatchObject({ status });
  expect(isRecordedUpstreamHttpServerError(error)).toBe(metricOnly);
});
