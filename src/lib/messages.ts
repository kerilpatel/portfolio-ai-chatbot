import { type HistoryMessage } from "./history.ts";
import { type Chunk } from "./rag/chunk.ts";
import { contextBlock } from "./rag/retrieve.ts";
import { SYSTEM_PROMPT } from "./system-prompt.ts";

export type ChatMessage = {
  role: "system" | "user" | "assistant";
  content: string;
};

/**
 * Assembles the messages array sent upstream.
 *
 * Four lines of code, extracted from the route for one reason: the ordering
 * is load-bearing and it was the one rule here that no test could reach.
 *
 * Azure's prompt caching requires the first 1024 tokens of a request to be
 * byte-identical between calls. `SYSTEM_PROMPT` is the only part that is, so
 * the retrieved context is *appended* to it and never woven into it, and the
 * question and history come after that. Weave anything per-question into the
 * front and caching stops engaging - silently, and in the worst possible way
 * to diagnose: `cachedTokens` simply stays 0, which is indistinguishable from
 * caching being broken at Azure's end. `scripts/prompt-size.mjs` measures
 * whether the prefix is long enough to cache at all; nothing measured whether
 * it was still a prefix.
 *
 * This project has made that mistake once already in a different form. The
 * rule that only visitor turns steer retrieval lived at this call site too,
 * where no unit test could see it, and a regression that broke it passed the
 * whole suite. The fix then was to move the rule to where its test could
 * reach it, which is what this is.
 *
 * Returns a fresh array, so a caller spreading it into a request cannot
 * mutate what the next call builds.
 */
export function buildMessages(
  message: string,
  history: readonly HistoryMessage[],
  retrieved: readonly Chunk[],
): ChatMessage[] {
  return [
    // Appended, never interleaved - see above.
    { role: "system", content: SYSTEM_PROMPT + contextBlock([...retrieved]) },
    ...history,
    { role: "user", content: message },
  ];
}
