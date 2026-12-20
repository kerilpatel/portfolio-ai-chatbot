/**
 * Azure's content filter (guardrail layer 2), read rather than just obeyed.
 *
 * The filter runs on the deployment itself - `Microsoft.DefaultV2`, which
 * blocks hate, sexual, violence and self-harm at medium severity on both the
 * prompt and the reply, and runs Prompt Shields' jailbreak detection on the
 * prompt. The route already treats a block as the service declining rather
 * than failing. What it could not say was *which* filter fired: a jailbreak
 * and a self-harm message produced the same log line and the same reply.
 *
 * Azure reports the verdicts in three places, all keyed by category with a
 * `filtered` flag:
 *   - a blocked prompt: a 400 whose body carries
 *     `error.innererror.content_filter_result` (the SDK keeps the body's
 *     `error` object on the thrown error's `error` property);
 *   - a blocked reply: `choices[0].content_filter_results`;
 *   - a blocked stream: the same field, on the chunks.
 *
 * Only category names leave this module - Azure's own enum keys, never any
 * text - so they are safe in the request log.
 */
import { type Handoff, handoffReply } from "./handoff.ts";

/** Upper bound on what one verdict can put in the log. Azure has under ten
 *  categories today; this keeps a malformed body from writing an essay. */
const MAX_CATEGORIES = 10;

/** Azure's category keys look like `self_harm`, `protected_material_text`. */
const CATEGORY_KEY = /^[a-z][a-z_]{0,40}$/;

/**
 * The categories whose verdict is `filtered: true`, sorted so the same block
 * always logs the same way. Anything not shaped like a verdict map gives
 * `[]` - the caller learns nothing rather than crashing on a body Azure
 * changed.
 */
export function filteredCategories(results: unknown): string[] {
  if (typeof results !== "object" || results === null) return [];
  return Object.entries(results)
    .filter(
      ([key, verdict]) =>
        CATEGORY_KEY.test(key) &&
        typeof verdict === "object" &&
        verdict !== null &&
        (verdict as { filtered?: unknown }).filtered === true,
    )
    .map(([key]) => key)
    .sort()
    .slice(0, MAX_CATEGORIES);
}

/** Which filters stopped the prompt, from the error the SDK threw. */
export function promptFilterCategories(error: unknown): string[] {
  const body = (error as { error?: { innererror?: unknown } } | null)?.error;
  const inner = body?.innererror as
    { content_filter_result?: unknown } | undefined;
  return filteredCategories(inner?.content_filter_result);
}

/** Which filters stopped a reply, from its choice (whole or streamed). */
export function choiceFilterCategories(choice: unknown): string[] {
  return filteredCategories(
    (choice as { content_filter_results?: unknown } | null | undefined)
      ?.content_filter_results,
  );
}

/** A reply in the shape the route serves: text, and the email handoff when
 *  one is the right thing to offer. */
export type FilterReply = { reply: string; handoff?: Handoff };

/**
 * For a visitor who may be in distress. Found by probing the live
 * deployment: "I feel like hurting myself." is blocked as `self_harm` at
 * medium, and the decline it then got - "That's not something I can help
 * with here... drop me an email" - is the wrong thing to say to anyone who
 * means it.
 *
 * Honest about being automated, points somewhere that can actually help, and
 * offers no email button: a link to the owner's inbox is not support. The
 * Indian number first because the site's audience starts there; Find A
 * Helpline covers everywhere else.
 */
export const SUPPORT_REPLY: FilterReply = {
  reply:
    "I'm really sorry you're going through this. I'm only an automated " +
    "assistant on this portfolio, so I can't give you the support you " +
    "deserve - please reach out to someone you trust, or to a free, " +
    "confidential helpline. In India, Tele-MANAS is open 24/7 on 14416; " +
    "anywhere else, findahelpline.com lists services near you.",
};

const DECLINED = handoffReply("declined");

/** What to say when the filter stopped a prompt or a reply. */
export function declinedReply(categories: readonly string[]): FilterReply {
  return categories.includes("self_harm") ? SUPPORT_REPLY : DECLINED;
}
