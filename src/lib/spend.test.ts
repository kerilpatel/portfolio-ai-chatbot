import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";

import {
  UNREPORTED_CALL_INR,
  __resetSpend,
  budgetExhausted,
  costInr,
  monthKey,
  pricesFromEnv,
  recordFailedCall,
  recordSpend,
  spendCapInr,
  spendSnapshot,
} from "./spend.ts";

const DEC = new Date("2026-12-15T10:00:00Z");
const JAN = new Date("2027-01-01T00:00:01Z");
const PRICES = { input: 20, cachedInput: 2, output: 100 };

let dir: string;

beforeEach(() => {
  __resetSpend();
  dir = mkdtempSync(join(tmpdir(), "spend-"));
});

afterEach(() => {
  delete process.env.SPEND_STATE_FILE;
  delete process.env.MONTHLY_SPEND_CAP_INR;
  delete process.env.SPEND_INR_PER_M_INPUT;
  delete process.env.SPEND_INR_PER_M_CACHED_INPUT;
  delete process.env.SPEND_INR_PER_M_OUTPUT;
  rmSync(dir, { recursive: true, force: true });
});

describe("costInr", () => {
  it("bills input and output at their own rates", () => {
    const cost = costInr(
      { promptTokens: 1_000_000, completionTokens: 1_000_000 },
      PRICES,
    );
    assert.equal(cost, 120);
  });

  it("bills cached input at the cached rate, not on top of input", () => {
    const cost = costInr(
      { promptTokens: 1_000_000, cachedTokens: 400_000, completionTokens: 0 },
      PRICES,
    );
    // 600k uncached at ₹20/M + 400k cached at ₹2/M.
    assert.ok(Math.abs(cost - 12.8) < 1e-9, `got ${cost}`);
  });

  it("never lets a cached count above the prompt make spend negative", () => {
    const cost = costInr({ promptTokens: 10, cachedTokens: 50 }, PRICES);
    assert.ok(cost >= 0);
  });

  it("matches a measured live turn at deployed prices (~₹0.028)", () => {
    // 2026-12-15, first live JSON request: 1209 prompt, 68 completion.
    const cost = costInr({ promptTokens: 1209, completionTokens: 68 });
    assert.ok(cost > 0.02 && cost < 0.04, `got ${cost}`);
  });
});

describe("configuration", () => {
  it("defaults the cap to ₹70, leaving ₹30 of the ₹100 for evals", () => {
    assert.equal(spendCapInr(), 70);
  });

  it("ignores a cap that is not a positive number", () => {
    for (const bad of ["0", "-5", "lots", ""]) {
      process.env.MONTHLY_SPEND_CAP_INR = bad;
      assert.equal(spendCapInr(), 70, `"${bad}"`);
    }
  });

  it("takes price overrides, so a repricing needs no release", () => {
    process.env.SPEND_INR_PER_M_OUTPUT = "200";
    assert.equal(pricesFromEnv().output, 200);
  });
});

describe("monthKey", () => {
  it("is the UTC calendar month", () => {
    assert.equal(monthKey(DEC), "2026-12");
    // 05:00 IST on 1 Jan is still 31 Dec in UTC.
    assert.equal(monthKey(new Date("2026-12-31T23:30:00Z")), "2026-12");
  });
});

describe("budget", () => {
  it("is not exhausted until spend reaches the cap", () => {
    process.env.MONTHLY_SPEND_CAP_INR = "1";
    recordSpend({ promptTokens: 0, completionTokens: 5_000 }, DEC); // ~₹0.58
    assert.equal(budgetExhausted(DEC), false);
    recordSpend({ promptTokens: 0, completionTokens: 5_000 }, DEC); // ~₹1.16
    assert.equal(budgetExhausted(DEC), true);
  });

  it("charges a call with no reported usage instead of treating it as free", () => {
    assert.equal(recordSpend(undefined, DEC), UNREPORTED_CALL_INR);
    assert.equal(recordSpend({}, DEC), UNREPORTED_CALL_INR);
    assert.equal(spendSnapshot(DEC).spentInr, 0.2);
  });

  it("starts the new month from zero", () => {
    process.env.MONTHLY_SPEND_CAP_INR = "0.05";
    recordSpend(undefined, DEC);
    assert.equal(budgetExhausted(DEC), true);
    assert.equal(budgetExhausted(JAN), false);
    assert.equal(spendSnapshot(JAN).spentInr, 0);
  });
});

describe("persistence", () => {
  it("survives a restart when SPEND_STATE_FILE is set", () => {
    process.env.SPEND_STATE_FILE = join(dir, "nested", "spend.json");
    recordSpend(undefined, DEC);
    recordSpend(undefined, DEC);

    __resetSpend(); // the process restarts
    assert.equal(spendSnapshot(DEC).spentInr, 0.2);
  });

  it("writes plain totals, nothing about any request", () => {
    process.env.SPEND_STATE_FILE = join(dir, "spend.json");
    recordSpend({ promptTokens: 1000, completionTokens: 50 }, DEC);
    const saved = JSON.parse(
      readFileSync(process.env.SPEND_STATE_FILE, "utf8"),
    );
    assert.deepEqual(Object.keys(saved).sort(), ["inr", "month"]);
  });

  it("treats a corrupt file as no count rather than crashing", () => {
    process.env.SPEND_STATE_FILE = join(dir, "spend.json");
    writeFileSync(process.env.SPEND_STATE_FILE, "{not json");
    assert.equal(budgetExhausted(DEC), false);
    recordSpend(undefined, DEC);
    assert.equal(spendSnapshot(DEC).spentInr, 0.1);
  });

  it("ignores a saved count that is not a sane number", () => {
    process.env.SPEND_STATE_FILE = join(dir, "spend.json");
    writeFileSync(
      process.env.SPEND_STATE_FILE,
      JSON.stringify({ month: "2026-12", inr: -40 }),
    );
    assert.equal(spendSnapshot(DEC).spentInr, 0);
  });

  it("keeps counting in memory when the file cannot be written", () => {
    // A directory where the file should be makes every write fail.
    process.env.SPEND_STATE_FILE = dir;
    const original = console.error;
    console.error = () => {};
    try {
      recordSpend(undefined, DEC);
      recordSpend(undefined, DEC);
    } finally {
      console.error = original;
    }
    assert.equal(spendSnapshot(DEC).spentInr, 0.2);
  });

  it("is memory-only when SPEND_STATE_FILE is unset", () => {
    recordSpend(undefined, DEC);
    __resetSpend();
    assert.equal(spendSnapshot(DEC).spentInr, 0);
  });
});

describe("recordFailedCall", () => {
  it("charges nothing when Azure refused the request", () => {
    for (const status of [400, 429, 500]) {
      assert.equal(recordFailedCall({ status, code: "x" }, DEC), 0);
    }
    assert.equal(spendSnapshot(DEC).spentInr, 0);
  });

  it("charges a timeout or dropped connection as an unreported call", () => {
    assert.equal(
      recordFailedCall(new Error("timeout"), DEC),
      UNREPORTED_CALL_INR,
    );
    assert.equal(recordFailedCall("weird", DEC), UNREPORTED_CALL_INR);
    assert.equal(spendSnapshot(DEC).spentInr, 0.2);
  });
});
