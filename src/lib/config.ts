/**
 * Single source of truth for the Azure settings the chat path needs.
 *
 * Shared by the chat route and the health probe so the two cannot drift: a
 * var added here is immediately both enforced and reported.
 */
export const REQUIRED_VARS = [
  "AZURE_OPENAI_ENDPOINT",
  "AZURE_OPENAI_API_KEY",
  "AZURE_OPENAI_DEPLOYMENT",
  "AZURE_OPENAI_API_VERSION",
] as const;

/**
 * The SDK defaults to a 10 minute timeout and retries timeouts twice, so an
 * unanswered request could hold a visitor for roughly half an hour. App
 * Service cuts the connection long before that - the documented figures are
 * 230s on Windows and 240s on Linux, both from the load balancer's four
 * minute idle timeout - so the visitor would see a platform error page rather
 * than the contact-redirect reply, and the graceful fallback would be
 * invisible exactly when it is needed.
 *
 * 30s is generous for a reply capped at 400 tokens, and one retry covers a
 * transient blip while keeping the worst case near 60s - far inside the lower
 * of the two figures, so the hosting choice cannot invalidate it. Override per
 * environment with AZURE_OPENAI_TIMEOUT_MS.
 */
const DEFAULT_TIMEOUT_MS = 30_000;
export const MAX_RETRIES = 1;

export function timeoutMs(): number {
  const raw = Number(process.env.AZURE_OPENAI_TIMEOUT_MS);
  return Number.isFinite(raw) && raw > 0 ? raw : DEFAULT_TIMEOUT_MS;
}

/**
 * Whether the configured API version accepts `stream_options`.
 *
 * It arrived on the preview track in 2024-09-01-preview and is part of the v1
 * API, but the dated GA versions - 2024-10-21 included - do not declare it.
 * Azure answers an unrecognised request argument with a 400, so sending it
 * blindly risks failing every streamed request on a GA version. The streamed
 * reply still works without it; only the token totals are missing, which is
 * the lesser loss.
 *
 * Checked against the published 2024-10-21 OpenAPI spec: `stream_options` is
 * not among the request properties, and `usage` carries no
 * `prompt_tokens_details`, so cached-token accounting needs the v1 API too.
 */
export function supportsStreamOptions(): boolean {
  const version = process.env.AZURE_OPENAI_API_VERSION ?? "";
  // Every v1 spelling qualifies, `latest` included - it names the v1 GA
  // surface, so omitting it here would silently drop token totals for a
  // perfectly good configuration. Dated previews qualify too, which is why
  // this is a substring test rather than the exact match `apiSurface` needs.
  return V1_VERSIONS.has(version) || version.includes("preview");
}

/** Upper bound on a generated reply, whichever parameter name carries it. */
export const MAX_REPLY_TOKENS = 400;

/**
 * Generation parameters that suit the deployed model.
 *
 * The reasoning models - the o-series and the GPT-5 reasoning family - reject
 * `max_tokens` outright in favour of `max_completion_tokens`, and reject
 * `temperature` along with the other sampling controls. Non-reasoning
 * deployments are the mirror image: `max_tokens` is merely deprecated there,
 * while `max_completion_tokens` is unsupported on older ones such as `gpt-4`
 * turbo-2024-04-09. So there is no parameter set that satisfies both, and only
 * whoever made the deployment knows which it is - hence the switch rather than
 * a guess. Getting it wrong is a 400, and the upstream error log names the
 * offending parameter.
 */
export function isReasoningModel(): boolean {
  return (process.env.AZURE_OPENAI_REASONING_MODEL ?? "").trim() === "true";
}

/**
 * The efforts Azure accepts across reasoning models. Not every model takes
 * every value - gpt-5.4-nano takes `none`, the original gpt-5 family stops
 * at `minimal` - which is why this is a setting rather than a constant:
 * the right value depends on what is deployed.
 */
const REASONING_EFFORTS = new Set([
  "none",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
]);

/**
 * `AZURE_OPENAI_REASONING_EFFORT`, if set. Reasoning tokens are billed as
 * output, the dearest kind, and a portfolio Q&A over a short context needs
 * none of them: the lowest effort the model accepts is both the cheapest and
 * the fastest first token. Unset sends nothing and the model uses its own
 * default.
 */
export function reasoningEffort(): string | undefined {
  const value = (process.env.AZURE_OPENAI_REASONING_EFFORT ?? "").trim();
  return REASONING_EFFORTS.has(value) ? value : undefined;
}

export function generationParams(): Record<string, number | string> {
  if (!isReasoningModel()) {
    return { max_tokens: MAX_REPLY_TOKENS, temperature: 0.3 };
  }
  const effort = reasoningEffort();
  return {
    max_completion_tokens: MAX_REPLY_TOKENS,
    ...(effort ? { reasoning_effort: effort } : {}),
  };
}

export type AzureConfig = {
  endpoint: string;
  apiKey: string;
  deployment: string;
  apiVersion: string;
};

/**
 * Which Azure API surface the configured version selects, and how to reach it.
 *
 * Azure has two data-plane shapes and they are not interchangeable:
 *
 *   dated  {endpoint}/openai/deployments/{deployment}/chat/completions
 *            ?api-version=2024-10-21
 *   v1     {endpoint}/openai/v1/chat/completions
 *
 * The SDK's `AzureOpenAI` class only builds the first. It always appends
 * `?api-version=<whatever you passed>` and always inserts the
 * `/deployments/{model}` segment, so handing it `apiVersion: "v1"` produces
 * `/openai/deployments/{d}/chat/completions?api-version=v1` - the old path
 * with a version string Azure has never issued. Verified by pointing the
 * client at a local server and reading the request line, because this is
 * exactly the kind of thing that is invisible until it 404s in production.
 * `.env.example` recommended `v1`, so following this repo's own advice would
 * have broken every request.
 *
 * For the v1 surface Microsoft prescribes the plain `OpenAI` client with
 * `/openai/v1/` appended to the endpoint, which is what `baseURL` carries
 * here. The key then travels as a bearer token rather than an `api-key`
 * header; both are accepted there, and the bearer form is what the documented
 * JavaScript example uses.
 *
 * Three cases, because "preview" means two different things. Bare `preview` is
 * the v1 preview surface: same path, `?api-version=preview`. A *dated*
 * preview such as `2025-04-01-preview` is the old surface, so it stays dated -
 * which is why this matches exactly rather than looking for a substring.
 */
export type ApiSurface =
  | { kind: "v1"; baseURL: string; versionQuery?: "preview" | "latest" }
  | { kind: "dated"; apiVersion: string };

/**
 * The values the v1 surface accepts as an `api-version`, per the lifecycle
 * guide: "we will support two values: `latest` and `preview`. If `api-version`
 * is not passed traffic is automatically routed to the `latest` GA version."
 *
 * `v1` is this repo's own spelling for "the v1 surface, send no version at
 * all", which is the documented default behaviour.
 */
const V1_VERSIONS = new Set(["v1", "preview", "latest"]);

/**
 * Dated versions, which "all follow the YYYY-MM-DD date structure" - with an
 * optional `-preview` suffix for the dated preview track.
 *
 * Matched rather than merely "not one of the v1 values" so that a typo is a
 * configuration error instead of a silent fall-through to the dated surface.
 */
const DATED_VERSION = /^\d{4}-\d{2}-\d{2}(-preview)?$/;

export function isKnownApiVersion(version: string): boolean {
  return V1_VERSIONS.has(version) || DATED_VERSION.test(version);
}

/**
 * Which surface a version selects, or null when it names neither.
 *
 * Separate from `apiSurface` because the health probe needs the category
 * without an endpoint to build a URL from, and two copies of the rule would
 * be two chances to disagree about what `latest` means.
 */
export function apiSurfaceKind(version: string): "v1" | "dated" | null {
  if (!isKnownApiVersion(version)) return null;
  return V1_VERSIONS.has(version) ? "v1" : "dated";
}

export function apiSurface(version: string, endpoint: string): ApiSurface {
  const trimmed = endpoint.replace(/\/+$/, "");
  if (apiSurfaceKind(version) === "v1") {
    return {
      kind: "v1",
      baseURL: `${trimmed}/openai/v1/`,
      // `v1` means "send none"; the other two are passed through literally.
      ...(version === "v1"
        ? {}
        : { versionQuery: version as "preview" | "latest" }),
    };
  }
  return { kind: "dated", apiVersion: version };
}

/** Names of absent settings - names only, never values. */
export function missingConfig(): string[] {
  return REQUIRED_VARS.filter((name) => !process.env[name]);
}

/**
 * Names of settings that are present but unusable.
 *
 * A present-but-wrong value is worse than an absent one: the absent case was
 * already reported, while a malformed endpoint sailed through as `configured`
 * and then failed deep in the SDK as `TypeError: Invalid URL`. That surfaced
 * as an upstream error with no status or code to extract, so the logs blamed
 * Azure for what was a local typo, and the health probe said everything was
 * fine.
 */
export function invalidConfig(): string[] {
  const invalid: string[] = [];
  const endpoint = process.env.AZURE_OPENAI_ENDPOINT;

  if (endpoint) {
    let url: URL | undefined;
    try {
      url = new URL(endpoint);
    } catch {
      // Most often the scheme is missing: `my-resource.openai.azure.com`.
      invalid.push("AZURE_OPENAI_ENDPOINT");
    }

    if (url && url.protocol !== "https:" && url.protocol !== "http:") {
      invalid.push("AZURE_OPENAI_ENDPOINT");
    } else if (url && url.pathname.includes("/openai")) {
      // The SDK appends the /openai/... path itself, so including it here
      // yields a doubled path and a 404 that looks like a missing deployment.
      invalid.push("AZURE_OPENAI_ENDPOINT");
    }
  }

  // A version that names neither surface is the same class of fault as a
  // malformed endpoint, and worth catching for the same reason. `apiSurface`
  // matches the v1 spellings exactly, so anything unrecognised - a typo like
  // `v11`, or a half-remembered `2024-10` - falls through to the dated
  // surface and fails as an upstream 400. That reads as Azure being broken
  // rather than a local typo, which is exactly what this function exists to
  // prevent.
  //
  // The cost of being strict is that a format Azure invents later is rejected
  // until the pattern is updated. That is a loud failure naming the variable,
  // which is much the better of the two.
  const version = process.env.AZURE_OPENAI_API_VERSION;
  if (version && !isKnownApiVersion(version)) {
    invalid.push("AZURE_OPENAI_API_VERSION");
  }

  // A typo here would otherwise be dropped silently and the model would run
  // at its default effort - billed, slower, and invisible.
  const effort = (process.env.AZURE_OPENAI_REASONING_EFFORT ?? "").trim();
  if (effort && !REASONING_EFFORTS.has(effort)) {
    invalid.push("AZURE_OPENAI_REASONING_EFFORT");
  }

  return invalid;
}

/**
 * Returns the config, or the names of what is absent. Deliberately not a
 * throw: a missing setting is a broken deploy, not an upstream failure, and
 * the caller needs to tell those apart when it logs.
 */
export function azureConfig():
  | { ok: true; config: AzureConfig }
  | { ok: false; missing: string[]; invalid: string[] } {
  const missing = missingConfig();
  const invalid = invalidConfig();
  if (missing.length > 0 || invalid.length > 0) {
    return { ok: false, missing, invalid };
  }

  return {
    ok: true,
    config: {
      endpoint: process.env.AZURE_OPENAI_ENDPOINT!,
      apiKey: process.env.AZURE_OPENAI_API_KEY!,
      deployment: process.env.AZURE_OPENAI_DEPLOYMENT!,
      apiVersion: process.env.AZURE_OPENAI_API_VERSION!,
    },
  };
}
