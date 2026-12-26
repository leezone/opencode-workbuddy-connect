// OpenCode 2.4 plugin implementation (the 1.x contract was removed in v2).
//
// v2 replaced the 1.x plugin contract: the default export must be
// `Plugin.define({ id, setup })`, `ctx.catalog` split into `ctx.provider` +
// `ctx.model`, `ctx.aisdk.language()` became `ctx.aisdk.hook("language", ...)`,
// and the V1 `tool` map became `ctx.tool.transform(...).add(...)`. A `server()`
// export is ignored by v2, so everything the legacy path registers has to be
// registered again here: integration + auth methods, provider + models, tools.
//
// The domain logic (auth.ts / catalogue.ts / quota.ts / growth.ts /
// language-model.ts) is shared with V1 and needs no port.

import { Plugin } from "@opencode/plugin";
import {
  hasWorkBuddyCredentials,
  pollPluginCredential,
  resolveWorkBuddyCredentials,
  startPluginLogin,
  type WorkBuddyCredentials,
  type WorkBuddyProviderOptions,
} from "./auth.js";
import { refreshModelCatalogue } from "./catalogue.js";
import {
  INTL_ENABLE_ENV,
  PROVIDER_ID_CN,
  USER_AGENT,
  type WBRegion,
  WORKBUDDY_INTL_BASE,
} from "./constants.js";
import {
  claimCompensation,
  claimTaskReward,
  compensationStatus,
  growthClosure,
  listGrowthTasks,
} from "./growth.js";
import { WorkBuddyLanguageModel } from "./language-model.js";
import { errorMessage, logInfo, logPlugin } from "./log.js";
import { defaultModelID, displayName, modelTable } from "./models.js";
import { fetchQuota, formatQuota } from "./quota.js";
import { formatClosureReport, formatTasksReport } from "./reports.js";

type Options = Record<string, unknown>;
type V2Context = Plugin.Context;

// V2 resolves an AI-SDK provider only when its package carries the `aisdk:`
// prefix (see AISDKNative.isAISDK in opencode v2.4). Without it the host treats
// the package as a native @opencode/ai provider and demands model(modelID,
// settings) return a V2-native LanguageModel. The `aisdk:` prefix routes the
// model through V2's AISDK bridge, which imports the package, calls its first
// `create*` export (createWorkBuddy) and lets our sdk/language hooks install
// WorkBuddyLanguageModel (an AI SDK v3 language model). The bare package name
// resolves from ~/.config/opencode/node_modules (the project symlink).
const SDK_PACKAGE = "aisdk:opencode-workbuddy-connect";

interface Region {
  moduleID: string;
  region: WBRegion;
  providerID: string;
  providerName: string;
  storeName: string;
  baseUrl?: string;
}

function optionString(options: Options | undefined, key: string): string | undefined {
  const value = options?.[key];
  return typeof value === "string" && value !== "" ? value : undefined;
}

function intlEnabled(): boolean {
  return process.env[INTL_ENABLE_ENV] === "1";
}

// The offline placeholder model: selecting it reports the login instructions.
const OFFLINE_ID = "workbuddy-offline";

// ---------------------------------------------------------------------------
// Model / provider drafts. Field shapes match @opencode/plugin 2.4 schemas
// (verified against the opencode-qoder port, which runs live on 2.4.x).
// ---------------------------------------------------------------------------

interface ModelLike {
  id: string;
  name?: string;
  reasoning: boolean;
  efforts: readonly string[];
  input: readonly string[];
  contextWindow: number;
  maxTokens: number;
}

function modelConfigV2(model: ModelLike, baseUrl?: string): Record<string, unknown> {
  return {
    name: displayName(model as never),
    family: model.id,
    api: {
      id: model.id,
      type: "aisdk",
      package: SDK_PACKAGE,
      url: baseUrl,
      settings: {},
    },
    capabilities: { tools: true, input: model.input, output: ["text"] },
    variants: model.efforts.map((effort) => ({
      id: effort,
      headers: {},
      body: { reasoningEffort: effort },
    })),
    time: { released: 0 },
    cost: [{ input: 0, output: 0, cache: { read: 0, write: 0 } }],
    status: "active",
    enabled: true,
    limit: {
      context: model.contextWindow,
      input: model.contextWindow,
      output: model.maxTokens,
    },
  };
}

const OFFLINE_MODEL_CONFIG: Record<string, unknown> = {
  name: "Login required",
  family: OFFLINE_ID,
  api: { id: OFFLINE_ID, type: "aisdk", package: SDK_PACKAGE, settings: {} },
  capabilities: { tools: false, input: ["text"], output: ["text"] },
  variants: [],
  time: { released: 0 },
  cost: [{ input: 0, output: 0, cache: { read: 0, write: 0 } }],
  status: "active",
  enabled: true,
  limit: { context: 4096, output: 256 },
};

// ---------------------------------------------------------------------------
// Credentials: the v2 connection store shape -> the plugin's provider options.
// ---------------------------------------------------------------------------

interface CredentialLike {
  type?: string;
  key?: string;
  access?: string;
  refresh?: string;
  accountId?: string;
  metadata?: Record<string, unknown>;
}

function credentialToOptions(credential: CredentialLike): WorkBuddyProviderOptions {
  const metadata = credential.metadata ?? {};
  if (credential.type === "oauth") {
    return {
      apiKey: credential.access,
      userID: (typeof metadata.userID === "string" && metadata.userID) || credential.accountId,
      baseUrl: typeof metadata.baseUrl === "string" ? metadata.baseUrl : undefined,
    };
  }
  if (credential.type === "key" || credential.type === "api") {
    const [token, uid, base] = (credential.key ?? "").split("|");
    return { apiKey: token || undefined, userID: uid || undefined, baseUrl: base || undefined };
  }
  return {};
}

async function connectionOptions(ctx: V2Context, id: string): Promise<WorkBuddyProviderOptions> {
  const connection = await ctx.integration.connection.active(id).catch(() => undefined);
  if (!connection) return {};
  const credential = (await ctx.integration.connection
    .resolve(connection)
    .catch(() => undefined)) as CredentialLike | undefined;
  return credential ? credentialToOptions(credential) : {};
}

// ---------------------------------------------------------------------------
// Tools. The same five per-region capability tools the legacy path registers,
// in the v2 envelope: content-only results (v2 drops `metadata` payloads from
// unregistered tools and rejects `output` without an output schema).
// ---------------------------------------------------------------------------

type ToolResultV2 = { content: string };

function toolSpecs(region: Region, options: Options | undefined) {
  const id = region.providerID;
  const name = region.providerName;
  const regionTag = region.region;
  const opts = (): WorkBuddyProviderOptions => ({
    apiKey: optionString(options, "apiKey"),
    userID: optionString(options, "userID"),
    baseUrl: optionString(options, "baseUrl") ?? region.baseUrl,
    storeName: region.storeName,
    providerID: id,
  });
  return [
    {
      name: `${id.replace(/-/g, "_")}_account`,
      description:
        `Show the ${name} credential currently in effect: token shape (never the value), account uid, ` +
        "expiry, resolved base URL and the credential source. Use when auth fails or the user asks which " +
        `${name} account is active.`,
      input: { type: "object", properties: {}, additionalProperties: false },
      run: async (): Promise<ToolResultV2> => {
        try {
          const cred = await resolveWorkBuddyCredentials(opts());
          const base = cred.domain
            ? `https://${cred.domain}`
            : (region.baseUrl ?? WORKBUDDY_INTL_BASE);
          return {
            content:
              `provider=${id}\n` +
              `uid=${cred.uid || "(none)"} nickname=${cred.nickname ?? "(none)"}\n` +
              `expires ${cred.expiresAtMs ? new Date(cred.expiresAtMs).toISOString() : "unknown"}\n` +
              `base ${base} · UA ${USER_AGENT}`,
          };
        } catch (error) {
          return { content: `Not authenticated: ${errorMessage(error)}` };
        }
      },
    },
    {
      name: `${id.replace(/-/g, "_")}_quota`,
      description:
        `Read the ${name} account's remaining credits across every active ` +
        "package: per-instance grant, remaining/total, expiry, and the " +
        "earliest expiring. Never reports the token. Use when the user asks " +
        "about balance, quota, 额度 / 配额 / 余额 / credits, or whether they " +
        "can afford a paid model.",
      input: { type: "object", properties: {}, additionalProperties: false },
      run: async (): Promise<ToolResultV2> => {
        try {
          const report = await fetchQuota(regionTag, opts());
          return { content: formatQuota(report) };
        } catch (error) {
          return { content: `Balance unavailable: ${errorMessage(error)}` };
        }
      },
    },
    {
      name: `${id.replace(/-/g, "_")}_checkin`,
      description:
        regionTag === "intl"
          ? `Run the full "${name}" growth closure: report chat activity (lights the streak), ` +
            "then walk the Growth Buddy travel state machine (adopt -> depart -> claim) for the " +
            "pending rewards. It is a MUTATION batch, so use it only when the user explicitly asks " +
            "to claim credits / 领积分 / 签到. Idempotent per day: already-collected steps report " +
            "`skipped` and send nothing."
          : `Run the full ${name} growth closure: daily check-in, chat-activity report, streak tier ` +
            "redeem (7/14/28d) and every available lottery draw. This is a MUTATION batch but is " +
            "idempotent per day: already-collected steps report `skipped` with no side effect. Use " +
            "only when the user explicitly asks to check in / 签到 / 领积分.",
      input: { type: "object", properties: {}, additionalProperties: false },
      run: async (): Promise<ToolResultV2> => {
        try {
          const report = await growthClosure(regionTag, opts());
          const lines = [formatClosureReport(report)];
          if (report.ok && !report.disabled && !report.unsupported && report.rewards.length > 0) {
            const follow = await fetchQuota(regionTag, opts());
            if (follow.ok) {
              lines.push(
                `balance now: ${follow.totalRemain}/${follow.totalCapacity} credits across ${follow.packages.length} packages`,
              );
            }
          }
          return { content: lines.join("\n") };
        } catch (error) {
          return { content: `checkin[${regionTag}]: failed (${errorMessage(error)})` };
        }
      },
    },
    {
      name: `${id.replace(/-/g, "_")}_tasks`,
      description:
        `List the ${name} growth tasks (read-only): each task's progress toward its target, ` +
        "reward, and whether its reward is claimable right now. Pass a task `code` to claim " +
        "that completed task's reward (MUTATION). Use when the user asks about tasks, 任务, " +
        "progress rewards, or what can still be collected.",
      input: {
        type: "object",
        properties: {
          claim: {
            type: "string",
            description: "Task code to claim (from a previous scan). Omit for a read-only scan.",
          },
        },
        additionalProperties: false,
      },
      run: async (input: { claim?: string }): Promise<ToolResultV2> => {
        try {
          const claimCode = typeof input.claim === "string" ? input.claim.trim() : "";
          if (claimCode !== "") {
            const result = await claimTaskReward(regionTag, claimCode, opts());
            const output = result.ok
              ? `task[${regionTag}]: ${claimCode} -- ${result.already ? "already claimed (no-op)" : `claimed ${[result.credit > 0 ? `+${result.credit}c` : "", result.energy > 0 ? `+${result.energy}e` : ""].filter(Boolean).join(" ") || "reward"}`}`
              : `task[${regionTag}]: ${claimCode} -- refused (${result.error ?? "unknown error"})`;
            return { content: output };
          }
          const report = await listGrowthTasks(regionTag, opts());
          return { content: formatTasksReport(report) };
        } catch (error) {
          return { content: `tasks[${regionTag}]: failed (${errorMessage(error)})` };
        }
      },
    },
    {
      name: `${id.replace(/-/g, "_")}_compensation`,
      description:
        `Check the ${name} service-compensation campaign (query only): whether one is active, ` +
        "its credit amount and deadline, and whether it was already claimed. Pass `claim: true` " +
        "to first re-check and then claim the pending credit (MUTATION — the claim is gated on a " +
        "fresh status query). Use when the user asks about compensation / 补偿 / service credits.",
      input: {
        type: "object",
        properties: {
          claim: {
            type: "boolean",
            description: "Set true to also claim the pending compensation credit.",
          },
        },
        additionalProperties: false,
      },
      run: async (input: { claim?: boolean }): Promise<ToolResultV2> => {
        try {
          if (input.claim === true) {
            const result = await claimCompensation(regionTag, opts());
            return { content: `compensation[${regionTag}]: ${result.status} -- ${result.message}` };
          }
          const status = await compensationStatus(regionTag, opts());
          if (status.unsupported) {
            return {
              content: `compensation[${regionTag}]: enterprise account — no compensation system`,
            };
          }
          if (!status.ok) {
            return {
              content: `compensation[${regionTag}]: query failed — ${status.error ?? "unknown error"}`,
            };
          }
          const state = status.pending
            ? `PENDING ${status.creditNum}c (deadline ${status.endTime || "unknown"})`
            : status.claimed
              ? "already claimed"
              : "no campaign active";
          return { content: `compensation[${regionTag}]: ${state}` };
        } catch (error) {
          return { content: `compensation[${regionTag}]: failed (${errorMessage(error)})` };
        }
      },
    },
  ];
}

function registerToolsV2(ctx: V2Context, region: Region, options: Options | undefined): void {
  void ctx.tool
    .transform((tools) => {
      for (const spec of toolSpecs(region, options)) {
        tools.add({
          name: spec.name,
          description: spec.description,
          input: spec.input as never,
          // Capability tools must stay directly callable by the model, not
          // Code-Mode-only (v2 moves every codemode-able tool behind `execute`).
          options: { codemode: false },
          execute: async (input: Record<string, unknown>) =>
            (await spec.run(input as never)) as never,
        } as never);
      }
    })
    .catch((error) => logInfo(`v2 tool: registration failed (${errorMessage(error)})`));
}

// ---------------------------------------------------------------------------
// Setup. Mirrors the legacy path: integration + auth methods, provider +
// models, language hook, tools.
// ---------------------------------------------------------------------------

export async function setupV24(ctx: V2Context, region: Region): Promise<() => void> {
  const options = (ctx.options ?? {}) as Options;
  const id = region.providerID;
  const name = region.providerName;
  logPlugin(`setup[v2.4]: region=${region.region} provider=${id}`);

  const authed = hasWorkBuddyCredentials({
    ...(options as WorkBuddyProviderOptions),
    storeName: region.storeName,
  });

  // 1. Integration: display name + login methods. The key method accepts the
  //    hand-pasted "token|uid|base" triple; the oauth method drives the same
  //    browser login the legacy auth hook does.
  const methodID = `${id}-browser`;
  await ctx.integration.transform((integrations) => {
    integrations.update(id, (integration) => {
      integration.name = name;
    });
    integrations.method.update({
      integrationID: id,
      method: { type: "key", label: `${name} Access Token (token|uid|base optional)` },
    });
    integrations.method.update({
      integrationID: id,
      method: { id: methodID, type: "oauth", label: `Browser Login (${name})` } as never,
    });
  });

  // The oauth authorize callback reuses the plugin's own login bridge: open
  // the browser flow, poll for the credential, hand the host an OAuth
  // credential keyed to the store the region writes.
  void ctx.integration
    .transform((integrations) => {
      integrations.method.update({
        integrationID: id,
        method: { id: methodID, type: "oauth", label: `Browser Login (${name})` },
        authorize: async () => {
          const base = region.baseUrl ?? optionString(options, "baseUrl") ?? WORKBUDDY_INTL_BASE;
          const { state, authUrl } = await startPluginLogin(base);
          return {
            url: authUrl,
            instructions: `Complete the ${name} login in the browser, then return to opencode.`,
            mode: "auto" as const,
            callback: pollPluginCredential(state, base, region.storeName).then(
              (cred: WorkBuddyCredentials) => ({
                type: "oauth" as const,
                methodID: methodID as never,
                refresh: cred.refreshToken,
                access: cred.accessToken,
                expires: cred.expiresAtMs ?? 0,
                metadata: {
                  userID: cred.uid,
                  baseUrl: cred.domain ? `https://${cred.domain}` : base,
                },
              }),
            ),
          };
        },
      });
    })
    .catch((error) => logInfo(`v2 oauth method: registration failed (${errorMessage(error)})`));

  // 2. Provider definition. Top-level `package` routes the AISDK bridge; the
  //    model-level `api` below carries the same package plus the base URL the
  //    host reads when resolving the language model.
  await ctx.provider.transform((providers) => {
    providers.update(id, (provider) => {
      provider.name = name;
      provider.integrationID = id as never;
      provider.package = SDK_PACKAGE;
      provider.headers = {};
      provider.body = {};
      const apiKey = optionString(options, "apiKey");
      if (apiKey) provider.body.apiKey = apiKey;
    });
  });

  // 3. Models: static table synchronously (so the picker is populated even if
  //    the live catalogue is slow), then the live catalogue replaces it.
  await ctx.model.transform((models) => {
    if (!authed) {
      models.update(id, OFFLINE_ID, (draft) => {
        Object.assign(draft, OFFLINE_MODEL_CONFIG);
      });
      return;
    }
    for (const model of modelTable(region.region)) {
      models.update(id, model.id, (draft) => {
        Object.assign(draft, modelConfigV2(model, region.baseUrl));
      });
    }
    models.default.set(id, defaultModelID(region.region));
    // Live catalogue replaces the static rows when it lands (never throws).
    void refreshModelCatalogue(region.region, {
      apiKey: optionString(options, "apiKey"),
      userID: optionString(options, "userID"),
      baseUrl: optionString(options, "baseUrl"),
      storeName: region.storeName,
      providerID: id,
    })
      .then((live) => {
        for (const model of live) {
          models.update(id, model.id, (draft) => {
            Object.assign(draft, modelConfigV2(model, region.baseUrl));
          });
        }
        logPlugin(`setup[v2.4]: live catalogue applied (${live.length} models, ${region.region})`);
      })
      .catch((error) => {
        logInfo(`setup[v2.4]: live catalogue failed (${errorMessage(error)}) -- static table kept`);
      });
  });

  // 4. Language-model resolution. The `sdk` hook gives the AISDK bridge the
  //    factory (so any model under this provider resolves); the `language`
  //    hook overrides with the fully-configured signed model.
  await ctx.aisdk.hook(
    "sdk",
    (event) => {
      if (event.model.providerID !== id) return;
      event.sdk = {
        languageModel: (modelID: string) => createWorkBuddyFor(event.options, region, modelID),
      };
    },
    { providerID: id },
  );

  await ctx.aisdk.hook(
    "language",
    async (event) => {
      if (event.model.providerID !== id) return;
      const connection = await connectionOptions(ctx, id).catch(
        () => ({}) as WorkBuddyProviderOptions,
      );
      const modelID =
        (event.model as { api?: { id?: string } }).api?.id ?? String(event.model.modelID);
      // The host's auth loader injects the opencode-level credential into
      // event.options; that copy is never refreshed by the host, so it can be
      // stale while the plugin's own store holds a fresh one. The connection
      // copy wins over the host copy (same origin, explicit), and
      // usableApiKey() drops any expired JWT so
      // resolveWorkBuddyCredentials picks the freshest credential itself.
      event.language = createWorkBuddyFor(
        { ...((event.options ?? {}) as Options), ...connection },
        region,
        modelID,
      ) as never;
    },
    { providerID: id },
  );

  registerToolsV2(ctx, region, options);
  return () => undefined;
}

function createWorkBuddyFor(
  options: Options,
  region: Region,
  modelID: string,
): WorkBuddyLanguageModel {
  return new WorkBuddyLanguageModel(modelID, {
    ...(options as WorkBuddyProviderOptions),
    apiKey: usableApiKey(options.apiKey),
    userID: typeof options.userID === "string" ? options.userID : undefined,
    storeName: region.storeName,
    baseUrl:
      (options.baseUrl as string | undefined) ??
      (options.baseURL as string | undefined) ??
      region.baseUrl,
    providerID: region.providerID,
  });
}

/**
 * An injected token the host considers valid may in fact be expired: opencode
 * stores the credential it was given at login and never refreshes it, while
 * the plugin's own store keeps refreshing. `resolveWorkBuddyCredentials`
 * trusts `options.apiKey` blindly, so a stale JWT here would 401 every chat
 * even though a fresh credential sits in the plugin store. Drop expired
 * tokens (blank JWTs and non-JWT keys pass through untouched).
 */
function usableApiKey(value: unknown): string | undefined {
  if (typeof value !== "string" || value === "") return undefined;
  const parts = value.split(".");
  if (parts.length !== 3) return value;
  try {
    const payload = JSON.parse(
      Buffer.from(parts[1].replace(/-/g, "+").replace(/_/g, "/"), "base64").toString("utf8"),
    ) as { exp?: number };
    if (typeof payload.exp === "number" && payload.exp * 1000 <= Date.now() + 60_000) {
      logPlugin("v2: host-injected credential is expired -- using the plugin's own store");
      return undefined;
    }
    return value;
  } catch {
    return value;
  }
}

export function defineV2(region: Region) {
  return Plugin.define({
    id: region.moduleID,
    async setup(ctx) {
      if (region.region === "intl" && !intlEnabled()) {
        logInfo(
          "intl integration point disabled (upstream device-token gate; WORKBUDDY_ENABLE_INTL=1 re-enables)",
        );
        return undefined;
      }
      return setupV24(ctx as V2Context, region);
    },
  });
}

export { PROVIDER_ID_CN };
