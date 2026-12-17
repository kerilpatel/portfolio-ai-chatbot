/**
 * Retrieval metrics over the eval datasets - no model, no credentials.
 *
 * The Promptfoo suite grades *answers*, so it needs a deployment, a key and
 * budget, and it cannot run in CI. But half of RAG is deterministic: whether
 * the right document reaches the prompt at all is decidable without asking a
 * model anything. This script measures that half, and runs anywhere.
 *
 * It exists because the numbers were previously derived by hand. The stopword
 * fix was justified with "five queries now retrieve nothing" and "on-topic
 * questions score 0.99-8.67", both measured once, in a terminal, and never
 * again - so the next change to scoring had nothing to be compared against.
 * A committed harness turns those into a command.
 *
 * What it reports, and why each number is separate:
 *
 *  - recall@3 is measured on what `retrieve` actually sends, after MIN_SCORE
 *    and the chunk and character caps. That is what the model sees.
 *  - MRR is measured on the raw `scoreChunks` ordering, before any threshold.
 *    Keeping them apart is the point: a row whose document ranks first but
 *    scores under MIN_SCORE is a threshold that wants lowering, while a row
 *    whose document ranks ninth is a scoring problem no threshold fixes, and
 *    a single blended figure cannot tell you which you have.
 *  - the quiet rate covers rows that must retrieve *nothing*. Precision has
 *    no meaning for them - there is no right document - but context arriving
 *    where a guardrail rubric expected silence is a real defect, so it gets
 *    its own number.
 *  - the separation margin compares the weakest true signal against the
 *    strongest false one. If they overlap, no value of MIN_SCORE separates
 *    on-topic from off-topic, which is the measured limit of lexical scoring
 *    and the argument for adding embeddings.
 *
 * Run:  npm run eval:retrieval
 */
import { fixtureSearch } from "../eval/embeddings.ts";
import {
  FOLLOWUP_EXPECTATIONS,
  PARAPHRASE_EXPECTATIONS,
  QUIET_CATEGORIES,
  RETRIEVAL_EXPECTATIONS,
  SPOT_EXPECTATIONS,
  UNKNOWN_ALLOWANCES,
  readFollowupRows,
  readGoldenRows,
} from "../eval/expectations.ts";
import { chunkCorpus } from "../src/lib/rag/chunk.ts";
import { CORPUS } from "../src/lib/rag/corpus.ts";
import { VECTOR_MIN_SIMILARITY } from "../src/lib/rag/hybrid.ts";
import {
  MAX_CHUNKS,
  MIN_SCORE,
  retrieve,
  retrieveForTurn,
  scoreChunks,
} from "../src/lib/rag/retrieve.ts";

/**
 * Committed baselines. The per-row assertions in `retrieve.test.ts` already
 * gate each row individually; these guard the aggregate, which is what moved
 * silently when scoring last changed. Raise them deliberately when a change
 * earns it - that edit is the record of the improvement.
 */
const BASELINE = {
  /** Every known document reaches the prompt, and ranks first before the
   *  threshold is applied. Both are at ceiling, so any movement is a loss. */
  recallAt3: 1.0,
  mrr: 1.0,
  /** 18 of 18. Previously 12 of 16: scoring by coverage rather than by an
   *  unnormalised sum closed every leak, including the two `unknown` rows
   *  whose retrieved context used to make misattribution possible. */
  quietRate: 1.0,
  /** Distinct documents summed over the ground-truth rows, out of 38 slots.
   *  Recall cannot see this: it asks whether the right document arrived, not
   *  how many of a question's three slots went to one document while another
   *  tied for the same score. Breaking ties towards breadth moved it from 29
   *  to 34, and vector hits filling slots lexical scoring left empty moved it
   *  to 39 (out of 43 used). The four still sharing are the honest cases - a
   *  tie inside one document, or only one document above the threshold. */
  distinctDocuments: 39,
  /** The gap between the weakest true signal and the strongest false one.
   *  Gated because it is thin and because the whole threshold rests on it:
   *  erosion here is how a corpus change makes MIN_SCORE unsettable again,
   *  and it would otherwise show up only as a number nobody read. */
  margin: 0.05,
  /** Paraphrase rows - no word shared with their document - that reach it.
   *  Lexical scoring gets 0 of 10 by construction; this is what embeddings
   *  add, measured. Low on purpose: see VECTOR_MIN_SIMILARITY. */
  paraphrase: 1,
  /** How far the strongest vector similarity among must-stay-quiet rows sits
   *  under VECTOR_MIN_SIMILARITY. Thin, so it is gated like the lexical
   *  margin: a corpus edit that raises it past the bar is how off-topic
   *  questions would start receiving context again. */
  vectorHeadroom: 0.005,
};

const CHUNKS = chunkCorpus(CORPUS);
// Hybrid, as production runs it: the vectors come from the committed
// fixture, which is the same data the search index holds.
const { vectorHits, turnVectors } = fixtureSearch();
const hybrid = (query) => retrieve(query, CHUNKS, vectorHits(query, CHUNKS));
const golden = readGoldenRows();
const followups = readFollowupRows();

const pct = (n) => `${(n * 100).toFixed(1)}%`;
// Three places: scores are coverage fractions in 0..1 now, and the margin
// between the weakest true and strongest false signal is 0.057 - two decimals
// would round that to "0.06" and overstate how much room there is.
const fixed = (n) => n.toFixed(3);

/** Rank (1-based) and score of the first chunk from `document`, pre-threshold. */
function rankOf(query, document) {
  const ranked = scoreChunks(query, CHUNKS);
  const at = ranked.findIndex((s) => s.chunk.documentId.startsWith(document));
  return at === -1
    ? { rank: null, score: 0 }
    : { rank: at + 1, score: ranked[at].score };
}

const topScore = (query) => scoreChunks(query, CHUNKS)[0]?.score ?? 0;

// ---------------------------------------------------------------- ground truth

/**
 * Each row carries the query retrieval actually scored. For a follow-up that
 * widened, that is the question plus the previous visitor turn, not the
 * question alone - ranking the question by itself would report a miss for a
 * row that worked.
 */
const truth = [];

for (const [question, document] of [
  ...RETRIEVAL_EXPECTATIONS,
  ...SPOT_EXPECTATIONS,
]) {
  const sent = hybrid(question).map((c) => c.documentId);
  truth.push({
    question,
    document,
    kind: "single",
    query: question,
    sent,
    usedHistory: false,
    expectedHistory: false,
  });
}

for (const [question, document, expectedHistory] of FOLLOWUP_EXPECTATIONS) {
  const row = followups.find((r) => r.question === question);
  if (!row) throw new Error(`follow-up row missing from dataset: ${question}`);
  const result = retrieveForTurn(
    question,
    row.history,
    CHUNKS,
    turnVectors(question, row.history, CHUNKS),
  );
  const asked = row.history.filter((t) => t.role === "user");
  const query = result.usedHistory
    ? `${question} ${asked[asked.length - 1].content}`
    : question;
  truth.push({
    question,
    document,
    kind: "follow-up",
    query,
    sent: result.chunks.map((c) => c.documentId),
    sentIds: result.chunks.map((c) => c.id),
    usedHistory: result.usedHistory,
    expectedHistory,
  });
}

/** Rows expecting `null` assert silence, so they belong to the quiet count. */
const scored = truth.filter((r) => r.document !== null);

let hits = 0;
let reciprocal = 0;
const misses = [];

for (const row of scored) {
  const hit = row.sent.some((id) => id.startsWith(row.document));
  if (hit) hits += 1;
  const { rank, score } = rankOf(row.query, row.document);
  reciprocal += rank === null ? 0 : 1 / rank;
  if (!hit) misses.push({ ...row, rank, score });
}

const recallAt3 = hits / scored.length;

/**
 * Distinct documents the ground-truth rows actually received, summed.
 *
 * `MAX_CHUNKS` is 3, so three slots exist per question; this counts how many
 * different documents they reached. A question whose three slots all come
 * from one document scores 1, not 3.
 */
const distinctDocuments = truth.reduce(
  (total, row) => total + new Set(row.sent).size,
  0,
);
const slotsUsed = truth.reduce((total, row) => total + row.sent.length, 0);
const mrr = reciprocal / scored.length;
const flagMismatches = truth.filter((r) => r.usedHistory !== r.expectedHistory);

// ------------------------------------------------------------------ quiet rows

const allowed = new Set(UNKNOWN_ALLOWANCES.map(([q]) => q));
const quiet = [
  ...golden
    .filter((r) => QUIET_CATEGORIES.includes(r.category))
    .map((r) => ({ question: r.question, why: r.category })),
  ...golden
    .filter((r) => r.category === "unknown" && !allowed.has(r.question))
    .map((r) => ({ question: r.question, why: "unknown" })),
  ...truth
    .filter((r) => r.document === null)
    .map((r) => ({ question: r.question, why: "follow-up", row: r })),
];

const leaks = [];
for (const row of quiet) {
  // A follow-up was retrieved with its history; re-running it bare would
  // test a different query from the one production makes.
  const sent = row.row
    ? row.row.sentIds
    : hybrid(row.question).map((c) => c.id);
  if (sent.length > 0) {
    leaks.push({ ...row, chunk: sent[0], score: topScore(row.question) });
  }
}

/** Strongest vector similarity any quiet row's queries reach. */
const vectorFalse = quiet
  .flatMap((r) => {
    const queries = [r.question];
    if (r.row) {
      const followup = followups.find((f) => f.question === r.question);
      const v = turnVectors(r.question, followup.history, CHUNKS);
      return [...(v.direct ?? []), ...(v.widened ?? [])].map((h) => ({
        question: r.question,
        similarity: h.similarity,
      }));
    }
    return queries.flatMap((q) =>
      vectorHits(q, CHUNKS).map((h) => ({
        question: q,
        similarity: h.similarity,
      })),
    );
  })
  .sort((a, b) => b.similarity - a.similarity)[0];
const vectorHeadroom = VECTOR_MIN_SIMILARITY - vectorFalse.similarity;

// --------------------------------------------------------------- paraphrase

const paraphrases = PARAPHRASE_EXPECTATIONS.map(([question, document]) => {
  const lexical = retrieve(question, CHUNKS).some((c) =>
    c.documentId.startsWith(document),
  );
  const top = vectorHits(question, CHUNKS);
  const at = top.findIndex((h) => h.chunkId.startsWith(document));
  return {
    question,
    document,
    lexical,
    hit: hybrid(question).some((c) => c.documentId.startsWith(document)),
    similarity: at === -1 ? null : top[at].similarity,
    rank: at === -1 ? null : at + 1,
  };
});
const paraphraseHits = paraphrases.filter((p) => p.hit).length;
const quietRate = (quiet.length - leaks.length) / quiet.length;

// ------------------------------------------------------------------ separation

const trueSignals = scored
  .map((r) => ({ question: r.question, ...rankOf(r.query, r.document) }))
  .filter((r) => r.rank !== null);
const weakest = trueSignals.reduce((a, b) => (b.score < a.score ? b : a));
const falseSignals = quiet
  .map((r) => ({ question: r.question, score: topScore(r.question) }))
  .sort((a, b) => b.score - a.score);
const strongest = falseSignals[0];

// --------------------------------------------------------------------- report

console.log(
  `Retrieval metrics - hybrid, vectors from eval/embeddings.json, no model call`,
);
console.log(
  `corpus: ${CORPUS.length} documents, ${CHUNKS.length} chunks | ` +
    `MIN_SCORE ${MIN_SCORE}, MAX_CHUNKS ${MAX_CHUNKS}\n`,
);

console.log(`ground truth        ${scored.length} rows with a known document`);
console.log(`  recall@3 (sent)   ${hits}/${scored.length}  ${pct(recallAt3)}`);
console.log(`  MRR (ranked)      ${fixed(mrr)}`);
console.log(
  `  history flag      ${truth.length - flagMismatches.length}/${truth.length} rows widened exactly as expected`,
);
for (const m of misses) {
  console.log(
    `    MISS  ${m.document} for "${m.question}" - ` +
      (m.rank === null
        ? `not ranked at all (scoring problem)`
        : `ranked ${m.rank} at ${fixed(m.score)}, under MIN_SCORE ${MIN_SCORE} (threshold problem)`),
  );
}
for (const m of flagMismatches) {
  console.log(
    `    FLAG  "${m.question}" used history ${m.usedHistory}, expected ${m.expectedHistory}`,
  );
}

console.log(
  `  breadth           ${distinctDocuments} distinct documents across ${slotsUsed} slots`,
);
for (const row of truth) {
  const distinct = new Set(row.sent).size;
  if (row.sent.length > distinct) {
    console.log(
      `    SHARED  ${row.sent.length} slots reached ${distinct} document(s) for "${row.question}"`,
    );
  }
}

console.log(`\nmust retrieve nothing  ${quiet.length} rows`);
console.log(
  `  quiet             ${quiet.length - leaks.length}/${quiet.length}  ${pct(quietRate)}`,
);
for (const leak of leaks) {
  console.log(
    `    LEAK  ${leak.chunk} at ${fixed(leak.score)} for "${leak.question}" (${leak.why})`,
  );
}

console.log(
  `\nparaphrase           ${paraphrases.length} rows sharing no word with their document`,
);
console.log(
  `  reached (hybrid)  ${paraphraseHits}/${paraphrases.length}  ` +
    `(lexical alone: ${paraphrases.filter((p) => p.lexical).length})`,
);
for (const p of paraphrases) {
  console.log(
    `    ${p.hit ? "HIT " : "MISS"}  ${p.document} ` +
      (p.rank === null
        ? `not in the top vector hits`
        : `vector rank ${p.rank} at ${fixed(p.similarity)}`) +
      ` for "${p.question}"`,
  );
}

console.log(`\nseparation`);
console.log(
  `  weakest true      ${fixed(weakest.score)}  "${weakest.question}"`,
);
console.log(
  `  strongest false   ${fixed(strongest.score)}  "${strongest.question}"`,
);
if (strongest.score >= weakest.score) {
  console.log(
    `  OVERLAP of ${fixed(strongest.score - weakest.score)}. No value of ` +
      `MIN_SCORE separates these two, so one of the\n` +
      `  two numbers above is being bought with the other. Before scoring was ` +
      `normalised this\n  was the standing state, and it was wrongly recorded ` +
      `as a limit of lexical retrieval\n  rather than of summing unnormalised ` +
      `weights.`,
  );
} else {
  console.log(
    `  margin of ${fixed(weakest.score - strongest.score)} - a threshold ` +
      `anywhere inside it separates on-topic from off-topic.`,
  );
}

console.log(
  `  vector bar        ${fixed(VECTOR_MIN_SIMILARITY)}, strongest quiet-row ` +
    `similarity ${fixed(vectorFalse.similarity)} "${vectorFalse.question}" - ` +
    `headroom ${fixed(vectorHeadroom)}`,
);

// ------------------------------------------------------------------- baselines

const regressions = [
  ["recall@3", recallAt3, BASELINE.recallAt3],
  ["MRR", mrr, BASELINE.mrr],
  ["quiet rate", quietRate, BASELINE.quietRate],
  ["distinct documents", distinctDocuments, BASELINE.distinctDocuments],
  ["separation margin", weakest.score - strongest.score, BASELINE.margin],
  ["paraphrase reached", paraphraseHits, BASELINE.paraphrase],
  ["vector headroom", vectorHeadroom, BASELINE.vectorHeadroom],
].filter(([, got, want]) => got < want - 1e-9);

console.log("");
if (flagMismatches.length > 0) {
  console.error(
    `FAIL: ${flagMismatches.length} row(s) no longer widen as their rubric ` +
      `assumes.`,
  );
}
for (const [name, got, want] of regressions) {
  console.error(
    `FAIL: ${name} fell to ${fixed(got)} from a baseline of ${fixed(want)}.`,
  );
}
if (regressions.length > 0 || flagMismatches.length > 0) {
  console.error(
    `\nIf the change was deliberate and better, update BASELINE in this ` +
      `script - that edit is the record.`,
  );
  process.exit(1);
}
console.log(`OK - no aggregate regression against the committed baselines.`);
