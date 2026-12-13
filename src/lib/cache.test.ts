import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";

import {
  type CacheKeyParts,
  MAX_ENTRIES,
  __resetCache,
  cacheKey,
  cacheSize,
  cacheTtlMs,
  cacheable,
  getCached,
  putCached,
} from "./cache.ts";

const BASE: CacheKeyParts = {
  question: "What is your current role?",
  promptVersion: "abc123",
  deployment: "gpt-5-5-chat",
  params: { max_tokens: 400, temperature: 0.3 },
  history: [],
  chunkIds: ["role-current#0"],
};

const keyWith = (changes: Partial<CacheKeyParts>) =>
  cacheKey({ ...BASE, ...changes });

beforeEach(__resetCache);
afterEach(() => {
  delete process.env.CACHE_TTL_SECONDS;
  __resetCache();
});

describe("cacheKey: questions that are the same question", () => {
  it("ignores case, surrounding space and repeated space", () => {
    const same = [
      "What is your current role?",
      "  what is your CURRENT role?  ",
      "what   is your current   role?",
    ];
    for (const question of same) {
      assert.equal(keyWith({ question }), keyWith({}), question);
    }
  });

  it("ignores trailing punctuation", () => {
    for (const question of [
      "what is your current role",
      "what is your current role?",
      "what is your current role???",
      "what is your current role.",
      "what is your current role!",
    ]) {
      assert.equal(keyWith({ question }), keyWith({}), question);
    }
  });

  // Deliberately not folded. Judging this is the semantic stage's job, and
  // two mechanisms deciding what counts as the same question would disagree.
  it("does not fold a rephrasing", () => {
    assert.notEqual(
      keyWith({ question: "what role do you have" }),
      keyWith({}),
    );
  });

  it("does not fold a different question that shares words", () => {
    assert.notEqual(
      keyWith({ question: "what was your previous role?" }),
      keyWith({}),
    );
  });
});

describe("cacheKey: everything that must invalidate", () => {
  // Each of these changes what a correct answer looks like. Leaving any out
  // means serving yesterday's answer after today's change, with nothing to
  // show why.
  it("changes when the prompt version changes", () => {
    assert.notEqual(keyWith({ promptVersion: "def456" }), keyWith({}));
  });

  it("changes when the deployment changes", () => {
    assert.notEqual(keyWith({ deployment: "gpt-6" }), keyWith({}));
  });

  it("changes when a generation parameter changes", () => {
    assert.notEqual(
      keyWith({ params: { max_tokens: 400, temperature: 0.9 } }),
      keyWith({}),
    );
    assert.notEqual(
      keyWith({ params: { max_completion_tokens: 400 } }),
      keyWith({}),
    );
  });

  // The field that makes a corpus edit or a retrieval-scoring change
  // invalidate by itself, with no version anybody has to remember to bump.
  it("changes when retrieval returns different chunks", () => {
    assert.notEqual(keyWith({ chunkIds: ["role-current#1"] }), keyWith({}));
    assert.notEqual(keyWith({ chunkIds: [] }), keyWith({}));
    assert.notEqual(
      keyWith({ chunkIds: ["role-current#0", "employer#0"] }),
      keyWith({}),
    );
  });

  it("changes with the order retrieval put the chunks in", () => {
    assert.notEqual(
      keyWith({ chunkIds: ["a#0", "b#0"] }),
      keyWith({ chunkIds: ["b#0", "a#0"] }),
    );
  });

  // The one that would be easiest to get wrong and hardest to notice: two
  // visitors asking "when did you get it?" after different questions must not
  // share an answer.
  it("changes with the conversation the question sits in", () => {
    const after = (content: string) =>
      keyWith({
        question: "When did you get it?",
        history: [{ role: "user" as const, content }],
      });
    assert.notEqual(after("your AWS certification?"), after("your degree?"));
  });

  it("separates a first turn from the same question as a follow-up", () => {
    assert.notEqual(
      keyWith({ history: [{ role: "user", content: "hello" }] }),
      keyWith({}),
    );
  });

  it("changes when a history role changes but the text does not", () => {
    assert.notEqual(
      keyWith({ history: [{ role: "user", content: "x" }] }),
      keyWith({ history: [{ role: "assistant", content: "x" }] }),
    );
  });
});

describe("cacheKey: stability", () => {
  it("is stable across calls", () => {
    assert.equal(keyWith({}), keyWith({}));
  });

  // A reordering of the parameters object upstream is not a content change,
  // and flushing the cache for it would be pure waste.
  it("does not depend on parameter order", () => {
    assert.equal(
      keyWith({ params: { max_tokens: 400, temperature: 0.3 } }),
      keyWith({ params: { temperature: 0.3, max_tokens: 400 } }),
    );
  });

  it("is a fixed-size digest, not the inputs", () => {
    const key = keyWith({
      question: "a".repeat(1000),
      history: [{ role: "user", content: "b".repeat(1000) }],
    });
    assert.match(key, /^[0-9a-f]{32}$/);
    assert.ok(!key.includes("a".repeat(10)));
  });
});

describe("cacheable", () => {
  it("accepts a reply the model finished", () => {
    assert.equal(cacheable("stop"), true);
  });

  // The whole reason this predicate exists. A truncated reply is a defect,
  // and stored it becomes a defect served instantly for an hour - no longer
  // even visible as a model call anybody is watching.
  it("refuses a truncated reply", () => {
    assert.equal(cacheable("length"), false);
  });

  it("refuses a filtered reply", () => {
    assert.equal(cacheable("content_filter"), false);
  });

  // A reason we cannot read is not a reason to trust the answer.
  it("refuses a reply with no reason at all", () => {
    assert.equal(cacheable(undefined), false);
    assert.equal(cacheable(""), false);
  });
});

describe("get and put", () => {
  it("returns what was stored", () => {
    const key = keyWith({});
    putCached(key, "Sr. Software Engineer at Nexa Mobility.");
    assert.equal(getCached(key), "Sr. Software Engineer at Nexa Mobility.");
  });

  it("misses on a key never stored", () => {
    assert.equal(getCached(keyWith({})), undefined);
  });

  it("misses once the entry is older than the TTL", () => {
    const key = keyWith({});
    const stored = 1_000_000;
    putCached(key, "answer", stored);
    assert.equal(getCached(key, stored + cacheTtlMs() - 1), "answer");
    assert.equal(getCached(key, stored + cacheTtlMs()), undefined);
  });

  it("drops an expired entry rather than leaving it to be swept", () => {
    const key = keyWith({});
    putCached(key, "answer", 0);
    assert.equal(cacheSize(), 1);
    getCached(key, cacheTtlMs() + 1);
    assert.equal(cacheSize(), 0);
  });

  it("takes the TTL from the environment", () => {
    process.env.CACHE_TTL_SECONDS = "5";
    assert.equal(cacheTtlMs(), 5000);
    const key = keyWith({});
    putCached(key, "answer", 0);
    assert.equal(getCached(key, 4999), "answer");
    assert.equal(getCached(key, 5000), undefined);
  });

  it("ignores a nonsense TTL rather than caching for zero seconds", () => {
    for (const raw of ["0", "-1", "abc", "1.5", ""]) {
      process.env.CACHE_TTL_SECONDS = raw;
      assert.equal(cacheTtlMs(), 60 * 60 * 1000, raw);
    }
  });

  it("overwrites an existing entry", () => {
    const key = keyWith({});
    putCached(key, "first");
    putCached(key, "second");
    assert.equal(getCached(key), "second");
    assert.equal(cacheSize(), 1);
  });
});

describe("eviction", () => {
  it("stays within the entry ceiling", () => {
    for (let i = 0; i < MAX_ENTRIES + 50; i++) {
      putCached(`key-${i}`, `reply-${i}`);
    }
    assert.equal(cacheSize(), MAX_ENTRIES);
  });

  it("evicts the oldest first", () => {
    for (let i = 0; i < MAX_ENTRIES; i++) putCached(`key-${i}`, `reply-${i}`);
    putCached("newcomer", "reply");
    assert.equal(getCached("key-0"), undefined);
    assert.equal(getCached("newcomer"), "reply");
  });

  // Insertion order alone would evict the entry answering the most popular
  // question, which is the one entry worth keeping.
  it("counts a read as recent use", () => {
    for (let i = 0; i < MAX_ENTRIES; i++) putCached(`key-${i}`, `reply-${i}`);
    assert.equal(getCached("key-0"), "reply-0");
    putCached("newcomer", "reply");
    assert.equal(getCached("key-0"), "reply-0", "read should have saved it");
    assert.equal(getCached("key-1"), undefined, "next oldest goes instead");
  });

  it("counts an overwrite as recent use", () => {
    for (let i = 0; i < MAX_ENTRIES; i++) putCached(`key-${i}`, `reply-${i}`);
    putCached("key-0", "rewritten");
    putCached("newcomer", "reply");
    assert.equal(getCached("key-0"), "rewritten");
    assert.equal(getCached("key-1"), undefined);
  });
});
