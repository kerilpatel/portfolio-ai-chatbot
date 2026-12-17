import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { chunkCorpus } from "./chunk.ts";
import { CORPUS } from "./corpus.ts";
import { EMBEDDING_DIMENSIONS } from "./embedding.ts";
import { documentKey, indexDefinition } from "./vector-index.ts";

describe("search index shape", () => {
  const chunks = chunkCorpus(CORPUS);

  it("gives every chunk a key the search service accepts, uniquely", () => {
    const keys = chunks.map((chunk) => documentKey(chunk.id));
    for (const key of keys) assert.match(key, /^[A-Za-z0-9_\-=]+$/);
    assert.equal(new Set(keys).size, chunks.length);
  });

  it("sizes the vector field to the embedding the route sends", () => {
    const vector = indexDefinition("x").fields.find((f) => f.name === "vector");
    assert.equal(vector?.dimensions, EMBEDDING_DIMENSIONS);
  });
});
