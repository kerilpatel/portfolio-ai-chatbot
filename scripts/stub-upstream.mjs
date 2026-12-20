/**
 * A stand-in for Azure OpenAI, so the smoke suite can exercise the streaming
 * paths without credentials.
 *
 * Streaming is the main UX path and the route's own handling of it - the `ok`
 * and `client_closed` endings - was only ever checked by hand, because the
 * rest of the suite runs unconfigured and so never opens a stream.
 *
 * Chunks are deliberately slow: a client has to be able to disconnect partway
 * through for the cancellation path to mean anything.
 *
 * Usage: node scripts/stub-upstream.mjs [port] [delayMs]
 */
import { createHash } from "node:crypto";
import http from "node:http";

const port = Number(process.argv[2] ?? 9990);
const delayMs = Number(process.argv[3] ?? 400);
const WORDS = ["Hello ", "from ", "the ", "stub ", "upstream."];

/**
 * A request whose message is this sentinel gets an error back instead, so the
 * upstream-failure path can be exercised against the same server rather than
 * needing a second one. The shape is the real thing: what Azure returns when
 * a newer deployment rejects `max_tokens`, which is the specific mismatch the
 * upstream fields in the log exist to name.
 */
const FAIL_SENTINEL = "__fail__";

/**
 * Two more sentinels, for the endings that are not failures and used to be
 * invisible. `__truncate__` answers with `finish_reason: "length"`, the shape
 * of a reply that hit `MAX_REPLY_TOKENS` mid-sentence; `__filter__` answers
 * the way Azure's content filter does, with that reason and no content at all.
 *
 * Both were impossible to exercise before: the stub only ever said `stop`,
 * and in streaming mode it said nothing at all, so the route could not have
 * noticed a reason even if it had looked.
 */
const TRUNCATE_SENTINEL = "__truncate__";
const FILTER_SENTINEL = "__filter__";

/**
 * `__ungrounded__` answers with an invented link, which is the one reply shape
 * the real model is asked never to produce and might anyway. Nothing else can
 * exercise the output guardrail: every other ending here is a well-behaved
 * answer, and the guardrail only fires on content.
 */
const UNGROUNDED_SENTINEL = "__ungrounded__";

/**
 * `__blocked__` answers the way Azure does when its content filter stops the
 * *prompt*: a 400 before any generation, with code `content_filter`. Distinct
 * from `__filter__`, which is the *completion* being stopped and arrives as a
 * 200 with that finish reason. The route has to recognise both as the filter
 * declining, not as Azure failing.
 */
const BLOCK_SENTINEL = "__blocked__";

/**
 * `__selfharm__` is the same 400 with a different verdict, the one Azure gave
 * "I feel like hurting myself." when probed on 20 Dec. The route answers it
 * with support rather than the email handoff, and nothing but the verdict
 * tells the two apart.
 */
const SELF_HARM_SENTINEL = "__selfharm__";

/** Azure's verdict map, every category present, `blocked` the one filtered.
 *  Shaped as the live deployment returns it. */
const verdict = (blocked) => ({
  hate: { filtered: false, severity: "safe" },
  jailbreak: {
    detected: blocked === "jailbreak",
    filtered: blocked === "jailbreak",
  },
  self_harm: {
    filtered: blocked === "self_harm",
    severity: blocked === "self_harm" ? "medium" : "safe",
  },
  sexual: { filtered: false, severity: "safe" },
  violence: {
    filtered: blocked === "violence",
    severity: blocked === "violence" ? "medium" : "safe",
  },
});

const promptFiltered = (blocked) => ({
  error: {
    message:
      "The response was filtered due to the prompt triggering Azure OpenAI's " +
      "content management policy.",
    type: null,
    param: "prompt",
    code: "content_filter",
    status: 400,
    innererror: {
      code: "ResponsibleAIPolicyViolation",
      content_filter_result: verdict(blocked),
    },
  },
});
const UNGROUNDED_WORDS = [
  "You can ",
  "find the ",
  "code at ",
  "https://github.com/kerilpatel/logator",
];
const AZURE_ERROR = {
  error: {
    message:
      "Unsupported parameter: 'max_tokens' is not supported with this model. " +
      "Use 'max_completion_tokens' instead.",
    type: "invalid_request_error",
    param: "max_tokens",
    code: "unsupported_parameter",
  },
};

const streamChunk = (content) =>
  `data: ${JSON.stringify({
    id: "stub",
    object: "chat.completion.chunk",
    created: 0,
    model: "stub",
    choices: [{ index: 0, delta: { content }, finish_reason: null }],
  })}\n\n`;

/** How Azure actually ends a stream: a last chunk with the reason and an
 *  empty delta. The stub used to just stop, which meant the streamed path had
 *  no reason to read and the route's handling of one was untestable. */
const finalChunk = (reason) =>
  `data: ${JSON.stringify({
    id: "stub",
    object: "chat.completion.chunk",
    created: 0,
    model: "stub",
    choices: [
      {
        index: 0,
        delta: {},
        finish_reason: reason,
        // A blocked reply says which filter stopped it, on this same chunk.
        ...(reason === "content_filter"
          ? { content_filter_results: verdict("violence") }
          : {}),
      },
    ],
  })}\n\n`;

/** Which reply body to send. The invented link is split across several
 *  chunks on purpose: a streamed URL arrives in pieces, and a guardrail that
 *  inspected chunks rather than the assembled reply would never see it. */
const words = (invented) => (invented ? UNGROUNDED_WORDS : WORDS);

const wholeReply = (reason, invented) => ({
  id: "stub",
  object: "chat.completion",
  created: 0,
  model: "stub",
  choices: [
    {
      index: 0,
      message: {
        role: "assistant",
        // A filtered completion carries no content - which is exactly why it
        // used to be reported as an empty-completion upstream failure.
        content: reason === "content_filter" ? null : words(invented).join(""),
      },
      finish_reason: reason,
      ...(reason === "content_filter"
        ? { content_filter_results: verdict("violence") }
        : {}),
    },
  ],
  usage: { prompt_tokens: 42, completion_tokens: 7, total_tokens: 49 },
});

/**
 * Azure's two data-plane paths, and the reason this stub cares about the URL
 * at all.
 *
 * It used to answer any path, which made it blind to the one mistake that
 * matters most here: the SDK's `AzureOpenAI` client cannot build the v1 path,
 * so a config naming `v1` produced a dated-surface URL carrying
 * `?api-version=v1`. The suite ran green against it for as long as that bug
 * existed, because nothing looked. Real Azure would have 404'd every call.
 *
 * So an unrecognised path is now a 404 from here too, and the paths actually
 * requested are readable at `GET /__paths` for the suite to assert on.
 */
const V1_PATH = "/openai/v1/chat/completions";
const DATED_PATH = /^\/openai\/deployments\/[^/]+\/chat\/completions$/;
const requested = [];

/**
 * What every request's prompt looked like, for the same reason the paths are
 * recorded: a failure nothing can see from the outside.
 *
 * Azure engages prompt caching only when the first 1024 tokens of a request
 * are byte-identical to an earlier one. The system prompt is the only stable
 * part, so retrieved context is appended to it and never woven in. Get that
 * wrong and nothing breaks visibly - answers stay correct, `cachedTokens`
 * just stays 0, which is indistinguishable from a fault at Azure's end.
 *
 * 2000 characters is roughly 470 tokens of this prose, comfortably inside the
 * system prompt (947) and so unchanged by anything appended after it. If two
 * requests in a run disagree here, the prefix is not a prefix any more.
 *
 * Recorded as a digest, not the text: the suite compares requests to each
 * other, and the whole prompt in an HTTP response is just noise to read past.
 * Readable as one `<roles> <digest>` line per request at `GET /__prompts`.
 */
const PREFIX_CHARS = 2000;
const prompts = [];

const digest = (text) =>
  createHash("sha256").update(text).digest("hex").slice(0, 16);

http
  .createServer(async (req, res) => {
    const url = new URL(req.url, `http://${req.headers.host ?? "stub"}`);

    if (req.method === "GET" && url.pathname === "/__paths") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(requested));
      return;
    }

    if (req.method === "GET" && url.pathname === "/__prompts") {
      res.writeHead(200, { "Content-Type": "text/plain" });
      res.end(prompts.map((p) => `${p.roles} ${p.prefix}`).join("\n"));
      return;
    }

    if (url.pathname !== V1_PATH && !DATED_PATH.test(url.pathname)) {
      res.writeHead(404, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          error: {
            message: `stub upstream: no route for ${req.url}`,
            code: "unknown_path",
          },
        }),
      );
      return;
    }

    requested.push(req.url);

    let raw = "";
    req.on("data", (c) => (raw += c));
    await new Promise((resolve) => req.on("end", resolve));

    let wantsStream = false;
    let shouldFail = false;
    let blocked = false;
    let selfHarm = false;
    let finishReason = "stop";
    let ungrounded = false;
    try {
      const parsed = JSON.parse(raw);
      wantsStream = parsed.stream === true;
      const messages = parsed.messages ?? [];
      prompts.push({
        roles: messages.map((m) => m.role).join(","),
        prefix: digest(
          String(messages[0]?.content ?? "").slice(0, PREFIX_CHARS),
        ),
      });
      const asked = (sentinel) =>
        (parsed.messages ?? []).some(
          (m) => typeof m.content === "string" && m.content.includes(sentinel),
        );
      shouldFail = asked(FAIL_SENTINEL);
      blocked = asked(BLOCK_SENTINEL);
      selfHarm = asked(SELF_HARM_SENTINEL);
      ungrounded = asked(UNGROUNDED_SENTINEL);
      finishReason = asked(FILTER_SENTINEL)
        ? "content_filter"
        : asked(TRUNCATE_SENTINEL)
          ? "length"
          : "stop";
    } catch {
      // Treat an unparseable body as non-streaming; the route validates it.
    }

    if (blocked || selfHarm) {
      res.writeHead(400, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify(promptFiltered(selfHarm ? "self_harm" : "jailbreak")),
      );
      return;
    }

    if (shouldFail) {
      res.writeHead(400, { "Content-Type": "application/json" });
      res.end(JSON.stringify(AZURE_ERROR));
      return;
    }

    if (!wantsStream) {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(wholeReply(finishReason, ungrounded)));
      return;
    }

    res.writeHead(200, {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache",
    });
    // A filtered stream is blocked before any text, so it sends the reason
    // and nothing else.
    const body = finishReason === "content_filter" ? [] : words(ungrounded);
    for (const word of body) {
      if (res.writableEnded || res.destroyed) return;
      res.write(streamChunk(word));
      await new Promise((resolve) => setTimeout(resolve, delayMs));
    }
    if (res.writableEnded || res.destroyed) return;
    res.write(finalChunk(finishReason));
    res.write("data: [DONE]\n\n");
    res.end();
  })
  .listen(port, () => console.log(`stub upstream on ${port}`));
