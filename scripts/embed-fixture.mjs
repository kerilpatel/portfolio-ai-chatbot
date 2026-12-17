/**
 * Regenerates `eval/embeddings.json`, the vectors the retrieval eval and the
 * search index are built from. See `eval/embeddings.ts` for why they are
 * committed rather than computed on the fly.
 *
 * Only texts without a vector are sent: an unchanged chunk keeps the vector
 * it has, so regenerating after one edit moves one entry in the diff, not
 * all of them. Vectors no text needs any more are dropped.
 *
 * Needs AZURE_OPENAI_ENDPOINT, AZURE_OPENAI_API_KEY and
 * AZURE_OPENAI_EMBEDDING_DEPLOYMENT, read from `.env.local` by the npm script.
 * The whole fixture costs about 2,000 tokens to build - well under a paisa.
 *
 * Run:  npm run eval:embeddings
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs";

import {
  EMBEDDING_DIMENSIONS,
  EMBEDDING_MODEL,
  FIXTURE_URL,
  encodeVector,
  fixtureTexts,
} from "../eval/embeddings.ts";
import { contentHash } from "../src/lib/rag/chunk.ts";

const BATCH = 64;

const { AZURE_OPENAI_ENDPOINT, AZURE_OPENAI_API_KEY } = process.env;
const deployment = process.env.AZURE_OPENAI_EMBEDDING_DEPLOYMENT;
if (!AZURE_OPENAI_ENDPOINT || !AZURE_OPENAI_API_KEY || !deployment) {
  console.error(
    "Set AZURE_OPENAI_ENDPOINT, AZURE_OPENAI_API_KEY and " +
      "AZURE_OPENAI_EMBEDDING_DEPLOYMENT (for example in .env.local).",
  );
  process.exit(1);
}

const previous = existsSync(FIXTURE_URL)
  ? JSON.parse(readFileSync(FIXTURE_URL, "utf8"))
  : null;
// A different model or size invalidates every vector, not just new ones.
const reusable =
  previous?.model === EMBEDDING_MODEL &&
  previous?.dimensions === EMBEDDING_DIMENSIONS
    ? previous.vectors
    : {};

const texts = fixtureTexts();
const vectors = {};
const missing = [];
for (const text of texts) {
  const key = contentHash(text);
  if (reusable[key]) vectors[key] = reusable[key];
  else missing.push(text);
}

let tokens = 0;
for (let i = 0; i < missing.length; i += BATCH) {
  const batch = missing.slice(i, i + BATCH);
  const response = await fetch(
    `${AZURE_OPENAI_ENDPOINT.replace(/\/+$/, "")}/openai/v1/embeddings`,
    {
      method: "POST",
      headers: {
        "api-key": AZURE_OPENAI_API_KEY,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        model: deployment,
        input: batch,
        dimensions: EMBEDDING_DIMENSIONS,
      }),
    },
  );
  if (!response.ok) {
    // The body names the problem (deployment, quota) and never echoes the key.
    console.error(`embeddings: HTTP ${response.status}`);
    console.error(await response.text());
    process.exit(1);
  }
  const json = await response.json();
  tokens += json.usage?.total_tokens ?? 0;
  for (const item of json.data) {
    vectors[contentHash(batch[item.index])] = encodeVector(item.embedding);
  }
}

const sorted = Object.fromEntries(
  Object.entries(vectors).sort(([a], [b]) => a.localeCompare(b)),
);
writeFileSync(
  FIXTURE_URL,
  JSON.stringify(
    {
      model: EMBEDDING_MODEL,
      dimensions: EMBEDDING_DIMENSIONS,
      vectors: sorted,
    },
    null,
    2,
  ) + "\n",
);

const dropped = Object.keys(reusable).filter((key) => !(key in sorted)).length;
console.log(
  `${texts.length} texts: ${texts.length - missing.length} reused, ` +
    `${missing.length} embedded (${tokens} tokens), ${dropped} dropped.`,
);
