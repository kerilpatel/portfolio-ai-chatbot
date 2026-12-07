import {
  apiSurfaceKind,
  invalidConfig,
  missingConfig,
  supportsStreamOptions,
} from "./config.ts";
import { SYSTEM_PROMPT_VERSION } from "./system-prompt.ts";

/**
 * Health payload for Azure's deployment probe (plan section 8).
 *
 * Reports whether the Azure settings are *present*, never their values, so a
 * misconfigured deploy is diagnosable without the endpoint leaking anything.
 */
export type Health = {
  status: "ok";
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
  uptimeSeconds: number;
};

export function health(uptimeSeconds: number): Health {
  const missing = missingConfig();
  const invalid = invalidConfig();
  const version = process.env.AZURE_OPENAI_API_VERSION;
  return {
    status: "ok",
    promptVersion: SYSTEM_PROMPT_VERSION,
    configured: missing.length === 0 && invalid.length === 0,
    missing,
    invalid,
    apiSurface: version ? apiSurfaceKind(version) : null,
    streamUsage: supportsStreamOptions(),
    uptimeSeconds: Math.floor(uptimeSeconds),
  };
}
