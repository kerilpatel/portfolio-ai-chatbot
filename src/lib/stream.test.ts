import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { handoffReply } from "./handoff.ts";
import { SSE_DONE, type StreamChunk, newStats, streamSSE } from "./stream.ts";

const FALLBACK = handoffReply("unavailable");
/** What a failure frame carries: the handoff, with its text under `error`. */
const FAILURE = { error: FALLBACK.reply, handoff: FALLBACK.handoff };

const text = (...parts: string[]): StreamChunk[] =>
  parts.map((content) => ({ choices: [{ delta: { content } }] }));

async function* from(chunks: StreamChunk[]): AsyncIterable<StreamChunk> {
  for (const chunk of chunks) yield chunk;
}

async function collect(
  chunks: AsyncIterable<StreamChunk>,
  stats = newStats(),
  verify?: (text: string) => string[],
) {
  const frames: string[] = [];
  for await (const frame of streamSSE(chunks, stats, FALLBACK, verify)) {
    frames.push(frame);
  }
  return { frames, stats };
}

const payloads = (frames: string[]) =>
  frames
    .map((f) => f.replace(/^data: /, "").trim())
    .filter((p) => p !== SSE_DONE)
    .map((p) => JSON.parse(p));

describe("streamSSE", () => {
  it("emits one frame per delta and terminates with DONE", async () => {
    const { frames } = await collect(from(text("Hel", "lo")));
    assert.deepEqual(payloads(frames), [{ delta: "Hel" }, { delta: "lo" }]);
    assert.equal(frames.at(-1), `data: ${SSE_DONE}\n\n`);
  });

  it("frames are valid SSE: data-prefixed and blank-line terminated", async () => {
    const { frames } = await collect(from(text("x")));
    for (const frame of frames) {
      assert.ok(frame.startsWith("data: "));
      assert.ok(frame.endsWith("\n\n"));
    }
  });

  it("accumulates the full reply text", async () => {
    const { stats } = await collect(from(text("I ", "build ", "things.")));
    assert.equal(stats.text, "I build things.");
    assert.equal(stats.failed, false);
  });

  it("skips role-only and keep-alive chunks that carry no text", async () => {
    const chunks: StreamChunk[] = [
      { choices: [{ delta: {} }] },
      { choices: [{ delta: { content: null } }] },
      { choices: [{ delta: { content: "" } }] },
      ...text("real"),
    ];
    const { frames, stats } = await collect(from(chunks));
    assert.deepEqual(payloads(frames), [{ delta: "real" }]);
    assert.equal(stats.text, "real");
  });

  it("captures usage from the final chunk", async () => {
    const chunks: StreamChunk[] = [
      ...text("hi"),
      {
        usage: {
          prompt_tokens: 500,
          completion_tokens: 12,
          prompt_tokens_details: { cached_tokens: 448 },
        },
      },
    ];
    const { stats } = await collect(from(chunks));
    assert.equal(stats.promptTokens, 500);
    assert.equal(stats.completionTokens, 12);
    assert.equal(stats.cachedTokens, 448);
  });

  // The status is already 200 on the wire, so a mid-stream failure has to be
  // reported in-band rather than as a 502.
  it("reports a mid-stream failure as an error frame, then closes cleanly", async () => {
    async function* breaks(): AsyncIterable<StreamChunk> {
      yield* text("partial ");
      throw new Error("connection reset");
    }
    const { frames, stats } = await collect(breaks());
    assert.deepEqual(payloads(frames), [{ delta: "partial " }, FAILURE]);
    assert.equal(frames.at(-1), `data: ${SSE_DONE}\n\n`);
    assert.equal(stats.failed, true);
  });

  it("treats a stream that produced no text as a failure", async () => {
    const { frames, stats } = await collect(from([]));
    assert.deepEqual(payloads(frames), [FAILURE]);
    assert.equal(stats.failed, true);
  });

  it("never emits a partial reply and an error without marking failure", async () => {
    async function* breaks(): AsyncIterable<StreamChunk> {
      yield* text("a");
      throw new Error("boom");
    }
    const { stats } = await collect(breaks());
    assert.ok(stats.failed, "partial replies must be flagged for the log");
  });
});

describe("streamSSE error capture", () => {
  it("keeps the error so the caller can log why it failed", async () => {
    const boom = { status: 429, code: "rate_limit_exceeded" };
    async function* breaks(): AsyncIterable<StreamChunk> {
      yield* text("partial");
      throw boom;
    }
    const { stats } = await collect(breaks());
    assert.equal(stats.failed, true);
    assert.equal(stats.error, boom);
  });

  it("leaves error unset on success", async () => {
    const { stats } = await collect(from(text("fine")));
    assert.equal(stats.error, undefined);
  });
});

describe("streamSSE finish reason", () => {
  // Azure sends the reason on a final chunk of its own, with `delta: {}` and
  // no content. The loop skips contentless chunks, so reading the reason after
  // that check would have discarded every one of them.
  it("captures a reason that arrives on a contentless final chunk", async () => {
    const chunks: StreamChunk[] = [
      ...text("Hello"),
      { choices: [{ delta: {}, finish_reason: "stop" }] },
    ];
    const { stats } = await collect(from(chunks));
    assert.equal(stats.finishReason, "stop");
    assert.equal(stats.text, "Hello");
  });

  it("captures a reason riding along with content", async () => {
    const chunks: StreamChunk[] = [
      { choices: [{ delta: { content: "Hel" } }] },
      { choices: [{ delta: { content: "lo" }, finish_reason: "stop" }] },
    ];
    const { stats } = await collect(from(chunks));
    assert.equal(stats.finishReason, "stop");
    assert.equal(stats.text, "Hello");
  });

  // The reason a truncated stream is worth detecting at all: the frames are
  // indistinguishable from a complete answer's, right down to the terminator.
  it("reports truncation on a stream that otherwise looks complete", async () => {
    const chunks: StreamChunk[] = [
      ...text("The three most relevant projects are"),
      { choices: [{ delta: {}, finish_reason: "length" }] },
    ];
    const { frames, stats } = await collect(from(chunks));
    assert.equal(stats.finishReason, "length");
    assert.equal(stats.failed, false);
    assert.equal(frames.at(-1), `data: ${SSE_DONE}\n\n`);
    assert.deepEqual(
      payloads(frames),
      [{ delta: "The three most relevant projects are" }],
      "no error frame: nothing failed, the answer is just cut short",
    );
  });

  it("captures a content filter block", async () => {
    const chunks: StreamChunk[] = [
      { choices: [{ delta: {}, finish_reason: "content_filter" }] },
    ];
    const { stats } = await collect(from(chunks));
    assert.equal(stats.finishReason, "content_filter");
    // Blocked before any text arrived, so the empty-stream guard fires too -
    // the visitor gets the fallback rather than nothing at all.
    assert.equal(stats.failed, true);
  });

  // The shape Azure streams: a verdict on every chunk, `filtered: true` only
  // on the one that stops the reply - which carries no text.
  it("records which filter blocked, from the chunk that stopped", async () => {
    const chunks: StreamChunk[] = [
      {
        choices: [
          {
            delta: { content: "Well" },
            content_filter_results: {
              protected_material_code: { detected: false, filtered: false },
            },
          },
        ],
      },
      {
        choices: [
          {
            delta: {},
            finish_reason: "content_filter",
            content_filter_results: { violence: { filtered: true } },
          },
        ],
      },
    ];
    const { stats } = await collect(from(chunks));
    assert.deepEqual(stats.filterCategories, ["violence"]);
  });

  it("leaves the categories unset when nothing was filtered", async () => {
    const { stats } = await collect(from(text("Hello")));
    assert.equal(stats.filterCategories, undefined);
  });

  it("asks `declined` what to say, given the categories", async () => {
    const chunks: StreamChunk[] = [
      {
        choices: [
          {
            delta: {},
            finish_reason: "content_filter",
            content_filter_results: { self_harm: { filtered: true } },
          },
        ],
      },
    ];
    let seen: readonly string[] | undefined;
    const frames: string[] = [];
    for await (const frame of streamSSE(
      from(chunks),
      newStats(),
      FALLBACK,
      undefined,
      (categories) => {
        seen = categories;
        return { reply: "support" };
      },
    )) {
      frames.push(frame);
    }
    assert.deepEqual(seen, ["self_harm"]);
    assert.deepEqual(payloads(frames), [{ error: "support" }]);
  });

  it("leaves the reason unset when no chunk carries one", async () => {
    const { stats } = await collect(from(text("Hello")));
    assert.equal(stats.finishReason, undefined);
  });

  // `null` is what the SDK puts on every non-final chunk. Recording it would
  // overwrite a reason already seen and log `finishReason: null` as if the
  // model had never stopped.
  it("ignores the null reason on non-final chunks", async () => {
    const chunks: StreamChunk[] = [
      { choices: [{ delta: { content: "Hi" }, finish_reason: null }] },
      { choices: [{ delta: {}, finish_reason: "length" }] },
      { choices: [{ delta: {}, finish_reason: null }] },
    ];
    const { stats } = await collect(from(chunks));
    assert.equal(stats.finishReason, "length");
  });
});

describe("streamSSE grounding check", () => {
  const rejects = (bad: string) => (text: string) =>
    text.includes(bad) ? [bad] : [];

  it("leaves a clean reply untouched", async () => {
    const { frames, stats } = await collect(
      from(text("I worked at Infosys.")),
      newStats(),
      rejects("github.com"),
    );
    assert.equal(stats.ungrounded, undefined);
    assert.deepEqual(payloads(frames), [{ delta: "I worked at Infosys." }]);
  });

  // The frames already sent cannot be recalled, so the error frame is how the
  // client is told to replace the bubble - the same contract the mid-stream
  // failure path uses.
  it("appends the fallback frame when the finished reply is ungrounded", async () => {
    const { frames, stats } = await collect(
      from(text("Code at ", "https://github.com/x")),
      newStats(),
      rejects("https://github.com/x"),
    );
    assert.deepEqual(stats.ungrounded, ["https://github.com/x"]);
    assert.deepEqual(payloads(frames).at(-1), FAILURE);
    assert.equal(frames.at(-1), `data: ${SSE_DONE}\n\n`);
  });

  // Not a failure: the call succeeded and the tokens were real. The route
  // reports these as separate outcomes, and conflating them here would make
  // an invented link read as Azure being down.
  it("does not mark the stream failed", async () => {
    const { stats } = await collect(
      from(text("https://github.com/x")),
      newStats(),
      rejects("https://github.com/x"),
    );
    assert.equal(stats.failed, false);
    assert.equal(stats.error, undefined);
  });

  // The check only makes sense on the whole reply: a link arrives split
  // across token boundaries, and no single chunk contains it.
  it("checks the assembled reply, not individual chunks", async () => {
    const parts = ["https://git", "hub.com", "/keril"];
    const seen: string[] = [];
    await collect(from(text(...parts)), newStats(), (t) => {
      seen.push(t);
      return [];
    });
    assert.equal(seen.length, 1, "called once, after the stream");
    assert.equal(seen[0], "https://github.com/keril");
  });

  it("is optional: no check means no change in behaviour", async () => {
    const { frames, stats } = await collect(from(text("anything at all")));
    assert.equal(stats.ungrounded, undefined);
    assert.deepEqual(payloads(frames), [{ delta: "anything at all" }]);
  });

  it("is not reached when the stream failed outright", async () => {
    let called = false;
    async function* breaks(): AsyncIterable<StreamChunk> {
      yield* text("partial");
      throw new Error("boom");
    }
    const { stats } = await collect(breaks(), newStats(), () => {
      called = true;
      return ["x"];
    });
    assert.equal(called, false);
    assert.equal(stats.failed, true);
    assert.equal(stats.ungrounded, undefined);
  });
});
