import type { AddressInfo } from "node:net";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { sql } from "drizzle-orm";
import type express from "express";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { z } from "zod";
import { setupTestDatabase, type TestContext } from "../../../../src/db/test-helpers.ts";
import { createApp } from "../index.ts";
import { executeWithSchema } from "../lib/typed-sql.ts";
import { makeMockSensorStore } from "../routers/test-helpers.ts";
import {
  foodRecordMutationOutputSchema,
  foodRecordSearchOutputSchema,
} from "./food-record-output.ts";
import { createMcpToken } from "./token-repository.ts";

const insertedUserRowSchema = z.object({ id: z.string() });

function serverPort(server: ReturnType<express.Express["listen"]>): number {
  const address = server.address();
  if (address === null || typeof address !== "object") {
    throw new Error("MCP test server has no address");
  }
  return (address satisfies AddressInfo).port;
}

describe("MCP SDK write and fresh discovery", () => {
  let context: TestContext;
  let server: ReturnType<express.Express["listen"]>;
  let endpoint: URL;
  let token: string;
  let readToken: string;
  let userId: string;

  beforeAll(async () => {
    context = await setupTestDatabase();
    const rows = await executeWithSchema(
      context.db,
      insertedUserRowSchema,
      sql`INSERT INTO fitness.user_profile (name, email)
          VALUES ('MCP SDK Test User', 'mcp-sdk-write@test.com')
          RETURNING id`,
    );
    const user = rows[0];
    if (!user) throw new Error("Failed to create MCP SDK test user");
    userId = user.id;
    await context.db.execute(sql`INSERT INTO fitness.user_billing (user_id, paid_grant_reason)
      VALUES (${userId}, 'sdk_fixture')
      ON CONFLICT (user_id) DO UPDATE SET paid_grant_reason = EXCLUDED.paid_grant_reason`);

    ({ token } = await createMcpToken(context.db, {
      userId,
      name: "MCP SDK write regression",
      scopes: ["nutrition:read", "nutrition:write"],
      expiresAt: null,
    }));
    ({ token: readToken } = await createMcpToken(context.db, {
      userId,
      name: "MCP SDK read-only regression",
      scopes: ["nutrition:read"],
      expiresAt: null,
    }));

    const app = createApp(context.db, makeMockSensorStore(), { mcpAuthRateLimit: false });
    server = app.listen(0);
    await new Promise<void>((resolve) => server.once("listening", resolve));
    endpoint = new URL(`http://127.0.0.1:${serverPort(server)}/api/mcp`);
  }, 120_000);

  afterAll(async () => {
    await new Promise<void>((resolve, reject) => {
      if (!server) {
        resolve();
        return;
      }
      server.close((error) => (error ? reject(error) : resolve()));
    });
    await context?.cleanup();
  });

  it("offers nutrition write consent to a read-only client before any mutation", async () => {
    const client = new Client({ name: "dofek-sdk-consent-test", version: "1.0.0" });
    try {
      await client.connect(
        new StreamableHTTPClientTransport(endpoint, {
          requestInit: { headers: { Authorization: `Bearer ${readToken}` } },
        }),
      );
      const listed = await client.listTools();
      expect(listed.tools.find((tool) => tool.name === "create_food_entry")?._meta).toMatchObject({
        securitySchemes: [{ type: "oauth2", scopes: ["nutrition:read", "nutrition:write"] }],
      });
      const rejected = await client.callTool({
        name: "create_food_entry",
        arguments: {
          request_id: "22222222-2222-4222-8222-222222222222",
          date: "2000-09-15",
          food_name: "Unauthorized isolated oats",
          nutrients: { calories: 300, protein: 12.5, carbohydrate: 40, fat: 0 },
        },
      });
      expect(rejected.isError).toBe(true);
      const challenges = z
        .object({ "mcp/www_authenticate": z.array(z.string()) })
        .parse(rejected._meta)["mcp/www_authenticate"];
      expect(challenges[0]).toContain('error="insufficient_scope"');
      expect(challenges[0]).toContain('scope="nutrition:read nutrition:write"');
      const searched = foodRecordSearchOutputSchema.parse(
        (
          await client.callTool({
            name: "search_food_entries",
            arguments: {
              start_date: "2000-09-15",
              end_date: "2000-09-15",
              query: "Unauthorized isolated oats",
            },
          })
        ).structuredContent,
      );
      expect(searched.result.items).toEqual([]);
    } finally {
      await client.close();
    }
  });

  it("rejects missing and invalid required nutrients through SDK HTTP without writing", async () => {
    const client = new Client({ name: "dofek-sdk-nutrition-test", version: "1.0.0" });
    const nutrients = { calories: 300, protein: 12.5, carbohydrate: 40, fat: 0 };
    try {
      await client.connect(
        new StreamableHTTPClientTransport(endpoint, {
          requestInit: { headers: { Authorization: `Bearer ${token}` } },
        }),
      );
      for (const id of Object.keys(nutrients)) {
        const missing = Object.fromEntries(Object.entries(nutrients).filter(([key]) => key !== id));
        for (const invalid of [
          missing,
          { ...nutrients, [id]: "" },
          { ...nutrients, [id]: null },
          { ...nutrients, [id]: -1 },
          { ...nutrients, [id]: "0" },
        ]) {
          const rejected = await client.callTool({
            name: "create_food_entry",
            arguments: {
              request_id: crypto.randomUUID(),
              date: "2000-09-15",
              food_name: "Incomplete isolated oats",
              nutrients: invalid,
            },
          });
          expect(rejected.isError).toBe(true);
        }
      }
      const searched = foodRecordSearchOutputSchema.parse(
        (
          await client.callTool({
            name: "search_food_entries",
            arguments: {
              start_date: "2000-09-15",
              end_date: "2000-09-15",
              query: "Incomplete isolated oats",
            },
          })
        ).structuredContent,
      );
      expect(searched.result.items).toEqual([]);
    } finally {
      await client.close();
    }
  });

  it("writes through SDK HTTP, validates the result, then rediscovers and reads it", async () => {
    const firstClient = new Client({ name: "dofek-sdk-write-test", version: "1.0.0" });
    let firstClientClosed = false;
    const firstTransport = new StreamableHTTPClientTransport(endpoint, {
      requestInit: { headers: { Authorization: `Bearer ${token}` } },
    });

    try {
      await firstClient.connect(firstTransport);
      const listed = await firstClient.listTools();
      expect(listed.nextCursor).toBeUndefined();
      expect(listed.tools).toHaveLength(38);
      const initialToolNames = listed.tools.map((tool) => tool.name).toSorted();
      expect(initialToolNames).toContain("get_running_race_forecast");
      expect(initialToolNames).not.toContain("search_activities");
      const createTool = listed.tools.find((tool) => tool.name === "create_food_entry");
      expect(createTool).toBeDefined();
      expect(createTool?.annotations).toMatchObject({
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      });
      expect(createTool?.inputSchema).toMatchObject({
        type: "object",
        required: expect.arrayContaining(["request_id", "date", "food_name", "nutrients"]),
        properties: {
          nutrients: {
            type: "object",
            required: expect.arrayContaining(["calories", "protein", "carbohydrate", "fat"]),
          },
        },
      });
      expect(createTool?.outputSchema).toMatchObject({
        type: "object",
        properties: { result: expect.objectContaining({ type: "object" }) },
      });

      const requestId = "11111111-1111-4111-8111-111111111111";
      const created = await firstClient.callTool({
        name: "create_food_entry",
        arguments: {
          request_id: requestId,
          date: "2000-09-15",
          meal: "breakfast",
          food_name: "SDK isolated oats",
          nutrients: { calories: 300, protein: 12.5, carbohydrate: 40, fat: 0 },
        },
      });
      expect(created.isError).not.toBe(true);
      const createdText = z
        .object({ type: z.literal("text"), text: z.string() })
        .parse(created.content[0]);
      const createdJson = JSON.parse(createdText.text);
      const createdStructured = z
        .object({ result: z.unknown() })
        .parse(created.structuredContent).result;
      expect(createdJson).toEqual(createdStructured);
      const mutation = foodRecordMutationOutputSchema.parse(created.structuredContent);
      expect(mutation.result.record.food_name).toBe("SDK isolated oats");
      expect(mutation.result.record.nutrients).toMatchObject({
        calories: 300,
        protein: 12.5,
        carbohydrate: 40,
        fat: 0,
      });
      expect(mutation.result.operation.replayed).toBe(false);

      await firstClient.close();
      firstClientClosed = true;

      const freshClient = new Client({ name: "dofek-sdk-rediscovery-test", version: "1.0.0" });
      const freshTransport = new StreamableHTTPClientTransport(endpoint, {
        requestInit: { headers: { Authorization: `Bearer ${token}` } },
      });
      try {
        await freshClient.connect(freshTransport);
        const freshTools = await freshClient.listTools();
        expect(freshTools.nextCursor).toBeUndefined();
        expect(freshTools.tools).toHaveLength(38);
        expect(freshTools.tools.map((tool) => tool.name).toSorted()).toEqual(initialToolNames);
        expect(
          freshTools.tools.find((tool) => tool.name === "search_food_entries")?.annotations,
        ).toMatchObject({
          readOnlyHint: true,
          openWorldHint: false,
        });
        expect(
          freshTools.tools.find((tool) => tool.name === "search_food_entries")?.outputSchema,
        ).toMatchObject({
          type: "object",
          properties: { result: expect.objectContaining({ type: "object" }) },
        });

        const search = await freshClient.callTool({
          name: "search_food_entries",
          arguments: {
            start_date: "2000-09-15",
            end_date: "2000-09-15",
            query: "SDK isolated oats",
          },
        });
        expect(search.isError).not.toBe(true);
        const searchText = z
          .object({ type: z.literal("text"), text: z.string() })
          .parse(search.content[0]);
        const searchJson = JSON.parse(searchText.text);
        const searchStructured = z
          .object({ result: z.unknown() })
          .parse(search.structuredContent).result;
        expect(searchJson).toEqual(searchStructured);
        const result = foodRecordSearchOutputSchema.parse(search.structuredContent);
        expect(result.result.items).toHaveLength(1);
        expect(result.result.items[0]?.food_name).toBe("SDK isolated oats");

        await context.db.execute(sql`UPDATE fitness.user_billing SET paid_grant_reason = NULL
          WHERE user_id = ${userId}`);
        const limited = await freshClient.callTool({
          name: "search_food_entries",
          arguments: { start_date: "2000-09-15", end_date: "2000-09-15" },
        });
        expect(foodRecordSearchOutputSchema.parse(limited.structuredContent).result.items).toEqual(
          [],
        );
        const detail = await freshClient.callTool({
          name: "get_food_entry",
          arguments: { record_id: mutation.result.record.record_id },
        });
        expect(detail.structuredContent).toEqual({ result: null });
      } finally {
        await freshClient.close();
      }
    } finally {
      if (!firstClientClosed) await firstClient.close();
    }
  });
});
