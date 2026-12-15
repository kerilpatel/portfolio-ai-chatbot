import { cacheSize } from "./cache.ts";
import {
  apiSurfaceKind,
  invalidConfig,
  missingConfig,
  supportsStreamOptions,
} from "./config.ts";
import { spendSnapshot } from "./spend.ts";
import { SYSTEM_PROMPT_VERSION } from "./system-prompt.ts";

/**
 * Health payload for Azure's deployment probe (plan section 8).
 *
 * Reports whether the Azure settings are *present*, never their values, so a
 * misconfigured deploy is diagnosable without the endpoint leaking anything.
 */
export type Health = {
  status: "ok";
  /**
   * The commit this process was built from, or null outside a deploy.
   *
   * The deploy workflow stamps it into the start command and then waits for
   * the live instance to report it. Without that, the post-deploy check
   * passed against the *previous* process, which keeps serving until the new
   * one takes over - so a release that never started would still be reported
   * healthy. A commit id is no secret: it is public on the repository.
   */
  build: string | null;
  /** Which prompt revision this instance is serving - see system-prompt.ts. */
  promptVersion: string;
  /** All Azure settings present. False means chat will fall back, even though
   *  the process itself is up. */
  configured: boolean;
  /** Names of the missing settings - names only, never values. */
  missing: string[];
  /** Names of settings that are present but unusable, such as an endpoint
   *  that is not a valid URL. */
  invalid: string[];
  /**
   * Which Azure data-plane surface the configured version selects, or null
   * when it is absent or names neither.
   *
   * A category rather than the version itself, keeping to this module's rule
   * of reporting what is configured and not its values. It is here because
   * the choice is consequential and otherwise invisible: the two surfaces
   * live at different paths and need different clients, and cached-token
   * accounting exists only on `v1`. Finding out which one a deploy is on
   * should not require reading the code.
   */
  apiSurface: "v1" | "dated" | null;
  /**
   * Whether streamed replies will carry token totals.
   *
   * Mirrors what the chat route actually decides about `stream_options`, so a
   * deploy that silently stopped reporting usage can be diagnosed from here
   * rather than by inspecting logs for an absence.
   */
  streamUsage: boolean;
  /**
   * Replies currently held in the in-memory cache.
   *
   * A count, never the questions or answers. Here because the cache is
   * per-instance and empties on redeploy, so "is it doing anything" is a real
   * question with no other answer: a zero on an instance that has served
   * traffic means every reply is being bought twice, and the hit rate in the
   * logs cannot distinguish a cold cache from a broken one.
   */
  cachedReplies: number;
  /**
   * This month's model spend against the ceiling (plan section 4), in rupees.
   *
   * Totals only - nothing about any visitor or question. Here because the
   * ceiling is the one control that stops spending, and whether it is close,
   * or counting at all, should be answerable with one request rather than by
   * adding up log lines. A `spentInr` stuck at zero on an instance that has
   * answered questions means the counter is not wired, which is precisely
   * the failure nobody would otherwise notice until the invoice.
   */
  budget: { month: string; spentInr: number; capInr: number };
  uptimeSeconds: number;
};

export function health(uptimeSeconds: number): Health {
  const missing = missingConfig();
  const invalid = invalidConfig();
  const version = process.env.AZURE_OPENAI_API_VERSION;
  return {
    status: "ok",
    build: process.env.BUILD_SHA?.trim() || null,
    promptVersion: SYSTEM_PROMPT_VERSION,
    configured: missing.length === 0 && invalid.length === 0,
    missing,
    invalid,
    apiSurface: version ? apiSurfaceKind(version) : null,
    cachedReplies: cacheSize(),
    budget: spendSnapshot(),
    streamUsage: supportsStreamOptions(),
    uptimeSeconds: Math.floor(uptimeSeconds),
  };
}
