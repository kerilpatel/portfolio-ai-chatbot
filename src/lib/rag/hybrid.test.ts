import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { type Chunk, chunkCorpus } from "./chunk.ts";
import { CORPUS } from "./corpus.ts";
import {
  RRF_K,
  VECTOR_MIN_SIMILARITY,
  type VectorHit,
  fuseRankings,
} from "./hybrid.ts";
import {
  MIN_SCORE,
  retrieve,
  retrieveForTurn,
  scoreChunks,
} from "./retrieve.ts";

const CHUNKS = chunkCorpus(CORPUS);
const lexical = (query: string) =>
  scoreChunks(query, CHUNKS).filter((s) => s.score >= MIN_SCORE);
const hit = (chunkId: string, similarity = 0.5): VectorHit => ({
  chunkId,
  similarity,
});
const ids = (chunks: Chunk[]) => chunks.map((c) => c.id);

describe("fuseRankings", () => {
  it("returns the lexical ranking untouched when no vector hit qualifies", () => {
    const ranked = lexical("What was your CGPA?");
    assert.equal(fuseRankings(ranked, [], CHUNKS), ranked);
    const under = [hit("skills-detail#0", VECTOR_MIN_SIMILARITY - 0.001)];
    assert.equal(fuseRankings(ranked, under, CHUNKS), ranked);
  });

  it("drops hits naming a chunk this build does not have", () => {
    // A stale index after a corpus edit: the id no longer exists locally, so
    // there is no text to send and the hit must not count.
    assert.deepEqual(fuseRankings([], [hit("gone#9", 0.9)], CHUNKS), []);
  });

  it("retrieves from vectors alone when no word matches", () => {
    const question = "Which universities did you study at?";
    assert.deepEqual(retrieve(question, CHUNKS), []);
    assert.deepEqual(
      ids(retrieve(question, CHUNKS, [hit("education-detail#0")])),
      ["education-detail#0"],
    );
  });

  it("ranks a chunk both rankings found above one only lexical found", () => {
    // Both Manjunath chunks tie at the top, so the first chunk scoring below
    // them holds shared lexical rank 3.
    const ranked = lexical("What did your manager at Zebra say about you?");
    const at = ranked.findIndex((s) => s.score < ranked[0].score);
    assert.equal(at, 2);
    const third = ranked[at].chunk.id;
    const fused = fuseRankings(ranked, [hit(third)], CHUNKS);
    assert.equal(fused[0].chunk.id, third);
    assert.equal(fused[0].score, 1 / (RRF_K + 3) + 1 / (RRF_K + 1));
  });

  it("keeps lexical ties tied, so the breadth tie-break still fires", () => {
    // Ten reference chunks score exactly 1.000. Shared ranks keep their
    // fused scores equal unless a vector hit genuinely separates them.
    const ranked = lexical("What do your references say about you?");
    const tied = ranked.filter((s) => s.score === ranked[0].score);
    assert.ok(tied.length > 3);
    const fused = fuseRankings(ranked, [hit("skills-detail#0")], CHUNKS);
    const scores = new Set(
      fused
        .filter((s) => tied.some((t) => t.chunk === s.chunk))
        .map((s) => s.score),
    );
    assert.equal(scores.size, 1);
    const sent = retrieve("What do your references say about you?", CHUNKS, [
      hit("skills-detail#0"),
    ]);
    assert.equal(new Set(sent.map((c) => c.documentId)).size, sent.length);
  });
});

describe("retrieveForTurn with vectors", () => {
  const history = [
    { role: "user" as const, content: "Who issued your AWS certification?" },
    { role: "assistant" as const, content: "Amazon Web Services." },
  ];

  it("does not widen when vectors alone answer the question", () => {
    const result = retrieveForTurn("Any prizes?", history, CHUNKS, {
      direct: [hit("achievement-secure-code-warrior#0")],
      widened: [hit("certifications-detail#0")],
    });
    assert.equal(result.usedHistory, false);
    assert.deepEqual(ids(result.chunks), ["achievement-secure-code-warrior#0"]);
  });

  it("uses the widened hits only when the direct query finds nothing", () => {
    const result = retrieveForTurn("When was that?", history, CHUNKS, {
      direct: [],
      widened: [hit("certifications-detail#0")],
    });
    assert.equal(result.usedHistory, true);
    assert.ok(ids(result.chunks).includes("certifications-detail#0"));
  });
});
