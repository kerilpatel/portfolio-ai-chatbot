// Type-only, and erased: retrieve.ts imports this file at runtime, so a
// runtime import back would be a cycle.
import type { Chunk } from "./chunk.ts";
import type { Scored } from "./retrieve.ts";

/**
 * Merging the vector ranking into the lexical one (plan section 3).
 *
 * Lexical scoring only finds a chunk that shares a word with the question.
 * "What were your grades in college?" shares none with the education
 * document, which says "CGPA" and "Institute", so it retrieves nothing. The
 * vector ranking is how a question phrased in the visitor's words, not the
 * corpus's, still reaches the right chunk.
 *
 * This file is only the merge, with no I/O, so it runs the same way in the
 * route (hits from AI Search) and in the retrieval eval (hits computed from
 * the committed embeddings fixture).
 */

/**
 * The cosine similarity a vector hit needs before it counts at all.
 *
 * Measured, not chosen, and the margin is thin on purpose. On
 * text-embedding-3-small at 512 dimensions, every question that must retrieve
 * nothing tops out at 0.382 ("Did you win any awards at university?", nearest
 * the education document). At 0.39 none of them leak. The cost is that
 * the weakest correct paraphrase sits at 0.294 ("Any prizes or trophies?"),
 * so most paraphrases stay unanswered by vectors: on a 17-chunk corpus, the
 * on-topic and off-topic similarities overlap, and no threshold separates
 * them. Silence where a guardrail expects it is worth more than one more
 * recovered paraphrase, so the bar sits just above the strongest false
 * signal. `npm run eval:retrieval` reports the margin, and gates it.
 */
export const VECTOR_MIN_SIMILARITY = 0.39;

/** Nearest neighbours asked for. More than `MAX_CHUNKS`, so a vector hit
 *  can still contribute when one of its neighbours is cut by the budget. */
export const VECTOR_K = 5;

/**
 * The reciprocal rank fusion constant: a chunk at rank r contributes
 * 1 / (RRF_K + r). 60 is the value from the original RRF paper and the
 * default Azure AI Search uses for its own hybrid queries. It damps the
 * difference between rank 1 and rank 2, so a chunk both rankings agree on
 * beats one that only one ranking puts first.
 */
export const RRF_K = 60;

export type VectorHit = { chunkId: string; similarity: number };

/**
 * 1-based ranks in which equal scores share a rank ("1, 2, 2, 4").
 *
 * Shared, not sequential, because the lexical ranking ties constantly: "What
 * do your references say about you?" scores ten chunks at exactly 1.000.
 * Sequential ranks would turn array order into ten different fused scores, and
 * the breadth tie-break in `selectChunks`, which only acts on equal scores,
 * would never fire again.
 */
function sharedRanks(scores: number[]): number[] {
  const ranks: number[] = [];
  for (let i = 0; i < scores.length; i += 1) {
    ranks.push(i > 0 && scores[i] === scores[i - 1] ? ranks[i - 1] : i + 1);
  }
  return ranks;
}

/**
 * The fused ranking, best first, as `Scored` so `selectChunks` can take it.
 *
 * `lexical` must already be thresholded at `MIN_SCORE` and sorted. Vector hits
 * under `VECTOR_MIN_SIMILARITY`, or naming a chunk this build does not have,
 * are dropped. A chunk in both rankings gets both contributions. With no
 * qualifying vector hit, the lexical ranking is returned unchanged, so the
 * service behaves exactly as it did before vectors existed whenever the
 * search is off, failing or finds nothing.
 */
export function fuseRankings(
  lexical: Scored[],
  vector: readonly VectorHit[],
  chunks: readonly Chunk[],
): Scored[] {
  const byId = new Map(chunks.map((chunk) => [chunk.id, chunk]));
  const hits = vector
    .filter(
      (hit) => hit.similarity >= VECTOR_MIN_SIMILARITY && byId.has(hit.chunkId),
    )
    .sort((a, b) => b.similarity - a.similarity);
  if (hits.length === 0) return lexical;

  const fused = new Map<string, Scored>();
  const add = (chunk: Chunk, rank: number) => {
    const entry = fused.get(chunk.id) ?? { chunk, score: 0 };
    entry.score += 1 / (RRF_K + rank);
    fused.set(chunk.id, entry);
  };

  const lexicalRanks = sharedRanks(lexical.map((s) => s.score));
  lexical.forEach((scored, i) => add(scored.chunk, lexicalRanks[i]));
  const vectorRanks = sharedRanks(hits.map((h) => h.similarity));
  hits.forEach((hit, i) => add(byId.get(hit.chunkId)!, vectorRanks[i]));

  // A stable sort: among equal fused scores, lexical order comes first, then
  // vector order - the order entries were inserted.
  return [...fused.values()].sort((a, b) => b.score - a.score);
}
