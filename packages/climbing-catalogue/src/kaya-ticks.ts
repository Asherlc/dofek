import { z } from "zod";
import type { ClimbTick } from "./ticks.ts";

export const kayaGraphqlEndpoint = "https://kaya-beta.kayaclimb.com/graphql";

const tickSchema = z.object({
  climbId: z.string().regex(/^[1-9]\d*$/),
  name: z.string().trim().min(1),
  date: z.iso.date(),
  discipline: z.enum(["lead", "top-rope", "boulder"]),
  outcome: z.enum(["Attempt", "Redpoint", "Flash", "Onsight", "Repeat"]),
  grade: z.string().optional(),
  notes: z.string().optional(),
});
const kayaWriteResponse = z.object({
  data: z.record(z.string(), z.unknown()).nullable().optional(),
  errors: z.array(z.unknown()).optional(),
});
const responseId = z.union([
  z.string().regex(/^[1-9]\d*$/),
  z.number().int().positive().transform(String),
]);

function kayaTickDate(date: string, offset: string): string {
  return new Date(`${date}T12:00:00${offset}`).toISOString();
}

export async function postKayaTick(
  input: ClimbTick,
  request: typeof fetch,
  utcOffset: string,
): Promise<string> {
  async function requestOperation(
    operation: string,
    query: string,
    variables: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    const response = await request(kayaGraphqlEndpoint, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ query, variables }),
      redirect: "error",
      cache: "no-store",
    });
    if (!response.ok) throw new Error(`Kaya ${operation} failed (HTTP ${response.status}).`);
    let raw: unknown;
    try {
      raw = await response.json();
    } catch {
      throw new Error(`Kaya ${operation} returned malformed JSON.`);
    }
    const parsed = kayaWriteResponse.safeParse(raw);
    if (!parsed.success || parsed.data.errors?.length || !parsed.data.data)
      throw new Error(`Kaya ${operation} returned an invalid or rejected response.`);
    return parsed.data.data;
  }

  const tick = tickSchema.parse(input);
  if (tick.outcome === "Attempt" && tick.notes?.trim())
    throw new Error("Kaya does not support notes on attempts.");
  const date = kayaTickDate(tick.date, utcOffset);
  if (tick.outcome !== "Attempt") {
    const ascentType = { Flash: "1", Onsight: "2", Redpoint: "3", Repeat: "4" }[tick.outcome];
    const data = await requestOperation(
      "createAscent",
      `mutation CreateAscent(
          $climb_id: ID!, $stiffness: Int!, $date: Date, $date_tz: String,
          $ascent_type_id: ID!, $comment: String, $attempts: Int, $lead: Boolean, $auto_post: Boolean
        ) {
          createAscent(
            climb_id: $climb_id, stiffness: $stiffness, date: $date, date_tz: $date_tz,
            ascent_type_id: $ascent_type_id, comment: $comment, attempts: $attempts,
            lead: $lead, auto_post: $auto_post
          ) { id climb { id } }
        }`,
      {
        climb_id: tick.climbId,
        stiffness: 0,
        date,
        date_tz: utcOffset,
        ascent_type_id: ascentType,
        comment: tick.notes ?? "",
        attempts: tick.outcome === "Flash" || tick.outcome === "Onsight" ? 1 : null,
        lead: tick.discipline === "lead" ? true : tick.discipline === "top-rope" ? false : null,
        auto_post: false,
      },
    );
    const receipt = z
      .object({ id: responseId, climb: z.object({ id: responseId }) })
      .safeParse(data.createAscent);
    if (!receipt.success || receipt.data.climb.id !== tick.climbId)
      throw new Error("Kaya did not confirm the saved ascent for the requested climb.");
    return receipt.data.id;
  }

  const readSession = async () => {
    const data = await requestOperation(
      "sessionByDate",
      "query SessionByDate($date: Date!) { sessionByDate(date: $date) { id } }",
      { date },
    );
    const result = z
      .object({ sessionByDate: z.object({ id: responseId }).nullable() })
      .safeParse(data);
    if (!result.success)
      throw new Error("Kaya returned an invalid session for the requested date.");
    return result.data.sessionByDate?.id ?? null;
  };
  const readAttempts = async (sessionId: string) => {
    const data = await requestOperation(
      "attemptsForClimbSession",
      `query AttemptsForClimbSession($climb_id: ID!, $session_id: ID!) {
          attemptsForClimbSession(climb_id: $climb_id, session_id: $session_id) { id climb_id }
        }`,
      { climb_id: tick.climbId, session_id: sessionId },
    );
    const result = z
      .object({
        attemptsForClimbSession: z.array(z.object({ id: responseId, climb_id: responseId })),
      })
      .safeParse(data);
    if (
      !result.success ||
      result.data.attemptsForClimbSession.some(({ climb_id }) => climb_id !== tick.climbId)
    )
      throw new Error("Kaya returned invalid attempts for the requested climb.");
    const ids = result.data.attemptsForClimbSession.map(({ id }) => id);
    const unique = new Set(ids);
    if (unique.size !== ids.length) throw new Error("Kaya returned duplicate attempt IDs.");
    return unique;
  };
  const previousSession = await readSession();
  const previousIds = previousSession ? await readAttempts(previousSession) : new Set<string>();
  const mutation = await requestOperation(
    "addAttemptToClimb",
    `mutation AddAttemptToClimb($climb_id: ID!, $date: Date!, $date_tz: String!) {
        addAttemptToClimb(climb_id: $climb_id, date: $date, date_tz: $date_tz) { id session_attempts }
      }`,
    { climb_id: tick.climbId, date, date_tz: utcOffset },
  );
  const mutationReceipt = z
    .object({ id: responseId, session_attempts: z.number().int().positive() })
    .safeParse(mutation.addAttemptToClimb);
  if (!mutationReceipt.success || mutationReceipt.data.id !== tick.climbId)
    throw new Error("Kaya did not confirm the saved attempt for the requested climb.");
  const nextSession = await readSession();
  if (!nextSession || (previousSession && nextSession !== previousSession))
    throw new Error("Kaya attempt receipt changed the session; check Kaya before retrying.");
  const nextIds = await readAttempts(nextSession);
  const added = [...nextIds].filter((id) => !previousIds.has(id));
  if ([...previousIds].some((id) => !nextIds.has(id)) || added.length !== 1 || !added[0])
    throw new Error(
      "Kaya did not confirm exactly one new saved attempt; check Kaya before retrying.",
    );
  return added[0];
}
