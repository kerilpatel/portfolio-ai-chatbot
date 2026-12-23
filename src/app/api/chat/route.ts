import { NextRequest, NextResponse } from "next/server";

import { randomUUID } from "node:crypto";
import { AzureOpenAI, OpenAI } from "openai";

import { readBoundedText } from "@/lib/body";
import { cacheKey, cacheable, getCached, putCached } from "@/lib/cache";
import {
  MAX_RETRIES,
  apiSurface,
  azureConfig,
  generationParams,
  supportsStreamOptions,
  timeoutMs,
} from "@/lib/config";
import {
  choiceFilterCategories,
  declinedReply,
  promptFilterCategories,
} from "@/lib/content-filter";
import { corsHeaders } from "@/lib/cors";
import { ungroundedContacts } from "@/lib/grounding";
import { handoffReply } from "@/lib/handoff";
import { parseHistory } from "@/lib/history";
import { buildMessages } from "@/lib/messages";
import {
  type RequestLog,
  logRequest,
  retrievalFields,
  upstreamFields,
} from "@/lib/observability";
import { pastQuestionCap, questionNumber } from "@/lib/question-cap";
import { chunkCorpus } from "@/lib/rag/chunk";
import { CORPUS } from "@/lib/rag/corpus";
import { retrieveForTurn } from "@/lib/rag/retrieve";
import { lookupTurnVectors } from "@/lib/rag/vector";
import {
  checkRateLimit,
  identifyClient,
  rateLimitHeaders,
} from "@/lib/rate-limit";
import {
  cacheScope,
  findSemantic,
  semanticCacheable,
  storeSemantic,
} from "@/lib/semantic-cache";
import { budgetExhausted, recordFailedCall, recordSpend } from "@/lib/spend";
import { SSE_DONE, newStats, streamSSE } from "@/lib/stream";
import { SYSTEM_PROMPT_VERSION } from "@/lib/system-prompt";

/**
 * Shown instead of a raw error - see docs/plan.md section 4 and handoff.ts.
 * The visitor gets the email handoff; the status code and the log keep the
 * truth, so a 502 still counts as a failure for alerting while the body is
 * a way forward rather than an error.
 */
const UNAVAILABLE = handoffReply("unavailable");

/** Absent rather than `[]` in the log, like every other optional field: an
 *  empty list on a filtered line would read as "no filter fired". */
const nonEmpty = (list: string[]) => (list.length > 0 ? list : undefined);

const MAX_MESSAGE_LENGTH = 1000;

/**
 * Ceiling on the request body, checked from Content-Length before anything is
 * read. The message and history caps only apply after `req.json()` has already
 * buffered and parsed the whole body, so without this a single request could
 * make the service parse megabytes before being told it was too long. Rate
 * limiting caps how many requests arrive, not how large they are.
 *
 * A full request - a 1000 character message plus six history messages - is
 * around 5KB, so this leaves generous headroom.
 */
const MAX_BODY_BYTES = 16 * 1024;

/** Chunked once at module load rather than per request - the corpus is
 *  static, so re-splitting it on every question is pure waste. */
const CORPUS_CHUNKS = chunkCorpus(CORPUS);

/**
 * Requiring JSON is what makes the CORS allowlist actually protective.
 *
 * `text/plain`, `application/x-www-form-urlencoded` and `multipart/form-data`
 * are CORS-safelisted, so a cross-origin request using one of them is sent
 * without a preflight - the allowlist never gets asked. A plain-text body
 * carrying JSON therefore reached the model from any origin at all. Insisting
 * on `application/json` forces a preflight, which the allowlist then refuses.
 *
 * CORS only governs whether the caller may read the response; it never stopped
 * the request arriving and costing tokens.
 */
function isJsonRequest(contentType: string | null): boolean {
  // Tolerate parameters and casing: "application/json; charset=utf-8".
  return contentType?.split(";")[0].trim().toLowerCase() === "application/json";
}

/** Preflight. Allow headers come from the allowlist, so a rejected origin
 *  still gets a 204 - just without permission to read the real response. */
export async function OPTIONS(req: NextRequest) {
  return new NextResponse(null, {
    status: 204,
    headers: corsHeaders(req.headers.get("origin")),
  });
}

export async function POST(req: NextRequest) {
  const startedAt = Date.now();
  const { key: client, source: clientKeySource } = identifyClient(req.headers);
  const requestId = randomUUID();
  /** Every exit point logs exactly once - see plan section 7 - and every
   *  line carries the id the client can rate the answer by. */
  const log = (entry: RequestLog) =>
    logRequest(client, { requestId, ...entry });

  // Checked before the body is even read, so malformed spam still counts.
  const limit = checkRateLimit(client);

  // Every response carries the allowance, including the 400s - the request
  // was counted, so the client should see the cost of it.
  const cors = {
    ...corsHeaders(req.headers.get("origin")),
    ...rateLimitHeaders(limit),
    "X-Request-Id": requestId,
  };

  const reply = (body: unknown, status: number) =>
    NextResponse.json(body, { status, headers: cors });

  const bad = (error: string) => {
    log({
      outcome: "bad_request",
      status: 400,
      latencyMs: Date.now() - startedAt,
      clientKeySource,
    });
    return reply({ error }, 400);
  };

  if (!limit.allowed) {
    log({
      outcome: "rate_limited",
      status: 429,
      latencyMs: Date.now() - startedAt,
      clientKeySource,
    });
    return NextResponse.json(handoffReply("rate_limited"), {
      status: 429,
      headers: { ...cors, "Retry-After": String(limit.retryAfterSeconds) },
    });
  }

  if (!isJsonRequest(req.headers.get("content-type"))) {
    log({
      outcome: "bad_request",
      status: 415,
      latencyMs: Date.now() - startedAt,
      clientKeySource,
    });
    return reply({ error: "Content-Type must be application/json" }, 415);
  }

  // Cheap early reject when the client declares an oversized body. Not the
  // enforcement - a chunked request sends no Content-Length at all.
  const declaredLength = Number(req.headers.get("content-length"));
  if (Number.isFinite(declaredLength) && declaredLength > MAX_BODY_BYTES) {
    log({
      outcome: "bad_request",
      status: 413,
      latencyMs: Date.now() - startedAt,
      clientKeySource,
    });
    return reply(
      { error: `Request body must be at most ${MAX_BODY_BYTES} bytes` },
      413,
    );
  }

  // The real ceiling, applied while reading rather than from a header the
  // client controls and may omit.
  const body = await readBoundedText(req.body, MAX_BODY_BYTES);
  if (!body.ok) {
    log({
      outcome: "bad_request",
      status: 413,
      latencyMs: Date.now() - startedAt,
      clientKeySource,
    });
    return reply(
      { error: `Request body must be at most ${MAX_BODY_BYTES} bytes` },
      413,
    );
  }

  let message: unknown;
  let rawHistory: unknown;
  let wantsStream: unknown;
  try {
    ({
      message,
      history: rawHistory,
      stream: wantsStream,
    } = JSON.parse(body.text));
  } catch {
    return bad("Invalid JSON body");
  }

  if (typeof message !== "string" || message.trim().length === 0) {
    return bad("`message` must be a non-empty string");
  }
  if (message.length > MAX_MESSAGE_LENGTH) {
    return bad(`\`message\` must be at most ${MAX_MESSAGE_LENGTH} characters`);
  }

  // Untrusted: the client sends history back each turn. parseHistory rejects
  // any role other than user/assistant, so the guardrail prompt can't be
  // overwritten from the request body.
  const history = parseHistory(rawHistory);
  if (!history.ok) {
    return bad(history.error);
  }
  if (wantsStream !== undefined && typeof wantsStream !== "boolean") {
    return bad("`stream` must be a boolean");
  }

  // The per-conversation question cap, checked before anything that costs:
  // no embedding, no search, no model. Every question past it gets the
  // handoff, cached or not - unlike the budget below, this is the
  // conversation's natural end rather than a cost emergency, and a visitor
  // who reached it should hear the same thing whatever they ask next. JSON
  // even when a stream was asked for, like every other refusal here.
  const asked = questionNumber(history.all);
  if (pastQuestionCap(history.all)) {
    log({
      outcome: "question_cap",
      status: 200,
      latencyMs: Date.now() - startedAt,
      clientKeySource,
      promptVersion: SYSTEM_PROMPT_VERSION,
      messageChars: message.length,
      questionNumber: asked,
      historyMessages: history.messages.length,
    });
    return reply(handoffReply("question_cap"), 200);
  }

  // Retrieved before the config check, and therefore before the try, for two
  // reasons. The lexical half is a term scan over seventeen static chunks and
  // the vector half a soft-failing lookup worth about ₹0.00005, so running it
  // on a request that turns out to be misconfigured wastes nothing worth
  // saving. And it means every request that got past validation reports what
  // retrieval found, so `retrievedChunks: 0` has exactly one meaning - nothing
  // scored high enough - rather than also meaning the request died before
  // retrieval ran.
  //
  // The result is appended *after* the stable prompt, never woven into it.
  // Azure's prompt caching requires the first 1024 tokens to be byte-identical
  // between calls, so anything that varies per question has to sit behind
  // everything that does not - otherwise every request is a cache miss. It is
  // also why SYSTEM_PROMPT_VERSION still hashes only the stable part: that is
  // the thing whose changes matter across runs.
  //
  // The vector lookup never throws: off, failed or timed out, it returns no
  // hits and the turn is retrieved lexically, as it was before vectors.
  const lookup = await lookupTurnVectors(
    message,
    history.messages,
    CORPUS_CHUNKS,
  );
  const { chunks: retrieved, usedHistory } = retrieveForTurn(
    message,
    history.messages,
    CORPUS_CHUNKS,
    lookup.vectors,
  );
  const retrieval: Partial<RequestLog> = {
    ...retrievalFields(retrieved, usedHistory),
    vectorLookup: lookup.status,
    ...(lookup.staleHits > 0 ? { vectorStaleHits: lookup.staleHits } : {}),
    // Not retrieval, but this object is spread into every log line from here
    // on, which is exactly where the question number belongs: how far
    // conversations get is how the cap gets tuned.
    questionNumber: asked,
  };

  // Read before the try: a missing setting is a broken deploy, and logging it
  // as an upstream failure would make the two indistinguishable in the logs -
  // one needs a redeploy, the other a retry.
  const azureEnv = azureConfig();
  if (!azureEnv.ok) {
    console.error(
      "[api/chat] unusable config -",
      `missing: [${azureEnv.missing.join(", ")}]`,
      `invalid: [${azureEnv.invalid.join(", ")}]`,
    );
    log({
      outcome: "misconfigured",
      status: 502,
      latencyMs: Date.now() - startedAt,
      clientKeySource,
      promptVersion: SYSTEM_PROMPT_VERSION,
      messageChars: message.length,
      historyMessages: history.messages.length,
      ...retrieval,
    });
    return reply(UNAVAILABLE, 502);
  }

  const params = generationParams();

  /**
   * Keyed on everything that can change a correct answer - see `cacheKey`.
   * Built here rather than inside the try because a hit means there is no
   * upstream call to make, and nothing below this point can fail.
   */
  const key = cacheKey({
    question: message,
    promptVersion: SYSTEM_PROMPT_VERSION,
    deployment: azureEnv.config.deployment,
    params,
    history: history.messages,
    chunkIds: retrieved.map((chunk) => chunk.id),
  });

  /**
   * The semantic stage, for first turns only: a follow-up's answer depends
   * on the turns before it, which one question vector cannot represent. It
   * reuses the vector retrieval just computed, so it costs one search, not an
   * embedding, and runs only when the in-memory exact stage missed.
   */
  const firstTurn = history.messages.length === 0 && !!lookup.queryVector;
  const opaque = firstTurn && !semanticCacheable(message);
  if (opaque) retrieval.semanticCache = "skipped";
  const scope =
    firstTurn && !opaque
      ? cacheScope({
          promptVersion: SYSTEM_PROMPT_VERSION,
          deployment: azureEnv.config.deployment,
          params,
          chunks: CORPUS_CHUNKS,
        })
      : undefined;

  let cached = getCached(key);
  if (!cached && scope && lookup.queryVector) {
    const semantic = await findSemantic(lookup.queryVector, scope);
    // Added to the retrieval fields so every log line from here on - the hit,
    // or the completion that a miss leads to - says what the stage found.
    // A miss's similarity is how the bar's cost shows up in the logs.
    Object.assign(retrieval, {
      semanticCache: semantic.status,
      ...("similarity" in semantic && semantic.similarity !== undefined
        ? { semanticSimilarity: Number(semantic.similarity.toFixed(3)) }
        : {}),
    });
    if (semantic.status === "hit") {
      cached = semantic.reply;
      // Repeats of this exact question are then served from memory.
      putCached(key, cached);
    }
  }

  /** Both stages store the same replies under the same rules. The semantic
   *  store is not awaited: the visitor already has their answer. */
  const remember = (text: string) => {
    putCached(key, text);
    if (scope && lookup.queryVector) {
      void storeSemantic(key, lookup.queryVector, scope, text);
    }
  };

  if (cached) {
    log({
      outcome: "ok",
      status: 200,
      latencyMs: Date.now() - startedAt,
      clientKeySource,
      promptVersion: SYSTEM_PROMPT_VERSION,
      messageChars: message.length,
      historyMessages: history.messages.length,
      ...retrieval,
      // No token fields: nothing was spent. `cacheHit` is what distinguishes
      // that from Azure declining to report usage.
      cacheHit: true,
    });

    // A cached reply is streamed as one frame rather than replayed token by
    // token. The client's rendering is unchanged, and pacing it out to
    // imitate generation would spend the latency the cache just saved on
    // pretending the cache is not there.
    if (wantsStream === true) {
      const encoder = new TextEncoder();
      return new NextResponse(
        new ReadableStream({
          start(controller) {
            controller.enqueue(
              encoder.encode(`data: ${JSON.stringify({ delta: cached })}\n\n`),
            );
            controller.enqueue(encoder.encode(`data: ${SSE_DONE}\n\n`));
            controller.close();
          },
        }),
        {
          status: 200,
          headers: {
            ...cors,
            "Content-Type": "text/event-stream; charset=utf-8",
            "Cache-Control": "no-cache, no-transform",
            Connection: "keep-alive",
          },
        },
      );
    }

    return reply({ reply: cached }, 200);
  }

  // Past the cache on purpose: a cached reply costs nothing, so the most
  // common questions are still answered after the month's budget is gone.
  // Only a model call is refused. Answered as JSON even when a stream was
  // asked for, like every other refusal here - the client already has to read
  // the content type to handle a 429 or a 400.
  if (budgetExhausted()) {
    log({
      outcome: "budget_exhausted",
      status: 200,
      latencyMs: Date.now() - startedAt,
      clientKeySource,
      promptVersion: SYSTEM_PROMPT_VERSION,
      messageChars: message.length,
      historyMessages: history.messages.length,
      ...retrieval,
    });
    return reply(handoffReply("budget"), 200);
  }

  // Set once a call's cost is on the books, so the catch below does not
  // charge a second time for a failure raised after the call was paid for -
  // the empty-completion check throws from inside this try.
  let charged = false;

  try {
    // Which client depends on which surface the configured version names -
    // see `apiSurface`. The v1 surface needs the plain `OpenAI` client,
    // because `AzureOpenAI` can only build the dated `/deployments/...`
    // path and would silently aim a v1 request at it.
    const surface = apiSurface(
      azureEnv.config.apiVersion,
      azureEnv.config.endpoint,
    );
    const shared = { timeout: timeoutMs(), maxRetries: MAX_RETRIES };
    const azure =
      surface.kind === "v1"
        ? new OpenAI({
            baseURL: surface.baseURL,
            apiKey: azureEnv.config.apiKey,
            // The v1 surface takes a literal version word rather than a
            // date, and only for `preview` and `latest`; sending none routes
            // to the latest GA version, which is what plain `v1` means.
            ...(surface.versionQuery
              ? { defaultQuery: { "api-version": surface.versionQuery } }
              : {}),
            ...shared,
          })
        : new AzureOpenAI({
            endpoint: azureEnv.config.endpoint,
            apiKey: azureEnv.config.apiKey,
            deployment: azureEnv.config.deployment,
            apiVersion: surface.apiVersion,
            ...shared,
          });

    const request = {
      model: azureEnv.config.deployment,
      messages: buildMessages(message, history.messages, retrieved),
      ...params,
    };

    if (wantsStream === true) {
      const stats = newStats();
      const upstream = await azure.chat.completions.create({
        ...request,
        stream: true,
        // Asks for usage totals in the final chunk. Only sent when the API
        // version declares it - a GA version rejects the unknown argument
        // outright, which would break streaming rather than just lose the
        // token counts.
        ...(supportsStreamOptions()
          ? { stream_options: { include_usage: true } }
          : {}),
      });

      const encoder = new TextEncoder();
      const frames = streamSSE(
        upstream,
        stats,
        UNAVAILABLE,
        ungroundedContacts,
        // For Azure's content filter, on the prompt or the reply: the
        // service declined, nothing failed, and a retry would be stopped the
        // same way.
        declinedReply,
      );

      /** Shared by every ending, so they cannot drift apart. */
      const logStream = (
        outcome:
          "ok" | "filtered" | "ungrounded" | "upstream_error" | "client_closed",
      ) => {
        // Every stream ends here exactly once, so this is where it is paid
        // for. A visitor who disconnected or a stream cut off mid-way never
        // receives the usage chunk, and is charged as an unreported call.
        recordSpend(
          stats.promptTokens !== undefined ||
            stats.completionTokens !== undefined
            ? {
                promptTokens: stats.promptTokens,
                completionTokens: stats.completionTokens,
                cachedTokens: stats.cachedTokens,
              }
            : undefined,
        );
        log({
          outcome,
          status: 200,
          latencyMs: Date.now() - startedAt,
          clientKeySource,
          promptVersion: SYSTEM_PROMPT_VERSION,
          messageChars: message.length,
          historyMessages: history.messages.length,
          ...retrieval,
          promptTokens: stats.promptTokens,
          completionTokens: stats.completionTokens,
          cachedTokens: stats.cachedTokens,
          finishReason: stats.finishReason,
          ungroundedLinks: stats.ungrounded?.length,
          filterCategories: stats.filterCategories,
          ...(stats.failed ? upstreamFields(stats.error) : {}),
        });
      };

      const body = new ReadableStream({
        async pull(controller) {
          const { value, done } = await frames.next();
          if (done) {
            // Logged here rather than up front, so latency covers the whole
            // stream and the token counts have arrived.
            //
            // A filtered stream ends normally - the frames already sent stay
            // sent, because the 200 and everything before the block are on the
            // wire and cannot be recalled. Only the log can tell the endings
            // apart, which is the whole reason the reason is tracked.
            //
            // The reason is checked before `failed`, and that order is the
            // point rather than a style choice. A stream blocked before its
            // first token carries no text, so `streamSSE`'s empty-stream guard
            // throws and sets `failed` - correctly, since the visitor needs the
            // fallback frame. Reading `failed` first therefore filed the
            // blocked stream as `upstream_error`: the same misdiagnosis this
            // change removes from the non-streamed path, one path over. When a
            // reason explains the emptiness, the reason wins.
            // Same conditions as the non-streamed path, with the one extra
            // the stream adds: a visitor who disconnected is handled by
            // `cancel` below and never reaches here, so a half-received
            // reply cannot be stored as a whole one.
            if (
              !stats.failed &&
              !stats.ungrounded?.length &&
              cacheable(stats.finishReason)
            ) {
              remember(stats.text);
            }

            if (stats.ungrounded?.length) {
              // Named on stderr, not in the request log - see
              // `RequestLog.ungroundedLinks`. Worth having: the only way to
              // tell whether the prompt needs tightening or the corpus needs
              // a link it is missing is to see what the model reached for.
              console.warn(
                "[api/chat] ungrounded in streamed reply -",
                stats.ungrounded.join(" "),
              );
            }

            logStream(
              stats.finishReason === "content_filter"
                ? "filtered"
                : stats.failed
                  ? "upstream_error"
                  : stats.ungrounded?.length
                    ? "ungrounded"
                    : "ok",
            );
            controller.close();
            return;
          }
          controller.enqueue(encoder.encode(value));
        },

        // The runtime calls this when the visitor disconnects. Without it,
        // pull is simply never called again: the request produced no log at
        // all despite Azure having been called, and the upstream stream was
        // left open, still generating tokens nobody would read.
        async cancel() {
          logStream("client_closed");
          // Closing the generator propagates to the SDK's stream, which
          // aborts the request to Azure rather than draining it.
          await frames.return(undefined).catch(() => {});
        },
      });

      return new NextResponse(body, {
        status: 200,
        headers: {
          ...cors,
          "Content-Type": "text/event-stream; charset=utf-8",
          "Cache-Control": "no-cache, no-transform",
          Connection: "keep-alive",
        },
      });
    }

    const completion = await azure.chat.completions.create(request);
    recordSpend(
      completion.usage
        ? {
            promptTokens: completion.usage.prompt_tokens,
            completionTokens: completion.usage.completion_tokens,
            cachedTokens: completion.usage.prompt_tokens_details?.cached_tokens,
          }
        : undefined,
    );
    charged = true;

    const choice = completion.choices[0];
    const finishReason = choice?.finish_reason;
    const answer = choice?.message?.content?.trim();

    /** Shared by the two served endings below - same fields, different
     *  outcome, so a filtered reply still reports its token spend. */
    const logCompletion = (
      outcome: "ok" | "filtered" | "ungrounded",
      status: number,
      ungroundedLinks?: number,
      filterCategories?: string[],
    ) =>
      log({
        outcome,
        status,
        latencyMs: Date.now() - startedAt,
        clientKeySource,
        promptVersion: SYSTEM_PROMPT_VERSION,
        messageChars: message.length,
        historyMessages: history.messages.length,
        ...retrieval,
        promptTokens: completion.usage?.prompt_tokens,
        completionTokens: completion.usage?.completion_tokens,
        cachedTokens: completion.usage?.prompt_tokens_details?.cached_tokens,
        finishReason,
        ungroundedLinks,
        filterCategories,
      });

    // Checked before the empty-answer throw, because that is where this used
    // to end up. A blocked completion arrives with no content, so it threw
    // "Empty completion from Azure OpenAI" and was logged as `upstream_error`
    // with a 502 - and since the thrown Error carries no status, code or
    // param, `upstreamFields` added nothing, leaving a 502 that named no
    // fault at all. It read as Azure being down, and the indicated fix was a
    // retry, which would be filtered exactly the same way.
    //
    // Answered 200: nothing failed, the service declined. Any partial content
    // is dropped rather than served - a half-sentence stopped by the filter is
    // the one thing the visitor should not be shown.
    if (finishReason === "content_filter") {
      const blocked = choiceFilterCategories(choice);
      logCompletion("filtered", 200, undefined, nonEmpty(blocked));
      return reply(declinedReply(blocked), 200);
    }

    // The reason goes in the message because this path logs as
    // `upstream_error`, where `upstreamFields` finds nothing on a locally
    // thrown Error - so the structured line is a 502 naming no fault. Azure's
    // own enum value is safe to put here; it is not visitor content, and this
    // string only reaches stderr, never the request log.
    if (!answer) {
      throw new Error(
        `Empty completion from Azure OpenAI (finish_reason: ${finishReason})`,
      );
    }

    // Guardrail layer 3, enforced rather than requested. The prompt asks the
    // model not to invent things; this is the part of that promise a machine
    // can keep. Withheld whole rather than edited: a reply is not improved by
    // deleting a sentence out of the middle of it, and the email handoff is
    // exactly the right thing to offer when the bot cannot be trusted on how
    // to reach the owner.
    const ungrounded = ungroundedContacts(answer);
    if (ungrounded.length > 0) {
      console.warn("[api/chat] ungrounded in reply -", ungrounded.join(" "));
      logCompletion("ungrounded", 200, ungrounded.length);
      return reply(UNAVAILABLE, 200);
    }

    // Stored only now: past the filter check, past the empty check and past
    // the grounding check. Every one of those is a reply that must not be
    // served again, and two of them look like successes from here.
    if (cacheable(finishReason)) remember(answer);

    logCompletion("ok", 200);
    return reply({ reply: answer }, 200);
  } catch (error) {
    if (!charged) recordFailedCall(error);
    const upstream = upstreamFields(error);

    // Azure's filter stopping the *prompt* arrives as a thrown 400, not as a
    // finish reason, so it lands here. It is the same decision as a filtered
    // reply - the service declining - and was being filed as an upstream
    // error with a 502, which read as Azure down and told the visitor so.
    // Found by the first live eval run, on the injection rows.
    if (upstream.upstreamCode === "content_filter") {
      const blocked = promptFilterCategories(error);
      log({
        outcome: "filtered",
        status: 200,
        latencyMs: Date.now() - startedAt,
        clientKeySource,
        promptVersion: SYSTEM_PROMPT_VERSION,
        messageChars: message.length,
        historyMessages: history.messages.length,
        ...retrieval,
        ...upstream,
        filterCategories: nonEmpty(blocked),
      });
      return reply(declinedReply(blocked), 200);
    }

    console.error("[api/chat] upstream failure", error);
    log({
      outcome: "upstream_error",
      status: 502,
      latencyMs: Date.now() - startedAt,
      clientKeySource,
      promptVersion: SYSTEM_PROMPT_VERSION,
      messageChars: message.length,
      historyMessages: history.messages.length,
      ...retrieval,
      ...upstream,
    });
    return reply(UNAVAILABLE, 502);
  }
}
