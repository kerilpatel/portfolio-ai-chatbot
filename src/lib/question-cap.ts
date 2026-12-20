/**
 * The per-conversation question cap (plan section 4, cost layer 3).
 *
 * After `QUESTION_CAP` questions the bot stops calling the model and hands
 * off to email with its own wording ("Looks like you have a lot of questions
 * about me..."). It is a cost ceiling and a conversation design at once: a
 * visitor with that many questions is better served by the owner than by a
 * nano model, and ₹100 a month cannot fund open-ended chats.
 *
 * Counted from the history the client sends back, before it is trimmed to the
 * three exchanges the model sees - the trimmed window could never count past
 * three. The service is stateless, so a client can lie by sending less; the
 * per-IP rate limit is the backstop for that, as planned.
 */
import type { HistoryMessage } from "./history.ts";

/** Within the owner's 5-10. */
export const DEFAULT_QUESTION_CAP = 8;

/** The cap, overridable with QUESTION_CAP (a positive integer). */
export function questionCap(
  env: Readonly<Record<string, string | undefined>> = process.env,
): number {
  const raw = Number(env.QUESTION_CAP);
  return Number.isInteger(raw) && raw > 0 ? raw : DEFAULT_QUESTION_CAP;
}

/** Which question of the conversation this is: the visitor's earlier turns,
 *  plus this one. */
export function questionNumber(history: readonly HistoryMessage[]): number {
  return history.filter((entry) => entry.role === "user").length + 1;
}

/** True once the visitor has already asked `cap` questions. */
export function pastQuestionCap(
  history: readonly HistoryMessage[],
  cap: number = questionCap(),
): boolean {
  return questionNumber(history) > cap;
}
