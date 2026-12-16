import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";

import { ABOUT_ME } from "../src/lib/about-me.ts";
import { CORPUS } from "../src/lib/rag/corpus.ts";
import { GROUND_TRUTH_FILE, buildGroundTruth } from "./ground-truth.ts";

describe("eval ground truth", () => {
  // The judge grades against the committed file. If it drifts from the
  // source, the judge is checking answers against an owner the bot no longer
  // knows - and correct answers start failing as "invented".
  it("is up to date with about-me and the corpus", () => {
    assert.equal(
      readFileSync(GROUND_TRUTH_FILE, "utf8"),
      buildGroundTruth(),
      "eval/ground-truth.txt is stale - run `npm run eval:ground-truth`",
    );
  });

  it("carries the summary and every corpus document", () => {
    const text = buildGroundTruth();
    assert.ok(text.includes(ABOUT_ME.trim().slice(0, 80)));
    for (const doc of CORPUS) {
      assert.ok(text.includes(`== ${doc.title} ==`), doc.id);
    }
  });
});
