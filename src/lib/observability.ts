import { createHash } from "node:crypto";

/**
 * Structured request logging (plan section 7) - one JSON line per request, so
 * Azure log queries can aggregate latency, token spend and outcomes. Also the
 * groundwork for online evaluation (section 6).
 *
 * Deliberately metadata only: no message or reply text, and the client key is
 * hashed rather than logged as a raw IP. Sampling real conversation content
 * for online eval is a separate decision with its own privacy tradeoff.
 */
export type Outcome =
  | "ok"
  | "bad_request"
  | "rate_limited"
  /** This deployment is missing its settings - distinct from Azure failing,
   *  because the fix is a redeploy rather than a retry. */
  | "misconfigured"
  /** The visitor disconnected before the stream finished - closed the tab,
   *  navigated away, or aborted the fetch. Tokens were already being spent,
   *  so this is not a free outcome; a high rate suggests answers arrive too
   *  slowly to wait for. */
  | "client_closed"
  /** Azure's content filter stopped the completion. Not an upstream fault and
   *  not a served answer: the service worked and declined. Separated because
   *  it used to land in `upstream_error`, where it read as Azure being down
   *  and invited a retry that would be filtered identically. */
  | "filtered"
  /** The model put a link or address in the reply that the grounding text
   *  does not vouch for, so the reply was withheld - see `grounding.ts`.
   *  Distinct from `filtered`, which is Azure's judgement, and from
   *  `upstream_error`: the call succeeded and the answer was unusable. */
  | "ungrounded"
  /** The month's model budget is spent (see `spend.ts`), so no model call
   *  was made and the visitor got the email handoff. Not a failure - the
   *  ceiling doing its job - but the one outcome worth a look the day it
   *  first appears, because it means the month's allowance ran out early. */
  | "budget_exhausted"
  /** The visitor reached the per-conversation question cap (see
   *  `question-cap.ts`): no model call, the email handoff. Not a failure. A
   *  rising share says the cap is too tight, or the answers too thin. */
  | "question_cap"
  | "upstream_error";

export type RequestLog = {
  /** Also sent to the client as `X-Request-Id`, so a 👍/👎 rating
   *  (`chat_feedback`) can be joined to the answer it rates. */
  requestId?: string;
  outcome: Outcome;
  status: number;
  latencyMs: number;
  /** Which prompt revision produced this - see `SYSTEM_PROMPT_VERSION`. */
  promptVersion?: string;
  /** Where the client identity came from. "none" means every anonymous
   *  request is sharing one rate-limit bucket - alert on it. */
  clientKeySource?: string;
  /** Length only - never the text itself. */
  messageChars?: number;
  /** Which question of the conversation this was, counted from the full
   *  history the client sent - see `question-cap.ts`. */
  questionNumber?: number;
  /** Corpus chunks injected for this question (plan section 7). Zero means
   *  nothing was relevant enough, which is a valid outcome, not a failure. */
  retrievedChunks?: number;
  /** Set when the question retrieved nothing on its own and the previous
   *  visitor turn was folded in to find these chunks. Without it a count of
   *  two looks the same whether the question stood up by itself or only made
   *  sense in context, and that is the difference between retrieval working
   *  and the follow-up path carrying the conversation. */
  retrievalUsedHistory?: boolean;
  /** Which chunks, by `<document id>#<n>`. The count says retrieval fired;
   *  only the ids say whether it fired at the right thing, which is the
   *  question you actually have when an answer comes back wrong. Omitted when
   *  nothing was retrieved - `retrievedChunks: 0` already says that. */
  retrievedChunkIds?: string[];
  /** The vector half of retrieval: `off` when unconfigured, `failed` when
   *  it timed out or errored and the turn fell back to lexical alone. A run
   *  of `failed` is the free search service gone or the embedding
   *  deployment throttled - nothing a visitor sees, but worth an alert. */
  vectorLookup?: "ok" | "off" | "failed";
  /** Vector hits dropped because the index describes a different corpus
   *  than this build ships. Non-zero means the indexer has not run. */
  vectorStaleHits?: number;
  /** The semantic cache stage, on first turns the exact stage missed:
   *  `hit` served a stored reply, `miss` went to the model, `failed` was
   *  treated as a miss, `skipped` means the question carries a code, hash or
   *  URL its vector cannot see (see `semanticCacheable`). Absent when the
   *  stage did not run. */
  semanticCache?: "hit" | "miss" | "off" | "failed" | "skipped";
  /** Similarity of the nearest stored question. On a miss it says how far
   *  under the bar the question fell, which is how to tell, from the logs
   *  alone, whether the bar is costing real hits. */
  semanticSimilarity?: number;
  historyMessages?: number;
  promptTokens?: number;
  completionTokens?: number;
  /** Tokens served from Azure OpenAI prompt caching (section 4). */
  cachedTokens?: number;
  /**
   * Why the model stopped: `stop` is a complete answer, `length` hit
   * `MAX_REPLY_TOKENS`, `content_filter` was blocked.
   *
   * The one field that distinguishes a finished answer from a truncated one,
   * and nothing used to carry it. A reply cut off mid-sentence at the 400-token
   * cap was logged as `ok` with a healthy latency and a plausible token count -
   * identical to a good answer in every respect a query could see. The visitor
   * is the only party who could tell, and they do not file bug reports.
   *
   * Logged rather than folded into `outcome`, which answers a different
   * question: whether the request was served. A truncated answer was served.
   */
  finishReason?: string;
  /**
   * Which of Azure's content filters blocked the prompt or the reply, on a
   * `filtered` outcome - e.g. `["jailbreak"]` for Prompt Shields, or
   * `["self_harm"]`. Azure's own category names, never content. Without it a
   * jailbreak attempt and a visitor in distress were the same log line.
   */
  filterCategories?: string[];
  /**
   * How many invented links or addresses were found in the reply.
   *
   * The count only. The offending text is model output rather than anything
   * the visitor wrote, so logging it would not breach this module's rule
   * directly - but it is still reply text, and the rule is worth keeping
   * sharp. It goes to stderr instead, where diagnosing one invented link does
   * not require the structured log to start carrying answers.
   */
  ungroundedLinks?: number;
  /**
   * Served from the reply cache, so no model call was made.
   *
   * Logged only when true. A cache hit spends nothing, so the token fields
   * are absent on these lines - which means without this field a hit is
   * indistinguishable from a request whose usage Azure declined to report,
   * and the hit rate (the only number that says whether the cache is worth
   * having) could not be computed at all.
   */
  cacheHit?: boolean;
  /** Why the upstream call failed - see `upstreamFields`. */
  upstreamStatus?: number;
  upstreamCode?: string;
  upstreamParam?: string;
};

/**
 * Pulls the diagnosable parts out of an Azure SDK error.
 *
 * Status, code and param only - never the error message, which is free text
 * and could in principle echo part of the request. These three are enough to
 * name the actual fault: 401 is a bad key, 404 a wrong deployment name, 429
 * Azure-side throttling, and a 400 naming `max_tokens` means the deployed
 * model wants `max_completion_tokens` instead.
 */
export function upstreamFields(error: unknown): {
  upstreamStatus?: number;
  upstreamCode?: string;
  upstreamParam?: string;
} {
  if (typeof error !== "object" || error === null) return {};
  const { status, code, param } = error as Record<string, unknown>;

  return {
    upstreamStatus: typeof status === "number" ? status : undefined,
    upstreamCode: typeof code === "string" ? code : undefined,
    upstreamParam: typeof param === "string" ? param : undefined,
  };
}

/**
 * Both retrieval fields from one list, so the count and the ids cannot
 * disagree about what was sent.
 *
 * Ids are metadata about the corpus - a static, committed file - not about the
 * visitor, so they stay on the right side of this module's no-content rule.
 */
export function retrievalFields(
  chunks: { id: string }[],
  usedHistory = false,
): {
  retrievedChunks: number;
  retrievedChunkIds?: string[];
  retrievalUsedHistory?: boolean;
} {
  return {
    retrievedChunks: chunks.length,
    ...(chunks.length > 0
      ? { retrievedChunkIds: chunks.map((chunk) => chunk.id) }
      : {}),
    // Logged only when true: false is the ordinary case and would be noise on
    // every line.
    ...(usedHistory ? { retrievalUsedHistory: true } : {}),
  };
}

/** Truncated digest: correlates requests from one visitor without storing the
 *  IP. Not reversible to an address in practice. */
export function hashClientKey(key: string): string {
  return createHash("sha256").update(key).digest("hex").slice(0, 12);
}

export function logRequest(client: string, entry: RequestLog): void {
  const defined = Object.fromEntries(
    Object.entries(entry).filter(([, value]) => value !== undefined),
  );
  console.log(
    JSON.stringify({
      event: "chat_request",
      client: hashClientKey(client),
      ...defined,
    }),
  );
}

export type FeedbackRating = "up" | "down";

/**
 * One line per 👍/👎. Like `chat_request`, metadata only: the rating and the
 * id of the answer it rates, never the question or the reply. Joining on
 * `requestId` gives the rated answer's outcome, chunks and prompt version.
 */
export function logFeedback(
  client: string,
  entry: { requestId: string; rating: FeedbackRating },
): void {
  console.log(
    JSON.stringify({
      event: "chat_feedback",
      client: hashClientKey(client),
      ...entry,
    }),
  );
}
