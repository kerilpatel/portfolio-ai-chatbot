import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";

import {
  MAX_REPLY_TOKENS,
  MAX_RETRIES,
  apiSurface,
  azureConfig,
  generationParams,
  invalidConfig,
  missingConfig,
  supportsStreamOptions,
  timeoutMs,
} from "./config.ts";

const KEYS = [
  "AZURE_OPENAI_ENDPOINT",
  "AZURE_OPENAI_API_KEY",
  "AZURE_OPENAI_DEPLOYMENT",
  "AZURE_OPENAI_API_VERSION",
  "AZURE_OPENAI_TIMEOUT_MS",
  "AZURE_OPENAI_REASONING_MODEL",
  "AZURE_OPENAI_REASONING_EFFORT",
];
const saved = Object.fromEntries(KEYS.map((k) => [k, process.env[k]]));

afterEach(() => {
  for (const [key, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

function setAll() {
  // The endpoint is URL-validated and the API version is matched against the
  // surfaces Azure actually serves, so both need realistic values; only the
  // key and deployment are opaque strings here.
  process.env.AZURE_OPENAI_ENDPOINT = "https://example.openai.azure.com";
  process.env.AZURE_OPENAI_API_KEY = "value";
  process.env.AZURE_OPENAI_DEPLOYMENT = "value";
  process.env.AZURE_OPENAI_API_VERSION = "v1";
}

describe("azureConfig", () => {
  it("returns the config once everything is present", () => {
    setAll();
    const result = azureConfig();
    assert.ok(result.ok);
    assert.equal(result.config.deployment, "value");
  });

  // It must report rather than throw, so the caller can log a misconfigured
  // deploy separately from an upstream failure.
  it("reports missing names instead of throwing", () => {
    setAll();
    delete process.env.AZURE_OPENAI_ENDPOINT;
    const result = azureConfig();
    assert.equal(result.ok, false);
    assert.ok(!result.ok && result.missing.includes("AZURE_OPENAI_ENDPOINT"));
  });

  it("agrees with missingConfig", () => {
    setAll();
    delete process.env.AZURE_OPENAI_API_KEY;
    assert.deepEqual(missingConfig(), ["AZURE_OPENAI_API_KEY"]);
  });
});

describe("timeoutMs", () => {
  it("defaults to 30s, well inside App Service's ~230s cutoff", () => {
    delete process.env.AZURE_OPENAI_TIMEOUT_MS;
    assert.equal(timeoutMs(), 30_000);
  });

  it("honours a valid override", () => {
    process.env.AZURE_OPENAI_TIMEOUT_MS = "2000";
    assert.equal(timeoutMs(), 2000);
  });

  it("falls back on junk, zero or negative values", () => {
    for (const bad of ["abc", "", "0", "-5"]) {
      process.env.AZURE_OPENAI_TIMEOUT_MS = bad;
      assert.equal(timeoutMs(), 30_000, `should reject ${JSON.stringify(bad)}`);
    }
  });

  it("keeps the worst case under the platform limit", () => {
    delete process.env.AZURE_OPENAI_TIMEOUT_MS;
    assert.ok(timeoutMs() * (MAX_RETRIES + 1) < 230_000);
  });
});

describe("supportsStreamOptions", () => {
  // Dated GA versions do not declare stream_options, and Azure answers an
  // unrecognised request argument with 400 - so sending it would break every
  // streamed request rather than merely lose the token counts.
  it("is false for the dated GA versions", () => {
    for (const version of ["2024-10-21", "2024-06-01", "2023-05-15"]) {
      process.env.AZURE_OPENAI_API_VERSION = version;
      assert.equal(
        supportsStreamOptions(),
        false,
        `expected false: ${version}`,
      );
    }
  });

  it("is true for the v1 API and preview versions", () => {
    for (const version of ["v1", "preview", "2024-09-01-preview"]) {
      process.env.AZURE_OPENAI_API_VERSION = version;
      assert.equal(supportsStreamOptions(), true, `expected true: ${version}`);
    }
  });

  it("is false when unset, the safer default", () => {
    delete process.env.AZURE_OPENAI_API_VERSION;
    assert.equal(supportsStreamOptions(), false);
  });
});

describe("generationParams", () => {
  it("sends max_tokens and temperature for an ordinary deployment", () => {
    delete process.env.AZURE_OPENAI_REASONING_MODEL;
    const params = generationParams();
    assert.equal(params.max_tokens, MAX_REPLY_TOKENS);
    assert.equal(params.temperature, 0.3);
    assert.ok(!("max_completion_tokens" in params));
  });

  // Reasoning models reject max_tokens AND temperature, so switching only the
  // token parameter would just move the 400 to the next one.
  it("drops temperature and renames the token cap for a reasoning model", () => {
    process.env.AZURE_OPENAI_REASONING_MODEL = "true";
    const params = generationParams();
    assert.equal(params.max_completion_tokens, MAX_REPLY_TOKENS);
    assert.ok(!("max_tokens" in params), "max_tokens is rejected");
    assert.ok(!("temperature" in params), "temperature is rejected");
  });

  it("sends the configured reasoning effort to a reasoning model", () => {
    process.env.AZURE_OPENAI_REASONING_MODEL = "true";
    process.env.AZURE_OPENAI_REASONING_EFFORT = "none";
    assert.equal(generationParams().reasoning_effort, "none");
  });

  it("sends no effort when unset, leaving the model's default", () => {
    process.env.AZURE_OPENAI_REASONING_MODEL = "true";
    delete process.env.AZURE_OPENAI_REASONING_EFFORT;
    assert.ok(!("reasoning_effort" in generationParams()));
  });

  // An ordinary deployment rejects the parameter outright.
  it("never sends an effort to an ordinary deployment", () => {
    delete process.env.AZURE_OPENAI_REASONING_MODEL;
    process.env.AZURE_OPENAI_REASONING_EFFORT = "low";
    assert.ok(!("reasoning_effort" in generationParams()));
  });

  it("drops an effort it does not recognise rather than sending it", () => {
    process.env.AZURE_OPENAI_REASONING_MODEL = "true";
    process.env.AZURE_OPENAI_REASONING_EFFORT = "nil";
    assert.ok(!("reasoning_effort" in generationParams()));
  });

  it("treats anything other than true as an ordinary deployment", () => {
    for (const value of ["false", "1", "yes", "", "TRUE"]) {
      process.env.AZURE_OPENAI_REASONING_MODEL = value;
      assert.ok(
        "max_tokens" in generationParams(),
        `should not opt in for ${JSON.stringify(value)}`,
      );
    }
  });
});

describe("invalidConfig", () => {
  it("reports a reasoning effort it does not recognise", () => {
    setAll();
    process.env.AZURE_OPENAI_REASONING_EFFORT = "minimum";
    assert.deepEqual(invalidConfig(), ["AZURE_OPENAI_REASONING_EFFORT"]);
    process.env.AZURE_OPENAI_REASONING_EFFORT = "minimal";
    assert.deepEqual(invalidConfig(), []);
  });

  it("accepts a well-formed endpoint", () => {
    setAll();
    assert.deepEqual(invalidConfig(), []);
  });

  // The usual slip: pasting the host without a scheme. This used to pass
  // validation and then fail inside the SDK as "TypeError: Invalid URL",
  // logged as an upstream error with no status or code to extract.
  it("rejects an endpoint with no scheme", () => {
    setAll();
    process.env.AZURE_OPENAI_ENDPOINT = "example.openai.azure.com";
    assert.deepEqual(invalidConfig(), ["AZURE_OPENAI_ENDPOINT"]);
  });

  // The SDK appends /openai/... itself, so including it doubles the path and
  // the 404 looks like a missing deployment.
  it("rejects an endpoint that already carries the openai path", () => {
    setAll();
    process.env.AZURE_OPENAI_ENDPOINT =
      "https://example.openai.azure.com/openai/deployments/gpt-4o";
    assert.deepEqual(invalidConfig(), ["AZURE_OPENAI_ENDPOINT"]);
  });

  // Same class of fault as a malformed endpoint, and caught here for the same
  // reason: `apiSurface` matches the v1 spellings exactly, so an unrecognised
  // version falls through to the dated surface and fails as an upstream 400 -
  // which reads as Azure being broken rather than a local typo.
  it("rejects an api version that names neither surface", () => {
    for (const version of ["v11", "2024-10", "latest-preview", "value", "1"]) {
      setAll();
      process.env.AZURE_OPENAI_API_VERSION = version;
      assert.deepEqual(
        invalidConfig(),
        ["AZURE_OPENAI_API_VERSION"],
        `expected rejection: ${version}`,
      );
    }
  });

  it("accepts every version Azure actually serves", () => {
    for (const version of [
      "v1",
      "preview",
      "latest",
      "2024-10-21",
      "2023-05-15",
      "2025-04-01-preview",
    ]) {
      setAll();
      process.env.AZURE_OPENAI_API_VERSION = version;
      assert.deepEqual(invalidConfig(), [], `expected acceptance: ${version}`);
    }
  });

  it("rejects a non-http scheme", () => {
    setAll();
    process.env.AZURE_OPENAI_ENDPOINT = "ftp://example.openai.azure.com";
    assert.deepEqual(invalidConfig(), ["AZURE_OPENAI_ENDPOINT"]);
  });

  it("says nothing about an endpoint that is merely absent", () => {
    setAll();
    delete process.env.AZURE_OPENAI_ENDPOINT;
    assert.deepEqual(invalidConfig(), [], "absent is missingConfig's business");
  });

  it("makes azureConfig refuse a malformed endpoint", () => {
    setAll();
    process.env.AZURE_OPENAI_ENDPOINT = "example.openai.azure.com";
    const result = azureConfig();
    assert.equal(result.ok, false);
    assert.ok(!result.ok && result.invalid.includes("AZURE_OPENAI_ENDPOINT"));
    assert.ok(!result.ok && result.missing.length === 0, "it is present");
  });
});

describe("apiSurface", () => {
  const ENDPOINT = "https://example.openai.azure.com";

  // The bug this exists to prevent: `AzureOpenAI` always appends
  // `?api-version=<value>` and always inserts `/deployments/{model}`, so a
  // config naming `v1` used to produce the dated path carrying an
  // api-version Azure has never issued. `.env.example` recommended `v1`.
  it("sends v1 to the v1 path with no version query", () => {
    const surface = apiSurface("v1", ENDPOINT);
    assert.equal(surface.kind, "v1");
    assert.ok(surface.kind === "v1");
    assert.equal(surface.baseURL, `${ENDPOINT}/openai/v1/`);
    assert.equal(
      surface.versionQuery,
      undefined,
      "sending no version routes to the latest GA version",
    );
  });

  // Bare `preview` is the v1 surface's preview flavour: same path, plus
  // `?api-version=preview`.
  it("sends preview to the v1 path with the version query", () => {
    const surface = apiSurface("preview", ENDPOINT);
    assert.ok(surface.kind === "v1");
    assert.equal(surface.baseURL, `${ENDPOINT}/openai/v1/`);
    assert.equal(surface.versionQuery, "preview");
  });

  // The lifecycle guide names two values for the v1 surface, `latest` and
  // `preview`. `latest` was missed when the surface rule was written, so it
  // fell through to the dated surface - the same fault as `v1` had, one case
  // over.
  it("sends latest to the v1 path with the version query", () => {
    const surface = apiSurface("latest", ENDPOINT);
    assert.ok(surface.kind === "v1");
    assert.equal(surface.baseURL, `${ENDPOINT}/openai/v1/`);
    assert.equal(surface.versionQuery, "latest");
  });

  // The distinction that makes this an exact match rather than a substring
  // test: a *dated* preview belongs to the old surface, and treating it as v1
  // would aim it at a path that does not serve it.
  it("keeps a dated preview on the dated surface", () => {
    const surface = apiSurface("2025-04-01-preview", ENDPOINT);
    assert.ok(surface.kind === "dated");
    assert.equal(surface.apiVersion, "2025-04-01-preview");
  });

  it("keeps a dated GA version on the dated surface", () => {
    const surface = apiSurface("2024-10-21", ENDPOINT);
    assert.ok(surface.kind === "dated");
    assert.equal(surface.apiVersion, "2024-10-21");
  });

  // The SDK trimmed trailing slashes itself; building the URL here means
  // doing it here, or the result carries `//openai/v1/`.
  it("does not double a slash from the endpoint", () => {
    const surface = apiSurface("v1", `${ENDPOINT}///`);
    assert.ok(surface.kind === "v1");
    assert.equal(surface.baseURL, `${ENDPOINT}/openai/v1/`);
  });
});
