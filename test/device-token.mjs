// Offline contract for the chat channel-check header (no network, no native SDK).
//
// /v2/chat/completions answers `code 11128 "request illegal"` unless the request
// carries `X-Device-Token`. Normally the plugin mints one from the installed
// desktop app's Turing SDK, which only exists on Windows/macOS; the env override
// (WORKBUDDY_DEVICE_TOKEN) is the manual path and the one testable here. This
// suite proves the header is attached when a token is available and omitted
// cleanly when it is not -- the chat request itself must always go out.
// Run: node test/device-token.mjs

const { resolveDeviceToken } = await import("../dist/device-token.js");
const { chatHeaders, baseUrlFor } = await import("../dist/auth.js");
const { WorkBuddyLanguageModel } = await import("../dist/language-model.js");

let fail = 0;
const check = (cond, msg) => {
  if (!cond) {
    console.log(`FAIL: ${msg}`);
    fail++;
  } else {
    console.log(`  ok    ${msg}`);
  }
};

// --- resolveDeviceToken: env override, region split -------------------------
for (const name of ["WORKBUDDY_DEVICE_TOKEN", "WORKBUDDY_CN_DEVICE_TOKEN"])
  delete process.env[name];

check((await resolveDeviceToken("intl")) === undefined, "linux + no env -> undefined");

process.env.WORKBUDDY_DEVICE_TOKEN = "intl-token-abc";
check((await resolveDeviceToken("intl")) === "intl-token-abc", "intl env token returned");
check((await resolveDeviceToken("cn")) === "intl-token-abc", "intl env is the shared fallback");

process.env.WORKBUDDY_CN_DEVICE_TOKEN = "cn-token-xyz";
check((await resolveDeviceToken("cn")) === "cn-token-xyz", "cn env wins for the cn region");
check((await resolveDeviceToken("intl")) === "intl-token-abc", "cn env does not leak to intl");

check(
  (await resolveDeviceToken("intl", { deviceToken: "option-token" })) === "option-token",
  "explicit option wins over env",
);

delete process.env.WORKBUDDY_DEVICE_TOKEN;
delete process.env.WORKBUDDY_CN_DEVICE_TOKEN;

// --- the header actually rides the chat request -----------------------------
function sseOk() {
  const enc = new TextEncoder();
  return {
    ok: true,
    status: 200,
    headers: new Headers(),
    body: new ReadableStream({
      start(c) {
        c.enqueue(
          enc.encode('data: {"choices":[{"delta":{"content":"hi"},"finish_reason":"stop"}]}\n\n'),
        );
        c.enqueue(enc.encode("data: [DONE]\n\n"));
        c.close();
      },
    }),
  };
}

async function requestHeaders(options) {
  const original = globalThis.fetch;
  let captured;
  globalThis.fetch = async (url, init) => {
    captured = { url: String(url), headers: init.headers };
    return sseOk();
  };
  try {
    const lm = new WorkBuddyLanguageModel("hy3", options);
    const r = await lm.doStream({
      prompt: [{ role: "user", content: [{ type: "text", text: "x" }] }],
      abortSignal: new AbortController().signal,
      messagesFormat: "messages",
      providerOptions: {},
    });
    for await (const _ of r.stream) {
      /* drain */
    }
  } finally {
    globalThis.fetch = original;
  }
  return captured;
}

process.env.WORKBUDDY_TOKEN = "eyJhbGciOiJub25lIiwidHlwIjoiSldUIn0.eyJ1aWQiOiJ0ZXN0LXVpZCJ9.sig";
delete process.env.WORKBUDDY_BASE_URL;

{
  const captured = await requestHeaders({ providerID: "workbuddy" });
  const h = captured.headers;
  check(h["X-Device-Token"] === undefined, "no token -> header omitted");
  check(
    typeof h.Authorization === "string" && h.Authorization.startsWith("Bearer "),
    "chat request still carries Authorization",
  );
  check(captured.url.endsWith("/v2/chat/completions"), "chat path unchanged");
}

{
  process.env.WORKBUDDY_DEVICE_TOKEN = "minted-token";
  const captured = await requestHeaders({ providerID: "workbuddy" });
  check(captured.headers["X-Device-Token"] === "minted-token", "token -> X-Device-Token attached");
  delete process.env.WORKBUDDY_DEVICE_TOKEN;
}

{
  const captured = await requestHeaders({ providerID: "workbuddy", deviceToken: "opt-token" });
  check(captured.headers["X-Device-Token"] === "opt-token", "option token -> header attached");
}

// Sanity: chatHeaders itself stays token-free (billing must never carry one).
{
  const opts = { providerID: "workbuddy" };
  const cred = {
    accessToken: "t",
    refreshToken: "",
    expiresAtMs: 0,
    uid: "u",
    domain: "www.workbuddy.ai",
  };
  const h = chatHeaders(cred, opts);
  check(h["X-Device-Token"] === undefined, "chatHeaders stays token-free by default");
  check(typeof baseUrlFor(cred, opts) === "string", "baseUrlFor resolves");
}

delete process.env.WORKBUDDY_TOKEN;

console.log(fail === 0 ? "\nPASS" : `\nFAIL (${fail})`);
process.exit(fail === 0 ? 0 : 1);
