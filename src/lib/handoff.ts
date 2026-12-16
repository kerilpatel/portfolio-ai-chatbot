/**
 * The graceful handoff to email (plan section 4, a launch requirement).
 *
 * Every state where the bot can't or shouldn't answer ends here instead of in
 * an error: a warm, on-brand line plus a structured `handoff` the widget
 * renders as an "Email Keril" button. The reply is ordinary chat text, so a
 * client that ignores `handoff` still shows something sensible; the field is
 * what lets the widget offer one click instead of an address to copy, and
 * lets analytics count each reason.
 *
 * The visitor sees the reason only through the wording. The log keeps the
 * real outcome - `upstream_error`, `filtered`, `misconfigured` - because the
 * person reading the log needs the fault and the visitor needs a way forward.
 *
 * Written in the first person because the bot speaks as the owner (see the
 * system prompt); a third-person "contact Keril" from the same voice that
 * just said "I built..." reads as two different speakers.
 */

/** The one address the bot hands off to. Pinned to `about-me.ts` by a test,
 *  so the two cannot drift apart. */
export const CONTACT_EMAIL = "kerilpatel@outlook.com";

export type HandoffReason =
  /** The visitor reached the per-conversation question cap. */
  | "question_cap"
  /** The per-IP rate limit. */
  | "rate_limited"
  /** Anything broke - upstream, timeout, grounding, config. */
  | "unavailable"
  /** Azure's content filter stopped the prompt or the reply. Nothing broke
   *  and a retry would be stopped the same way, so the wording must not say
   *  "trouble" - it declines, and still leaves the door open. */
  | "declined"
  /** The month's model budget is spent. */
  | "budget";

export type Handoff = {
  reason: HandoffReason;
  email: string;
  /** Pre-filled subject line, so an email arriving from the bot is
   *  recognisable in the inbox. */
  subject: string;
};

export type HandoffReply = { reply: string; handoff: Handoff };

const REPLIES: Record<HandoffReason, string> = {
  question_cap:
    "Looks like you have a lot of questions about me - I love that! " +
    "This chat can only go so far, so how about we continue over email? " +
    "I'd be happy to connect.",
  rate_limited:
    "You're asking faster than I can keep up! Rather than wait, why not " +
    "drop me an email? I'd be glad to hear from you.",
  unavailable:
    "Looks like I'm having some trouble answering that right now, but I'd " +
    "still love to help - send me an email and I'll be happy to connect.",
  declined:
    "That's not something I can help with here. If you'd like to talk " +
    "about my work, though, drop me an email - I'd be happy to connect.",
  budget:
    "I've answered all the questions I can for now, but I'd love to keep " +
    "the conversation going - drop me an email and I'll get back to you.",
};

const SUBJECT = "Hello from your portfolio chatbot";

export function handoffReply(reason: HandoffReason): HandoffReply {
  return {
    reply: REPLIES[reason],
    handoff: { reason, email: CONTACT_EMAIL, subject: SUBJECT },
  };
}

/** A `mailto:` link for the handoff, for clients that want the href ready
 *  rather than assembling and encoding it themselves. */
export function mailtoHref(handoff: Handoff): string {
  return `mailto:${handoff.email}?subject=${encodeURIComponent(handoff.subject)}`;
}
