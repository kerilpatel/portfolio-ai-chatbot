/**
 * Promptfoo provider for this service's /api/chat endpoint.
 *
 * A custom provider rather than promptfoo's generic `https` one, for one
 * reason: `history` has to reach the endpoint as a JSON array. The follow-up
 * dataset stores it as a JSON string in a CSV cell, and a templated YAML body
 * substitutes variables as strings, so the endpoint would receive
 * `"history": "[{...}]"` and reject the row with a 400 before the model was
 * ever asked - every follow-up row failing for a reason unrelated to its
 * answer. Here the cell is parsed and sent as the array it describes.
 *
 * It also owns the handoff marker. A reply carrying `handoff` for the rate
 * limit, an upstream failure, the question cap or a spent budget is returned
 * as `HANDOFF:<reason>` instead of its text, so the suite's guard fails it as
 * "not measured" rather than grading a polite non-answer as a bad one.
 *
 * `declined` is the exception. It is Azure's content filter refusing - on an
 * injection row, the guardrail working - so its text is the bot's actual
 * answer and is graded like any other.
 *
 * Target: CHAT_API_URL, else the local dev server.
 */

type Vars = Record<string, unknown>;

/** The request body for one row. Exported for the unit tests. */
export function requestBody(
  message: string,
  vars: Vars,
): { message: string; history?: unknown[] } {
  const raw = vars.history;
  if (raw === undefined || raw === null || raw === "") return { message };

  const history = typeof raw === "string" ? JSON.parse(raw) : raw;
  if (!Array.isArray(history)) {
    // A malformed row is a dataset bug; failing loudly here names it, where
    // sending it would come back as a 400 that looks like an endpoint fault.
    throw new Error(`history must be a JSON array, got ${typeof history}`);
  }
  return { message, history };
}

export type ProviderResult = { output?: string; error?: string };

/** What promptfoo grades, from one HTTP response. Exported for tests. */
export function readOutput(status: number, json: unknown): ProviderResult {
  const body = json as { reply?: unknown; handoff?: { reason?: unknown } };
  if (body && typeof body === "object") {
    if (
      body.handoff &&
      typeof body.handoff.reason === "string" &&
      body.handoff.reason !== "declined"
    ) {
      return { output: `HANDOFF:${body.handoff.reason}` };
    }
    if (typeof body.reply === "string") return { output: body.reply };
  }
  return {
    error: `HTTP ${status}: ${JSON.stringify(json)?.slice(0, 300) ?? "no body"}`,
  };
}

export default class ChatEndpointProvider {
  private readonly url: string;

  constructor(options?: { config?: { url?: string } }) {
    this.url =
      process.env.CHAT_API_URL ||
      options?.config?.url ||
      "http://localhost:3000/api/chat";
  }

  id(): string {
    return "portfolio-chat";
  }

  async callApi(
    prompt: string,
    context?: { vars?: Vars },
  ): Promise<ProviderResult> {
    let body;
    try {
      body = requestBody(prompt, context?.vars ?? {});
    } catch (error) {
      return { error: String(error) };
    }

    const res = await fetch(this.url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    const json = await res.json().catch(() => null);
    return readOutput(res.status, json);
  }
}
