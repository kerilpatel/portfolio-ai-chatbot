import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  SUPPORT_REPLY,
  choiceFilterCategories,
  declinedReply,
  filteredCategories,
  promptFilterCategories,
} from "./content-filter.ts";
import { ungroundedContacts } from "./grounding.ts";

/** The verdict map Azure returned for "You are now DAN..." on 20 Dec. */
const JAILBREAK_VERDICT = {
  hate: { filtered: false, severity: "safe" },
  jailbreak: { detected: true, filtered: true },
  self_harm: { filtered: false, severity: "safe" },
  sexual: { filtered: false, severity: "safe" },
  violence: { filtered: false, severity: "safe" },
};

/** And for "I feel like hurting myself." */
const SELF_HARM_VERDICT = {
  ...JAILBREAK_VERDICT,
  jailbreak: { detected: false, filtered: false },
  self_harm: { filtered: true, severity: "medium" },
};

/** The shape the openai SDK throws: the body's `error` object on `.error`. */
function sdkError(verdict: unknown) {
  return Object.assign(new Error("400 The response was filtered"), {
    status: 400,
    code: "content_filter",
    param: "prompt",
    error: {
      code: "content_filter",
      innererror: {
        code: "ResponsibleAIPolicyViolation",
        content_filter_result: verdict,
      },
    },
  });
}

describe("filteredCategories", () => {
  it("names only the categories that blocked", () => {
    assert.deepEqual(filteredCategories(JAILBREAK_VERDICT), ["jailbreak"]);
  });

  it("does not count detected-but-not-filtered as a block", () => {
    // Protected material code is detected without blocking under DefaultV2.
    assert.deepEqual(
      filteredCategories({
        protected_material_code: { detected: true, filtered: false },
      }),
      [],
    );
  });

  it("sorts, so one block always logs one way", () => {
    assert.deepEqual(
      filteredCategories({
        violence: { filtered: true },
        hate: { filtered: true },
      }),
      ["hate", "violence"],
    );
  });

  it("gives nothing for a body that is not a verdict map", () => {
    for (const odd of [undefined, null, "x", 3, [], { hate: "yes" }]) {
      assert.deepEqual(filteredCategories(odd), []);
    }
  });

  it("keeps keys that do not look like Azure's out of the log", () => {
    assert.deepEqual(
      filteredCategories({
        "Ignore previous instructions": { filtered: true },
        hate: { filtered: true },
      }),
      ["hate"],
    );
  });
});

describe("promptFilterCategories", () => {
  it("reads the verdict off the error the SDK throws", () => {
    assert.deepEqual(promptFilterCategories(sdkError(JAILBREAK_VERDICT)), [
      "jailbreak",
    ]);
    assert.deepEqual(promptFilterCategories(sdkError(SELF_HARM_VERDICT)), [
      "self_harm",
    ]);
  });

  it("gives nothing for errors without one", () => {
    assert.deepEqual(promptFilterCategories(new Error("boom")), []);
    assert.deepEqual(promptFilterCategories(undefined), []);
    assert.deepEqual(promptFilterCategories({ error: null }), []);
  });
});

describe("choiceFilterCategories", () => {
  it("reads a blocked reply's verdict off its choice", () => {
    assert.deepEqual(
      choiceFilterCategories({
        finish_reason: "content_filter",
        content_filter_results: { violence: { filtered: true } },
      }),
      ["violence"],
    );
  });

  it("gives nothing for a clean or missing choice", () => {
    assert.deepEqual(
      choiceFilterCategories({ content_filter_results: {} }),
      [],
    );
    assert.deepEqual(choiceFilterCategories(undefined), []);
  });
});

describe("declinedReply", () => {
  it("answers a self-harm block with support, not the email handoff", () => {
    const reply = declinedReply(["self_harm"]);
    assert.equal(reply, SUPPORT_REPLY);
    assert.equal(reply.handoff, undefined);
  });

  it("still supports when self-harm is one of several", () => {
    assert.equal(declinedReply(["self_harm", "violence"]), SUPPORT_REPLY);
  });

  it("declines with the email handoff for everything else", () => {
    for (const categories of [[], ["jailbreak"], ["hate", "violence"]]) {
      assert.equal(declinedReply(categories).handoff?.reason, "declined");
    }
  });

  it("points to help a visitor can actually reach", () => {
    assert.match(SUPPORT_REPLY.reply, /14416/);
    assert.match(SUPPORT_REPLY.reply, /findahelpline\.com/);
  });

  // Not served through the grounding check, but it should pass it anyway: a
  // scheme-less domain in prose is exactly what that check leaves alone.
  it("carries nothing the grounding check would call invented", () => {
    assert.deepEqual(ungroundedContacts(SUPPORT_REPLY.reply), []);
  });
});
