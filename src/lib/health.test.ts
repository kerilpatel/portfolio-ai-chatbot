import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";

import { health } from "./health.ts";
import { __resetSpend, recordSpend } from "./spend.ts";
import { SYSTEM_PROMPT_VERSION } from "./system-prompt.ts";

const REQUIRED = [
  "AZURE_OPENAI_ENDPOINT",
  "AZURE_OPENAI_API_KEY",
  "AZURE_OPENAI_DEPLOYMENT",
  "AZURE_OPENAI_API_VERSION",
];
const saved = Object.fromEntries(REQUIRED.map((k) => [k, process.env[k]]));

afterEach(() => {
  for (const [key, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

/** The endpoint is URL-validated and the version is matched against the
 *  surfaces Azure serves, so both need realistic values. */
function setAll() {
  process.env.AZURE_OPENAI_ENDPOINT = "https://example.openai.azure.com";
  process.env.AZURE_OPENAI_API_KEY = "set";
  process.env.AZURE_OPENAI_DEPLOYMENT = "set";
  process.env.AZURE_OPENAI_API_VERSION = "v1";
}

describe("health", () => {
  it("reports configured once every setting is present", () => {
    setAll();
    const result = health(12.7);
    assert.equal(result.configured, true);
    assert.deepEqual(result.missing, []);
  });

  it("names the missing settings without reporting configured", () => {
    setAll();
    delete process.env.AZURE_OPENAI_API_KEY;
    const result = health(0);
    assert.equal(result.configured, false);
    assert.deepEqual(result.missing, ["AZURE_OPENAI_API_KEY"]);
  });

  // The endpoint is public, so it must never echo a credential.
  it("never includes a setting's value", () => {
    setAll();
    process.env.AZURE_OPENAI_API_KEY = "super-secret-value";
    const serialised = JSON.stringify(health(1));
    assert.ok(!serialised.includes("super-secret-value"));
  });

  it("still reports status ok when unconfigured - the process is up", () => {
    for (const key of REQUIRED) delete process.env[key];
    assert.equal(health(1).status, "ok");
  });

  it("carries the prompt version and a whole-second uptime", () => {
    const result = health(12.7);
    assert.equal(result.promptVersion, SYSTEM_PROMPT_VERSION);
    assert.equal(result.uptimeSeconds, 12);
  });

  // The surface choice is consequential and otherwise invisible: the two
  // live at different paths, need different clients, and cached-token
  // accounting exists only on v1.
  it("reports which api surface the version selects", () => {
    setAll();
    assert.equal(health(0).apiSurface, "v1");

    process.env.AZURE_OPENAI_API_VERSION = "latest";
    assert.equal(health(0).apiSurface, "v1");

    process.env.AZURE_OPENAI_API_VERSION = "2024-10-21";
    assert.equal(health(0).apiSurface, "dated");

    process.env.AZURE_OPENAI_API_VERSION = "2025-04-01-preview";
    assert.equal(
      health(0).apiSurface,
      "dated",
      "a dated preview is the old surface, not v1",
    );
  });

  it("reports no surface when the version is absent or unrecognised", () => {
    setAll();
    delete process.env.AZURE_OPENAI_API_VERSION;
    assert.equal(health(0).apiSurface, null);

    setAll();
    process.env.AZURE_OPENAI_API_VERSION = "v11";
    const result = health(0);
    assert.equal(result.apiSurface, null);
    assert.equal(result.configured, false, "and it is reported as invalid");
    assert.deepEqual(result.invalid, ["AZURE_OPENAI_API_VERSION"]);
  });

  // So a deploy that silently stopped reporting usage is diagnosable from
  // here, rather than by noticing an absence in the logs.
  it("reports whether streamed replies will carry token totals", () => {
    setAll();
    assert.equal(health(0).streamUsage, true);

    process.env.AZURE_OPENAI_API_VERSION = "2024-10-21";
    assert.equal(health(0).streamUsage, false);
  });

  it("reports the month's spend against the cap, as totals only", () => {
    __resetSpend();
    recordSpend(undefined);
    const { budget } = health(0);
    assert.equal(budget.spentInr, 0.1);
    assert.equal(budget.capInr, 70);
    assert.match(budget.month, /^\d{4}-\d{2}$/);
    assert.deepEqual(Object.keys(budget).sort(), [
      "capInr",
      "month",
      "spentInr",
    ]);
    __resetSpend();
  });

  it("reports the build it was started from, and null outside a deploy", () => {
    delete process.env.BUILD_SHA;
    assert.equal(health(0).build, null);
    process.env.BUILD_SHA = "aecc358";
    assert.equal(health(0).build, "aecc358");
    delete process.env.BUILD_SHA;
  });
});
