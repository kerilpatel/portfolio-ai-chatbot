import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

/**
 * The month's model spend, and the ceiling that stops it (plan section 4).
 *
 * This is the layer that actually holds the ₹100/month ceiling. An Azure
 * budget only sends an email; the rate limit only bounds one visitor; this
 * counts every token the service is billed for and, once the month's
 * allowance is gone, the route stops calling the model and hands off to email
 * until the calendar month rolls over.
 *
 * Persisted to a file rather than held in memory, because F1 restarts the
 * process often - on idle, on deploy, on any config change - and a counter
 * that resets on restart is a counter a quiet week of restarts would erase.
 * App Service keeps `/home` across restarts, so SPEND_STATE_FILE points
 * there. Unset (local dev, CI) it is memory-only, which is the right default
 * for anything that is not production.
 */

export type Usage = {
  promptTokens?: number;
  completionTokens?: number;
  cachedTokens?: number;
};

/** Rupees per million tokens. */
export type Prices = { input: number; cachedInput: number; output: number };

/**
 * gpt-5.4-nano, Global Standard, South India, from the Azure Retail Prices
 * API on 2026-12-14. Tied to the deployed model: change the model and these
 * must change with it, or the ceiling is measured in the wrong currency of
 * tokens. Overridable without a release, in case Azure reprices.
 */
const DEFAULT_PRICES: Prices = {
  input: 18.5818,
  cachedInput: 1.8582,
  output: 116.1359,
};

/**
 * ₹70 of the ₹100. The rest is headroom for what this counter cannot see -
 * the eval's judge calls, which go straight to the deployment - and for the
 * gap between this estimate and Azure's invoice.
 */
const DEFAULT_CAP_INR = 70;

/**
 * Charged when a call was made but reported no usage - a stream cut off
 * before its final chunk, or an upstream error after Azure had started
 * work. Unknown is not free: this is several turns' worth at measured rates
 * (about ₹0.03 each), so a run of unreported calls errs towards stopping
 * early rather than overspending.
 */
export const UNREPORTED_CALL_INR = 0.1;

function positiveNumber(raw: string | undefined, fallback: number): number {
  const value = Number(raw);
  return raw !== undefined && Number.isFinite(value) && value > 0
    ? value
    : fallback;
}

export function pricesFromEnv(): Prices {
  return {
    input: positiveNumber(
      process.env.SPEND_INR_PER_M_INPUT,
      DEFAULT_PRICES.input,
    ),
    cachedInput: positiveNumber(
      process.env.SPEND_INR_PER_M_CACHED_INPUT,
      DEFAULT_PRICES.cachedInput,
    ),
    output: positiveNumber(
      process.env.SPEND_INR_PER_M_OUTPUT,
      DEFAULT_PRICES.output,
    ),
  };
}

export function spendCapInr(): number {
  return positiveNumber(process.env.MONTHLY_SPEND_CAP_INR, DEFAULT_CAP_INR);
}

/** What one call cost. Cached input is billed at its own, lower rate. */
export function costInr(
  usage: Usage,
  prices: Prices = pricesFromEnv(),
): number {
  const prompt = usage.promptTokens ?? 0;
  const cached = Math.min(usage.cachedTokens ?? 0, prompt);
  const completion = usage.completionTokens ?? 0;
  return (
    ((prompt - cached) * prices.input +
      cached * prices.cachedInput +
      completion * prices.output) /
    1_000_000
  );
}

/** Calendar month in UTC - when Azure's monthly budget resets too. */
export function monthKey(now: Date): string {
  return now.toISOString().slice(0, 7);
}

type State = { month: string; inr: number };

let state: State | undefined;

function stateFile(): string | undefined {
  return process.env.SPEND_STATE_FILE || undefined;
}

function load(now: Date): State {
  const month = monthKey(now);
  if (!state) {
    state = { month, inr: 0 };
    const file = stateFile();
    if (file) {
      try {
        const saved = JSON.parse(readFileSync(file, "utf8"));
        if (
          typeof saved?.month === "string" &&
          typeof saved?.inr === "number" &&
          Number.isFinite(saved.inr) &&
          saved.inr >= 0
        ) {
          state = { month: saved.month, inr: saved.inr };
        }
      } catch {
        // No file yet is the normal first run. A corrupt one is treated the
        // same way, which forgives at most one month's count - the Azure
        // budget alert is the backstop for that.
      }
    }
  }
  if (state.month !== month) state = { month, inr: 0 };
  return state;
}

function persist(current: State): void {
  const file = stateFile();
  if (!file) return;
  try {
    mkdirSync(dirname(file), { recursive: true });
    // Written then renamed, so a restart mid-write leaves the old count
    // rather than a truncated file that would parse as no count at all.
    const temp = `${file}.tmp`;
    writeFileSync(temp, JSON.stringify(current));
    renameSync(temp, file);
  } catch (error) {
    // Losing persistence must not take chat down with it: the count stays
    // right in memory until the next restart, and this line says why the
    // file did not keep up.
    console.error("[spend] could not persist spend state", error);
  }
}

/** True once this month's allowance is spent: no more model calls. */
export function budgetExhausted(now: Date = new Date()): boolean {
  return load(now).inr >= spendCapInr();
}

/**
 * Adds one model call to the month. Pass `undefined` when a call was made but
 * Azure reported no usage, which is charged at `UNREPORTED_CALL_INR` rather
 * than nothing.
 */
export function recordSpend(
  usage: Usage | undefined,
  now: Date = new Date(),
): number {
  const known =
    usage !== undefined &&
    (usage.promptTokens !== undefined || usage.completionTokens !== undefined);
  const cost = known ? costInr(usage) : UNREPORTED_CALL_INR;
  const current = load(now);
  current.inr += cost;
  persist(current);
  return cost;
}

/**
 * Charges a model call that threw, by what the failure implies was billed.
 *
 * An error carrying an HTTP status is Azure answering with a refusal - a 400
 * for a bad parameter, a 429, a 5xx - and a refused request generated
 * nothing. One without a status is a timeout or a dropped connection, where
 * Azure may well have done the work, so it is charged as an unreported call.
 */
export function recordFailedCall(
  error: unknown,
  now: Date = new Date(),
): number {
  const status =
    typeof error === "object" && error !== null
      ? (error as { status?: unknown }).status
      : undefined;
  if (typeof status === "number") return 0;
  return recordSpend(undefined, now);
}

/** For the health probe: totals only, nothing about any request. */
export function spendSnapshot(now: Date = new Date()) {
  const current = load(now);
  return {
    month: current.month,
    spentInr: Math.round(current.inr * 100) / 100,
    capInr: spendCapInr(),
  };
}

/** Test-only: forget the in-memory state so the next call reloads. */
export function __resetSpend(): void {
  state = undefined;
}
