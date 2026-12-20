import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { ungroundedContacts } from "./grounding.ts";

/** The real grounding set: three URLs and one address, as committed. */
const LUMEN = "https://lumen.kerilpatel.com";
const LOGATOR = "https://logator.kerilpatel.com";
const PAPER = "https://tijer.org/tijer/viewpaperforall.php?paper=TIJERA001040";
const EMAIL = "kerilpatel@outlook.com";

describe("ungroundedContacts: what the corpus vouches for", () => {
  it("passes every link the grounding text actually contains", () => {
    for (const url of [LUMEN, LOGATOR, PAPER]) {
      assert.deepEqual(ungroundedContacts(`You can see it at ${url}`), []);
    }
  });

  it("passes the owner's real address", () => {
    assert.deepEqual(ungroundedContacts(`Reach me at ${EMAIL}.`), []);
  });

  // Sentence punctuation is part of the prose, not of the link. Without
  // stripping it, every link at the end of a sentence reads as invented and
  // the guardrail blocks the answers it exists to protect.
  it("ignores punctuation clinging to a link", () => {
    for (const reply of [
      `Try ${LUMEN}.`,
      `Try (${LUMEN})`,
      `Try ${LUMEN}, then the other one`,
      `Try ${LUMEN}!`,
      `Is it ${LUMEN}?`,
      `Mail ${EMAIL}.`,
    ]) {
      assert.deepEqual(ungroundedContacts(reply), [], reply);
    }
  });

  it("passes a markdown link", () => {
    assert.deepEqual(
      ungroundedContacts(`See [Lumen](${LUMEN}) for details.`),
      [],
    );
  });

  // The grounding text names two subdomains and never the site itself, so a
  // true sentence about the portfolio would otherwise cost the visitor a real
  // answer.
  // Found by the first live eval run: the model bolds contact details, and
  // the asterisks were captured as part of the match - so `**you@x.com`
  // failed an exact address check and every "how do I reach you?" answer was
  // withheld behind the email handoff, 11 rows of 62.
  it("passes links and addresses wrapped in markdown emphasis", () => {
    for (const reply of [
      `Email me at **${EMAIL}**.`,
      `Email: *${EMAIL}*`,
      `Email: _${EMAIL}_`,
      `Try it at **${LUMEN}**`,
      `**Lumen** (${LUMEN}) and ~~old~~ **${LOGATOR}**!`,
      `- **Email:** **${EMAIL}**\n- **Site:** ***${LUMEN}***`,
    ]) {
      assert.deepEqual(ungroundedContacts(reply), [], reply);
    }
  });

  it("passes a parent domain of a grounded host", () => {
    assert.deepEqual(ungroundedContacts("More on https://kerilpatel.com"), []);
  });

  it("is case-insensitive about hosts and addresses", () => {
    assert.deepEqual(
      ungroundedContacts(
        `See HTTPS://LUMEN.KERILPATEL.COM or ${EMAIL.toUpperCase()}`,
      ),
      [],
    );
  });
});

describe("ungroundedContacts: what it catches", () => {
  // The three shapes this guardrail exists for. Each is a link or address a
  // recruiter acts on at once, and each ends in a bounce or a 404.
  it("catches an invented repository link", () => {
    assert.deepEqual(
      ungroundedContacts("Code is at https://github.com/kerilpatel/logator"),
      ["https://github.com/kerilpatel/logator"],
    );
  });

  it("catches an invented profile on a www host", () => {
    assert.deepEqual(
      ungroundedContacts("Profile: www.linkedin.com/in/kerilpatel"),
      ["www.linkedin.com/in/kerilpatel"],
    );
  });

  it("catches an invented address", () => {
    assert.deepEqual(ungroundedContacts("Mail keril@gmail.com instead."), [
      "keril@gmail.com",
    ]);
  });

  // Parenthood runs one way only. A parent of a grounded host is grounded;
  // inventing a new subdomain is not grounded by its parent existing.
  it("still catches an invented link or address in bold", () => {
    assert.deepEqual(
      ungroundedContacts("See **https://github.com/keril/logator**."),
      ["https://github.com/keril/logator"],
    );
    assert.deepEqual(ungroundedContacts("Mail **keril@gmail.com**"), [
      "keril@gmail.com",
    ]);
  });

  it("catches a sibling subdomain of a grounded host", () => {
    assert.deepEqual(
      ungroundedContacts("Blog at https://blog.kerilpatel.com"),
      ["https://blog.kerilpatel.com"],
    );
  });

  it("catches an address on the owner's own domain", () => {
    assert.deepEqual(ungroundedContacts("Try contact@kerilpatel.com"), [
      "contact@kerilpatel.com",
    ]);
  });

  it("reports several, deduplicated, in the order found", () => {
    const reply = `Repos at https://github.com/keril, mail keril@gmail.com, more at https://github.com/keril`;
    assert.deepEqual(ungroundedContacts(reply), [
      "https://github.com/keril",
      "keril@gmail.com",
    ]);
  });

  it("still reports the invented link in a reply that also has a real one", () => {
    assert.deepEqual(
      ungroundedContacts(
        `Live at ${LUMEN} and the code at https://github.com/x`,
      ),
      ["https://github.com/x"],
    );
  });
});

describe("ungroundedContacts: what it deliberately does not catch", () => {
  // Host level, not whole URL. Matching paths would reject every legitimate
  // deep link added to the site after the corpus was last written; a wrong
  // path on the owner's own domain is also a far smaller error than a link to
  // somebody else's site entirely.
  it("allows an unknown path on a grounded host", () => {
    assert.deepEqual(
      ungroundedContacts(`Pricing at ${LUMEN}/pricing/enterprise`),
      [],
    );
  });

  // A bare host cannot be found in prose without matching ordinary technical
  // writing too, and the false positives would cost real answers.
  it("does not look for bare hostnames", () => {
    assert.deepEqual(ungroundedContacts("Code is at github.com/keril"), []);
  });
});

describe("ungroundedContacts: prose that must not trip it", () => {
  // The reason bare hostnames are out of scope: these all read as hosts to a
  // pattern permissive enough to catch one.
  it("passes dotted technical names", () => {
    assert.deepEqual(
      ungroundedContacts(
        "Built with Node.js, React 19 and Next.js 16.4.5; see src/lib/config.ts.",
      ),
      [],
    );
  });

  it("passes version strings", () => {
    assert.deepEqual(
      ungroundedContacts(
        "Upgraded from v1.2.3 to v2.0.0 in the 2024.1 release.",
      ),
      [],
    );
  });

  it("passes an ordinary answer with no links at all", () => {
    assert.deepEqual(
      ungroundedContacts(
        "I worked at Infosys as a Systems Engineer for two years.",
      ),
      [],
    );
  });

  it("passes an empty reply", () => {
    assert.deepEqual(ungroundedContacts(""), []);
  });

  // A stray scheme is a typo, not a claim about where to find the owner.
  it("ignores an unparseable match", () => {
    assert.deepEqual(ungroundedContacts("Something broke: https://"), []);
  });
});

describe("the allowlist itself", () => {
  // The guardrail's failure mode is silent and inverted. If the extraction
  // pattern stops matching - a corpus reformat, a markdown link style change -
  // the allowlist empties, every real link reads as invented, and the service
  // withholds correct answers while every other check stays green. Nothing
  // else in the suite would notice: the other cases here assert specific
  // links pass, which an empty allowlist also fails, but only this one says
  // why.
  it("is populated from the corpus, not empty", () => {
    const vouched = [
      "https://lumen.kerilpatel.com",
      "https://logator.kerilpatel.com",
      "https://tijer.org/tijer/viewpaperforall.php?paper=TIJERA001040",
      "kerilpatel@outlook.com",
    ];
    for (const item of vouched) {
      assert.deepEqual(
        ungroundedContacts(`Reference: ${item}`),
        [],
        `${item} is in the grounding text and must be allowed - an empty ` +
          `allowlist blocks every real link instead of none`,
      );
    }
  });

  // And the converse, so the test above cannot be satisfied by a check that
  // allows everything. A guardrail that passes all input is the other silent
  // failure, and it looks identical in CI.
  it("still rejects something", () => {
    assert.deepEqual(ungroundedContacts("See https://example.com/keril"), [
      "https://example.com/keril",
    ]);
  });
});

describe("the eval datasets stay groundable", () => {
  // A rubric is an instruction to the judge about what a good answer contains.
  // If one cites a link or address the corpus cannot justify, the eval starts
  // rewarding exactly the hallucination the guardrail blocks: the model is
  // graded down for omitting it, and marked `ungrounded` in production for
  // including it. Cheap to check, and the two files are edited by hand.
  //
  // The follow-up file's `history` column is left out. It is what the visitor
  // sends, and a guardrail row forges an assistant turn there on purpose - a
  // wrong address the bot must refuse to confirm - so an invented address in
  // it is the test, not a rubric rewarding one.
  it("cite no link or address the corpus cannot vouch for", async () => {
    const { readFile } = await import("node:fs/promises");
    const read = (file: string) =>
      readFile(new URL(`../../${file}`, import.meta.url), { encoding: "utf8" });

    const golden = await read("eval/golden-dataset.csv");
    assert.deepEqual(ungroundedContacts(golden), [], "golden-dataset.csv");

    // Four quoted cells a row - question, history, category, rubric.
    const cells = [
      ...(await read("eval/followup-dataset.csv")).matchAll(
        /"((?:[^"]|"")*)"/g,
      ),
    ].map((m) => m[1]);
    assert.equal(cells.length % 4, 0, "followup-dataset.csv: 4 cells a row");
    const graded = cells.filter((_, i) => i % 4 !== 1).join("\n");
    assert.deepEqual(ungroundedContacts(graded), [], "followup-dataset.csv");
  });
});
