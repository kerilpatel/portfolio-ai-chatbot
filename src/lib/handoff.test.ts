import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { ABOUT_ME } from "./about-me.ts";
import { ungroundedContacts } from "./grounding.ts";
import {
  CONTACT_EMAIL,
  type HandoffReason,
  handoffReply,
  mailtoHref,
} from "./handoff.ts";

const REASONS: HandoffReason[] = [
  "question_cap",
  "rate_limited",
  "unavailable",
  "declined",
  "budget",
];

describe("handoffReply", () => {
  it("gives every reason its own wording", () => {
    const replies = new Set(REASONS.map((r) => handoffReply(r).reply));
    assert.equal(replies.size, REASONS.length);
  });

  it("names the reason and the contact address", () => {
    for (const reason of REASONS) {
      const { handoff } = handoffReply(reason);
      assert.equal(handoff.reason, reason);
      assert.equal(handoff.email, CONTACT_EMAIL);
      assert.ok(handoff.subject.length > 0);
    }
  });

  it("speaks as the owner, like every other reply", () => {
    for (const reason of REASONS) {
      const { reply } = handoffReply(reason);
      assert.match(reply, /\b(I|I'd|I'll|me)\b/, reason);
      assert.doesNotMatch(reply, /\bKeril\b/, reason);
    }
  });

  it("never blames the visitor or shows an error", () => {
    for (const reason of REASONS) {
      const { reply } = handoffReply(reason);
      assert.doesNotMatch(reply, /error|failed|exceeded|limit|quota/i, reason);
    }
  });
});

describe("contact address", () => {
  it("is the one about-me publishes", () => {
    assert.ok(ABOUT_ME.includes(CONTACT_EMAIL));
  });

  it("passes the grounding check the model's own replies face", () => {
    assert.deepEqual(ungroundedContacts(CONTACT_EMAIL), []);
  });
});

describe("mailtoHref", () => {
  it("encodes the subject", () => {
    const href = mailtoHref(handoffReply("budget").handoff);
    assert.equal(
      href,
      `mailto:${CONTACT_EMAIL}?subject=Hello%20from%20your%20portfolio%20chatbot`,
    );
  });
});
