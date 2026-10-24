// Upstream error classification, ported from the reference gateway's
// Classify (internal/upstream/client.go), cut down to what a single-account
// client plugin can act on: the kind drives the client-facing hint, the
// retryable flag drives the AI-SDK isRetryable, and the parsed reset time
// turns "429" into "come back at HH:MM".
//
// Order is strict-to-loose; every layering decision below is copied from the
// reference and has a real misclassification incident behind it (see the
// comments it left: issue #31 6004 vs account cooldown, #175 14018, #28
// rate-limit wording on non-429 statuses, the 11128/11140 "request illegal"
// collision).

export type UpstreamErrorKind =
  | "model_blocked" // 11102: this backend has no such model
  | "credit_exhausted" // 402 / hard wording / 429+14018
  | "session_dead" // 12153 / "Offline user session not found"
  | "channel_refused" // 11128 "request illegal": device-token gate, account is healthy
  | "account_restricted" // 11140 "request illegal" / trial not activated
  | "model_rate_limited" // 429 + code 6004, carries an upstream reset wall-clock
  | "rate_limited" // 429 generic or limit wording on any status
  | "queue_busy" // 6021 queue.full: upstream cluster saturated, not an account problem
  | "content_blocked" // security-policy wording: fingerprint false positive
  | "bad_params" // 11101 / "Unmarshal chat params failed": our body, not the account
  | "prompt_too_long" // 11115 / "prompt is too long"
  | "image_invalid" // 11135 / invalid image wording
  | "not_found"
  | "server"
  | "client";

export interface UpstreamErrorClass {
  kind: UpstreamErrorKind;
  /** Client-facing guidance appended to the error message (may be empty). */
  hint: string;
  /** Upstream-stated reset wall-clock (their wording is UTC+8). */
  resetAtMs?: number;
  retryable: boolean;
}

/** hasBusinessCode matches `"code":11101` / `"code": 11101` / `"code":"11101"`. */
function hasBusinessCode(body: string, code: string): boolean {
  return new RegExp(`"code"\\s*:\\s*"?${code}"?`).test(body);
}

/** hardMarkers: billing-exhaustion wording (lowercase + CJK dual channel). */
const HARD_MARKERS = [
  "insufficient credit",
  "no credit",
  "credit exhausted",
  "credits exhausted",
  "out of credit",
  "quota exceeded",
  "quota exhaust",
  "payment required",
  "credit not enough",
  "not enough credit",
  "积分不足",
  "额度不足",
  "余额不足",
  "积分用完",
  "额度用尽",
  "没有积分",
];

/** softRateMarkers: throttle wording that rides non-429 statuses too. */
const SOFT_RATE_MARKERS = [
  "rate limit",
  "rate-limiting",
  "rate-limited",
  "too many requests",
  "usage limit",
  "请求过于频繁",
  "限流",
];

const SESSION_DEAD_MARKERS = ["Offline user session not found", "12153"];

/** Byte-exact security-policy wording (fingerprint false-positive signal). */
const CONTENT_BLOCKED_MARKERS = [
  "blocked by security policy",
  "unapproved channel",
  "illegal api invocation",
];

const BAD_PARAMS_MSG = "Unmarshal chat params failed";
const BAD_PARAMS_CODE = '"code":11101';

const PROMPT_TOO_LONG_MARKERS = [
  '"code":11115',
  '"code": 11115',
  '"code":"11115"',
  "prompt is too long",
];

const IMAGE_INVALID_MARKERS = [
  "invalid image_url content",
  "invalid_image_data",
  "replace the image",
];

const ACCOUNT_FAULT_MARKERS = ["trial not activated", "trial version is not yet activated"];

/** queue.full: the i18n key原文 is semantically unique; "queue full" as fallback. */
function isQueueFullBody(lower: string): boolean {
  return lower.includes("queue.full") || lower.includes("queue full");
}

// The upstream reset wording is fixed UTC+8 regardless of our timezone.
const UTC8_OFFSET_MS = 8 * 3_600_000;
const RESET_CN = /将在 (.+?) 重置/u;
const RESET_EN = /reset at (\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2})/iu;
const RESET_LAYOUT = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2}):(\d{2})$/u;

/**
 * Parses "… 将在 2026-01-02 15:04:05 重置" / "will reset at 2026-01-02
 * 15:04:05 UTC+8" into an absolute epoch ms, interpreting the wall-clock as
 * UTC+8 (that is how the upstream words it). No wording -> no fabricated time.
 */
export function parseRateReset(body: string): number | undefined {
  const match = RESET_CN.exec(body) ?? RESET_EN.exec(body);
  const raw = match?.[1]?.trim().replace(/ UTC\+8$/iu, "");
  if (!raw) return undefined;
  const parts = RESET_LAYOUT.exec(raw);
  if (!parts) return undefined;
  const [, y, mo, d, h, mi, s] = parts;
  const asUtc8 = Date.UTC(+y, +mo - 1, +d, +h, +mi, +s);
  return asUtc8 - UTC8_OFFSET_MS;
}

/** Pulls a correlation id out of an error envelope for support requests. */
export function extractUpstreamId(body: string): string | undefined {
  const match =
    /"requestId"\s*:\s*"([^"]{1,128})"/.exec(body) ??
    /"request_id"\s*:\s*"([^"]{1,128})"/.exec(body) ??
    /"traceId"\s*:\s*"([^"]{1,128})"/.exec(body) ??
    /"trace_id"\s*:\s*"([^"]{1,128})"/.exec(body);
  return match?.[1];
}

const HINTS: Record<UpstreamErrorKind, string> = {
  model_blocked:
    "the upstream backend does not serve this model for this account (11102) -- pick another model",
  credit_exhausted:
    "this account's credits are exhausted -- run the check-in tool or wait for the next grant; retrying will not help",
  session_dead:
    "the upstream session ended (12153) -- re-run /connect or refresh the desktop login to get a new session",
  channel_refused:
    "the chat channel check failed: the request needs a Turing device token. Install/sign in to the WorkBuddy desktop app on this machine (the plugin loads its native SDK automatically), or set WORKBUDDY_DEVICE_TOKEN to a token captured from an official client",
  account_restricted:
    "the upstream restricted this account (11140) -- check the account in the official console; this is not a request-format problem",
  model_rate_limited:
    "model-level usage limit (code 6004) -- this model is throttled but the account is healthy: switch models or wait for the upstream reset",
  rate_limited: "upstream rate limit -- retry after a pause",
  queue_busy:
    "the upstream inference queue is full (queue.full) -- every account hits the same wall; retry later",
  content_blocked:
    "upstream content filter (likely a CLI system-prompt fingerprint false positive, not your content)",
  bad_params:
    "the upstream could not parse the request body (11101) -- a request-format problem, not an account problem",
  prompt_too_long:
    "the conversation exceeds this model's context window (11115) -- compact the session or switch to a larger-context model",
  image_invalid: "an image in the request was rejected as invalid by the upstream",
  not_found: "the upstream endpoint was not found (404)",
  server: "upstream server error -- retry may succeed",
  client: "",
};

/** Retryable = transport-level worth re-issuing; everything account/content
 * shaped is NOT (a retry deterministically fails the same way). */
const RETRYABLE: ReadonlySet<UpstreamErrorKind> = new Set<UpstreamErrorKind>([
  "rate_limited",
  "model_rate_limited",
  "queue_busy",
  "server",
  "not_found",
]);

/** One classification pass. `status` is the HTTP status, `body` the raw text. */
export function classifyUpstreamError(status: number, body: string): UpstreamErrorClass {
  const kind = classifyKind(status, body);
  const cls: UpstreamErrorClass = { kind, hint: HINTS[kind], retryable: RETRYABLE.has(kind) };
  if (kind === "model_rate_limited" || kind === "rate_limited") {
    const resetAtMs = parseRateReset(body);
    if (resetAtMs !== undefined) cls.resetAtMs = resetAtMs;
  }
  return cls;
}

function classifyKind(status: number, body: string): UpstreamErrorKind {
  const lower = body.toLowerCase();
  // 11102 is the most specific answer ("backend has no such model") and must
  // not fall into the generic 4xx bucket. Only on request-level statuses;
  // 429+11102 belongs to rate-limit semantics.
  if ((status === 400 || status === 404) && hasBusinessCode(body, "11102")) return "model_blocked";
  // 402 is the authoritative billing-exhaustion status.
  if (status === 402) return "credit_exhausted";
  // Session death is a precise marker; it must beat the wide "rate limit"
  // substrings (error pages mix both, and a dead session never heals).
  if (SESSION_DEAD_MARKERS.some((m) => body.includes(m))) return "session_dead";
  // 11128 and 11140 share the msg "request illegal" -- only the business code
  // tells the device-token gate (healthy account) from a restriction.
  if (lower.includes("request illegal")) {
    if (hasBusinessCode(body, "11-128") || hasBusinessCode(body, "11128")) return "channel_refused";
    if (hasBusinessCode(body, "11140")) return "account_restricted";
  }
  if (ACCOUNT_FAULT_MARKERS.some((m) => lower.includes(m))) return "account_restricted";
  // 14018 is the explicit credits-exhausted code; it must beat the generic 429
  // bucket (soft rate limit) or the account looks throttled when it is empty.
  if (status === 429 && hasBusinessCode(body, "14018")) return "credit_exhausted";
  // queue.full is channel-level saturation: punished as rate limiting it
  // killed a whole healthy pool in the reference's incident log.
  if ((status === 429 && hasBusinessCode(body, "6021")) || isQueueFullBody(lower))
    return "queue_busy";
  if (status === 429) {
    return hasBusinessCode(body, "6004") ? "model_rate_limited" : "rate_limited";
  }
  // Non-429 billing wording (200/403 envelopes): still exhaustion.
  if (HARD_MARKERS.some((m) => lower.includes(m) || body.includes(m))) return "credit_exhausted";
  // Non-429 throttle wording (issue #28: 200 + 11140 rate-limiting text etc.).
  if (SOFT_RATE_MARKERS.some((m) => lower.includes(m) || body.includes(m))) return "rate_limited";
  // Context overflow is a request problem: catch it before the status buckets.
  if (status === 400 || status === 404 || status === 413) {
    if (PROMPT_TOO_LONG_MARKERS.some((m) => body.includes(m) || lower.includes(m)))
      return "prompt_too_long";
  }
  if (status === 404) return "not_found";
  if (status >= 500) return "server";
  if (status >= 400) {
    if (status === 400) {
      if (hasBusinessCode(body, "11135")) return "image_invalid";
      if (IMAGE_INVALID_MARKERS.some((m) => lower.includes(m))) return "image_invalid";
    }
    // Content policy before bad params: the security wording is more specific
    // and drives the neutral-prompt fallback in language-model.ts.
    if (CONTENT_BLOCKED_MARKERS.some((m) => lower.includes(m))) return "content_blocked";
    if (body.includes(BAD_PARAMS_MSG) || body.includes(BAD_PARAMS_CODE)) return "bad_params";
    return "client";
  }
  return "client";
}
