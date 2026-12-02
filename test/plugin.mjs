// Plugin entry contract test (no network): each integration point must
// register its own provider, every model at its true limit (1M where native),
// effort variants, auth methods, a region-unique account tool, and a
// credential store that cannot clobber the other region's.
// Run: node test/plugin.mjs
import { definePlugin } from "../dist/index.js";
import { modelTable } from "../dist/models.js";

process.env.WORKBUDDY_DISABLE_MODEL_DISCOVERY = "1";

let fail = 0;
const check = (cond, msg) => {
  if (!cond) {
    console.log(`FAIL: ${msg}`);
    fail++;
  }
};

// --- no-auth pass: neither region logged in -------------------------------

// --- intl kill switch -------------------------------------------------------
// The international integration point is DISABLED by default (the upstream
// device-token gate makes chat impossible without the desktop app). It must
// register no provider, no auth and no tools -- and it must come back with
// WORKBUDDY_ENABLE_INTL=1.
{
  process.env.WORKBUDDY_AUTH_FILE = "/nonexistent/workbuddy-test/no-such-file.info";
  delete process.env.WORKBUDDY_TOKEN;
  delete process.env.WORKBUDDY_CN_TOKEN;

  const disabled = definePlugin("intl");
  const hooks = await disabled.server({ project: {}, client: {} }, {});
  const cfg = { provider: {} };
  await hooks.config?.(cfg);
  check(
    !hooks.config && Object.keys(cfg.provider).length === 0,
    "disabled intl must register no config provider",
  );
  check(!hooks.auth, "disabled intl must not offer auth");
  check(!hooks.tool || Object.keys(hooks.tool).length === 0, "disabled intl must not offer tools");

  process.env.WORKBUDDY_ENABLE_INTL = "1";
  const revived = definePlugin("intl");
  const revHooks = await revived.server(
    { project: {}, client: {} },
    { storeName: "workbuddy-test-nonexistent-intl.json" },
  );
  check(typeof revHooks.config === "function", "WORKBUDDY_ENABLE_INTL=1 must revive intl");
  delete process.env.WORKBUDDY_ENABLE_INTL;
}
process.env.WORKBUDDY_ENABLE_INTL = "1";

// --- no-auth pass: neither region logged in -------------------------------
// Both integration points share one process, so the offline placeholder must
// appear exactly ONCE (first region to set up wins) and the other must stay
// silent. Selecting the placeholder must report a login prompt, not a model.
//
// Isolate from any real machine credential: point the desktop-auth discovery at
// a nonexistent file and clear both token envs, so neither region resolves a
// credential.
{
  process.env.WORKBUDDY_AUTH_FILE = "/nonexistent/workbuddy-test/no-such-file.info";
  delete process.env.WORKBUDDY_TOKEN;
  delete process.env.WORKBUDDY_CN_TOKEN;
  delete process.env.WORKBUDDY_CONFIG_DIR;
  delete process.env.CODEBUDDY_CONFIG_DIR;

  const seen = new Map();
  for (const region of ["intl", "cn"]) {
    const plugin = definePlugin(region);
    const hooks = await plugin.server(
      { project: {}, client: {} },
      {
        storeName: `workbuddy-test-nonexistent-${region}.json`,
      },
    );
    const cfg = { provider: {}, model: undefined };
    await hooks.config(cfg);
    const id = plugin.id;
    const pid = id === "opencode-workbuddy-connect" ? "workbuddy" : "workbuddy-cn";
    seen.set(region, Object.keys(cfg.provider[pid].models));
  }
  const offlineRegions = [...seen.entries()].filter(([, m]) => m.includes("workbuddy-offline"));
  check(
    offlineRegions.length === 1,
    `offline placeholder must appear exactly once; seen on ${offlineRegions.map(([r]) => r).join(",")}`,
  );
  const silentRegions = [...seen.entries()].filter(([, m]) => m.length === 0);
  check(
    silentRegions.length === 1,
    `one unauthenticated region must stay silent; silent=${silentRegions.map(([r]) => r).join(",")}`,
  );
  console.log(
    `offline: placeholder on ${offlineRegions[0]?.[0]}, silent on ${silentRegions[0]?.[0]}`,
  );
}

const EXPECT = {
  intl: {
    region: "intl",
    pluginID: "opencode-workbuddy-connect",
    providerID: "workbuddy",
    name: "WorkBuddy AI",
    store: "workbuddy-auth.json",
    tool: [
      "workbuddy_account",
      "workbuddy_quota",
      "workbuddy_checkin",
      "workbuddy_tasks",
      "workbuddy_compensation",
    ],
    // International is not pinned: WORKBUDDY_BASE_URL must still win.
    baseUrl: undefined,
    baseURL: "https://www.workbuddy.ai",
  },
  cn: {
    region: "cn",
    pluginID: "opencode-workbuddy-connect-cn",
    providerID: "workbuddy-cn",
    name: "WorkBuddy AI (CN)",
    store: "workbuddy-cn-auth.json",
    tool: [
      "workbuddy_cn_account",
      "workbuddy_cn_quota",
      "workbuddy_cn_checkin",
      "workbuddy_cn_tasks",
      "workbuddy_cn_compensation",
    ],
    baseUrl: "https://www.workbuddy.cn",
    baseURL: "https://www.workbuddy.cn",
  },
};

// With no auth, the placeholder model must reject with a login instruction.
{
  const { WorkBuddyLanguageModel } = await import("../dist/language-model.js");
  let threw;
  try {
    const lm = new WorkBuddyLanguageModel("workbuddy-offline", { providerID: "workbuddy" });
    await lm.doStream({ prompt: [], messages: [], mode: {}, inputFormat: "messages" });
  } catch (error) {
    threw = error;
  }
  check(
    threw &&
      /offline|logged in/i.test(String(threw.message)) &&
      /connect workbuddy/.test(String(threw.message)),
    `offline model should ask to /connect, got: ${threw?.message}`,
  );
}

// With both token envs present, each region is "authenticated" and must
// register its full per-region static table (see the offline-gating above for
// the no-auth contract).
process.env.WORKBUDDY_TOKEN = "intl-test-token";
process.env.WORKBUDDY_CN_TOKEN = "cn-test-token";

for (const [region, want] of Object.entries(EXPECT)) {
  console.log(`\n--- ${region} ---`);
  const plugin = definePlugin(region);
  check(plugin.id === want.pluginID, `plugin id ${plugin.id} != ${want.pluginID}`);
  check(typeof plugin.server === "function", "plugin.server missing");
  check(typeof plugin.setup === "function", "plugin.setup missing");

  const hooks = await plugin.server({ project: {}, client: {} }, {});
  for (const need of ["config", "auth", "tool"]) check(need in hooks, `hook ${need} missing`);

  // The auth hook binds exactly one provider -- that is why a region needs
  // its own plugin instance.
  check(
    hooks.auth.provider === want.providerID,
    `auth.provider ${hooks.auth.provider} != ${want.providerID}`,
  );

  const cfg = { provider: {}, model: undefined };
  await hooks.config(cfg);

  // One integration point must never register under the other's id.
  check(
    Object.keys(cfg.provider).join() === want.providerID,
    `providers registered: ${Object.keys(cfg.provider)}`,
  );
  const p = cfg.provider[want.providerID];
  check(!!p, "provider not registered");
  check(p.name === want.name, `provider name ${p.name} != ${want.name}`);

  // These are what createWorkBuddy receives: the store keeps logins apart and
  // the pinned base keeps CN traffic off the international endpoint.
  check(p.options.providerID === want.providerID, `options.providerID ${p.options.providerID}`);
  check(
    p.options.storeName === want.store,
    `options.storeName ${p.options.storeName} != ${want.store}`,
  );
  check(
    p.options.baseURL === want.baseURL,
    `options.baseURL ${p.options.baseURL} != ${want.baseURL}`,
  );
  check(
    p.options.baseUrl === want.baseUrl,
    `options.baseUrl ${p.options.baseUrl} != ${want.baseUrl}`,
  );

  const models = Object.values(p.models);
  console.log(
    `provider=${p.name} models=${models.length} store=${p.options.storeName} base=${p.options.baseURL}`,
  );
  for (const m of models)
    check(m.limit?.context && m.limit.context === m.limit.input, `limit ${m.name}`);
  const flash = p.models[want.region === "intl" ? "deepseek-v4.1-flash" : "deepseek-v4-flash"];
  check(flash?.limit?.context === 1_000_000, "deepseek flash ctx not 1M");
  check(!!flash?.variants?.max?.reasoningEffort, "effort variants missing");

  // Each integration point must offer ITS OWN catalogue. This is the guard
  // against the old single union table, which sold CN users `gpt-6-astra` --
  // an international id the CN endpoint has never listed.
  const staticIds = new Set(modelTable(want.region).map((m) => m.id));
  check(
    Object.keys(p.models).length === staticIds.size,
    `registered ${Object.keys(p.models).length} != static ${staticIds.size}`,
  );
  for (const id of Object.keys(p.models))
    check(staticIds.has(id), `model ${id} not in the ${want.region} table`);
  check(staticIds.has("hy3"), `${want.region} table lost hy3 (the subagent pin)`);
  check(
    staticIds.has("gpt-6-astra") === (want.region === "intl"),
    `gpt-6-astra must be intl-only, seen on ${want.region}`,
  );

  // Default config must not clobber a user-set model.
  check(!cfg.model, "setDefault not requested but cfg.model set");
  check(
    !Object.keys(cfg.agent ?? {}).some(
      (k) => !["plan", "general", "explore", "title", "compaction"].includes(k),
    ),
    "unexpected agent pin",
  );
  for (const [name, agent] of Object.entries(cfg.agent ?? {})) {
    check(agent.model === `${want.providerID}/hy3`, `agent ${name} -> ${agent.model}`);
  }

  const methods = hooks.auth.methods.map((m) => m.type);
  check(methods.includes("api") && methods.includes("oauth"), `auth methods ${methods}`);
  const oauth = hooks.auth.methods.find((m) => m.type === "oauth");
  check(oauth.label.includes(want.name), `oauth label "${oauth.label}" lacks ${want.name}`);
  console.log(`auth: ${methods.join(",")} / ${oauth.label}`);

  const tools = Object.keys(hooks.tool);
  check(tools.join() === want.tool.join(), `tools ${tools} != ${want.tool.join()}`);
  console.log(`tools: ${tools.join(",")}`);

  // Options from a tuple entry still override the region defaults.
  const overridden = await definePlugin(region).server(
    {},
    { baseUrl: "https://gateway.example.test", storeName: "x.json" },
  );
  const ocfg = { provider: {} };
  await overridden.config(ocfg);
  const op = ocfg.provider[want.providerID].options;
  check(
    op.baseUrl === "https://gateway.example.test",
    `option override baseUrl lost: ${op.baseUrl}`,
  );
  check(op.storeName === "x.json", `option override store lost: ${op.storeName}`);
  check(
    op.baseURL === "https://gateway.example.test",
    `baseURL not derived from override: ${op.baseURL}`,
  );
}

console.log(
  `\ndefault export = intl: ${JSON.stringify((await import("../dist/index.js")).default.id)}`,
);

if (fail) {
  console.log(`FAIL x${fail}`);
  process.exit(1);
}
console.log("PASS");
