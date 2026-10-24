// Isolation + fault-tolerance contract for the billing tools.
//
// The daily check-in is a MUTATION against a campaign endpoint that may
// disappear, change shape, start rate-limiting, or stop working at any time.
// None of that is allowed to disturb the chat plugin. This suite proves it:
// every conceivable billing failure is *returned*, never thrown; and the
// kill-switch envs stop the network call before credentials are even resolved.
//
// Nothing here touches the network or a real credential store: fetch is mocked
// and XDG_CONFIG_HOME points at a throwaway sandbox.

import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const sandbox = mkdtempSync(join(tmpdir(), "wb-quota-"));
process.env.XDG_CONFIG_HOME = join(sandbox, "config");
process.env.HOME = sandbox;
delete process.env.WORKBUDDY_TOKEN;
delete process.env.WORKBUDDY_CN_TOKEN;
delete process.env.WORKBUDDY_DISABLE_BILLING;
delete process.env.WORKBUDDY_DISABLE_CHECKIN;

const { fetchQuota, dailyCheckin, formatQuota, parseExpiryMs } = await import("../dist/quota.js");
const { PROVIDER_ID, PROVIDER_ID_CN, CN_STORE_NAME, INTL_STORE_NAME } = await import(
  "../dist/constants.js"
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

// A fresh, self-consistent credential so resolution needs no network + no
// refresh side effects. Domain is set so postBilling reaches fetch at all.
// PERSONAL account: the enterprise branch has its own dedicated sections below.
const STORE_DIR = join(process.env.XDG_CONFIG_HOME, "opencode");
const STORE_FILE = join(STORE_DIR, CN_STORE_NAME);
mkdirSync(STORE_DIR, { recursive: true });
const cred = {
  version: 1,
  credential: {
    accessToken: "fake-token-do-not-send-anywhere",
    refreshToken: "",
    expiresAtMs: Date.now() + 3_600_000,
    uid: "100001",
    nickname: "sandbox",
    domain: "www.workbuddy.cn",
    enterpriseId: "",
  },
};
writeFileSync(STORE_FILE, `${JSON.stringify(cred, null, 2)}\n`, { mode: 0o600 });
const credBytesBefore = readFileSync(STORE_FILE);

const options = { providerID: PROVIDER_ID_CN, storeName: CN_STORE_NAME };

// --- fetch mock -------------------------------------------------------------
const realFetch = globalThis.fetch;
let calls = [];
function mockFetch(behaviour) {
  calls = [];
  globalThis.fetch = async (url, init) => {
    calls.push({ url: String(url), init });
    return behaviour(url, init);
  };
}
function restore() {
  globalThis.fetch = realFetch;
}

function jsonResponse(status, body) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function credentialBytesUnchanged(label) {
  check(
    Buffer.compare(credBytesBefore, readFileSync(STORE_FILE)) === 0,
    `credential file untouched: ${label}`,
  );
}

// --- 1. transport failure (campaign gone, DNS dead, abort, refused) ---------
{
  mockFetch(() => {
    throw new TypeError("fetch failed");
  });
  const q = await fetchQuota("cn", options);
  const c = await dailyCheckin("cn", options);
  restore();
  check(q.ok === false && q.disabled !== true, "fetch throw -> quota ok:false");
  check(typeof q.error === "string" && q.error.length > 0, "quota error message set");
  check(c.status === "failed", "fetch throw -> checkin failed");
  check(calls.length === 2, "both paths made exactly one call");
  credentialBytesUnchanged("transport failure");
}

// --- 2. HTTP 500 with a business code (credit-exhausted 14018 shape) -------
{
  mockFetch(() => jsonResponse(500, { code: 14018, msg: "credit exhausted" }));
  const q = await fetchQuota("cn", options);
  const c = await dailyCheckin("cn", options);
  restore();
  check(q.ok === false && /14018/.test(q.error ?? ""), "500 code surfaced in quota error");
  check(c.status === "failed" && /14018/.test(c.message), "500 code surfaced in checkin msg");
  credentialBytesUnchanged("http 500");
}

// --- 2b. 401: the gateway rejects the credential ---------------------------
// This is the case where a naive implementation "helpfully" clears or marks the
// credential invalid, logging the user out of chat because a *balance read*
// failed. The billing path must never touch credential state.
{
  mockFetch(() => jsonResponse(401, { code: 401, msg: "unauthorized" }));
  const q = await fetchQuota("cn", options);
  const c = await dailyCheckin("cn", options);
  restore();
  check(q.ok === false && /401/.test(q.error ?? ""), "401 -> quota ok:false");
  check(c.status === "failed", "401 -> checkin failed");
  credentialBytesUnchanged("http 401 -- no logout, no invalidation");
  check(existsSync(STORE_FILE), "401 left the credential store in place");
}

// --- 3. endpoint changed shape -> HTML login wall instead of JSON -----------
{
  mockFetch(
    () =>
      new Response("<!doctype html><html>please log in</html>", {
        status: 200,
        headers: { "content-type": "text/html" },
      }),
  );
  const q = await fetchQuota("cn", options);
  const c = await dailyCheckin("cn", options);
  restore();
  check(q.ok === false, "HTML body -> quota ok:false (no crash)");
  check(c.status === "failed", "HTML body -> checkin failed");
  credentialBytesUnchanged("html instead of json");
}

// --- 4. success envelope but no usable data (endpoint quietly emptied) -----
{
  mockFetch(() => jsonResponse(200, { code: 0, msg: "", data: { Response: { Data: {} } } }));
  const q = await fetchQuota("cn", options);
  restore();
  check(q.ok === true, "empty Accounts -> still ok:true (no data is data)");
  check(Array.isArray(q.packages) && q.packages.length === 0, "no packages parsed");
  check(q.totalRemain === 0 && q.soonestExpiryMs === 0, "totals stay zero");
  check(formatQuota(q).includes("no packages reported"), "renderer handles empty set");
}

// --- 5. already-checked-in is a RESULT, not a fault (code 10001) -----------
{
  mockFetch(() => jsonResponse(200, { code: 10001, msg: "今天已签到，请明天再来", data: {} }));
  const c = await dailyCheckin("cn", options);
  restore();
  check(c.status === "already", "10001 -> status already (not failed)");
  check(c.message.includes("已签到"), "gateway message preserved");
}

// --- 6. claimed mints credits (code 0) -------------------------------------
{
  mockFetch((url) =>
    String(url).includes("get-user-resource")
      ? jsonResponse(200, {
          code: 0,
          data: {
            Response: {
              Data: {
                Accounts: [
                  {
                    PackageCode: "TCACA_checkin",
                    PackageName: "check-in",
                    CycleCapacityRemain: "100",
                    CycleCapacitySize: "100",
                    Status: 0,
                    DeductionEndTime: 1790565194000,
                  },
                ],
                TotalDosage: 100,
              },
            },
          },
        })
      : jsonResponse(200, { code: 0, msg: "签到成功", data: {} }),
  );
  const c = await dailyCheckin("cn", options);
  const q = await fetchQuota("cn", options);
  restore();
  check(c.status === "claimed", "code 0 -> claimed");
  check(
    q.ok && q.packages[0].remain === 100 && q.packages[0].name === "check-in",
    "string-number capacity coerced to number",
  );
  check(q.reportedTotal === 100, "gateway TotalDosage cross-check captured");
}

// --- 7. campaign vanished: 404 ---------------------------------------------
{
  mockFetch(() => new Response("not found", { status: 404 }));
  const c = await dailyCheckin("cn", options);
  const q = await fetchQuota("cn", options);
  restore();
  check(c.status === "failed" && /404/.test(c.message), "404 -> failed with status in message");
  check(q.ok === false, "404 -> quota ok:false");
  credentialBytesUnchanged("404 campaign gone");
}

// --- 8. kill-switches short-circuit BEFORE touching the network ------------
{
  mockFetch(() => jsonResponse(200, { code: 0, data: {} }));
  process.env.WORKBUDDY_DISABLE_CHECKIN = "1";
  const c = await dailyCheckin("cn", options);
  check(c.status === "disabled", "DISABLE_CHECKIN -> status disabled");
  check(calls.length === 0, "DISABLE_CHECKIN -> zero network calls");
  check(/WORKBUDDY_DISABLE_CHECKIN/.test(c.message), "disabled message names the switch");
  const q = await fetchQuota("cn", options);
  check(q.ok === true, "DISABLE_CHECKIN leaves balance available (read-only is fine)");

  process.env.WORKBUDDY_DISABLE_BILLING = "1";
  calls = [];
  const c2 = await dailyCheckin("cn", options);
  const q2 = await fetchQuota("cn", options);
  restore();
  delete process.env.WORKBUDDY_DISABLE_CHECKIN;
  delete process.env.WORKBUDDY_DISABLE_BILLING;
  check(c2.status === "disabled", "umbrella DISABLE_BILLING -> checkin disabled");
  check(q2.ok === false && q2.disabled === true, "umbrella -> quota disabled flag");
  check(formatQuota(q2).includes("Balance reporting disabled"), "quota renderer says disabled");
  check(calls.length === 0, "umbrella -> zero network calls");
  credentialBytesUnchanged("kill-switches");
}

// --- 8b. credentials are NEVER resolved when billing is disabled ------------
{
  // Remove the store entirely: if the disable short-circuit regressed to after
  // resolveWorkBuddyCredentials, this would fail with "credentials not found"
  // instead of the disabled notice.
  rmSync(STORE_FILE);
  process.env.WORKBUDDY_DISABLE_BILLING = "1";
  const q = await fetchQuota("cn", options);
  const c = await dailyCheckin("cn", options);
  delete process.env.WORKBUDDY_DISABLE_BILLING;
  check(q.disabled === true, "disabled+no-creds: quota disabled, NOT an auth error");
  check(c.status === "disabled", "disabled+no-creds: checkin disabled, NOT an auth error");
  writeFileSync(STORE_FILE, credBytesBefore, { mode: 0o600 });
}

// --- 9. expiry parser is total ---------------------------------------------
check(parseExpiryMs(1790565194000) > 0, "epoch millis parsed");
check(parseExpiryMs(1790565194) > 0, "epoch seconds promoted to millis");
check(parseExpiryMs("2026-09-30 23:59:59") > 0, "space-separated datetime parsed");
check(parseExpiryMs("2026-09-30T23:59:59+08:00") > 0, "offset datetime parsed");
check(parseExpiryMs("garbage") === 0, "garbage -> 0 (unknown), never throws");
check(parseExpiryMs(undefined) === 0, "undefined -> 0");
check(parseExpiryMs(null) === 0, "null -> 0");
check(parseExpiryMs(0) === 0, "zero -> 0");
check(parseExpiryMs(-5) === 0, "negative -> 0");
check(parseExpiryMs(Number.NaN) === 0, "NaN -> 0");
check(parseExpiryMs([]) === 0, "array -> 0");
check(parseExpiryMs({}) === 0, "object -> 0");

// --- 10. quota never becomes an auth dependency -----------------------------
{
  rmSync(STORE_FILE);
  mockFetch(() => jsonResponse(200, { code: 0, data: {} }));
  const q = await fetchQuota("cn", options);
  restore();
  check(
    q.ok === false && /credentials not found/i.test(q.error ?? ""),
    "no creds -> graceful ok:false",
  );
  // The failure must not have re-created or mutated any store file.
  check(!existsSync(STORE_FILE), "quota failure did not write a credential store");
}

// --- 11. total billing outage cannot disturb the plugin ---------------------
// The user's actual requirement: the campaign may vanish, change shape, or stop
// working at any time, and none of it may touch the chat plugin. Simulate the
// worst case -- every billing request throws -- then assert the plugin still
// boots, still registers its tools, a NON-billing tool still answers, and each
// billing tool degrades to a returned message rather than an exception.
{
  // Section 10 removed the store to prove graceful no-creds handling; restore
  // it so this section tests a *billing* outage, not an auth outage.
  writeFileSync(STORE_FILE, credBytesBefore, { mode: 0o600 });
  globalThis.fetch = async () => {
    throw new TypeError("simulated total billing outage");
  };
  const mod = await import("../dist/index.js");
  const hooks = await mod.definePlugin("cn").server({ client: undefined }, {});
  const toolNames = Object.keys(hooks.tool ?? {});
  check(
    [
      "workbuddy_cn_account",
      "workbuddy_cn_quota",
      "workbuddy_cn_checkin",
      "workbuddy_cn_tasks",
      "workbuddy_cn_compensation",
    ].every((t) => toolNames.includes(t)),
    `all 5 tools still registered during outage (${toolNames.join(",")})`,
  );

  const acct = await hooks.tool.workbuddy_cn_account.execute({}, {});
  check(/provider=workbuddy-cn/.test(acct.output), "non-billing account tool unaffected");

  let threw = false;
  try {
    const q = await hooks.tool.workbuddy_cn_quota.execute({}, {});
    check(q.ok !== true && /unavailable/i.test(q.output), "quota tool degrades to a message");
    check(
      q.data?.ok === false && Array.isArray(q.data?.packages),
      "quota tool data stays structured",
    );
  } catch {
    threw = true;
  }
  check(!threw, "quota tool never throws into the dispatcher");

  threw = false;
  try {
    const c = await hooks.tool.workbuddy_cn_checkin.execute({}, {});
    check(
      c.data?.ok === false && typeof c.data?.error === "string",
      "checkin tool reports a failed closure during outage",
    );
    check(!/✘/.test(c.output) || /failed/.test(c.output), "checkin output carries the failure");
  } catch {
    threw = true;
  }
  check(!threw, "checkin tool never throws into the dispatcher");

  restore();
}

// --- 12. international "check-in" is the Growth Buddy activity reward ------
// The intl build has no daily check-in (productFeatures.DisableCheckin). It
// polls a read-only info endpoint and only claims when a buddy is present, so
// an empty activity must NOT fire the claim mutation.
{
  const intlFile = join(STORE_DIR, INTL_STORE_NAME);
  const intlCred = {
    version: 1,
    credential: {
      accessToken: "fake-intl-token-do-not-send-anywhere",
      refreshToken: "",
      expiresAtMs: Date.now() + 3_600_000,
      uid: "200002",
      nickname: "sandbox-intl",
      domain: "www.workbuddy.ai",
      enterpriseId: "",
    },
  };
  writeFileSync(intlFile, `${JSON.stringify(intlCred, null, 2)}\n`, { mode: 0o600 });
  const intlOptions = { providerID: PROVIDER_ID, storeName: INTL_STORE_NAME };

  // 12a. no buddy pending -> status none, exactly one GET, no claim call.
  {
    mockFetch(() => jsonResponse(200, { code: 0, msg: "", data: { buddy: null } }));
    const c = await dailyCheckin("intl", intlOptions);
    const [only] = calls;
    restore();
    check(c.status === "none", "intl no buddy -> status none");
    check(calls.length === 1, "intl no buddy -> exactly one request (no claim)");
    check(only.url.endsWith("/v2/activity/growth/buddy/info"), "intl polls the info endpoint");
    check(only.init.method === "GET", "intl info poll is a GET (read-only)");
    check(only.init.headers["X-Product-Code"] === "workbuddy", "intl sends X-Product-Code");
    check(only.init.headers["X-Product"] === "WorkBuddy", "intl overrides X-Product to WorkBuddy");
    check(/^WorkBuddy\//.test(only.init.headers["User-Agent"]), "intl announces the desktop UA");
    check(
      only.init.headers["X-IDE-Type"] === "WorkBuddy" &&
        only.init.headers["X-IDE-Name"] === "WorkBuddy" &&
        typeof only.init.headers["X-IDE-Version"] === "string",
      "intl sends the desktop IDE identity headers",
    );
  }

  // 12b. buddy present -> claim, reported as claimed.
  {
    mockFetch((url) =>
      String(url).includes("/info")
        ? jsonResponse(200, { code: 0, msg: "", data: { buddy: { id: "travel-1" } } })
        : jsonResponse(200, { code: 0, msg: "领取成功", data: {} }),
    );
    const c = await dailyCheckin("intl", intlOptions);
    const claim = calls.find((call) => call.url.endsWith("/travel/claim"));
    restore();
    check(c.status === "claimed", "intl buddy present -> claimed");
    check(c.message.includes("领取成功"), "intl claim message preserved");
    check(calls.length === 2, "intl claim -> info then claim");
    check(claim?.init.method === "POST", "intl claim is a POST mutation");
    check(claim?.init.headers["X-Product-Code"] === "workbuddy", "claim carries X-Product-Code");
    check(claim?.init.body === "{}", "claim posts an empty JSON object");
    check(
      !calls.some((call) => call.url.includes("daily-checkin")),
      "intl never calls the CN daily-checkin endpoint",
    );
  }

  // 12c. info refusal -> failed, and no claim is attempted.
  {
    mockFetch(() => jsonResponse(200, { code: 10001, msg: "activity offline", data: {} }));
    const c = await dailyCheckin("intl", intlOptions);
    restore();
    check(c.status === "failed" && /10001/.test(c.message), "intl info code -> failed");
    check(calls.length === 1, "intl info refusal -> no claim attempted");
  }

  // 12d. claim refusal -> failed with the gateway code.
  {
    mockFetch((url) =>
      String(url).includes("/info")
        ? jsonResponse(200, { code: 0, data: { buddy: { id: "travel-1" } } })
        : jsonResponse(200, { code: 14018, msg: "credit exhausted", data: {} }),
    );
    const c = await dailyCheckin("intl", intlOptions);
    restore();
    check(c.status === "failed" && /14018/.test(c.message), "intl claim refusal -> failed");
  }

  // 12e. full outage is still returned, never thrown.
  {
    globalThis.fetch = async () => {
      throw new TypeError("simulated intl outage");
    };
    const c = await dailyCheckin("intl", intlOptions);
    restore();
    check(c.status === "failed", "intl outage -> failed result, no throw");
  }

  rmSync(intlFile);
}

// --- 13. enterprise credentials: different endpoint, opposite polarity ------
// Enterprise creds get an EMPTY personal Accounts list from the generic branch
// (verified by the reference gateway) -- reporting 0 forever would be a lie.
// fetchQuota must switch to get-enterprise-user-usage, where `credit` is USAGE
// THIS CYCLE (the opposite of the personal "remain"), and the check-in /
// growth endpoints answer with the enterprise refusal, so they short-circuit.
{
  writeFileSync(STORE_FILE, credBytesBefore, { mode: 0o600 });
  const enterpriseCred = {
    version: 1,
    credential: {
      accessToken: "fake-ent-token-do-not-send-anywhere",
      refreshToken: "",
      expiresAtMs: Date.now() + 3_600_000,
      uid: "600006",
      nickname: "sandbox-ent",
      domain: "www.workbuddy.cn",
      enterpriseId: "ent-77",
    },
  };
  writeFileSync(STORE_FILE, `${JSON.stringify(enterpriseCred, null, 2)}\n`, { mode: 0o600 });

  // 13a. finite allocation: remain = limit - used (polarity flip), tenant id rides.
  mockFetch(() =>
    jsonResponse(200, {
      code: 0,
      data: { limitNum: 1000, credit: 812.45, cycleEndTime: 1790565194000 },
    }),
  );
  const q = await fetchQuota("cn", options);
  restore();
  check(q.ok === true && q.unlimited === false, "enterprise finite allocation parses");
  check(
    q.totalRemain === 188 && q.totalCapacity === 1000,
    "remain = limit - round(usage): 1000 - 812 = 188 (round half-up)",
  );
  check(
    q.packages[0]?.name === "Enterprise allocation",
    "package honestly labelled as the member slice",
  );
  check(q.soonestExpiryMs === 1790565194000, "cycle expiry surfaces as the soonest expiry");
  const usageCall = calls[0];
  check(
    usageCall.init.headers["X-Tenant-Id"] === "ent-77",
    "X-Tenant-Id rides the enterprise header",
  );
  check(
    usageCall.url.includes("get-enterprise-user-usage"),
    "enterprise branch hits get-enterprise-user-usage",
  );
  check(
    formatQuota(q).includes("unlimited") === false,
    "finite enterprise rendering avoids the unlimited label",
  );

  // 13b. limitNum < 0 means unlimited.
  mockFetch(() => jsonResponse(200, { code: 0, data: { limitNum: -1, credit: 42 } }));
  const unlimited = await fetchQuota("cn", options);
  restore();
  check(unlimited.unlimited === true && unlimited.ok === true, "negative limit -> unlimited");
  check(
    unlimited.totalRemain === 0 && unlimited.totalCapacity === 0,
    "unlimited carries no finite totals",
  );
  check(formatQuota(unlimited).includes("unlimited"), "unlimited rendering says so");
  check(
    /42 used/.test(formatQuota(unlimited)),
    "usage-this-cycle still shown for an unlimited slice",
  );

  // 13c. check-in refuses: enterprise accounts have no personal growth system,
  // and the refusal must short-circuit BEFORE any network call. (No byte-check
  // here: the store legitimately holds the enterprise credential in this
  // section and is restored at the end.)
  mockFetch(() => jsonResponse(200, { code: 10001, msg: "enterprise accounts not supported" }));
  const c = await dailyCheckin("cn", options);
  restore();
  check(c.status === "unsupported", "enterprise check-in -> unsupported (not failed)");
  check(calls.length === 0, "enterprise check-in makes zero network calls");

  // 13d. enterprise outage degrades exactly like the personal path.
  mockFetch(() => {
    throw new TypeError("enterprise outage");
  });
  const outage = await fetchQuota("cn", options);
  restore();
  check(
    outage.ok === false && /enterprise outage/.test(outage.error ?? ""),
    "enterprise outage -> graceful report",
  );

  writeFileSync(STORE_FILE, credBytesBefore, { mode: 0o600 });
}

console.log(failures === 0 ? "\nPASS" : `\nFAIL (${failures})`);
if (failures > 0) process.exit(1);
