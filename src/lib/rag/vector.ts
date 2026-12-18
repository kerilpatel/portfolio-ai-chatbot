/**
 * The vector half of hybrid retrieval: embed the visitor's question, ask the
 * search index for its nearest chunks.
 *
 * Optional by design, in every direction. Unconfigured, it is off and
 * retrieval is lexical, exactly as before vectors existed. Failing - a
 * timeout, a 5xx, the free search service deleted for inactivity - it logs a
 * warning and retrieval is lexical for that request. A visitor never sees a
 * vector failure, because lexical retrieval already answers everything the
 * datasets ask; vectors only add the occasional paraphrase.
 *
 * Plain `fetch` rather than the SDK, because both calls are one small POST
 * and the thing that matters is one shared deadline across them, which
 * `AbortSignal.timeout` gives directly.
 *
 * Cost: a question is 5-30 tokens of text-embedding-3-small, about
 * ₹0.00005. It is not counted against the spend cap - at that price a
 * million questions would cost ₹50, and the cap exists for the chat model.
 */
import { apiSurface } from "../config.ts";
import { type Chunk, contentHash } from "./chunk.ts";
import { EMBEDDING_DIMENSIONS } from "./embedding.ts";
import { VECTOR_K, type VectorHit } from "./hybrid.ts";
import {
  type TurnVectors,
  previousQuestion,
  widenedQuery,
} from "./retrieve.ts";
import { DEFAULT_INDEX_NAME, SEARCH_API_VERSION } from "./vector-index.ts";

/**
 * Deadline for the whole lookup: the embedding call and both searches.
 *
 * Measured live from South India: about 150 ms for the search and a few
 * hundred for the embedding. A lookup still running at 1.5 s is not going to
 * produce a paraphrase hit worth holding the visitor's first token for.
 */
export const VECTOR_TIMEOUT_MS = 1500;

export type VectorStatus = "ok" | "off" | "failed";

export type VectorSettings = {
  openaiEndpoint: string;
  openaiKey: string;
  apiVersion: string;
  deployment: string;
  searchEndpoint: string;
  searchKey: string;
  indexName: string;
};

/** Settings, or null when any is missing - which means "off", not broken. */
export function vectorSettings(
  env: Readonly<Record<string, string | undefined>> = process.env,
): VectorSettings | null {
  const settings = {
    openaiEndpoint: env.AZURE_OPENAI_ENDPOINT ?? "",
    openaiKey: env.AZURE_OPENAI_API_KEY ?? "",
    apiVersion: env.AZURE_OPENAI_API_VERSION ?? "",
    deployment: env.AZURE_OPENAI_EMBEDDING_DEPLOYMENT ?? "",
    searchEndpoint: (env.AZURE_SEARCH_ENDPOINT ?? "").replace(/\/+$/, ""),
    searchKey: env.AZURE_SEARCH_API_KEY ?? "",
    indexName: env.AZURE_SEARCH_INDEX_NAME || DEFAULT_INDEX_NAME,
  };
  return Object.values(settings).every(Boolean) ? settings : null;
}

/** Where to send an embedding request on either API surface. */
export function embeddingRequest(
  settings: VectorSettings,
  input: string[],
): { url: string; body: Record<string, unknown> } {
  const surface = apiSurface(settings.apiVersion, settings.openaiEndpoint);
  const body = { input, dimensions: EMBEDDING_DIMENSIONS };
  if (surface.kind === "v1") {
    const query = surface.versionQuery
      ? `?api-version=${surface.versionQuery}`
      : "";
    return {
      url: `${surface.baseURL}embeddings${query}`,
      body: { ...body, model: settings.deployment },
    };
  }
  const base = settings.openaiEndpoint.replace(/\/+$/, "");
  return {
    url:
      `${base}/openai/deployments/${encodeURIComponent(settings.deployment)}` +
      `/embeddings?api-version=${surface.apiVersion}`,
    body,
  };
}

/**
 * Cosine similarity from a search score.
 *
 * For the cosine metric AI Search reports 1 / (1 + distance), with distance
 * 1 - cosine. Inverted here because `VECTOR_MIN_SIMILARITY` was measured as a
 * cosine. Checked live: it matches the fixture's cosine to five places.
 */
export function similarityFromScore(score: number): number {
  return 2 - 1 / score;
}

class LookupError extends Error {}

async function post(
  fetcher: typeof fetch,
  url: string,
  key: string,
  body: unknown,
  signal: AbortSignal,
): Promise<unknown> {
  const response = await fetcher(url, {
    method: "POST",
    headers: { "api-key": key, "content-type": "application/json" },
    body: JSON.stringify(body),
    signal,
  });
  if (!response.ok) {
    // Status only. Error bodies from either service never contain the key,
    // but they can quote the request, and the request is the visitor's text.
    throw new LookupError(`HTTP ${response.status} from ${new URL(url).host}`);
  }
  return response.json();
}

type SearchHit = {
  "@search.score"?: unknown;
  chunkId?: unknown;
  contentHash?: unknown;
};

/**
 * Nearest chunks for both queries a turn can make - the question, and the
 * question widened with the previous visitor turn - in one embedding call
 * and two parallel searches. The widened lookup costs a few tokens and saves
 * a second round trip in the case where it is needed.
 *
 * Hits whose hash does not match the local chunk are dropped and counted:
 * the index was built from a different corpus than this build ships, and the
 * fix is to run the indexer, which the deploy does.
 */
export async function lookupTurnVectors(
  message: string,
  history: readonly { role: "user" | "assistant"; content: string }[],
  chunks: readonly Chunk[],
  {
    settings = vectorSettings(),
    fetcher = fetch,
    timeoutMs = VECTOR_TIMEOUT_MS,
  }: {
    settings?: VectorSettings | null;
    fetcher?: typeof fetch;
    timeoutMs?: number;
  } = {},
): Promise<{
  vectors: TurnVectors;
  status: VectorStatus;
  staleHits: number;
  /** The question's own embedding, when the lookup got that far. The
   *  semantic cache searches with it, so a first turn is embedded once. */
  queryVector?: number[];
}> {
  if (!settings) return { vectors: {}, status: "off", staleHits: 0 };

  const signal = AbortSignal.timeout(timeoutMs);
  const previous = previousQuestion(history);
  const queries = previous
    ? [message, widenedQuery(message, previous)]
    : [message];
  const hashes = new Map(chunks.map((c) => [c.id, contentHash(c.text)]));
  let staleHits = 0;

  try {
    const request = embeddingRequest(settings, queries);
    const embedded = (await post(
      fetcher,
      request.url,
      settings.openaiKey,
      request.body,
      signal,
    )) as { data?: { index: number; embedding: number[] }[] };
    const vectors = queries.map(
      (_, i) => embedded.data?.find((d) => d.index === i)?.embedding,
    );
    if (vectors.some((v) => !Array.isArray(v))) {
      throw new LookupError("embedding response without vectors");
    }

    const searchUrl =
      `${settings.searchEndpoint}/indexes/${encodeURIComponent(settings.indexName)}` +
      `/docs/search?api-version=${SEARCH_API_VERSION}`;
    const results = await Promise.all(
      vectors.map(
        (vector) =>
          post(
            fetcher,
            searchUrl,
            settings.searchKey,
            {
              select: "chunkId,contentHash",
              top: VECTOR_K,
              vectorQueries: [
                { kind: "vector", vector, fields: "vector", k: VECTOR_K },
              ],
            },
            signal,
          ) as Promise<{ value?: SearchHit[] }>,
      ),
    );

    const hits = results.map((result) =>
      (result.value ?? []).flatMap((hit): VectorHit[] => {
        const { chunkId, contentHash: hash } = hit;
        const score = hit["@search.score"];
        if (typeof chunkId !== "string" || typeof score !== "number") {
          return [];
        }
        if (hashes.get(chunkId) !== hash) {
          staleHits += 1;
          return [];
        }
        return [{ chunkId, similarity: similarityFromScore(score) }];
      }),
    );

    return {
      vectors: { direct: hits[0], ...(previous ? { widened: hits[1] } : {}) },
      status: "ok",
      staleHits,
      queryVector: vectors[0],
    };
  } catch (error) {
    const reason =
      error instanceof LookupError
        ? error.message
        : error instanceof Error
          ? error.name
          : "unknown error";
    console.warn(`[rag] vector lookup failed, lexical only - ${reason}`);
    return { vectors: {}, status: "failed", staleHits };
  }
}
