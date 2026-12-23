import { NextRequest, NextResponse } from "next/server";

import { readBoundedText } from "@/lib/body";
import { corsHeaders } from "@/lib/cors";
import { MAX_FEEDBACK_BYTES, parseFeedback } from "@/lib/feedback";
import { logFeedback } from "@/lib/observability";
import { checkRateLimit, identifyClient } from "@/lib/rate-limit";

/**
 * POST /api/feedback - the widget's 👍/👎 on one reply.
 *
 * Writes a single `chat_feedback` log line and answers 204. Nothing else
 * happens: no model call, no storage beyond the log, which is where the
 * ratings are counted and joined to the replies they rate.
 */
export async function OPTIONS(req: NextRequest) {
  return new NextResponse(null, {
    status: 204,
    headers: corsHeaders(req.headers.get("origin")),
  });
}

export async function POST(req: NextRequest) {
  const headers = corsHeaders(req.headers.get("origin"));
  const fail = (status: number, error: string) =>
    NextResponse.json({ error }, { status, headers });

  const { key: client } = identifyClient(req.headers);
  // Its own bucket, so rating answers never uses up a visitor's questions -
  // but still bounded, so the log cannot be flooded.
  const limit = checkRateLimit(`feedback:${client}`);
  if (!limit.allowed) {
    return NextResponse.json(
      { error: "Too many ratings" },
      {
        status: 429,
        headers: { ...headers, "Retry-After": String(limit.retryAfterSeconds) },
      },
    );
  }

  const type = req.headers.get("content-type")?.split(";")[0].trim();
  if (type?.toLowerCase() !== "application/json") {
    return fail(415, "Content-Type must be application/json");
  }

  const body = await readBoundedText(req.body, MAX_FEEDBACK_BYTES);
  if (!body.ok) {
    return fail(
      413,
      `Request body must be at most ${MAX_FEEDBACK_BYTES} bytes`,
    );
  }

  const feedback = parseFeedback(body.text);
  if (!feedback.ok) return fail(400, feedback.error);

  logFeedback(client, {
    requestId: feedback.requestId,
    rating: feedback.rating,
  });
  return new NextResponse(null, { status: 204, headers });
}
