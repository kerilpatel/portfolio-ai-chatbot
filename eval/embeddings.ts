/**
 * The committed embeddings fixture, and in-memory vector search over it.
 *
 * Hybrid retrieval needs a vector for every chunk and every question, and
 * those come from an Azure deployment. The retrieval eval and the unit tests
 * have always run with no credentials and no network, and that property is
 * worth more than the convenience of embedding on the fly. So the vectors are
 * generated once, by `npm run eval:embeddings`, and committed here.
 *
 * The same chunk vectors are what `scripts/index-corpus.mjs` uploads to the
 * search index. That makes the eval's in-memory search and the production
 * index the same data: exhaustive KNN over cosine, as the index is
 * configured, returns exactly the neighbours `vectorHits` computes here.
 *
 * Keyed by `contentHash` of the text. An edited chunk or question therefore
 * has no vector at all, and `embeddings.test.ts` fails naming the
 * regeneration command - better than a stale vector quietly describing text
 * that no longer exists.
 */
import { readFileSync } from "node:fs";

import { type Chunk, chunkCorpus, contentHash } from "../src/lib/rag/chunk.ts";
import { CORPUS } from "../src/lib/rag/corpus.ts";
import { VECTOR_K, type VectorHit } from "../src/lib/rag/hybrid.ts";
import {
  type TurnVectors,
  previousQuestion,
  widenedQuery,
} from "../src/lib/rag/retrieve.ts";
import {
  PARAPHRASE_EXPECTATIONS,
  RETRIEVAL_EXPECTATIONS,
  SPOT_EXPECTATIONS,
  type Turn,
  readFollowupRows,
  readGoldenRows,
} from "./expectations.ts";

export const EMBEDDING_MODEL = "text-embedding-3-small";
/**
 * Fewer than the model's native 1536: measured at both, the separation
 * between on-topic and off-topic questions is no better at 1536, and 512
 * keeps the fixture and the free-tier index a third of the size.
 */
export const EMBEDDING_DIMENSIONS = 512;

export const FIXTURE_URL = new URL("./embeddings.json", import.meta.url);

export type Fixture = {
  model: string;
  dimensions: number;
  /** contentHash(text) -> little-endian float32, base64. */
  vectors: Record<string, string>;
};

/**
 * Every text the eval and the index need a vector for: the chunks, and each
 * query retrieval can make for a dataset row, including the widened query a
 * follow-up makes from its previous turn.
 */
export function fixtureTexts(): string[] {
  const chunks = chunkCorpus(CORPUS).map((chunk) => chunk.text);
  const questions = [
    ...readGoldenRows().map((row) => row.question),
    ...RETRIEVAL_EXPECTATIONS.map(([question]) => question),
    ...SPOT_EXPECTATIONS.map(([question]) => question),
    ...PARAPHRASE_EXPECTATIONS.map(([question]) => question),
  ];
  const followups = readFollowupRows().flatMap((row) => {
    const previous = previousQuestion(row.history);
    return previous
      ? [row.question, widenedQuery(row.question, previous)]
      : [row.question];
  });
  return [...new Set([...chunks, ...questions, ...followups])];
}

export function encodeVector(vector: number[]): string {
  return Buffer.from(new Float32Array(vector).buffer).toString("base64");
}

export function decodeVector(encoded: string): Float32Array {
  const bytes = Buffer.from(encoded, "base64");
  return new Float32Array(
    bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength),
  );
}

export function readFixture(): Fixture {
  return JSON.parse(readFileSync(FIXTURE_URL, "utf8")) as Fixture;
}

export function cosine(a: Float32Array, b: Float32Array): number {
  let dot = 0;
  let aa = 0;
  let bb = 0;
  for (let i = 0; i < a.length; i += 1) {
    dot += a[i] * b[i];
    aa += a[i] * a[i];
    bb += b[i] * b[i];
  }
  return dot / Math.sqrt(aa * bb);
}

/** Vector search over the fixture, as the index would answer it. */
export function fixtureSearch(fixture: Fixture = readFixture()) {
  const vectorOf = (text: string) => {
    const encoded = fixture.vectors[contentHash(text)];
    if (!encoded) {
      throw new Error(
        `no embedding for ${JSON.stringify(text.slice(0, 60))} - ` +
          `run \`npm run eval:embeddings\``,
      );
    }
    return decodeVector(encoded);
  };

  /** The `VECTOR_K` nearest chunks, best first, unthresholded. */
  const vectorHits = (query: string, chunks: readonly Chunk[]): VectorHit[] => {
    const q = vectorOf(query);
    return chunks
      .map((chunk) => ({
        chunkId: chunk.id,
        similarity: cosine(q, vectorOf(chunk.text)),
      }))
      .sort((a, b) => b.similarity - a.similarity)
      .slice(0, VECTOR_K);
  };

  /** Both queries a turn can make, as the route would look them up. */
  const turnVectors = (
    message: string,
    history: readonly Turn[],
    chunks: readonly Chunk[],
  ): TurnVectors => {
    const previous = previousQuestion(history);
    return {
      direct: vectorHits(message, chunks),
      ...(previous
        ? { widened: vectorHits(widenedQuery(message, previous), chunks) }
        : {}),
    };
  };

  return { vectorOf, vectorHits, turnVectors };
}
