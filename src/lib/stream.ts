/**
 * Server-sent-event framing for streamed replies (plan section 7).
 *
 * Kept separate from the route so the framing is testable without Azure: the
 * generator takes any async iterable of chunks shaped like an Azure OpenAI
 * streaming response.
 *
 * Streaming is opt-in (`stream: true`). The plain JSON path stays the default
 * so existing callers and the Promptfoo suite are unaffected.
 */
import { type FilterReply, choiceFilterCategories } from "./content-filter.ts";
import type { HandoffReply } from "./handoff.ts";

/** The subset of an Azure streaming chunk this code relies on. */
export type StreamChunk = {
  choices?: Array<{
    delta?: { content?: string | null };
    /** Arrives on the last chunk of the choice, usually alongside no content
     *  at all - so it has to be read separately from the delta, which the
     *  loop below skips when empty. */
    finish_reason?: string | null;
    /** Azure's per-category verdicts - see `content-filter.ts`. */
    content_filter_results?: unknown;
  }>;
  usage?: {
    prompt_tokens?: number;
    completion_tokens?: number;
    prompt_tokens_details?: { cached_tokens?: number };
  } | null;
};

/** Filled in as the stream runs; read by the caller once it finishes, so the
 *  log line carries real token counts and latency. */
export type StreamStats = {
  text: string;
  promptTokens?: number;
  completionTokens?: number;
  cachedTokens?: number;
  /** Why the model stopped - see `RequestLog.finishReason`. Streamed replies
   *  need this most: a truncated stream ends with a normal `[DONE]` and looks
   *  exactly like a complete one from the outside. */
  finishReason?: string;
  /** Invented links or addresses found in the finished reply, if the caller
   *  passed a check for them. Kept separate from `failed`: the call succeeded,
   *  the answer is just not servable. */
  ungrounded?: string[];
  /** Which content filters blocked the reply, when one did. */
  filterCategories?: string[];
  failed: boolean;
  /** The caught error, so the caller can log why without this module needing
   *  to know the SDK's error shape. */
  error?: unknown;
};

export function newStats(): StreamStats {
  return { text: "", failed: false };
}

export const SSE_DONE = "[DONE]";

function event(payload: unknown): string {
  return `data: ${JSON.stringify(payload)}\n\n`;
}

function failureFrame(fallback: HandoffReply | FilterReply): string {
  return event({ error: fallback.reply, handoff: fallback.handoff });
}

/**
 * Yields SSE frames: `{ delta }` per token, then `[DONE]`.
 *
 * A failure partway through cannot change the status code - the 200 and its
 * headers are already on the wire. So the error is reported in-band as an
 * `{ error, handoff }` frame carrying the same email handoff as the
 * non-stream fallback (see `handoff.ts`), and the stream is closed normally.
 * The client shows the handoff instead of a half-finished answer; `error`
 * keeps its name so a client that predates `handoff` still replaces the
 * bubble.
 */
export async function* streamSSE(
  chunks: AsyncIterable<StreamChunk>,
  stats: StreamStats,
  fallback: HandoffReply,
  verify?: (text: string) => string[],
  /** Sent instead of `fallback` when the content filter stopped the reply:
   *  the filter declining is not the service failing, and says so. Given the
   *  categories that blocked, since a self-harm block needs different words
   *  from a jailbreak (see `declinedReply`). */
  declined?: (categories: readonly string[]) => FilterReply,
): AsyncGenerator<string> {
  try {
    for await (const chunk of chunks) {
      if (chunk.usage) {
        stats.promptTokens = chunk.usage.prompt_tokens;
        stats.completionTokens = chunk.usage.completion_tokens;
        stats.cachedTokens = chunk.usage.prompt_tokens_details?.cached_tokens;
      }

      // Read before the delta check: the chunk carrying the reason typically
      // carries no text, so skipping empty chunks first would discard it.
      const reason = chunk.choices?.[0]?.finish_reason;
      if (reason) stats.finishReason = reason;

      // Same reasoning: the verdict rides on the chunk that stops the reply,
      // which carries no text. Every other chunk reports nothing filtered.
      const blocked = choiceFilterCategories(chunk.choices?.[0]);
      if (blocked.length > 0) stats.filterCategories = blocked;

      const delta = chunk.choices?.[0]?.delta?.content;
      if (!delta) continue; // keep-alive and role-only chunks carry no text

      stats.text += delta;
      yield event({ delta });
    }

    if (stats.text.length === 0) {
      throw new Error("Empty stream from Azure OpenAI");
    }

    // Checked here because there is nowhere later: `[DONE]` terminates the
    // stream and a frame after it is not part of the reply. Passed in rather
    // than imported, so this module stays framing-only and testable without
    // the corpus.
    //
    // The honest limit of doing this on a stream: the tokens are already
    // sent. The error frame says "show this instead", the same contract the
    // mid-stream failure path uses, so the client replaces the bubble - but
    // the visitor may have read the invented link in the second before it
    // went. Preventing that means buffering the whole reply before sending
    // any of it, which is exactly what streaming exists not to do. The
    // non-streamed path has no such gap and withholds the reply outright.
    const ungrounded = verify?.(stats.text) ?? [];
    if (ungrounded.length > 0) {
      stats.ungrounded = ungrounded;
      yield failureFrame(fallback);
    }
  } catch (error) {
    stats.failed = true;
    stats.error = error;
    yield failureFrame(
      stats.finishReason === "content_filter" && declined
        ? declined(stats.filterCategories ?? [])
        : fallback,
    );
  }

  yield `data: ${SSE_DONE}\n\n`;
}
