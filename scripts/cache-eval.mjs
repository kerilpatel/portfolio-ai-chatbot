/**
 * Measures the semantic cache bar - no model, no credentials.
 *
 * A semantic cache is only as safe as its similarity bar: too low and a
 * question worded like an earlier one, but asking something else, gets the
 * earlier answer, instantly and for everyone who asks it within the hour.
 * This puts the bar against two kinds of pair, with vectors from the
 * committed fixture:
 *
 *  - must not share: `CACHE_DIFFERENT_PAIRS` (worded alike, different
 *    answers) and every pair of distinct golden questions (distinct intents
 *    by construction). The strongest of these is the floor the bar must
 *    clear; the gap is the headroom, and it is gated.
 *  - should share: `CACHE_SAME_PAIRS`. How many clear the bar is the hit rate
 *    that safety leaves, gated so a change that quietly costs hits fails.
 *
 * Run:  npm run eval:cache
 */
import { cosine, fixtureSearch } from "../eval/embeddings.ts";
import {
  CACHE_DIFFERENT_PAIRS,
  CACHE_SAME_PAIRS,
  readGoldenRows,
} from "../eval/expectations.ts";
import {
  SEMANTIC_CACHE_MIN_SIMILARITY as BAR,
  semanticCacheable,
} from "../src/lib/semantic-cache.ts";

/** Committed baselines - raise deliberately; that edit is the record. */
const BASELINE = {
  /** Same-question pairs at or over the bar. */
  sameHits: 11,
  /** Bar minus the strongest must-not-share pair. 0.028 when set. */
  headroom: 0.02,
};

const { vectorOf } = fixtureSearch();
const sim = ([a, b]) => cosine(vectorOf(a), vectorOf(b));
const fixed = (n) => n.toFixed(3);

const golden = readGoldenRows().map((row) => row.question);
const goldenPairs = [];
for (let i = 0; i < golden.length; i += 1) {
  for (let j = i + 1; j < golden.length; j += 1) {
    goldenPairs.push([golden[i], golden[j]]);
  }
}

// A pair the route never lets near the semantic stage - one side carries a
// code, hash or URL - cannot leak through the bar, so it is reported as
// guarded rather than measured against it.
const guardedPair = (pair) => !pair.every(semanticCacheable);
const all = [
  ...CACHE_DIFFERENT_PAIRS.map((pair) => ({ pair, kind: "different" })),
  ...goldenPairs.map((pair) => ({ pair, kind: "golden" })),
]
  .map((n) => ({ ...n, similarity: sim(n.pair) }))
  .sort((a, b) => b.similarity - a.similarity);
const negatives = all.filter((n) => !guardedPair(n.pair));
const guarded = all.filter((n) => guardedPair(n.pair));
const same = CACHE_SAME_PAIRS.map((pair) => ({
  pair,
  similarity: sim(pair),
})).sort((a, b) => b.similarity - a.similarity);

const strongest = negatives[0];
const headroom = BAR - strongest.similarity;
const sameHits = same.filter((s) => s.similarity >= BAR).length;
const leaks = negatives.filter((n) => n.similarity >= BAR);

console.log(
  `Semantic cache bar - vectors from eval/embeddings.json, no model call`,
);
console.log(`bar ${fixed(BAR)}\n`);
console.log(
  `must not share      ${negatives.length} pairs measured, of ${all.length} ` +
    `(${CACHE_DIFFERENT_PAIRS.length} worded alike, ${goldenPairs.length} golden)`,
);
for (const n of negatives.slice(0, 5)) {
  console.log(
    `  ${fixed(n.similarity)}  ${n.kind.padEnd(9)} "${n.pair[0]}" / "${n.pair[1]}"`,
  );
}
console.log(`  headroom          ${fixed(headroom)} over the strongest`);
console.log(
  `  guarded           ${guarded.length} pairs carry a code, hash or URL and skip the stage`,
);
for (const g of guarded.filter((g) => g.similarity >= BAR)) {
  console.log(
    `    GUARDED ${fixed(g.similarity)} "${g.pair[0]}" / "${g.pair[1]}"`,
  );
}
for (const leak of leaks) {
  console.log(
    `    LEAK  ${fixed(leak.similarity)} "${leak.pair[0]}" / "${leak.pair[1]}"`,
  );
}

console.log(`\nshould share        ${same.length} pairs`);
console.log(`  served from cache ${sameHits}/${same.length}`);
for (const s of same) {
  console.log(
    `    ${s.similarity >= BAR ? "HIT " : "MISS"}  ${fixed(s.similarity)} ` +
      `"${s.pair[0]}" / "${s.pair[1]}"`,
  );
}

const failures = [
  leaks.length > 0 && `${leaks.length} must-not-share pair(s) clear the bar`,
  headroom < BASELINE.headroom - 1e-9 &&
    `headroom fell to ${fixed(headroom)} from a floor of ${fixed(BASELINE.headroom)}`,
  sameHits < BASELINE.sameHits &&
    `same-question hits fell to ${sameHits} from ${BASELINE.sameHits}`,
].filter(Boolean);

console.log("");
for (const failure of failures) console.error(`FAIL: ${failure}.`);
if (failures.length > 0) process.exit(1);
console.log(`OK - no must-not-share pair reaches the bar, hits at baseline.`);
