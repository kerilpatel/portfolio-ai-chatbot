/**
 * The search index's shape, shared by the indexer and the route so the two
 * cannot disagree about a field name or the API version.
 *
 * The index holds no text. Each document is a chunk id, a fingerprint of the
 * chunk's text, and its vector; the route maps a hit back to the chunk this
 * build already has in memory. That keeps the corpus in one place (the
 * repo), keeps the free tier's 50 MB nowhere near full, and means a stale
 * index can at worst point at a chunk - it can never put text in the prompt
 * that this build did not ship.
 */
import { EMBEDDING_DIMENSIONS } from "./embedding.ts";

/** REST API version for AI Search; GA, and the one the index was built on. */
export const SEARCH_API_VERSION = "2025-09-01";

export const DEFAULT_INDEX_NAME = "portfolio-corpus";

/**
 * Search document keys allow letters, digits, `_`, `-` and `=` only, and a
 * chunk id is `<document id>#<n>`. Document ids are kebab-case, so `_` is
 * free to stand in for `#`.
 */
export function documentKey(chunkId: string): string {
  return chunkId.replace("#", "_");
}

/**
 * Exhaustive KNN over cosine. With 17 chunks a graph index buys nothing, and
 * exhaustive search returns the exact nearest neighbours - the same ones the
 * eval computes in memory from the fixture - and on the free tier it does not
 * count against the vector index quota.
 */
export function indexDefinition(name: string) {
  return {
    name,
    fields: [
      { name: "id", type: "Edm.String", key: true, filterable: true },
      {
        name: "chunkId",
        type: "Edm.String",
        filterable: true,
        retrievable: true,
      },
      { name: "contentHash", type: "Edm.String", retrievable: true },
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
