import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { describe, it } from "node:test";

import { parseFeedback } from "./feedback.ts";

const id = randomUUID();

describe("parseFeedback", () => {
  it("accepts a rating of a reply", () => {
    assert.deepEqual(
      parseFeedback(JSON.stringify({ requestId: id, rating: "up" })),
      {
        ok: true,
        requestId: id,
        rating: "up",
      },
    );
    assert.equal(
      parseFeedback(JSON.stringify({ requestId: id, rating: "down" })).ok,
      true,
    );
  });

  it("refuses any other field, so no free text reaches the log", () => {
    const parsed = parseFeedback(
      JSON.stringify({
        requestId: id,
        rating: "down",
        comment: "my number is…",
      }),
    );
    assert.equal(parsed.ok, false);
  });

  for (const [name, body] of [
    ["text in place of an id", { requestId: "hello there", rating: "up" }],
    ["an id with extra text", { requestId: `${id} x`, rating: "up" }],
    ["an unknown rating", { requestId: id, rating: "meh" }],
    ["a missing rating", { requestId: id }],
    ["an array", [id, "up"]],
    ["null", null],
  ] as const) {
    it(`rejects ${name}`, () => {
      assert.equal(parseFeedback(JSON.stringify(body)).ok, false);
    });
  }

  it("rejects malformed JSON", () => {
    assert.equal(parseFeedback("{").ok, false);
  });
});
