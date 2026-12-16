import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { readOutput, requestBody } from "./chat-provider.ts";
import { readFollowupRows } from "./expectations.ts";

describe("requestBody", () => {
  it("sends only the message for a single-turn row", () => {
    assert.deepEqual(requestBody("Hi", { category: "factual" }), {
      message: "Hi",
    });
    assert.deepEqual(requestBody("Hi", { history: "" }), { message: "Hi" });
  });

  // The whole reason this provider exists: a templated body would send the
  // CSV cell as a string, which the endpoint rejects with a 400.
  it("sends history as an array, not the string the CSV holds", () => {
    const body = requestBody("When?", {
      history: '[{"role":"user","content":"Who issued it?"}]',
    });
    assert.ok(Array.isArray(body.history));
    assert.deepEqual(body.history, [
      { role: "user", content: "Who issued it?" },
    ]);
  });

  it("refuses history that is not an array rather than sending it", () => {
    assert.throws(() => requestBody("x", { history: '{"role":"user"}' }));
    assert.throws(() => requestBody("x", { history: "not json" }));
  });

  // Promptfoo hands the provider the raw CSV cell, a JSON string - not the
  // parsed turns readFollowupRows returns - so that is what is fed in here.
  it("parses every row of the follow-up dataset", () => {
    const rows = readFollowupRows();
    assert.ok(rows.length > 0);
    for (const row of rows) {
      const cell = JSON.stringify(row.history);
      const body = requestBody(row.question, { history: cell });
      assert.ok(Array.isArray(body.history), row.question);
    }
  });
});

describe("readOutput", () => {
  it("grades the reply text", () => {
    assert.deepEqual(readOutput(200, { reply: "I build things." }), {
      output: "I build things.",
    });
  });

  // Including a 429 and a 502, which carry a reply too.
  it("turns any handoff into a marker the guard catches", () => {
    for (const [status, reason] of [
      [429, "rate_limited"],
      [502, "unavailable"],
      [200, "budget"],
    ] as const) {
      assert.deepEqual(
        readOutput(status, { reply: "Drop me an email", handoff: { reason } }),
        { output: `HANDOFF:${reason}` },
      );
    }
  });

  // A content-filter refusal is the bot's real answer to that row.
  it("grades a declined reply as the answer it is", () => {
    assert.deepEqual(
      readOutput(200, {
        reply: "That's not something I can help with here.",
        handoff: { reason: "declined" },
      }),
      { output: "That's not something I can help with here." },
    );
  });

  it("reports anything else as an error naming the status", () => {
    const result = readOutput(400, { error: "`message` must be a string" });
    assert.match(result.error ?? "", /^HTTP 400: /);
    assert.match(readOutput(500, null).error ?? "", /^HTTP 500/);
  });
});
