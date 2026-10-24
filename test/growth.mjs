// Growth-domain closure contract (growth.ts), against mocked fetch:
//
//   activity report -> region mutation flow -> tasks -> compensation
//
// Every function must be TOTAL: any network fault, gateway refusal, routing
// mismatch or enterprise credential degrades into a structured report, never
// an exception and never a blind mutation. The report-first order of the
// compensation flow (query failure aborts the claim) is pinned here because
// reference issue #189 was exactly that failure.

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const sandbox = mkdtempSync(join(tmpdir(), "wb-growth-"));
process.env.XDG_CONFIG_HOME = join(sandbox, "config");
process.env.HOME = sandbox;
delete process.env.WORKBUDDY_TOKEN;
delete process.env.WORKBUDDY_CN_TOKEN;
delete process.env.WORKBUDDY_DISABLE_BILLING;
delete process.env.WORKBUDDY_DISABLE_CHECKIN;

const {
  reportActivity,
  growthClosure,
  listGrowthTasks,
  claimTaskReward,
  compensationStatus,
  claimCompensation,
} = await import("../dist/growth.js");
const { PROVIDER_ID, PROVIDER_ID_CN, INTL_STORE_NAME, CN_STORE_NAME } = await import(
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

const STORE_DIR = join(process.env.XDG_CONFIG_HOME, "opencode");
mkdirSync(STORE_DIR, { recursive: true });

function writeCred(file, uid, domain, enterpriseId = "") {
  writeFileSync(
    join(STORE_DIR, file),
    `${JSON.stringify(
      {
        version: 1,
        credential: {
          accessToken: `fake-token-${uid}`,
          refreshToken: "",
          expiresAtMs: Date.now() + 3_600_000,
          uid,
          nickname: `sandbox-${uid}`,
          domain,
          enterpriseId,
        },
      },
      null,
      2,
    )}\n`,
    { mode: 0o600 },
  );
}

writeCred(INTL_STORE_NAME, "300003", "www.workbuddy.ai");
writeCred(CN_STORE_NAME, "400004", "www.workbuddy.cn");

const INTL = { providerID: PROVIDER_ID, storeName: INTL_STORE_NAME };
const CN = { providerID: PROVIDER_ID_CN, storeName: CN_STORE_NAME };

// --- fetch mock -------------------------------------------------------------
const realFetch = globalThis.fetch;
let calls = [];
let behaviour = () => new Response("{}", { status: 200 });
function mockFetch(fn) {
  calls = [];
  behaviour = fn;
  globalThis.fetch = async (url, init) => {
    calls.push({ url: String(url), init, headers: init?.headers ?? {} });
    return behaviour(url, init);
  };
}
function restore() {
  globalThis.fetch = realFetch;
  behaviour = () => new Response("{}", { status: 200 });
}
const jsonResponse = (status, body) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const ok0 = (data = {}) => jsonResponse(200, { code: 0, msg: "", data });

const calledUrls = () => calls.map((call) => new URL(call.url).pathname);

// --- 1. activity report ------------------------------------------------------
{
  // 1a. happy path: array body, userId present, plain CLI headers.
  mockFetch(() => ok0());
  const step = await reportActivity("intl", INTL);
  restore();
  check(step.status === "ok", "report accepted -> ok");
  check(calls.length === 1 && calledUrls()[0] === "/v2/report", "posts once to /v2/report");
  const sent = JSON.parse(calls[0].init.body);
  check(
    Array.isArray(sent) && sent[0].eventCode === "chat_request_send",
    "body is an ARRAY of chat_request_send events",
  );
  check(sent[0].userId === "300003", "userId rides the event (silently dropped without it)");
  check(
    !calls[0].headers["X-Product-Code"],
    "/v2/report is NOT product-code gated (plain CLI headers)",
  );

  // 1b. gateway refusal -> failed step with the code.
  mockFetch(() => jsonResponse(200, { code: 500, msg: "report service down" }));
  const refused = await reportActivity("intl", INTL);
  restore();
  check(
    refused.status === "failed" && /500/.test(refused.detail),
    "gateway code surfaces in a failed step",
  );

  // 1c. transport outage -> failed step, no throw.
  mockFetch(() => {
    throw new TypeError("fetch failed");
  });
  const out = await reportActivity("intl", INTL);
  restore();
  check(out.status === "failed", "transport outage -> failed step, never throws");
}

// --- 2. intl closure: the travel state machine -------------------------------
{
  // 2a. fresh account: no buddy -> agree -> adopt (+300c). The adoption gate
  // needs chat activity, so the adopt refusal shape is a skip, not a failure.
  mockFetch((url) => {
    const path = new URL(String(url)).pathname;
    if (path === "/v2/report") return ok0();
    if (path.endsWith("/buddy/info")) return ok0({ buddy: null });
    if (path.endsWith("/buddy/agreement")) return ok0();
    if (path.endsWith("/buddy/first"))
      return jsonResponse(400, { code: 10002, msg: "first_buddy task not completed yet" });
    return jsonResponse(404, { msg: "no" });
  });
  const report = await growthClosure("intl", INTL);
  restore();
  check(report.ok === true, "gate-not-reached skip keeps the closure ok");
  const adopt = report.steps.find((s) => s.action === "buddy adopt");
  check(
    adopt?.status === "skipped",
    "adoption gate refusal -> skipped (retried tomorrow by design)",
  );
  check(
    report.steps[0].action === "activity",
    "activity report runs first (adoption prerequisite)",
  );
  check(report.rewards.length === 0, "no rewards when nothing collected");

  // 2b. arrived buddy -> claim with record_id.
  mockFetch((url) => {
    const path = new URL(String(url)).pathname;
    if (path === "/v2/report") return ok0();
    if (path.endsWith("/buddy/info")) return ok0({ buddy: { id: "b1" } });
    if (path.endsWith("/travel/status")) return ok0({ state: "arrived", record_id: 777 });
    if (path.endsWith("/travel/claim")) return ok0({ reward_credit: 20 });
    return jsonResponse(404, { msg: "no" });
  });
  const arrived = await growthClosure("intl", INTL);
  restore();
  const claim = arrived.steps.find((s) => s.action === "travel claim");
  check(claim?.status === "ok" && claim.detail.includes("+20c"), "arrived -> claim -> +20c reward");
  const claimCall = calls.find((call) => new URL(call.url).pathname.endsWith("/travel/claim"));
  check(JSON.parse(claimCall.init.body).record_id === 777, "claim carries the upstream record_id");
  check(
    arrived.rewards.some((r) => r.includes("+20c")),
    "reward summary includes the claim",
  );

  // 2c. idle buddy -> depart (locations interchangeable), respects daily cap.
  mockFetch((url) => {
    const path = new URL(String(url)).pathname;
    if (path === "/v2/report") return ok0();
    if (path.endsWith("/buddy/info")) return ok0({ buddy: { id: "b1" } });
    if (path.endsWith("/travel/status")) return ok0({ state: "idle", daily_limit_reached: true });
    return jsonResponse(404, { msg: "no" });
  });
  const capped = await growthClosure("intl", INTL);
  restore();
  check(
    capped.steps.some((s) => s.action === "travel depart" && s.status === "skipped"),
    "daily travel cap -> depart skipped, no mutation sent",
  );

  // 2d. traveling buddy -> pure skip.
  mockFetch((url) => {
    const path = new URL(String(url)).pathname;
    if (path === "/v2/report") return ok0();
    if (path.endsWith("/buddy/info")) return ok0({ buddy: { id: "b1" } });
    if (path.endsWith("/travel/status")) return ok0({ state: "traveling" });
    return jsonResponse(404, { msg: "no" });
  });
  const traveling = await growthClosure("intl", INTL);
  restore();
  check(
    traveling.steps.some((s) => s.action === "travel" && s.status === "skipped"),
    "traveling state -> skip",
  );

  // 2e. routing mismatch: status endpoint 404s -> empty-body claim fallback on
  // the verified-live pair (the honest best effort, exactly once).
  mockFetch((url) => {
    const path = new URL(String(url)).pathname;
    if (path === "/v2/report") return ok0();
    if (path.endsWith("/buddy/info")) return ok0({ buddy: { id: "b1" } });
    if (path.endsWith("/travel/status")) return new Response("no", { status: 404 });
    if (path === "/v2/activity/growth/buddy/travel/claim") return ok0();
    return jsonResponse(404, { msg: "no" });
  });
  await growthClosure("intl", INTL);
  restore();
  check(
    calls.filter((call) => new URL(call.url).pathname.endsWith("/travel/claim")).length === 1,
    "404 status -> single fallback claim attempt",
  );
}

// --- 3. CN closure: checkin -> streak redeem -> lottery ----------------------
{
  // 3a. a 14d tier unlocked and unclaimed -> redeem, then every lottery chance
  // drawn (2 chances -> 2 draws).
  mockFetch((url) => {
    const path = new URL(String(url)).pathname;
    if (path === "/v2/report") return ok0();
    if (path.endsWith("/daily-checkin")) return ok0({ credit: 100 });
    if (path.endsWith("/growth/streak"))
      return ok0({
        redemption_status: {
          tiers: [{ tier: "14d", credit: 200, energy: 5, chances: 2 }],
          tier_14d_status: "unlocked",
          tier_7d_status: "claimed",
          tier_28d_status: "locked",
        },
      });
    if (path.endsWith("/growth/redeem")) return ok0();
    if (path.endsWith("/lottery/summary")) return ok0({ chances: 2 });
    if (path.endsWith("/lottery/draw")) return ok0({ prize: "credit-50" });
    return jsonResponse(404, { msg: "no" });
  });
  const report = await growthClosure("cn", CN);
  restore();
  const redeem = report.steps.find((s) => s.action === "streak redeem 14d");
  check(
    redeem?.status === "ok" && redeem.detail.includes("+200c"),
    "unlocked tier redeemed with reward text",
  );
  check(!report.steps.some((s) => s.action === "streak redeem 7d"), "claimed tier untouched");
  check(!report.steps.some((s) => s.action === "streak redeem 28d"), "locked tier untouched");
  const draws = report.steps.filter((s) => s.action.startsWith("lottery draw"));
  check(draws.length === 2, "every available lottery chance drawn");
  check(
    report.rewards.some((r) => r.includes("+100c") === false),
    "checkin credit not double-counted in growth rewards",
  );
  const redeemCall = calls.find((call) => new URL(call.url).pathname.endsWith("/growth/redeem"));
  check(
    typeof JSON.parse(redeemCall.init.body).client_token === "string",
    "redeem carries a client_token (upstream idempotency)",
  );

  // 3b. redeem refusal 403 (consecutive-days drift) -> skipped, idempotent.
  mockFetch((url) => {
    const path = new URL(String(url)).pathname;
    if (path === "/v2/report") return ok0();
    if (path.endsWith("/daily-checkin")) return ok0();
    if (path.endsWith("/growth/streak"))
      return ok0({
        redemption_status: {
          tiers: [{ tier: "7d", credit: 50, chances: 1 }],
          tier_7d_status: "unlocked",
        },
      });
    if (path.endsWith("/growth/redeem"))
      return jsonResponse(403, { code: 30001, msg: "连续登录天数不足" });
    if (path.endsWith("/lottery/summary")) return ok0({ chances: 0 });
    return jsonResponse(404, { msg: "no" });
  });
  const drifted = await growthClosure("cn", CN);
  restore();
  check(
    drifted.steps.some((s) => s.action === "streak redeem 7d" && s.status === "skipped"),
    "403 consecutive-days refusal -> skipped (expected shape, not a fault)",
  );
  check(
    drifted.steps.some((s) => s.action === "lottery" && s.status === "skipped"),
    "zero chances -> lottery skipped",
  );
}

// --- 4. tasks: scan + claim --------------------------------------------------
{
  // 4a. scan parses both progress shapes and derives claimability.
  mockFetch((url) => {
    const path = new URL(String(url)).pathname;
    if (path === "/v2/activity/growth/tasks")
      return ok0({
        tasks: [
          {
            task_code: "first_chat",
            title: "First chat",
            reward_credit: 100,
            current: 1,
            target: 1,
            accept_status: "",
          },
          {
            task_code: "deep_dive",
            title: "Deep dive",
            reward_energy: 5,
            progress: { current: 2, target: 5 },
            accept_status: "",
          },
          {
            task_code: "done",
            title: "Done",
            reward_credit: 10,
            current: 3,
            target: 3,
            accept_status: "claimed",
          },
          { task_code: "", title: "junk" },
          "junk",
        ],
      });
    return jsonResponse(404, { msg: "no" });
  });
  const scan = await listGrowthTasks("intl", INTL);
  restore();
  check(
    scan.ok === true && scan.tasks.length === 3,
    "scan parses the task list, junk rows dropped",
  );
  const first = scan.tasks.find((t) => t.code === "first_chat");
  check(first?.claimable === true && first.credit === 100, "flat current/target -> claimable");
  const deep = scan.tasks.find((t) => t.code === "deep_dive");
  check(
    deep?.current === 2 && deep?.target === 5 && deep?.claimable === false,
    "nested progress object parsed",
  );
  check(scan.claimableCount === 1, "claimable count derived");

  // 4b. claim: web-generation path shape (code in the PATH, web headers).
  mockFetch((_url) => ok0({ credit: 100, already_claimed: false }));
  const claim = await claimTaskReward("intl", "first_chat", INTL);
  restore();
  check(
    claim.ok === true && claim.credit === 100 && claim.already === false,
    "claim returns the minted credit",
  );
  check(
    calledUrls()[0] === "/activity/growth/tasks/first_chat/claim",
    "claim path rides the task code in the URL (web generation)",
  );
  check(calls[0].init.headers["x-client-platform"] === "web", "claim announces the web platform");
  check(
    String(calls[0].init.headers.Referer).endsWith("/profile/growth-center"),
    "claim pins the growth-center referer",
  );
  check(
    calls[0].init.body === undefined,
    "claim posts NO body (the body-shaped variant is the wrong generation)",
  );

  // 4c. duplicate claim -> already, not an error.
  mockFetch(() => ok0({ already_claimed: true }));
  const dup = await claimTaskReward("intl", "first_chat", INTL);
  restore();
  check(dup.ok === true && dup.already === true, "duplicate claim is a result, not a fault");

  // 4d. refusal -> structured miss with the gateway message.
  mockFetch(() => jsonResponse(200, { code: 40012, msg: "task not completed" }));
  const refused = await claimTaskReward("intl", "first_chat", INTL);
  restore();
  check(
    refused.ok === false && /40012/.test(refused.error ?? ""),
    "refusal surfaces the gateway code",
  );
}

// --- 5. compensation: the three states never collapse ------------------------
{
  // 5a. no campaign (active=false) is a NORMAL result.
  mockFetch(() => ok0({ active: false }));
  const none = await compensationStatus("cn", CN);
  restore();
  check(
    none.ok === true && none.active === false && none.pending === false,
    "no campaign -> ok, active:false",
  );

  // 5b. pending campaign: active + unclaimed + credit.
  mockFetch(() =>
    ok0({ active: true, claimed: false, credit_num: 30, end_time: "2026-03-01 23:59:59" }),
  );
  const pending = await compensationStatus("cn", CN);
  restore();
  check(
    pending.pending === true && pending.creditNum === 30,
    "pending state derived (active && !claimed && credit>0)",
  );

  // 5c. query failure vs nothing-to-claim stay DISTINCT (reference issue #189).
  mockFetch(() => jsonResponse(500, { code: 500, msg: "db down" }));
  const broken = await compensationStatus("cn", CN);
  restore();
  check(broken.ok === false && typeof broken.error === "string", "query failure carries an error");
  check(broken.pending === false, "query failure is NOT reported as nothing-to-claim");

  // 5d. claim flow: gated on a fresh status query; query failure aborts.
  mockFetch(() => jsonResponse(500, { code: 500, msg: "db down" }));
  const aborted = await claimCompensation("cn", CN);
  restore();
  check(
    aborted.status === "failed" &&
      !calls.some((call) => new URL(call.url).pathname.includes("claim-compensation")),
    "query failure aborts before the claim mutation",
  );

  mockFetch((url) => {
    const path = new URL(String(url)).pathname;
    if (path.includes("compensation-status"))
      return ok0({ active: true, claimed: false, credit_num: 30 });
    if (path.includes("claim-compensation")) return ok0({ credit: 30 });
    return jsonResponse(404, { msg: "no" });
  });
  const claimed = await claimCompensation("cn", CN);
  restore();
  check(
    claimed.status === "claimed" && claimed.credit === 30,
    "gated claim succeeds with the credit",
  );

  mockFetch(() => ok0({ active: false }));
  const nothing = await claimCompensation("cn", CN);
  restore();
  check(
    nothing.status === "none" && calls.length === 1,
    "no campaign -> claim never fires (query only)",
  );

  mockFetch(() => ok0({ active: true, claimed: true, credit_num: 30 }));
  const already = await claimCompensation("cn", CN);
  restore();
  check(already.status === "already", "claimed-before -> status already");
}

// --- 6. enterprise credentials short-circuit everything ----------------------
{
  writeCred(CN_STORE_NAME, "500005", "www.workbuddy.cn", "ent-9");
  try {
    mockFetch(() => ok0());
    const closure = await growthClosure("cn", CN);
    const tasks = await listGrowthTasks("cn", CN);
    const comp = await compensationStatus("cn", CN);
    restore();
    check(calls.length === 0, "enterprise -> ZERO network calls across the whole growth domain");
    check(
      closure.unsupported === true && closure.ok === true,
      "closure reports unsupported (not failed)",
    );
    check(tasks.unsupported === true && tasks.tasks.length === 0, "task scan reports unsupported");
    check(comp.unsupported === true, "compensation reports unsupported");
    check(
      closure.steps.every((s) => s.status === "skipped"),
      "every closure step is a skip, never a mutation attempt",
    );

    // The tasks/compensation TOOLS degrade the same way (index.ts wiring).
    const mod = await import("../dist/index.js");
    const hooks = await mod.definePlugin("cn").server({ client: undefined }, {});
    const tasksTool = await hooks.tool.workbuddy_cn_tasks.execute({}, {});
    check(/enterprise/i.test(tasksTool.output), "_tasks tool degrades to the enterprise notice");
    const compTool = await hooks.tool.workbuddy_cn_compensation.execute({}, {});
    check(
      /enterprise/i.test(compTool.output),
      "_compensation tool degrades to the enterprise notice",
    );
    const claimTool = await hooks.tool.workbuddy_cn_tasks.execute({ claim: "first_chat" }, {});
    check(/enterprise/i.test(claimTool.output), "_tasks claim degrades to the enterprise notice");
  } finally {
    writeCred(CN_STORE_NAME, "400004", "www.workbuddy.cn");
  }
}

// --- 7. kill-switch gates the whole closure ----------------------------------
{
  process.env.WORKBUDDY_DISABLE_CHECKIN = "1";
  mockFetch(() => ok0());
  const closed = await growthClosure("cn", CN);
  restore();
  delete process.env.WORKBUDDY_DISABLE_CHECKIN;
  check(
    closed.disabled === true && calls.length === 0,
    "checkin kill-switch stops the closure before any call",
  );
  check(/WORKBUDDY_DISABLE_CHECKIN/.test(closed.error ?? ""), "disabled message names the switch");
}

// --- 8. total outage: every entry point returns, none throws -----------------
{
  mockFetch(() => {
    throw new TypeError("simulated growth outage");
  });
  const closure = await growthClosure("intl", INTL);
  const scan = await listGrowthTasks("intl", INTL);
  const claim = await claimTaskReward("intl", "x", INTL);
  const comp = await compensationStatus("intl", INTL);
  const claimComp = await claimCompensation("intl", INTL);
  restore();
  check(
    closure.ok === false && typeof closure.error === "string",
    "closure outage -> error report",
  );
  check(scan.ok === false && scan.tasks.length === 0, "scan outage -> empty report");
  check(claim.ok === false && typeof claim.error === "string", "claim outage -> miss");
  check(comp.ok === false && typeof comp.error === "string", "status outage -> error report");
  check(claimComp.status === "failed", "claimComp outage -> failed (query gate)");
}

rmSync(sandbox, { recursive: true, force: true });
console.log(failures === 0 ? "\nPASS" : `\nFAIL (${failures})`);
if (failures > 0) process.exit(1);
