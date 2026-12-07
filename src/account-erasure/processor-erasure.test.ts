import { once } from "node:events";
import { PROVIDER_HTTP_REQUEST_TIMEOUT_MS } from "@dofek/provider-http/rate-limit";
import { HttpResponse, http } from "msw";
import { setupServer } from "msw/node";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  isMetricsOnlyUpstreamHttpFailure,
  isRecordedUpstreamHttpServerError,
} from "../lib/upstream-http-metrics.ts";

const mocks = vi.hoisted(() => ({
  deleteTicket: vi.fn(async () => undefined),
  listTicketIdsByDofekUserId: vi.fn<() => Promise<string[]>>(() => Promise.resolve([])),
  getZohoDeskClient: vi.fn(),
}));

vi.mock("../zoho-desk.ts", () => ({
  getZohoDeskClient: mocks.getZohoDeskClient.mockReturnValue({
    deleteTicket: mocks.deleteTicket,
    listTicketIdsByDofekUserId: mocks.listTicketIdsByDofekUserId,
  }),
}));

import {
  type AccountErasureProcessorProgress,
  accountErasureProcessorConfigFromEnv,
  eraseAccountProcessors,
  verifyAccountProcessors,
} from "./processor-erasure.ts";
import type { AccountErasureRemoteSnapshot } from "./remote-snapshot.ts";

const config = {
  brevoApiKey: "brevo-key",
  posthogApiHost: "https://us.posthog.test",
  posthogPersonalApiKey: "posthog-key",
  posthogProjectId: "12345",
};
const server = setupServer();
const brevoApi = "https://api.brevo.com/v3";
const posthogPersons = `${config.posthogApiHost}/api/projects/${config.posthogProjectId}/persons/`;

beforeAll(() => server.listen({ onUnhandledFrame: "error" }));
afterEach(() => server.resetHandlers());
afterAll(() => server.close());

const snapshotWithoutZohoEffects: AccountErasureRemoteSnapshot = {
  appleCredentials: [],
  authIdentities: [],
  externalEffects: [],
  localIdentifiers: {
    exportObjects: [],
    fileUploads: [],
    sessionIds: [],
    userId: "10000000-0000-4000-8000-000000001994",
  },
  posthogDistinctId: "10000000-0000-4000-8000-000000001994",
  processorEmails: [],
  providerConnections: [],
  stripe: null,
  webhooks: [],
};

function processorProgress(): AccountErasureProcessorProgress {
  return {
    knownPosthogPersonUuids: [],
    savePosthogPersonUuids: () => Promise.resolve(),
  };
}

describe("accountErasureProcessorConfigFromEnv", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("loads the required processor deletion credentials", () => {
    expect(
      accountErasureProcessorConfigFromEnv({
        BREVO_API_KEY: "brevo-key",
        POSTHOG_PERSONAL_API_KEY: "posthog-key",
        POSTHOG_PROJECT_ID: "12345",
      }),
    ).toEqual({
      brevoApiKey: "brevo-key",
      posthogApiHost: "https://us.posthog.com",
      posthogPersonalApiKey: "posthog-key",
      posthogProjectId: "12345",
    });
  });

  it("rejects whitespace-only credentials before worker startup", () => {
    expect(() =>
      accountErasureProcessorConfigFromEnv({
        BREVO_API_KEY: " ",
        POSTHOG_PERSONAL_API_KEY: "posthog-key",
        POSTHOG_PROJECT_ID: "12345",
      }),
    ).toThrow("BREVO_API_KEY is required for account erasure");
  });

  it("trims an explicitly configured PostHog API host", () => {
    expect(
      accountErasureProcessorConfigFromEnv({
        BREVO_API_KEY: "brevo-key",
        POSTHOG_API_HOST: " https://eu.posthog.test/ ",
        POSTHOG_PERSONAL_API_KEY: "posthog-key",
        POSTHOG_PROJECT_ID: "12345",
      }),
    ).toEqual({
      brevoApiKey: "brevo-key",
      posthogApiHost: "https://eu.posthog.test/",
      posthogPersonalApiKey: "posthog-key",
      posthogProjectId: "12345",
    });
  });

  it("uses the default PostHog host for an empty configured host", () => {
    expect(
      accountErasureProcessorConfigFromEnv({
        BREVO_API_KEY: "brevo-key",
        POSTHOG_API_HOST: "  ",
        POSTHOG_PERSONAL_API_KEY: "posthog-key",
        POSTHOG_PROJECT_ID: "12345",
      }),
    ).toMatchObject({ posthogApiHost: "https://us.posthog.com" });
  });

  it("searches for legacy Zoho tickets when the snapshot has no recorded Zoho effects", async () => {
    const fetchFn: typeof globalThis.fetch = async (input, init) => {
      const requestUrl = new URL(input instanceof Request ? input.url : input.toString());
      if (requestUrl.pathname.endsWith("/persons/")) {
        return Response.json({ next: null, results: [] });
      }
      throw new Error(`Unexpected ${init?.method ?? "GET"} request: ${requestUrl}`);
    };

    await expect(
      eraseAccountProcessors(snapshotWithoutZohoEffects, config, processorProgress(), { fetchFn }),
    ).resolves.toEqual({
      brevoProcesses: [],
      posthogPersonUuids: [],
      posthogQueued: false,
      zohoTicketIds: [],
    });
    expect(mocks.getZohoDeskClient).toHaveBeenCalledOnce();
    expect(mocks.listTicketIdsByDofekUserId).toHaveBeenCalledWith(
      snapshotWithoutZohoEffects.localIdentifiers.userId,
      expect.any(AbortSignal),
    );
    expect(mocks.deleteTicket).not.toHaveBeenCalled();
  });

  it("repeats legacy Zoho discovery while verifying a snapshot with no recorded effects", async () => {
    const fetchFn: typeof globalThis.fetch = async (input, init) => {
      const requestUrl = new URL(input instanceof Request ? input.url : input.toString());
      if (requestUrl.pathname.endsWith("/persons/")) {
        return Response.json({ next: null, results: [] });
      }
      throw new Error(`Unexpected ${init?.method ?? "GET"} request: ${requestUrl}`);
    };

    await expect(
      verifyAccountProcessors(
        snapshotWithoutZohoEffects,
        {
          brevoProcesses: [],
          posthogPersonUuids: [],
          posthogQueued: false,
          zohoTicketIds: [],
        },
        config,
        processorProgress(),
        { fetchFn },
      ),
    ).resolves.toEqual({
      brevoLogsVerified: 0,
      posthogDeletionsCompleted: 0,
      zohoTickets: 0,
    });
    expect(mocks.getZohoDeskClient).toHaveBeenCalledOnce();
    expect(mocks.listTicketIdsByDofekUserId).toHaveBeenCalledWith(
      snapshotWithoutZohoEffects.localIdentifiers.userId,
      expect.any(AbortSignal),
    );
  });

  it("deletes Brevo and Zoho records and queues discovered PostHog people", async () => {
    vi.clearAllMocks();
    const personUuid = "90000000-0000-4000-8000-000000001994";
    const snapshot: AccountErasureRemoteSnapshot = {
      ...snapshotWithoutZohoEffects,
      externalEffects: [
        {
          contactEmail: "first@example.com",
          externalId: "ticket-recorded",
          resourceType: "ticket",
          system: "zoho_desk",
        },
      ],
      posthogDistinctId: "distinct-1994",
      processorEmails: ["first@example.com", "first@example.com", "second@example.com"],
    };
    mocks.listTicketIdsByDofekUserId.mockResolvedValue(["ticket-recorded", "ticket-legacy"]);
    const savedPersonUuids: string[][] = [];
    const progress: AccountErasureProcessorProgress = {
      knownPosthogPersonUuids: [],
      savePosthogPersonUuids: async (personUuids) => {
        savedPersonUuids.push([...personUuids]);
      },
    };
    const fetchFn: typeof globalThis.fetch = async (input, init) => {
      const requestUrl = new URL(input instanceof Request ? input.url : input.toString());
      if (requestUrl.hostname === "api.brevo.com" && requestUrl.pathname.includes("first%40")) {
        return Response.json({ process_id: 123 });
      }
      if (requestUrl.hostname === "api.brevo.com" && requestUrl.pathname.includes("second%40")) {
        return new Response(null, { status: 404 });
      }
      if (requestUrl.pathname.endsWith("/persons/")) {
        return Response.json({ next: null, results: [{ uuid: personUuid }] });
      }
      if (requestUrl.pathname.endsWith("/bulk_delete/")) {
        return Response.json(
          {
            deletion_errors: [],
            events_queued_for_deletion: true,
            recordings_queued_for_deletion: true,
          },
          { status: 202 },
        );
      }
      throw new Error(`Unexpected ${init?.method ?? "GET"} request: ${requestUrl}`);
    };

    await expect(eraseAccountProcessors(snapshot, config, progress, { fetchFn })).resolves.toEqual({
      brevoProcesses: [
        { email: "first@example.com", processId: 123 },
        { email: "second@example.com", processId: null },
      ],
      posthogPersonUuids: [personUuid],
      posthogQueued: true,
      zohoTicketIds: ["ticket-recorded", "ticket-legacy"],
    });
    expect(savedPersonUuids).toEqual([[personUuid]]);
    expect(mocks.deleteTicket).toHaveBeenCalledWith("ticket-recorded", expect.any(AbortSignal));
    expect(mocks.deleteTicket).toHaveBeenCalledWith("ticket-legacy", expect.any(AbortSignal));
  });

  it("verifies completed processor deletion and persists newly discovered people", async () => {
    vi.clearAllMocks();
    const personUuid = "90000000-0000-4000-8000-000000001994";
    const snapshot = snapshotWithoutZohoEffects;
    mocks.listTicketIdsByDofekUserId.mockResolvedValue(["ticket-legacy"]);
    let personLookupCount = 0;
    const fetchFn: typeof globalThis.fetch = async (input, init) => {
      const requestUrl = new URL(input instanceof Request ? input.url : input.toString());
      if (
        requestUrl.hostname === "api.brevo.com" &&
        requestUrl.pathname.includes("/processes/123")
      ) {
        return Response.json({ status: "completed" });
      }
      if (requestUrl.hostname === "api.brevo.com" && requestUrl.pathname.endsWith("/smtp/emails")) {
        return Response.json({ count: 0, transactionalEmails: [] });
      }
      if (requestUrl.pathname.endsWith("/persons/")) {
        personLookupCount += 1;
        return Response.json({ next: null, results: [] });
      }
      if (requestUrl.pathname.endsWith("/deletion_status/")) {
        return Response.json({ results: [{ person_uuid: personUuid, status: "completed" }] });
      }
      throw new Error(`Unexpected ${init?.method ?? "GET"} request: ${requestUrl}`);
    };

    await expect(
      verifyAccountProcessors(
        snapshot,
        {
          brevoProcesses: [
            { email: "first@example.com", processId: 123 },
            { email: "second@example.com", processId: null },
          ],
          posthogPersonUuids: [personUuid],
          posthogQueued: true,
          zohoTicketIds: ["ticket-legacy"],
        },
        config,
        {
          knownPosthogPersonUuids: [],
          savePosthogPersonUuids: async () => undefined,
        },
        { fetchFn },
      ),
    ).resolves.toEqual({
      brevoLogsVerified: 2,
      posthogDeletionsCompleted: 1,
      zohoTickets: 1,
    });
    expect(personLookupCount).toBe(2);
    expect(mocks.deleteTicket).toHaveBeenCalledWith("ticket-legacy", expect.any(AbortSignal));
  });

  it("stops processor verification while PostHog deletion is pending", async () => {
    const personUuid = "90000000-0000-4000-8000-000000001994";
    const fetchFn: typeof globalThis.fetch = async (input) => {
      const requestUrl = new URL(input instanceof Request ? input.url : input.toString());
      if (requestUrl.pathname.endsWith("/persons/")) {
        return Response.json({ next: null, results: [] });
      }
      if (requestUrl.pathname.endsWith("/deletion_status/")) {
        return Response.json({ results: [{ person_uuid: personUuid, status: "pending" }] });
      }
      if (requestUrl.hostname === "api.brevo.com" && requestUrl.pathname.endsWith("/smtp/emails")) {
        return Response.json({ count: 0, transactionalEmails: [] });
      }
      throw new Error(`Unexpected request: ${requestUrl}`);
    };

    await expect(
      verifyAccountProcessors(
        snapshotWithoutZohoEffects,
        {
          brevoProcesses: [],
          posthogPersonUuids: [personUuid],
          posthogQueued: true,
          zohoTicketIds: [],
        },
        config,
        processorProgress(),
        { fetchFn },
      ),
    ).rejects.toThrow("PostHog deletion is still pending");
  });

  it("filters non-Zoho external effects and deduplicates sorted PostHog identities", async () => {
    const firstPerson = "80000000-0000-4000-8000-000000001994";
    const secondPerson = "90000000-0000-4000-8000-000000001994";
    const snapshot: AccountErasureRemoteSnapshot = {
      ...snapshotWithoutZohoEffects,
      externalEffects: [
        {
          contactEmail: null,
          externalId: "not-zoho",
          resourceType: "customer",
          system: "stripe",
        },
        {
          contactEmail: "zoho@example.com",
          externalId: "zoho-ticket",
          resourceType: "ticket",
          system: "zoho_desk",
        },
      ],
    };
    mocks.listTicketIdsByDofekUserId.mockResolvedValue(["zoho-ticket"]);
    const requests: Request[] = [];
    const fetchFn: typeof globalThis.fetch = async (input, init) => {
      const request = new Request(input, init);
      requests.push(request);
      const requestUrl = new URL(request.url);
      if (requestUrl.pathname.endsWith("/persons/")) {
        return Response.json({
          next: null,
          results: [{ uuid: secondPerson }, { uuid: firstPerson }],
        });
      }
      if (requestUrl.pathname.endsWith("/bulk_delete/")) {
        expect(request.headers.get("authorization")).toBe("Bearer posthog-key");
        expect(request.headers.get("content-type")).toBe("application/json");
        return Response.json(
          {
            deletion_errors: [],
            events_queued_for_deletion: true,
            recordings_queued_for_deletion: true,
          },
          { status: 202 },
        );
      }
      throw new Error(`Unexpected ${request.method} ${request.url}`);
    };
    const savedPersonUuids: string[][] = [];

    await expect(
      eraseAccountProcessors(
        snapshot,
        config,
        {
          knownPosthogPersonUuids: [secondPerson],
          savePosthogPersonUuids: async (personUuids) => {
            savedPersonUuids.push([...personUuids]);
          },
        },
        { fetchFn },
      ),
    ).resolves.toMatchObject({
      posthogPersonUuids: [firstPerson, secondPerson],
      posthogQueued: true,
      zohoTicketIds: ["zoho-ticket"],
    });
    expect(savedPersonUuids).toEqual([[firstPerson, secondPerson]]);
    expect(mocks.deleteTicket).toHaveBeenCalledWith("zoho-ticket", expect.any(AbortSignal));
    expect(mocks.deleteTicket).not.toHaveBeenCalledWith("not-zoho");
    expect(requests).toHaveLength(2);
  });

  it.each([
    [
      "not found",
      500,
      {
        deletion_errors: [],
        events_queued_for_deletion: true,
        recordings_queued_for_deletion: true,
      },
      "PostHog bulk deletion failed",
    ],
    [
      "deletion errors",
      202,
      {
        deletion_errors: [{ error: "failed" }],
        events_queued_for_deletion: true,
        recordings_queued_for_deletion: true,
      },
      "returned 1 error",
    ],
    [
      "events not queued",
      202,
      {
        deletion_errors: [],
        events_queued_for_deletion: false,
        recordings_queued_for_deletion: true,
      },
      "did not acknowledge",
    ],
    [
      "recordings not queued",
      202,
      {
        deletion_errors: [],
        events_queued_for_deletion: true,
        recordings_queued_for_deletion: false,
      },
      "did not acknowledge",
    ],
  ])(
    "rejects an invalid PostHog bulk deletion response: %s",
    async (_name, status, body, message) => {
      const personUuid = "80000000-0000-4000-8000-000000001994";
      server.use(
        http.get(posthogPersons, () =>
          HttpResponse.json({ next: null, results: [{ uuid: personUuid }] }),
        ),
        http.post(`${posthogPersons}bulk_delete/`, () => HttpResponse.json(body, { status })),
      );

      const error = await eraseAccountProcessors(
        snapshotWithoutZohoEffects,
        config,
        processorProgress(),
      ).catch((failure: unknown) => failure);
      expect(error).toMatchObject({ message: expect.stringContaining(message) });
      expect(isRecordedUpstreamHttpServerError(error)).toBe(status === 500);
    },
  );

  it.each([
    ["Brevo", "Brevo transactional-log deletion failed with status 500"],
    ["PostHog", "PostHog person lookup failed with status 503"],
  ])("fails closed on an HTTP error from %s", async (processor, message) => {
    server.use(
      http.delete(`${brevoApi}/smtp/log/:email`, () =>
        processor === "Brevo"
          ? new HttpResponse(null, { status: 500 })
          : HttpResponse.json({ process_id: 1 }),
      ),
      http.get(posthogPersons, () =>
        processor === "PostHog"
          ? new HttpResponse(null, { status: 503 })
          : HttpResponse.json({ next: null, results: [] }),
      ),
    );
    const snapshot: AccountErasureRemoteSnapshot = {
      ...snapshotWithoutZohoEffects,
      processorEmails: ["first@example.com"],
    };

    const error = await eraseAccountProcessors(snapshot, config, processorProgress()).catch(
      (failure: unknown) => failure,
    );
    expect(error).toMatchObject({ message });
    expect(isRecordedUpstreamHttpServerError(error)).toBe(true);
  });

  it("retains both failures when a Brevo outage coincides with a local Zoho failure", async () => {
    const snapshot = { ...snapshotWithoutZohoEffects, processorEmails: ["first@example.com"] };
    server.use(
      http.get(posthogPersons, () => HttpResponse.json({ next: null, results: [] })),
      http.delete(`${brevoApi}/smtp/log/:email`, () => new HttpResponse(null, { status: 503 })),
    );
    const localFailure = new Error("Invalid Zoho processor state");
    mocks.listTicketIdsByDofekUserId.mockRejectedValueOnce(localFailure);

    const error = await eraseAccountProcessors(snapshot, config, processorProgress()).catch(
      (failure: unknown) => failure,
    );

    expect(error).toBeInstanceOf(AggregateError);
    if (!(error instanceof AggregateError)) throw new Error("Expected grouped processor failures");
    expect(error.errors).toEqual([
      expect.objectContaining({
        message: "Brevo transactional-log deletion failed with status 503",
      }),
      localFailure,
    ]);
    expect(isRecordedUpstreamHttpServerError(error.errors[0])).toBe(true);
    expect(isMetricsOnlyUpstreamHttpFailure(error)).toBe(false);
  });

  it("cancels a stalled PostHog request before returning a sibling failure", async () => {
    const started = new AbortController();
    const releaseResponse = new AbortController();
    const deadline = new AbortController();
    const timeout = vi.spyOn(AbortSignal, "timeout").mockReturnValue(deadline.signal);
    const localFailure = new Error("Invalid Zoho processor state");
    mocks.listTicketIdsByDofekUserId.mockRejectedValueOnce(localFailure);
    server.use(
      http.get(posthogPersons, async () => {
        started.abort();
        await once(releaseResponse.signal, "abort");
        return HttpResponse.json({ results: [] });
      }),
    );
    const requestStarted = once(started.signal, "abort");
    const result = eraseAccountProcessors(
      snapshotWithoutZohoEffects,
      config,
      processorProgress(),
    ).catch((error: unknown) => error);
    try {
      await requestStarted;
      expect(timeout).toHaveBeenCalledWith(PROVIDER_HTTP_REQUEST_TIMEOUT_MS);
      const reason = new DOMException("Processor deadline exceeded", "TimeoutError");
      deadline.abort(reason);
      const failure = await result;
      expect(failure).toMatchObject({
        errors: [localFailure, reason],
      });
      expect(isMetricsOnlyUpstreamHttpFailure(failure)).toBe(false);
    } finally {
      releaseResponse.abort();
      timeout.mockRestore();
      await result;
    }
  });

  it.each([
    [`${brevoApi}/processes/123`, "Brevo deletion-process lookup"],
    [`${brevoApi}/smtp/emails`, "Brevo transactional-log verification"],
    [`${posthogPersons}deletion_status/`, "PostHog deletion-status lookup"],
  ])("records an HTTP 503 during processor verification at %s", async (endpoint, description) => {
    server.use(
      http.get(`${brevoApi}/processes/123`, () => HttpResponse.json({ status: "completed" })),
      http.get(`${brevoApi}/smtp/emails`, () =>
        HttpResponse.json({ count: 0, transactionalEmails: [] }),
      ),
      http.get(posthogPersons, () => HttpResponse.json({ results: [] })),
    );
    server.use(http.get(endpoint, () => new HttpResponse(null, { status: 503 })));
    const checkpoint = {
      brevoProcesses: [{ email: "first@example.com", processId: 123 }],
      posthogPersonUuids: ["80000000-0000-4000-8000-000000001994"],
      posthogQueued: true,
      zohoTicketIds: [],
    };

    const error = await verifyAccountProcessors(
      snapshotWithoutZohoEffects,
      checkpoint,
      config,
      processorProgress(),
    ).catch((failure: unknown) => failure);

    expect(error).toMatchObject({ message: `${description} failed with status 503` });
    expect(isRecordedUpstreamHttpServerError(error)).toBe(true);
  });

  it("rejects a PostHog result that unexpectedly has another page", async () => {
    const fetchFn: typeof globalThis.fetch = async () =>
      Response.json({
        next: "https://posthog.test/next",
        results: [],
      });

    await expect(
      eraseAccountProcessors(snapshotWithoutZohoEffects, config, processorProgress(), { fetchFn }),
    ).rejects.toThrow("unexpectedly exceeded one 1000-person page");
  });

  it("rejects a non-completed Brevo process and residual transactional logs", async () => {
    let deleteAttempts = 0;
    const fetchFn: typeof globalThis.fetch = async (input) => {
      const requestUrl = new URL(input instanceof Request ? input.url : input.toString());
      if (requestUrl.pathname.endsWith("/processes/123")) {
        return Response.json({ status: "pending" });
      }
      if (requestUrl.pathname.endsWith("/smtp/emails")) {
        deleteAttempts += 1;
        return Response.json({ count: 1, transactionalEmails: [] });
      }
      if (requestUrl.pathname.endsWith("/log/first%40example.com")) {
        return new Response(null, { status: 404 });
      }
      if (requestUrl.pathname.endsWith("/persons/")) {
        return Response.json({ next: null, results: [] });
      }
      throw new Error(`Unexpected request: ${requestUrl}`);
    };

    await expect(
      verifyAccountProcessors(
        snapshotWithoutZohoEffects,
        {
          brevoProcesses: [{ email: "first@example.com", processId: 123 }],
          posthogPersonUuids: [],
          posthogQueued: false,
          zohoTicketIds: [],
        },
        config,
        processorProgress(),
        { fetchFn },
      ),
    ).rejects.toThrow("Brevo transactional-log deletion is pending");
    expect(deleteAttempts).toBe(0);
  });

  it("rejects residual Brevo logs after a completed deletion process", async () => {
    let emailLookupCount = 0;
    const fetchFn: typeof globalThis.fetch = async (input) => {
      const requestUrl = new URL(input instanceof Request ? input.url : input.toString());
      if (requestUrl.pathname.endsWith("/processes/123"))
        return Response.json({ status: "completed" });
      if (requestUrl.pathname.endsWith("/smtp/emails")) {
        emailLookupCount += 1;
        return Response.json({ count: emailLookupCount === 1 ? 1 : 0, transactionalEmails: [] });
      }
      if (requestUrl.pathname.endsWith("/log/first%40example.com")) {
        return new Response(null, { status: 404 });
      }
      if (requestUrl.pathname.endsWith("/persons/")) {
        return Response.json({ next: null, results: [] });
      }
      throw new Error(`Unexpected request: ${requestUrl}`);
    };

    await expect(
      verifyAccountProcessors(
        snapshotWithoutZohoEffects,
        {
          brevoProcesses: [{ email: "first@example.com", processId: 123 }],
          posthogPersonUuids: [],
          posthogQueued: false,
          zohoTicketIds: [],
        },
        config,
        processorProgress(),
        { fetchFn },
      ),
    ).rejects.toThrow("Brevo still returns transactional logs");
    expect(emailLookupCount).toBe(1);
  });

  it("rejects missing PostHog deletion status and a failed status lookup", async () => {
    const checkpoint = {
      brevoProcesses: [],
      posthogPersonUuids: ["80000000-0000-4000-8000-000000001994"],
      posthogQueued: true,
      zohoTicketIds: [],
    };
    const fetchFn: typeof globalThis.fetch = async (input) => {
      const requestUrl = new URL(input instanceof Request ? input.url : input.toString());
      if (requestUrl.pathname.endsWith("/persons/")) {
        return Response.json({ next: null, results: [] });
      }
      if (requestUrl.pathname.endsWith("/deletion_status/")) {
        return Response.json({ results: [] });
      }
      throw new Error(`Unexpected request: ${requestUrl}`);
    };

    await expect(
      verifyAccountProcessors(snapshotWithoutZohoEffects, checkpoint, config, processorProgress(), {
        fetchFn,
      }),
    ).rejects.toThrow("did not include the queued person");
  });

  it("requeues PostHog people that remain after verification", async () => {
    const personUuid = "80000000-0000-4000-8000-000000001994";
    let personLookupCount = 0;
    let bulkDeleteCount = 0;
    const fetchFn: typeof globalThis.fetch = async (input) => {
      const requestUrl = new URL(input instanceof Request ? input.url : input.toString());
      if (requestUrl.pathname.endsWith("/persons/")) {
        personLookupCount += 1;
        return Response.json({
          next: null,
          results: personLookupCount === 1 ? [{ uuid: personUuid }] : [{ uuid: personUuid }],
        });
      }
      if (requestUrl.pathname.endsWith("/deletion_status/")) {
        return Response.json({ results: [{ person_uuid: personUuid, status: "completed" }] });
      }
      if (requestUrl.pathname.endsWith("/bulk_delete/")) {
        bulkDeleteCount += 1;
        return Response.json(
          {
            deletion_errors: [],
            events_queued_for_deletion: true,
            recordings_queued_for_deletion: true,
          },
          { status: 202 },
        );
      }
      throw new Error(`Unexpected request: ${requestUrl}`);
    };

    await expect(
      verifyAccountProcessors(
        snapshotWithoutZohoEffects,
        {
          brevoProcesses: [],
          posthogPersonUuids: [personUuid],
          posthogQueued: true,
          zohoTicketIds: [],
        },
        config,
        processorProgress(),
        { fetchFn },
      ),
    ).rejects.toThrow("still returns 1 person record");
    expect(bulkDeleteCount).toBe(2);
  });
});
