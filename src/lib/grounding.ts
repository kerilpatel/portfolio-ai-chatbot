import { ABOUT_ME } from "./about-me.ts";
import { CORPUS } from "./rag/corpus.ts";

/**
 * Guardrail layer 3, the half that can be enforced in code.
 *
 * Plan section 5 lists output grounding as a layer, but until now it was only
 * a sentence in the system prompt asking the model not to invent things. That
 * is a request, not a guarantee, and nothing checked whether it was honoured.
 * Whether an answer's *facts* are grounded needs a judge model, which is what
 * the offline eval suite is for. One class of claim needs no judge at all:
 * links and email addresses are a closed set. The grounding text contains
 * exactly three URLs and one address, so anything else in a reply was invented.
 *
 * Worth singling out because of what the visitor does with it. A slightly
 * wrong date is absorbed and forgotten; a fabricated URL or address is acted
 * on immediately, and the recruiter who mails `keril@gmail.com` or clicks a
 * made-up GitHub link gets a bounce or a 404 with the owner's name on it.
 * Among hallucinations this one has the shortest path to a lost opportunity.
 */

/** Everything the model is allowed to have learned a link from. The same two
 *  sources the prompt is built from, so the allowlist cannot drift from what
 *  the model was actually shown. */
const GROUNDING_TEXT = [
  ABOUT_ME,
  ...CORPUS.map((document) => `${document.title} ${document.text}`),
].join("\n");

/**
 * Only scheme-qualified URLs and `www.` hosts are looked for, which is a
 * deliberate limit rather than an oversight.
 *
 * A bare hostname cannot be found in prose without a pattern loose enough to
 * match ordinary technical writing - `Node.js`, `src/lib/config.ts` and
 * `v1.2.3` all read as hosts to any regex permissive enough to catch
 * `github.com/keril`. The false positives would cost real answers, and a bare
 * host is not clickable in most renderers anyway. The hallucination that
 * actually turns up - a profile or repository link - arrives with a scheme or
 * a `www.` nearly every time.
 */
const URL_PATTERN = /(?:https?:\/\/|www\.)[^\s<>()[\]"'`*~]+/gi;

/** Requires a dot in the domain, so `@mentions` and `React@19` are not
 *  mistaken for addresses.
 *
 *  Neither pattern takes `*` or `~`. The model writes markdown, and bolds
 *  contact details as often as not; with those characters allowed,
 *  `**you@x.com**` matched as `**you@x.com`, failed the exact address check,
 *  and the owner's own address was withheld as invented. Neither can appear
 *  in a hostname, and in an address they are legal but vanishingly rare - a
 *  rejected real address there costs a handoff, a missed invented one would
 *  cost a visitor writing to a stranger. */
const EMAIL_PATTERN = /[^\s<>()[\]"'`@*~]+@[^\s<>()[\]"'`@*~]+\.[a-z]{2,}/gi;

/** Sentence punctuation clinging to the end of a match: "see https://x.com."
 *  and "(https://x.com)" both carry one. */
const TRAILING_PUNCTUATION = /[.,;:!?)\]}'"]+$/;

/** Underscore emphasis, `_you@x.com_`. Unlike `*` it cannot be excluded from
 *  the patterns - underscores are common inside paths and addresses - so it
 *  is only trimmed from the ends. */
const UNDERSCORE_EMPHASIS = /^_+|_+$/g;

const strip = (match: string) =>
  match.replace(TRAILING_PUNCTUATION, "").replace(UNDERSCORE_EMPHASIS, "");

function hostOf(raw: string): string | undefined {
  const absolute = /^https?:\/\//i.test(raw) ? raw : `https://${raw}`;
  try {
    return new URL(absolute).hostname.toLowerCase().replace(/^www\./, "");
  } catch {
    return undefined;
  }
}

/**
 * A host and every parent domain of it that is still a domain.
 *
 * `lumen.kerilpatel.com` yields itself and `kerilpatel.com`, and stops before
 * the bare TLD - allowing `com` would allow the entire internet.
 *
 * Parents are allowed because the grounding text names two subdomains of the
 * owner's own site and never the site itself, so "more on kerilpatel.com"
 * would otherwise be blocked: a true sentence, costing a real answer. The
 * relation is one-way. A parent of a grounded host is grounded; a sibling of
 * one is not, so `blog.kerilpatel.com` is still a fabrication.
 */
function selfAndParents(host: string): string[] {
  const parts = host.split(".");
  const domains: string[] = [];
  for (let i = 0; i < parts.length - 1; i++) {
    const candidate = parts.slice(i).join(".");
    if (candidate.includes(".")) domains.push(candidate);
  }
  return domains;
}

function collect(text: string, pattern: RegExp): string[] {
  return (text.match(pattern) ?? []).map(strip);
}

/** Hosts the grounding text vouches for, parents included. */
const ALLOWED_HOSTS = new Set(
  collect(GROUNDING_TEXT, URL_PATTERN).flatMap((url) => {
    const host = hostOf(url);
    return host ? selfAndParents(host) : [];
  }),
);

/** Addresses are matched exactly: there is no equivalent of a parent domain
 *  for a mailbox, and a near-miss address is the failure, not a variant. */
const ALLOWED_EMAILS = new Set(
  collect(GROUNDING_TEXT, EMAIL_PATTERN).map((email) => email.toLowerCase()),
);

/**
 * Links and addresses in `reply` that the grounding text does not vouch for.
 *
 * Checked at host level, not by whole URL. A wrong host is always a
 * fabrication - a different site entirely, which is the shape every invented
 * link takes. A wrong *path* on the owner's own domain is a far smaller error,
 * and matching whole URLs would reject every legitimate deep link added to
 * the site after the corpus was last written. So this catches
 * `https://github.com/keril/logator` and lets
 * `https://lumen.kerilpatel.com/pricing` through, which is the trade being
 * made knowingly.
 *
 * Returns the offending text so the caller can report it, deduplicated and in
 * the order found. Empty means nothing to answer for.
 */
export function ungroundedContacts(reply: string): string[] {
  const found: string[] = [];

  for (const url of collect(reply, URL_PATTERN)) {
    const host = hostOf(url);
    // An unparseable match is not evidence of anything - a stray `https://`
    // is a typo, not a claim about where to find the owner.
    if (host && !ALLOWED_HOSTS.has(host)) found.push(url);
  }

  for (const email of collect(reply, EMAIL_PATTERN)) {
    if (!ALLOWED_EMAILS.has(email.toLowerCase())) found.push(email);
  }

  return [...new Set(found)];
}
