import { createHash } from "node:crypto";

import { type HistoryMessage } from "./history.ts";

/**
 * Reply cache (plan section 4). Most visitors ask a small set of recurring
 * questions, so answering "what's your current role?" by calling the model
 * every time is the clearest waste in the service.
 *
 * This is the exact-match stage, not the semantic cache the plan describes.
 * That one needs an embedding deployment, and it differs from this in exactly
 * one respect: how a question finds its entry. Everything else - what makes a
 * key, when an entry must not be reused, when it must not be stored at all -
 * is identical, and is the part that is actually difficult. A cache that
 * returns the wrong answer quickly is worse than no cache, and swapping a
 * lookup is a smaller job than getting that right.
 *
 * In memory, so it empties on redeploy and is per-instance - the same
 * tradeoff `rate-limit.ts` documents, and acceptable for the same reason: a
 * miss costs a model call, which is what would have happened anyway.
 */

/**
 * How long an entry may be served.
 *
 * Deliberately not the main defence against staleness - the key is. Anything
 * that changes what a correct answer looks like (the prompt, the corpus, the
 * retrieved chunks, the deployment, the generation parameters) is part of the
 * key, so such a change cannot produce a stale hit: it produces a different
 * key and a miss. That leaves TTL guarding only what the key cannot see,
 * which is essentially one thing - a model updated in place behind an
 * unchanged deployment name. An hour is short enough for that and long enough
 * to absorb the traffic a portfolio page actually gets.
 */
const DEFAULT_TTL_MS = 60 * 60 * 1000;

export function cacheTtlMs(): number {
  const raw = Number(process.env.CACHE_TTL_SECONDS);
  return Number.isInteger(raw) && raw > 0 ? raw * 1000 : DEFAULT_TTL_MS;
}

/**
 * Entry ceiling. A reply is capped at 400 tokens, so 500 entries is well
 * under a megabyte - and the recurring questions this exists for are a
 * handful, not hundreds. The cap is here so an adversary sending unique
 * questions cannot grow the map without bound, not because 500 is expected to
 * be reached.
 */
export const MAX_ENTRIES = 500;

type Entry = { reply: string; storedAt: number };

/** Insertion-ordered, which is what makes the eviction below an LRU: a read
 *  re-inserts, so the oldest key is always the least recently used. */
const entries = new Map<string, Entry>();

/**
 * Collapses the variations that are the same question.
 *
 * Case, surrounding space, repeated space and trailing punctuation only. No
 * stemming or synonym folding: that is what the semantic stage is for, and a
 * half-measure here would mean two mechanisms deciding what counts as the
 * same question, with different answers. "What is your CURRENT role?" and
 * "what is your current role" hit the same entry; "what role do you have"
 * does not, and should not until something can judge that properly.
 */
function normaliseQuestion(question: string): string {
  return question
    .trim()
    .toLowerCase()
    .replace(/\s+/g, " ")
    .replace(/[?!.\s]+$/, "");
}

export type CacheKeyParts = {
  question: string;
  /** `SYSTEM_PROMPT_VERSION` - a prompt edit must not serve old answers. */
  promptVersion: string;
  /** A model swap behind a new deployment name changes the answer. */
  deployment: string;
  /** Temperature, token caps and reasoning effort change the answer too. */
  params: Record<string, number | string>;
  /** Only what was forwarded upstream. A follow-up's answer depends on the
   *  turn before it, so two visitors asking "when did you get it?" after
   *  different questions must not share an entry. */
  history: readonly HistoryMessage[];
  /** Which corpus chunks were injected. This is what makes a corpus edit or
   *  a retrieval-scoring change invalidate on its own, with no version to
   *  remember to bump. */
  chunkIds: readonly string[];
};

/**
 * Everything that can change a correct answer, hashed.
 *
 * Hashed rather than concatenated for two reasons: the key stays a fixed
 * small size whatever the history, and the question text does not sit in a
 * map key for an hour. The reply is held in the value regardless, so this is
 * tidiness rather than privacy - but it is free.
 *
 * Fields are written with their names and a separator that cannot appear in a
 * chunk id or a version, so no two different inputs can serialise alike.
 */
export function cacheKey(parts: CacheKeyParts): string {
  const canonical = JSON.stringify({
    q: normaliseQuestion(parts.question),
    p: parts.promptVersion,
    d: parts.deployment,
    // Sorted, so an argument-order change upstream is not a cache flush.
    g: Object.entries(parts.params).sort(([a], [b]) => a.localeCompare(b)),
    h: parts.history.map((message) => [message.role, message.content]),
    c: parts.chunkIds,
  });
  return createHash("sha256").update(canonical).digest("hex").slice(0, 32);
}

/**
 * Whether a reply may be stored at all.
 *
 * `stop` only, which rules out the two endings that look like successes. A
 * truncated reply (`length`) is a defect; cached, it is a defect served
 * instantly to everyone who asks that question for the next hour, and one
 * that no longer shows up as a model call anybody is watching. A blocked or
 * ungrounded reply never reaches here, since neither is served - but an
 * absent reason is also refused, because a reason we cannot read is not a
 * reason to trust the answer.
 */
export function cacheable(finishReason: string | undefined): boolean {
  return finishReason === "stop";
}

/** A live entry, or undefined. Expiry is checked on read rather than swept:
 *  there is no timer to leak, and an entry nobody asks for again costs only
 *  its slot until eviction. */
export function getCached(key: string, now = Date.now()): string | undefined {
  const entry = entries.get(key);
  if (!entry) return undefined;

  if (now - entry.storedAt >= cacheTtlMs()) {
    entries.delete(key);
    return undefined;
  }

  // Re-insert to mark it most recently used.
  entries.delete(key);
  entries.set(key, entry);
  return entry.reply;
}

export function putCached(key: string, reply: string, now = Date.now()): void {
  // Delete first so an overwrite also counts as recently used rather than
  // keeping its original position and being evicted early.
  entries.delete(key);

  while (entries.size >= MAX_ENTRIES) {
    const oldest = entries.keys().next();
    if (oldest.done) break;
    entries.delete(oldest.value);
  }

  entries.set(key, { reply, storedAt: now });
}

/** Live entry count, for the health probe. Expired entries are included
 *  until something reads or evicts them, which is the honest number: they
 *  are still occupying slots. */
export function cacheSize(): number {
  return entries.size;
}

/** Test seam - the module-level map otherwise persists across cases. */
export function __resetCache(): void {
  entries.clear();
}
