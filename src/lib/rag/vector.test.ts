import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it, mock } from "node:test";

import { chunkCorpus, contentHash } from "./chunk.ts";
import { CORPUS } from "./corpus.ts";
import {
  type VectorSettings,
  embeddingRequest,
  lookupTurnVectors,
  similarityFromScore,
  vectorSettings,
} from "./vector.ts";

const CHUNKS = chunkCorpus(CORPUS);
const SETTINGS: VectorSettings = {
  openaiEndpoint: "https://aoai.example.com",
  openaiKey: "k1",
  apiVersion: "v1",
  deployment: "embed",
  searchEndpoint: "https://search.example.com",
  searchKey: "k2",
  indexName: "portfolio-corpus",
};
const SECRET_QUESTION = "a question that must never reach a log line";

type Call = { url: string; body: Record<string, unknown> };

/** A fake for both services: embeddings answer with one vector per input,
 *  searches with `hits`. */
function fakeFetch(hits: unknown[], calls: Call[] = []): typeof fetch {
  return (async (url: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body));
    calls.push({ url, body });
    const json = url.includes("/embeddings")
      ? {
          data: (body.input as string[]).map((_, index) => ({
            index,
            embedding: [0.1, 0.2],
          })),
        }
      : { value: hits };
    return new Response(JSON.stringify(json), { status: 200 });
  }) as typeof fetch;
}

const chunk = CHUNKS[0];
const fresh = {
  "@search.score": 0.625,
  chunkId: chunk.id,
  contentHash: contentHash(chunk.text),
};

let warn: ReturnType<typeof mock.method>;
beforeEach(() => {
  warn = mock.method(console, "warn", () => {});
});
afterEach(() => warn.mock.restore());

describe("vectorSettings", () => {
  it("is off unless every setting is present", () => {
    assert.equal(vectorSettings({}), null);
    assert.equal(
      vectorSettings({
        AZURE_OPENAI_ENDPOINT: "https://a",
        AZURE_OPENAI_API_KEY: "k",
        AZURE_OPENAI_API_VERSION: "v1",
        AZURE_OPENAI_EMBEDDING_DEPLOYMENT: "embed",
        AZURE_SEARCH_ENDPOINT: "https://s/",
        AZURE_SEARCH_API_KEY: "",
      }),
      null,
    );
  });

  it("defaults the index name and trims the search endpoint", () => {
    const settings = vectorSettings({
      AZURE_OPENAI_ENDPOINT: "https://a",
      AZURE_OPENAI_API_KEY: "k",
      AZURE_OPENAI_API_VERSION: "v1",
      AZURE_OPENAI_EMBEDDING_DEPLOYMENT: "embed",
      AZURE_SEARCH_ENDPOINT: "https://s/",
      AZURE_SEARCH_API_KEY: "k",
    });
    assert.equal(settings?.indexName, "portfolio-corpus");
    assert.equal(settings?.searchEndpoint, "https://s");
  });
});

describe("embeddingRequest", () => {
  it("names the deployment as the model on the v1 surface", () => {
    const request = embeddingRequest(SETTINGS, ["q"]);
    assert.equal(request.url, "https://aoai.example.com/openai/v1/embeddings");
    assert.deepEqual(request.body, {
      input: ["q"],
      dimensions: 512,
      model: "embed",
    });
  });

  it("puts the deployment in the path on a dated surface", () => {
    const request = embeddingRequest(
      { ...SETTINGS, apiVersion: "2024-10-21" },
      ["q"],
    );
    assert.equal(
      request.url,
      "https://aoai.example.com/openai/deployments/embed/embeddings?api-version=2024-10-21",
    );
    assert.equal(request.body.model, undefined);
  });
});

describe("similarityFromScore", () => {
  it("inverts the cosine score AI Search reports", () => {
    // 1 / (1 + (1 - 0.4)) = 0.625
    assert.ok(Math.abs(similarityFromScore(0.625) - 0.4) < 1e-12);
    assert.equal(similarityFromScore(1), 1);
  });
});

describe("lookupTurnVectors", () => {
  it("is off, with no network call, when unconfigured", async () => {
    const calls: Call[] = [];
    const result = await lookupTurnVectors("q", [], CHUNKS, {
      settings: null,
      fetcher: fakeFetch([], calls),
    });
    assert.deepEqual(result, { vectors: {}, status: "off", staleHits: 0 });
    assert.equal(calls.length, 0);
  });

  it("converts hits and drops ones the local corpus does not match", async () => {
    const result = await lookupTurnVectors("q", [], CHUNKS, {
      settings: SETTINGS,
      fetcher: fakeFetch([
        fresh,
        { ...fresh, chunkId: CHUNKS[1].id }, // hash of a different text
        { "@search.score": 0.9, chunkId: "gone#0", contentHash: "x" },
      ]),
    });
    assert.equal(result.status, "ok");
    assert.equal(result.staleHits, 2);
    assert.deepEqual(
      result.vectors.direct?.map((h) => h.chunkId),
      [chunk.id],
    );
    assert.ok(Math.abs(result.vectors.direct![0].similarity - 0.4) < 1e-12);
    assert.equal(result.vectors.widened, undefined);
    assert.deepEqual(result.queryVector, [0.1, 0.2]);
  });

  it("embeds the widened query in the same call when there is history", async () => {
    const calls: Call[] = [];
    const history = [
      { role: "user" as const, content: "Who issued your AWS certification?" },
      { role: "assistant" as const, content: "AWS." },
    ];
    const result = await lookupTurnVectors("When?", history, CHUNKS, {
      settings: SETTINGS,
      fetcher: fakeFetch([fresh], calls),
    });
    const embeds = calls.filter((c) => c.url.includes("/embeddings"));
    assert.equal(embeds.length, 1);
    assert.deepEqual(embeds[0].body.input, [
      "When?",
      "When? Who issued your AWS certification?",
    ]);
    assert.equal(calls.length, 3);
    assert.equal(result.vectors.widened?.length, 1);
  });

  it("fails soft on an HTTP error, logging the status and not the question", async () => {
    const result = await lookupTurnVectors(SECRET_QUESTION, [], CHUNKS, {
      settings: SETTINGS,
      fetcher: (async () =>
        new Response(SECRET_QUESTION, { status: 503 })) as typeof fetch,
    });
    assert.equal(result.status, "failed");
    assert.deepEqual(result.vectors, {});
    const logged = String(warn.mock.calls[0].arguments[0]);
    assert.match(logged, /HTTP 503 from aoai\.example\.com/);
    assert.ok(!logged.includes(SECRET_QUESTION));
  });

  it("gives up at the deadline", async () => {
    const hanging = ((_url: string, init: RequestInit) =>
      new Promise((_, reject) =>
        init.signal?.addEventListener("abort", () =>
          reject(init.signal?.reason),
        ),
      )) as typeof fetch;
    const started = Date.now();
    const result = await lookupTurnVectors("q", [], CHUNKS, {
      settings: SETTINGS,
      fetcher: hanging,
      timeoutMs: 30,
    });
    assert.equal(result.status, "failed");
    assert.ok(Date.now() - started < 1000);
    assert.match(String(warn.mock.calls[0].arguments[0]), /TimeoutError/);
  });
});
