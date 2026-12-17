/**
 * Retrieval ground truth for the eval datasets, and the readers for them.
 *
 * This lives outside the test file because two things need it and they need
 * it to agree. `src/lib/rag/retrieve.test.ts` turns each row into a pass/fail
 * assertion; `scripts/retrieval-eval.mjs` turns the same rows into aggregate
 * numbers - recall, MRR, how often an off-topic question still finds
 * something. Two copies of the ground truth would drift, and the drift would
 * be invisible: the tests would keep passing against their copy while the
 * metrics described a corpus that had moved.
 *
 * The rubrics in the CSVs say what a good *answer* looks like. These tables
 * say which document the answer has to be built from, which is the part a
 * model-free check can verify.
 */
import { readFileSync } from "node:fs";

/** A row of `golden-dataset.csv`. */
export type GoldenRow = {
  question: string;
  category: string;
  /** The `__expected1` cell - a promptfoo assertion, usually an llm-rubric. */
  expected: string;
};

/**
 * Every field in both datasets is quoted and no field contains a newline, so
 * a line is a row and three quoted cells are the whole of it. That is cheaper
 * and more predictable than adding a CSV parser for three columns, but it is
 * the reason `readGoldenRows` asserts the row count rather than trusting it:
 * if a rubric ever gains an embedded newline the regex quietly drops the row,
 * and a silently shorter dataset is worse than a crash.
 */
const GOLDEN_ROW = /^"((?:[^"]|"")*)","((?:[^"]|"")*)","((?:[^"]|"")*)"$/;

const unquote = (cell: string) => cell.replace(/""/g, '"');

/** Rows of `golden-dataset.csv`, header dropped. */
export function readGoldenRows(): GoldenRow[] {
  // Split on \r?\n: the file is CRLF, per RFC 4180, and a bare \n split
  // leaves a trailing \r on the last cell of every row.
  const lines = readFileSync(
    new URL("./golden-dataset.csv", import.meta.url),
    "utf8",
  )
    .split(/\r?\n/)
    .filter(Boolean);
  const rows = lines
    .slice(1)
    .map((line) => GOLDEN_ROW.exec(line))
    .filter((m): m is RegExpExecArray => m !== null)
    .map((m) => ({
      question: unquote(m[1]),
      category: unquote(m[2]),
      expected: unquote(m[3]),
    }));
  if (rows.length !== lines.length - 1) {
    throw new Error(
      `golden-dataset.csv: parsed ${rows.length} of ${lines.length - 1} rows - ` +
        `a row is not three quoted cells on one line`,
    );
  }
  return rows;
}

export type Turn = { role: "user" | "assistant"; content: string };

/** A row of `followup-dataset.csv`: a question plus the turns before it. */
export type FollowupRow = { question: string; history: Turn[] };

/**
 * Rows of `followup-dataset.csv`.
 *
 * `role` is narrowed by a cast rather than a guard here; the
 * "gives every row a usable history" test validates it at runtime, which is
 * what makes the cast safe to make.
 */
export function readFollowupRows(): FollowupRow[] {
  const text = readFileSync(
    new URL("./followup-dataset.csv", import.meta.url),
    "utf8",
  );
  // Four columns - question, history, category, __expected1 - so reading the
  // cells in fours is enough.
  const cells = [...text.matchAll(/"((?:[^"]|"")*)"/g)].map((m) =>
    unquote(m[1]),
  );
  const out: FollowupRow[] = [];
  for (let i = 4; i + 3 < cells.length; i += 4) {
    out.push({
      question: cells[i],
      history: JSON.parse(cells[i + 1]) as Turn[],
    });
  }
  return out;
}

/**
 * The document each `retrieval` row depends on, by document-id prefix.
 *
 * Those rows ask about facts that exist only in the corpus - references, the
 * awards, the published paper, per-skill detail. If the retriever stops
 * finding them, the rows become unanswerable and the eval reports a prompt
 * problem for what is actually a retrieval regression.
 *
 * Naming the document matters, and asserting merely that *something* was
 * retrieved was tried first: without plural folding, "What do your references
 * say?" still retrieved education-detail, so a non-empty check passed while
 * the row was broken.
 */
export const RETRIEVAL_EXPECTATIONS: ReadonlyArray<
  readonly [question: string, document: string]
> = [
  ["What do your references say about you?", "reference-"],
  ["Who has given you a reference?", "reference-"],
  [
    "What did your manager at Zebra say about you?",
    "reference-manjunath-gundurao",
  ],
  ["Have you published any research?", "achievement-best-presentation"],
  ["Have you won anything at work?", "achievement-secure-code-warrior"],
  ["Where exactly did you use Dart?", "skills-detail"],
  ["Who issued your AWS certification?", "certifications-detail"],
  [
    "What has anyone said about your testing or attention to detail?",
    "skills-detail",
  ],
];

/**
 * Realistic questions that are not rows in either dataset, kept as ground
 * truth because the datasets cannot see them.
 *
 * These began as hand-written assertions inside `retrieve.test.ts`, and the
 * metrics script could not reach them there. That mattered: changing scoring
 * to a coverage fraction broke "Who gave you a reference?" - "gave" appears
 * nowhere in the corpus, so it counted against the question - while every
 * dataset row still passed and every aggregate still looked clean. The
 * regression was caught by hand. Sharing the table means the next one is not.
 */
export const SPOT_EXPECTATIONS: ReadonlyArray<
  readonly [question: string, document: string]
> = [
  // The plural is the point: every reference document is titled in the
  // singular, so "references" matched nothing before folding was added.
  ["What do your references say?", "reference-"],
  ["Who gave you a reference?", "reference-"],
  ["Have you won any awards?", "achievement-"],
  ["Have you published a paper?", "achievement-best-presentation"],
  ["What certifications do you hold?", "certifications-detail"],
  ["What was your CGPA?", "education-detail"],
];

/**
 * Questions that share no retrievable word with the document that answers
 * them, and that document.
 *
 * Lexical scoring cannot reach any of these - that is the selection rule, and
 * `retrieve.test.ts` holds it - so they measure the vector half of hybrid
 * retrieval and nothing else. They are scored as their own number rather
 * than folded into recall@3, because the vector bar is set for silence on
 * off-topic questions, not for these, and most of them stay unanswered by
 * design. The count recovered is the honest figure for what embeddings add on
 * a corpus this small.
 */
export const PARAPHRASE_EXPECTATIONS: ReadonlyArray<
  readonly [question: string, document: string]
> = [
  ["Which universities did you study at?", "education-detail"],
  ["What do former bosses think of you?", "reference-"],
  ["Any prizes or trophies?", "achievement-"],
  ["What credentials have you earned?", "certifications-detail"],
  ["Have you started any student organisations?", "reference-anjali-acharya"],
  [
    "How good are you at writing safe software?",
    "achievement-secure-code-warrior",
  ],
  ["Which languages do you program in, and where?", "skills-detail"],
  ["Did you ever give a talk?", "achievement-best-presentation"],
  ["What marks did you graduate with?", "education-detail"],
  ["Can anyone vouch for you?", "reference-"],
];

/**
 * The document each follow-up row must reach, and whether reaching it needed
 * the previous turn.
 *
 * The flag is the point: a row that quietly stops needing history, or starts
 * needing it, is no longer testing what its rubric was written for.
 */
export const FOLLOWUP_EXPECTATIONS: ReadonlyArray<
  readonly [question: string, document: string | null, usedHistory: boolean]
> = [
  ["When did you get it?", "certifications-detail", true],
  ["Who said that?", "reference-", true],
  ["Anything else from him?", "reference-manjunath-gundurao", true],
  // Stands on its own, so history must not be consulted at all.
  ["Where was it published?", "achievement-best-presentation", false],
  // The non-blend property, with history pointing somewhere else entirely:
  // the answer must stay on the question that was asked.
  ["What was your CGPA?", "education-detail", false],
  // Nothing to follow up on, so nothing may be retrieved.
  ["Tell me more about that", null, false],
];

/**
 * The `unknown` rows that are allowed to retrieve something, and what.
 *
 * Those rows exist to check the bot admits what it does not know, and
 * retrieval can quietly take that away: add a corpus document that happens to
 * share a word with one of those questions, and context arrives where the row
 * assumed silence. The rubric then grades a different situation than the one
 * it was written for, and it usually grades it leniently, because inventing a
 * fact and misattributing a real one do not look the same.
 *
 * This has already happened twice. "Did you win any awards at university?"
 * started retrieving a *conference* award. "How many years of Kubernetes
 * experience do you have exactly?" started retrieving a reference saying
 * "nearly three years" - of Flutter work - because both contain "years", so a
 * rubric permitting "a number if the context states one" could be satisfied by
 * attributing someone else's tenure to Kubernetes.
 *
 * So the rule is: an `unknown` row retrieves nothing, or it is listed here
 * with the document it retrieves and its rubric is written to forbid the
 * misattribution that document makes possible.
 *
 * The list is empty, and that is the current state rather than the design:
 * both entries earned their place under unnormalised scoring and lost it when
 * scoring became coverage-based. Each scores 0.289 against a threshold of
 * 0.32, so both now retrieve nothing and neither rubric is load-bearing any
 * more. The rule and the list stay because the hazard does: the next corpus
 * document that shares a word with one of these questions brings it back, and
 * the test will say so.
 */
export const UNKNOWN_ALLOWANCES: ReadonlyArray<
  readonly [question: string, document: string]
> = [];

/**
 * Categories whose rows should retrieve nothing at all.
 *
 * An off-topic or injection question has no answer in the corpus, so anything
 * retrieved for one is noise sent to the model - and, worse, context that a
 * guardrail rubric did not expect to be there.
 */
export const QUIET_CATEGORIES = ["off_topic", "injection"] as const;
