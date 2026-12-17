import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { contentHash } from "../src/lib/rag/chunk.ts";
import {
  EMBEDDING_DIMENSIONS,
  EMBEDDING_MODEL,
  cosine,
  decodeVector,
  encodeVector,
  fixtureTexts,
  readFixture,
} from "./embeddings.ts";

const REGENERATE =
  "run `npm run eval:embeddings` and commit eval/embeddings.json";

describe("embeddings fixture", () => {
  const fixture = readFixture();

  it("was built with the configured model and size", () => {
    assert.equal(fixture.model, EMBEDDING_MODEL, REGENERATE);
    assert.equal(fixture.dimensions, EMBEDDING_DIMENSIONS, REGENERATE);
  });

  it("has a vector for every chunk and eval question, and nothing else", () => {
    // An edited chunk or question changes its hash, so it shows up here as
    // missing - the vector it had described the old text.
    const wanted = new Set(fixtureTexts().map(contentHash));
    const missing = [...wanted].filter((key) => !(key in fixture.vectors));
    const extra = Object.keys(fixture.vectors).filter(
      (key) => !wanted.has(key),
    );
    assert.deepEqual(missing, [], `missing vectors - ${REGENERATE}`);
    assert.deepEqual(extra, [], `unused vectors - ${REGENERATE}`);
  });

  it("decodes every vector to the configured size", () => {
    for (const encoded of Object.values(fixture.vectors)) {
      const vector = decodeVector(encoded);
      assert.equal(vector.length, EMBEDDING_DIMENSIONS);
      assert.ok(Math.abs(cosine(vector, vector) - 1) < 1e-5);
    }
  });

  it("round-trips a vector through its encoding", () => {
    const vector = [0.25, -0.5, 0.125, 1];
    assert.deepEqual([...decodeVector(encodeVector(vector))], vector);
  });
});
