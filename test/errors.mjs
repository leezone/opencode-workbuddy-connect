// Upstream error classification contract (errors.ts).
//
// The order of the checks IS the contract: the reference gateway's Classify()
// orders its comparisons strict-to-loose, because a body can satisfy several
// patterns at once (e.g. a 429 whose body contains a hard marker would mean
// two different remediations). These tests pin that order and the exact kind
// vocabulary the plugin's retry/steer logic switches on.
//
// Pure functions only: no network, no env, no sandbox needed.

const { classifyUpstreamError, parseRateReset, extractUpstreamId } = await import(
  "../dist/errors.js"
);

let failures = 0;
const check = (ok, what) => {
  if (!ok) {
    failures += 1;
    console.log(`  FAIL  ${what}`);
  } else {
    console.log(`  ok    ${what}`);
  }
};

const JSONErr = (_status, code, msg, extra = {}) => JSON.stringify({ code, msg, ...extra });

// --- 1. the strict-to-loose priority order ---------------------------------
{
  // 11102 (model not served) is the most specific request-level answer and
  // must not fall into the generic 4xx bucket (400/404 only, per reference).
  const c = classifyUpstreamError(
    400,
    `${JSONErr(400, 11102, "model not found")} blocked by security policy`,
  );
  check(c.kind === "model_blocked", "11102 wins over content-blocked markers");

  // 402 is the authoritative billing status: it beats session markers in the
  // same body (payment state is the cheaper truth to act on).
  const c402 = classifyUpstreamError(402, "余额不足 due 12153 session invalid");
  check(c402.kind === "credit_exhausted", "402 beats 12153 session markers");

  // Session death beats the channel check: a dead session never heals, and the
  // wide "rate limit" substrings on error pages must not mask it.
  const c12153 = classifyUpstreamError(
    500,
    `${JSONErr(500, 12153, "Offline user session not found")} rate limit`,
  );
  check(c12153.kind === "session_dead", "12153 beats 429/rate-limit wording");

  // 11128 vs 11140 share the msg "request illegal" -- only the business code
  // separates the device-token gate (healthy account) from a restriction.
  const c11128 = classifyUpstreamError(
    400,
    JSONErr(400, 11128, "request illegal, channel verification failed"),
  );
  check(c11128.kind === "channel_refused", "11128 + request illegal -> channel_refused");

  const c11140 = classifyUpstreamError(
    400,
    JSONErr(400, 11140, "request illegal, account restricted"),
  );
  check(c11140.kind === "account_restricted", "11140 + request illegal -> account_restricted");

  // 11140 restricted must beat the generic 429 bucket (reference issue: an
  // account restriction shipped with 429 and every pool worker retried it).
  const c11140on429 = classifyUpstreamError(
    429,
    JSONErr(429, 11140, "request illegal, restricted"),
  );
  check(c11140on429.kind === "account_restricted", "11140 wins even on a 429 status");

  // 14018 is the explicit credits-exhausted code: it must beat the generic 429
  // bucket or an empty account looks throttled (reference issue #175).
  const c14018 = classifyUpstreamError(429, JSONErr(429, 14018, "credit exhausted"));
  check(c14018.kind === "credit_exhausted", "429 + 14018 -> credit_exhausted (not rate_limited)");

  // 6004 marks a model-level throttle; the account is healthy.
  const c6004 = classifyUpstreamError(429, JSONErr(429, 6004, "model usage limit"));
  check(c6004.kind === "model_rate_limited", "429 + 6004 -> model_rate_limited");

  // queue.full is channel-level saturation: punished as rate limiting it
  // killed a whole healthy pool in the reference's incident log.
  const c6021 = classifyUpstreamError(429, JSONErr(429, 6021, "queue.full"));
  check(c6021.kind === "queue_busy", "429 + 6021 -> queue_busy");
  check(
    classifyUpstreamError(500, "upstream queue full, try later").kind === "queue_busy",
    "queue.full wording wins on any status",
  );
}

// --- 2. kind assignments ----------------------------------------------------
{
  check(
    classifyUpstreamError(429, "too many requests").kind === "rate_limited",
    "plain 429 -> rate_limited",
  );
  check(
    classifyUpstreamError(400, JSONErr(400, 11115, "prompt is too long")).kind ===
      "prompt_too_long",
    "11115 / prompt-is-too-long -> prompt_too_long",
  );
  check(classifyUpstreamError(404, "no such url").kind === "not_found", "404 -> not_found");
  check(classifyUpstreamError(500, "boom").kind === "server", "500 -> server");
  check(classifyUpstreamError(502, "bad gateway").kind === "server", "502 -> server");
  check(classifyUpstreamError(503, "down").kind === "server", "503 -> server");

  check(
    classifyUpstreamError(403, "request blocked by security policy").kind === "content_blocked",
    "security-policy wording -> content_blocked",
  );
  check(
    classifyUpstreamError(400, JSONErr(400, 11101, "Unmarshal chat params failed")).kind ===
      "bad_params",
    "11101 / unmarshal -> bad_params",
  );
  check(
    classifyUpstreamError(400, JSONErr(400, 11135, "invalid image_url content")).kind ===
      "image_invalid",
    "11135 / invalid image -> image_invalid",
  );
  check(
    classifyUpstreamError(403, "trial not activated for this account").kind ===
      "account_restricted",
    "trial-not-activated wording -> account_restricted",
  );
  check(
    classifyUpstreamError(200, JSONErr(200, 500, "额度不足")).kind === "credit_exhausted",
    "hard billing wording on a 200 envelope -> credit_exhausted",
  );
  check(
    classifyUpstreamError(403, "you hit the usage limit").kind === "rate_limited",
    "soft rate wording on a non-429 -> rate_limited (issue #28)",
  );
  check(classifyUpstreamError(400, "missing field xyz").kind === "client", "400 generic -> client");
  check(classifyUpstreamError(301, "moved").kind === "client", "unknown 3xx -> client");
  check(classifyUpstreamError(200, "ok").kind === "client", "200 plain -> client");
}

// --- 3. retryability --------------------------------------------------------
{
  check(classifyUpstreamError(429, "slow down").retryable === true, "429 retryable");
  check(classifyUpstreamError(500, "boom").retryable === true, "5xx retryable");
  check(classifyUpstreamError(503, "down").retryable === true, "503 retryable");
  check(
    classifyUpstreamError(404, "gone").retryable === true,
    "404 retryable (endpoint may re-appear)",
  );
  check(classifyUpstreamError(402, "余额不足").retryable === false, "402 NOT retryable");
  check(classifyUpstreamError(400, "bad json").retryable === false, "400 not retryable");
  check(
    classifyUpstreamError(403, "blocked by security policy").retryable === false,
    "content block not retryable (retry needs a prompt change, not a replay)",
  );
  check(
    classifyUpstreamError(400, JSONErr(400, 11102, "no such model")).retryable === false,
    "model_blocked not retryable",
  );
  check(
    classifyUpstreamError(429, JSONErr(429, 6021, "queue.full")).retryable === true,
    "queue_busy retryable",
  );
}

// --- 4. reset-time extraction ----------------------------------------------
{
  // CN wording with a wall clock the upstream words as UTC+8.
  const cn = classifyUpstreamError(
    429,
    JSONErr(429, 6004, "请求过于频繁，模型将在 2026-02-07 23:59:59 重置"),
  );
  check(cn.kind === "model_rate_limited", "6004 with reset wording classifies first");
  check(cn.resetAtMs !== undefined, "CN reset time extracted from the 将在…重置 phrasing");
  if (cn.resetAtMs !== undefined) {
    // 2026-02-07 23:59:59 at UTC+8 == 2026-02-07T15:59:59Z
    check(
      cn.resetAtMs === Date.parse("2026-02-07T15:59:59Z"),
      "CN wall clock interpreted at the fixed UTC+8 offset",
    );
  }

  const en = classifyUpstreamError(429, "rate limit, will reset at 2026-03-01 08:00:00 UTC+8");
  check(
    en.resetAtMs === Date.parse("2026-03-01T00:00:00Z"),
    "EN reset wording parsed (UTC+8 suffix stripped)",
  );

  check(
    classifyUpstreamError(429, "slow down").resetAtMs === undefined,
    "no wording -> no fabricated reset",
  );
  check(
    classifyUpstreamError(400, "将在 2026-02-07 23:59:59 重置").resetAtMs === undefined,
    "reset parsed only for rate-limit kinds",
  );
  check(parseRateReset("nothing here") === undefined, "parseRateReset total on garbage");
  check(parseRateReset("将在 明天 重置") === undefined, "non-timestamp capture rejected");
}

// --- 5. upstream correlation id --------------------------------------------
{
  check(
    extractUpstreamId(JSONErr(500, 500, "oops", { requestId: "req-abc-123" })) === "req-abc-123",
    "requestId extracted",
  );
  check(
    extractUpstreamId(JSONErr(500, 500, "oops", { request_id: "req-xyz" })) === "req-xyz",
    "snake_case request_id extracted",
  );
  check(
    extractUpstreamId(JSONErr(500, 500, "oops", { traceId: "trace-1" })) === "trace-1",
    "traceId extracted",
  );
  check(
    extractUpstreamId(JSONErr(500, 500, "oops", { trace_id: "trace-2" })) === "trace-2",
    "snake_case trace_id extracted",
  );
  check(extractUpstreamId("plain text body") === undefined, "no id in plain text");
  check(extractUpstreamId("{}") === undefined, "no id in empty JSON");
}

// --- 6. totals: garbage in, structured answer out ---------------------------
{
  const c = classifyUpstreamError(Number.NaN, "");
  check(
    typeof c.kind === "string" && typeof c.retryable === "boolean",
    "NaN status still classified",
  );
  const c2 = classifyUpstreamError(0, "\n\t  ");
  check(c2.kind === "client", "blank body + status 0 -> client");
  const c3 = classifyUpstreamError(429, "");
  check(
    c3.kind === "rate_limited" && c3.hint.length > 0,
    "every kind carries a hint (or empty for client)",
  );
  check(classifyUpstreamError(200, "fine").hint === "", "client kind carries no hint");
}

console.log(failures === 0 ? "\nPASS" : `\nFAIL (${failures})`);
if (failures > 0) process.exit(1);
