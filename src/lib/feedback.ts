/**
 * The 👍/👎 control's request body (plan section 6, online evaluation).
 *
 * Deliberately narrow: the id of the answer being rated and the rating, and
 * nothing else. A free-text "why" field would turn a metadata log into one
 * that holds whatever a visitor types - the privacy tradeoff the plan leaves
 * undecided - so the body cannot carry one.
 */
import type { FeedbackRating } from "./observability.ts";

/** A rating is a handful of bytes; anything near this is not one. */
export const MAX_FEEDBACK_BYTES = 256;

/** `randomUUID()`'s shape, so the field cannot smuggle arbitrary text into
 *  the log either. */
const REQUEST_ID =
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

export type FeedbackParse =
  | { ok: true; requestId: string; rating: FeedbackRating }
  | { ok: false; error: string };

export function parseFeedback(text: string): FeedbackParse {
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    return { ok: false, error: "Invalid JSON body" };
  }
  if (typeof body !== "object" || body === null || Array.isArray(body)) {
    return { ok: false, error: "Body must be a JSON object" };
  }

  const { requestId, rating, ...rest } = body as Record<string, unknown>;
  if (Object.keys(rest).length > 0) {
    return { ok: false, error: "Only `requestId` and `rating` are accepted" };
  }
  if (typeof requestId !== "string" || !REQUEST_ID.test(requestId)) {
    return { ok: false, error: "`requestId` must be the id of a reply" };
  }
  if (rating !== "up" && rating !== "down") {
    return { ok: false, error: '`rating` must be "up" or "down"' };
  }
  return { ok: true, requestId, rating };
}
