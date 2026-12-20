import assert from "node:assert/strict";
import { describe, it } from "node:test";

import type { HistoryMessage } from "./history.ts";
import {
  DEFAULT_QUESTION_CAP,
  pastQuestionCap,
  questionCap,
  questionNumber,
} from "./question-cap.ts";

/** A conversation with `n` finished exchanges. */
const exchanges = (n: number): HistoryMessage[] =>
  Array.from({ length: n }, (_, i): HistoryMessage[] => [
    { role: "user", content: `q${i}` },
    { role: "assistant", content: `a${i}` },
  ]).flat();

describe("questionCap", () => {
  it("defaults to 8, inside the owner's 5-10", () => {
    assert.equal(DEFAULT_QUESTION_CAP, 8);
    assert.equal(questionCap({}), 8);
  });

  it("takes a positive integer from QUESTION_CAP", () => {
    assert.equal(questionCap({ QUESTION_CAP: "5" }), 5);
  });

  it("ignores anything else", () => {
    for (const raw of ["0", "-3", "2.5", "lots", ""]) {
      assert.equal(questionCap({ QUESTION_CAP: raw }), 8, raw);
    }
  });
});

describe("questionNumber", () => {
  it("counts the visitor's turns, plus this one", () => {
    assert.equal(questionNumber([]), 1);
    assert.equal(questionNumber(exchanges(3)), 4);
  });

  it("does not count the bot's turns", () => {
    assert.equal(
      questionNumber([
        { role: "user", content: "q" },
        { role: "assistant", content: "a" },
        { role: "assistant", content: "a again" },
      ]),
      2,
    );
  });
});

describe("pastQuestionCap", () => {
  it("answers the cap-th question and hands off the next", () => {
    assert.equal(pastQuestionCap(exchanges(7), 8), false, "question 8");
    assert.equal(pastQuestionCap(exchanges(8), 8), true, "question 9");
  });

  it("never stops a first question", () => {
    assert.equal(pastQuestionCap([], 1), false);
  });
});
