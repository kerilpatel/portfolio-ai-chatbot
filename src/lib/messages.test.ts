import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { buildMessages } from "./messages.ts";
import { type Chunk } from "./rag/chunk.ts";
import { SYSTEM_PROMPT } from "./system-prompt.ts";

const u = (content: string) => ({ role: "user" as const, content });
const a = (content: string) => ({ role: "assistant" as const, content });

const chunk = (id: string, text: string): Chunk => ({
  id: `${id}#0`,
  documentId: id,
  text,
});

describe("buildMessages", () => {
  it("sends the system prompt alone when nothing was retrieved", () => {
    const [system] = buildMessages("hi", [], []);
    assert.equal(system.content, SYSTEM_PROMPT);
  });

  // The invariant that makes prompt caching possible: Azure requires the
  // first 1024 tokens of a request to be byte-identical between calls, and
  // SYSTEM_PROMPT is the only part of the request that is. Retrieved context
  // must therefore be appended, never woven in. Breaking this does not fail
  // anything visibly - `cachedTokens` just stays 0 forever.
  it("keeps the system prompt as a byte-identical prefix", () => {
    const retrieved = [
      chunk("about", "Keril builds AI systems."),
      chunk("stack", "The stack is Next.js and Azure OpenAI."),
    ];
    for (const question of ["what do you build?", "which stack?"]) {
      const [system] = buildMessages(question, [u("earlier")], retrieved);
      assert.equal(
        system.content.slice(0, SYSTEM_PROMPT.length),
        SYSTEM_PROMPT,
      );
      assert.ok(system.content.length > SYSTEM_PROMPT.length);
    }
  });

  // Same prefix regardless of what varies per turn - the actual cache key.
  it("builds the same prefix for different questions and histories", () => {
    const retrieved = [chunk("about", "Keril builds AI systems.")];
    const first = buildMessages("what do you build?", [], retrieved);
    const second = buildMessages(
      "and the stack?",
      [u("what do you build?"), a("AI systems.")],
      retrieved,
    );
    assert.equal(
      first[0].content.slice(0, SYSTEM_PROMPT.length),
      second[0].content.slice(0, SYSTEM_PROMPT.length),
    );
  });

  it("puts history between the system prompt and the question, in order", () => {
    const history = [u("first"), a("second"), u("third")];
    const built = buildMessages("now", history, []);
    assert.deepEqual(
      built.map((m) => [m.role, m.content]),
      [
        ["system", SYSTEM_PROMPT],
        ["user", "first"],
        ["assistant", "second"],
        ["user", "third"],
        ["user", "now"],
      ],
    );
  });

  // A `system` role anywhere else would be a second set of instructions, and
  // past the prefix it would also vary per turn. parseHistory rejects the role
  // at the edge; this is the assertion that nothing downstream adds one.
  it("emits exactly one system message, at the front", () => {
    const built = buildMessages(
      "now",
      [u("a"), a("b")],
      [chunk("about", "Keril builds AI systems.")],
    );
    assert.deepEqual(
      built.flatMap((m, i) => (m.role === "system" ? [i] : [])),
      [0],
    );
  });

  // A caller spreads the result into a request body and may still hold it
  // when the next request builds. A shared array would quietly rewrite the
  // request already in flight.
  it("returns a fresh array each call", () => {
    const history = [u("first")];
    const first = buildMessages("now", history, []);
    const second = buildMessages("later", history, []);
    assert.notEqual(first, second);
    assert.equal(first[first.length - 1]?.content, "now");
    assert.equal(second[second.length - 1]?.content, "later");
  });
});
