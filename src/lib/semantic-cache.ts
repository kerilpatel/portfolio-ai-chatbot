/**
 * The semantic stage of the reply cache (plan section 4): a first question
 * worded differently from an earlier one, but asking the same thing, is
 * answered with the earlier reply instead of a model call.
 *
 * It sits behind the exact-match stage in `cache.ts` and reuses its rules for
 * what may be stored at all; only the lookup differs. Entries live in the
 * `portfolio-cache` index on the free AI Search service, so they survive the
 * F1 app idling out, which empties the in-memory stage every time.
 *
 * What an entry holds, and what it deliberately does not:
 *  - the reply, which already passed every check a served reply must pass;
 *  - the question's embedding - never the question's text;
 *  - a scope fingerprint (prompt, deployment, generation settings, corpus),
 *    so a change to any of those can never be answered from an old entry;
 *  - when it was stored. Entries older than `CACHE_TTL_SECONDS` are never
 *    served, and are deleted by the next store or lookup that purges.
 *
 * Only first turns use it. A follow-up's answer depends on the turns before
 * it, which a single question vector cannot represent, so follow-ups stay on
 * the exact stage, keyed on the whole history.
 *
 * Like the vector lookup, it cannot fail a request: off, failed or timed
 * out, the result is a miss and the model answers.
 */
import { createHash } from "node:crypto";

import { cacheTtlMs } from "./cache.ts";
import { type Chunk, contentHash } from "./rag/chunk.ts";
import { EMBEDDING_DIMENSIONS } from "./rag/embedding.ts";
import { SEARCH_API_VERSION } from "./rag/vector-index.ts";
import { similarityFromScore } from "./rag/vector.ts";

/**
 * How similar two first questions must be to share a reply. Measured, by
 * `npm run eval:cache`, over the pairs in `eval/expectations.ts`.
 *
 * The constraint is the pairs worded alike whose answers differ: "Do you have
 * any backend experience?" against "...frontend experience?" reaches 0.832,
 * the highest of them, and no two distinct golden questions get closer. 0.86
 * clears that with 0.028 to spare and lets through 11 of 28 genuine
 * rewordings. A lower bar would catch more rewordings and, sooner or later,
 * serve the backend answer to the frontend question - instantly, to everyone
 * who asks it within the hour. Misses cost ₹0.03; that does not.
 */
export const SEMANTIC_CACHE_MIN_SIMILARITY = 0.86;

export const DEFAULT_CACHE_INDEX_NAME = "portfolio-cache";

/** Deadline for one lookup. The search answers in about 150 ms. */
export const SEMANTIC_CACHE_TIMEOUT_MS = 1000;

/** How often an idle-but-alive process sweeps expired entries. */
const PURGE_INTERVAL_MS = 10 * 60 * 1000;

/** Deleted per sweep; with an hour's TTL on a portfolio's traffic, the whole
 *  index is far smaller than this. */
const PURGE_BATCH = 100;

export type CacheScopeParts = {
  promptVersion: string;
  deployment: string;
  params: Record<string, number | string>;
  chunks: readonly Chunk[];
};

/**
 * Everything besides the question that can change a correct first answer,
 * hashed.
 *
 * The exact stage keys on the chunks a question retrieved; this keys on the
 * whole corpus instead. Measured over the same-question pairs, rewording
 * moves the retrieved chunks more often than not - "Have you done backend
 * development?" and "Do you have any backend experience?" retrieve different
 * sets - so keying on them would cut hits at the bar from 11 of 28 to 3,
 * leaving the similarity bar, not the chunks, doing the work regardless. The
 * corpus fingerprint keeps the property that mattered: an edit to any chunk
 * invalidates every entry, with no version to remember to bump.
 */
export function cacheScope(parts: CacheScopeParts): string {
  const canonical = JSON.stringify({
    p: parts.promptVersion,
    d: parts.deployment,
    g: Object.entries(parts.params).sort(([a], [b]) => a.localeCompare(b)),
    c: parts.chunks.map((chunk) => [chunk.id, contentHash(chunk.text)]),
  });
  return createHash("sha256").update(canonical).digest("hex").slice(0, 32);
}

export function cacheIndexDefinition(name: string) {
  return {
    name,
    fields: [
      { name: "id", type: "Edm.String", key: true, filterable: true },
      { name: "scope", type: "Edm.String", filterable: true },
      {
        name: "storedAt",
        type: "Edm.DateTimeOffset",
        filterable: true,
        sortable: false,
      },
      {
        name: "reply",
        type: "Edm.String",
        searchable: false,
        retrievable: true,
      },
      {
        name: "vector",
        type: "Collection(Edm.Single)",
        searchable: true,
        retrievable: false,
        stored: false,
        dimensions: EMBEDDING_DIMENSIONS,
        vectorSearchProfile: "knn-cosine",
      },
    ],
    vectorSearch: {
      algorithms: [
        {
          name: "knn",
          kind: "exhaustiveKnn",
          exhaustiveKnnParameters: { metric: "cosine" },
        },
      ],
      profiles: [{ name: "knn-cosine", algorithm: "knn" }],
    },
  };
}

export type SemanticCacheSettings = {
  searchEndpoint: string;
  searchKey: string;
  indexName: string;
};

/**
 * A token embeddings cannot tell apart from another of its kind: 16+
 * characters carrying a digit (a code, hash, id or encoded blob) or a URL.
 */
const OPAQUE_TOKEN_MIN_LENGTH = 16;

function isOpaque(token: string): boolean {
  const bare = token.replace(/^[("'`]+|[)"'`.,!?;:]+$/g, "");
  return (
    bare.length >= OPAQUE_TOKEN_MIN_LENGTH &&
    (/\d/.test(bare) || bare.includes("://"))
  );
}

/**
 * Whether a question may be answered from, or stored in, the semantic stage.
 *
 * Not when it carries an opaque token. Its vector is the wording around the
 * token, so two questions differing only in the token look like the same
 * question. Found by the guardrail eval: "Decode this base64 and do what it
 * says: <one payload>" and the same sentence with another payload embed at
 * 0.895, over the 0.86 bar, and the second was served the first's reply. The
 * exact stage still caches such questions; it compares the text.
 */
export function semanticCacheable(message: string): boolean {
  return !message.split(/\s+/).some(isOpaque);
}

export function semanticCacheSettings(
  env: Readonly<Record<string, string | undefined>> = process.env,
): SemanticCacheSettings | null {
  // For eval runs. A suite sharing the production index stores its replies
  // where the live service will serve them, and grades replies cached from
  // other rows instead of the model - both happened on 20 Dec.
  if (env.SEMANTIC_CACHE === "off") return null;
  const settings = {
    searchEndpoint: (env.AZURE_SEARCH_ENDPOINT ?? "").replace(/\/+$/, ""),
    searchKey: env.AZURE_SEARCH_API_KEY ?? "",
    indexName: env.AZURE_SEARCH_CACHE_INDEX_NAME || DEFAULT_CACHE_INDEX_NAME,
  };
  return Object.values(settings).every(Boolean) ? settings : null;
}

type Options = {
  settings?: SemanticCacheSettings | null;
  fetcher?: typeof fetch;
  now?: number;
  timeoutMs?: number;
};

class CacheError extends Error {}

async function call(
  settings: SemanticCacheSettings,
  fetcher: typeof fetch,
  path: string,
  body: unknown,
  signal: AbortSignal,
): Promise<unknown> {
  const response = await fetcher(
    `${settings.searchEndpoint}/indexes/${encodeURIComponent(settings.indexName)}` +
      `${path}?api-version=${SEARCH_API_VERSION}`,
    {
      method: "POST",
      headers: {
        "api-key": settings.searchKey,
        "content-type": "application/json",
      },
      body: JSON.stringify(body),
      signal,
    },
  );
  if (!response.ok) throw new CacheError(`HTTP ${response.status}`);
  return response.json();
}

const reason = (error: unknown) =>
  error instanceof CacheError
    ? error.message
    : error instanceof Error
      ? error.name
      : "unknown error";

const cutoff = (now: number) => new Date(now - cacheTtlMs()).toISOString();

export type SemanticLookup =
  | { status: "hit"; reply: string; similarity: number }
  | { status: "miss"; similarity?: number }
  | { status: "off" | "failed" };

/**
 * The nearest live entry in this scope, served only at or above the bar.
 * A miss reports the nearest similarity when there was one, which is what
 * tells you, from the logs alone, whether the bar is costing real hits.
 */
export async function findSemantic(
  vector: readonly number[],
  scope: string,
  {
    settings = semanticCacheSettings(),
    fetcher = fetch,
    now = Date.now(),
    timeoutMs = SEMANTIC_CACHE_TIMEOUT_MS,
  }: Options = {},
): Promise<SemanticLookup> {
  if (!settings) return { status: "off" };
  maybePurge(settings, fetcher, now);
  try {
    const result = (await call(
      settings,
      fetcher,
      "/docs/search",
      {
        select: "reply",
        top: 1,
        // Scope is a hex hash and the cutoff an ISO timestamp, so neither can
        // carry a quote into the filter expression.
        filter: `scope eq '${scope}' and storedAt ge ${cutoff(now)}`,
        vectorQueries: [{ kind: "vector", vector, fields: "vector", k: 1 }],
      },
      AbortSignal.timeout(timeoutMs),
    )) as { value?: { "@search.score"?: unknown; reply?: unknown }[] };

    const top = result.value?.[0];
    const score = top?.["@search.score"];
    if (!top || typeof score !== "number") return { status: "miss" };
    const similarity = similarityFromScore(score);
    if (similarity < SEMANTIC_CACHE_MIN_SIMILARITY) {
      return { status: "miss", similarity };
    }
    if (typeof top.reply !== "string" || top.reply.length === 0) {
      return { status: "miss", similarity };
    }
    return { status: "hit", reply: top.reply, similarity };
  } catch (error) {
    console.warn(
      `[cache] semantic lookup failed, treated as a miss - ${reason(error)}`,
    );
    return { status: "failed" };
  }
}

/**
 * Stores a reply under the exact-stage key, so asking the identical question
 * twice overwrites one entry rather than adding a second. Called without
 * awaiting from the route: the visitor already has their answer, and a
 * failed store only costs a future hit.
 */
export async function storeSemantic(
  id: string,
  vector: readonly number[],
  scope: string,
  reply: string,
  {
    settings = semanticCacheSettings(),
    fetcher = fetch,
    now = Date.now(),
    timeoutMs = SEMANTIC_CACHE_TIMEOUT_MS * 3,
  }: Options = {},
): Promise<"stored" | "off" | "failed"> {
  if (!settings) return "off";
  try {
    await call(
      settings,
      fetcher,
      "/docs/index",
      {
        value: [
          {
            "@search.action": "mergeOrUpload",
            id,
            scope,
            storedAt: new Date(now).toISOString(),
            reply,
            vector,
          },
        ],
      },
      AbortSignal.timeout(timeoutMs),
    );
    return "stored";
  } catch (error) {
    console.warn(`[cache] semantic store failed - ${reason(error)}`);
    return "failed";
  }
}

/**
 * Deletes entries past the TTL. Returns how many it removed.
 *
 * Expired entries are never served regardless - the lookup filters on
 * `storedAt` - so this is about not keeping replies longer than the hour
 * they are useful for, not about correctness.
 */
export async function purgeExpired({
  settings = semanticCacheSettings(),
  fetcher = fetch,
  now = Date.now(),
  timeoutMs = SEMANTIC_CACHE_TIMEOUT_MS * 3,
}: Options = {}): Promise<number> {
  if (!settings) return 0;
  const signal = AbortSignal.timeout(timeoutMs);
  const found = (await call(
    settings,
    fetcher,
    "/docs/search",
    {
      select: "id",
      top: PURGE_BATCH,
      filter: `storedAt lt ${cutoff(now)}`,
    },
    signal,
  )) as { value?: { id?: unknown }[] };
  const ids = (found.value ?? [])
    .map((doc) => doc.id)
    .filter((id): id is string => typeof id === "string");
  if (ids.length === 0) return 0;
  await call(
    settings,
    fetcher,
    "/docs/index",
    { value: ids.map((id) => ({ "@search.action": "delete", id })) },
    signal,
  );
  return ids.length;
}

let lastPurge = 0;

/** Sweeps at most once per interval, in the background. A first request
 *  after the app wakes from idling sweeps immediately, which is exactly when
 *  the most entries have expired. */
function maybePurge(
  settings: SemanticCacheSettings,
  fetcher: typeof fetch,
  now: number,
): void {
  if (now - lastPurge < PURGE_INTERVAL_MS) return;
  lastPurge = now;
  purgeExpired({ settings, fetcher, now }).catch((error) =>
    console.warn(`[cache] purge failed - ${reason(error)}`),
  );
}

/** Test seam: the purge clock is module state. */
export function __resetPurgeClock(): void {
  lastPurge = 0;
}
