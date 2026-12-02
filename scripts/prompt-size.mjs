/**
 * Reports whether Azure OpenAI prompt caching can engage (plan section 4).
 *
 * Azure states two requirements, and conflating them is the trap this script
 * exists to avoid:
 *
 *   1. the request must total at least 1024 tokens;
 *   2. the first 1024 tokens must be identical between calls - "a single
 *      character difference in the first 1024 tokens results in a cache miss".
 *
 * Requirement 1 is about the whole request and is easy to satisfy. This
 * service clears it on every call, because the system prompt is followed by a
 * context block of up to MAX_CONTEXT_CHARS and then the question. So an
 * eligibility check that only counts total size says yes - and is wrong.
 *
 * Requirement 2 is the binding one, and it is a statement about the *stable*
 * prefix. The route sends `SYSTEM_PROMPT + contextBlock(retrieved)` as the
 * system message, and the context block is chosen per question. So the only
 * byte-identical span across calls is SYSTEM_PROMPT itself. If it is shorter
 * than 1024 tokens, the remainder of the first 1024 is drawn from the varying
 * context block, every request differs inside the protected window, and
 * `cachedTokens` is 0 forever - while the request looks plenty big enough.
 *
 * Hence the verdict below measures SYSTEM_PROMPT alone against 1024.
 *
 * Measured, not estimated. A previous version of this script assumed 3-4
 * characters per token and reported a range of 1002-1335 tokens for a prompt
 * that is actually 947 - so it called a prompt that cannot cache "BORDERLINE,
 * may or may not engage". This prose runs 4.23 characters per token, outside
 * the assumed range, and the error pushed the answer across the threshold.
 *
 * The encoding is o200k_base, which is exact rather than approximate here:
 * GPT-4o and newer models use it, and per Azure's docs those are also the only
 * models that support prompt caching at all. A deployment old enough to need
 * cl100k_base cannot cache regardless of prompt size.
 *
 * Run after editing the system prompt or about-me.ts:  npm run prompt:size
 */
import { encode } from "gpt-tokenizer/encoding/o200k_base";

import { MAX_CONTEXT_CHARS } from "../src/lib/rag/retrieve.ts";
import {
  SYSTEM_PROMPT,
  SYSTEM_PROMPT_VERSION,
} from "../src/lib/system-prompt.ts";

/** Both the request minimum and the identical-prefix window. */
const MIN_CACHEABLE_TOKENS = 1024;

/**
 * Cache hits beyond the first 1024 tokens land on 128-token boundaries on
 * GPT-5.5 and earlier, so `cachedTokens` is predictable rather than merely
 * non-zero - which is what makes the log line checkable. The rounding does not
 * apply to GPT-5.6 and later, where the figure can be the full prefix.
 */
const CACHE_INCREMENT = 128;

const tokens = encode(SYSTEM_PROMPT).length;

console.log(`system prompt:     ${SYSTEM_PROMPT.length} characters`);
console.log(`stable prefix:     ${tokens} tokens (o200k_base, exact)`);
console.log(`caching threshold: ${MIN_CACHEABLE_TOKENS} tokens`);
console.log(`prompt version:    ${SYSTEM_PROMPT_VERSION}`);

if (tokens < MIN_CACHEABLE_TOKENS) {
  const shortfall = MIN_CACHEABLE_TOKENS - tokens;
  const perToken = SYSTEM_PROMPT.length / tokens;
  console.log(
    `\nNOT ELIGIBLE. The stable prefix is ${shortfall} tokens short, so the ` +
      `last ${shortfall} tokens of the protected 1024-token window come from ` +
      `the per-question context block. Every request therefore differs inside ` +
      `that window and cachedTokens will read 0.` +
      `\n\nNote this is not a size problem with the request: the context block ` +
      `alone runs to ${MAX_CONTEXT_CHARS} characters, so the request clears ` +
      `the ${MIN_CACHEABLE_TOKENS}-token minimum comfortably. It is a problem ` +
      `with how much of the front of it is stable.` +
      `\n\nClosing it needs roughly ${Math.round(shortfall * perToken)} more ` +
      `characters of prompt that are the same on every call - real about-me.ts ` +
      `content, not padding, since padding costs input tokens on every request ` +
      `to buy a discount on the same tokens.`,
  );
} else {
  const cached =
    MIN_CACHEABLE_TOKENS +
    Math.floor((tokens - MIN_CACHEABLE_TOKENS) / CACHE_INCREMENT) *
      CACHE_INCREMENT;
  console.log(
    `\nELIGIBLE, by ${tokens - MIN_CACHEABLE_TOKENS} tokens. Expect ` +
      `cachedTokens to read ${cached} on a warm request - ${cached}, not ` +
      `${tokens}, because hits round down to ${CACHE_INCREMENT}-token ` +
      `boundaries on GPT-5.5 and earlier; a GPT-5.6 or later deployment may ` +
      `report up to ${tokens}.` +
      `\n\nThe first call after any edit to the prompt or about-me.ts is always ` +
      `a miss, since the prefix changed. Prompt version ` +
      `${SYSTEM_PROMPT_VERSION} identifies the revision a given log line was ` +
      `measuring, and in-memory caches are dropped after 5-10 minutes idle, so ` +
      `an isolated request is a miss too.`,
  );
}
