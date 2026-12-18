/**
 * Brings the search indexes in line with this build: the corpus vectors,
 * and the semantic cache's index.
 *
 * Idempotent, so the deploy workflow runs it on every deploy: it creates or
 * updates the index definition, uploads a vector for every current chunk, and
 * deletes documents for chunks that no longer exist. That also makes it the
 * recovery path if the free search service is ever deleted for inactivity -
 * recreate the service, deploy, and the index rebuilds itself.
 *
 * The vectors come from the committed fixture (`eval/embeddings.json`), not
 * from a fresh embedding call, so the index holds exactly what the eval
 * measured and this needs no Azure OpenAI credentials.
 *
 * Needs AZURE_SEARCH_ENDPOINT and an admin AZURE_SEARCH_API_KEY;
 * AZURE_SEARCH_INDEX_NAME defaults to portfolio-corpus. Prints counts only.
 *
 * Run:  npm run index:corpus
 */
import { fixtureSearch, readFixture } from "../eval/embeddings.ts";
import { chunkCorpus, contentHash } from "../src/lib/rag/chunk.ts";
import { CORPUS } from "../src/lib/rag/corpus.ts";
import {
  DEFAULT_INDEX_NAME,
  SEARCH_API_VERSION,
  documentKey,
  indexDefinition,
} from "../src/lib/rag/vector-index.ts";
import {
  DEFAULT_CACHE_INDEX_NAME,
  cacheIndexDefinition,
  purgeExpired,
  semanticCacheSettings,
} from "../src/lib/semantic-cache.ts";

const endpoint = process.env.AZURE_SEARCH_ENDPOINT?.replace(/\/+$/, "");
const key = process.env.AZURE_SEARCH_API_KEY;
const name = process.env.AZURE_SEARCH_INDEX_NAME || DEFAULT_INDEX_NAME;
if (!endpoint || !key) {
  console.error("Set AZURE_SEARCH_ENDPOINT and an admin AZURE_SEARCH_API_KEY.");
  process.exit(1);
}

async function call(method, path, body) {
  const response = await fetch(
    `${endpoint}${path}${path.includes("?") ? "&" : "?"}api-version=${SEARCH_API_VERSION}`,
    {
      method,
      headers: { "api-key": key, "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    },
  );
  if (!response.ok) {
    console.error(`${method} ${path.split("?")[0]}: HTTP ${response.status}`);
    console.error(await response.text());
    process.exit(1);
  }
  return response.status === 204 ? null : response.json();
}

const chunks = chunkCorpus(CORPUS);
const { vectorOf } = fixtureSearch(readFixture());

await call("PUT", `/indexes/${name}`, indexDefinition(name));

const documents = chunks.map((chunk) => ({
  "@search.action": "mergeOrUpload",
  id: documentKey(chunk.id),
  chunkId: chunk.id,
  contentHash: contentHash(chunk.text),
  vector: [...vectorOf(chunk.text)],
}));
const uploaded = await call("POST", `/indexes/${name}/docs/index`, {
  value: documents,
});
const failed = uploaded.value.filter((r) => !r.status);
if (failed.length > 0) {
  console.error(`upload: ${failed.length} document(s) rejected`);
  console.error(JSON.stringify(failed));
  process.exit(1);
}

const current = new Set(documents.map((d) => d.id));
const existing = await call(
  "GET",
  `/indexes/${name}/docs?search=*&$select=id&$top=1000`,
);
const stale = existing.value.map((d) => d.id).filter((id) => !current.has(id));
if (stale.length > 0) {
  await call("POST", `/indexes/${name}/docs/index`, {
    value: stale.map((id) => ({ "@search.action": "delete", id })),
  });
}

console.log(
  `${name}: ${documents.length} chunks uploaded, ${stale.length} stale removed.`,
);

// The semantic cache's index: created if missing, so a recreated search
// service gets both back from one deploy, and swept of expired replies -
// the one sweep that runs even when no visitor has come by in a while.
const cacheName =
  process.env.AZURE_SEARCH_CACHE_INDEX_NAME || DEFAULT_CACHE_INDEX_NAME;
await call("PUT", `/indexes/${cacheName}`, cacheIndexDefinition(cacheName));
const purged = await purgeExpired({ settings: semanticCacheSettings() });
console.log(`${cacheName}: ready, ${purged} expired replies deleted.`);
