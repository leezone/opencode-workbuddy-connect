import { existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { homedir } from "node:os";
import { join } from "node:path";
import type { WBRegion } from "./constants.js";
import { readEnvSafe } from "./env-helpers.js";
import { errorMessage, logPlugin, logWarn } from "./log.js";

/**
 * The gateway gate on /v2/chat/completions.
 *
 * WorkBuddy's chat endpoint answers `code 11128 "request illegal"` unless the
 * request carries an `X-Device-Token` minted by Tencent's T-Sec TuringShield
 * SDK. The desktop client produces that token from a native addon
 * (`native/turing-sdk/turing_sdk.node` + `TuringShieldSDK.dll`) that only
 * exists inside the installed WorkBuddy app on Windows and macOS. There is no
 * pure-JS or Linux path: the addon fuses a hardware device fingerprint with a
 * T-Sec round trip, and the token is deliberately short-lived (the client
 * refreshes it every 5 minutes).
 *
 * So this module reuses the *installed desktop app's own* native SDK -- the
 * addon is N-API (ABI-stable), so opencode's Node can load it directly. When
 * the app is absent (Linux, or a token you supply yourself) the chat path
 * simply omits the header and the gateway's 11128 is surfaced with a hint.
 *
 * Billing (`_quota`, `_checkin`) is NOT gated, so it never needs a token.
 */

const DEVICE_TOKEN_ENV = "WORKBUDDY_DEVICE_TOKEN";
const DEVICE_TOKEN_ENV_CN = "WORKBUDDY_CN_DEVICE_TOKEN";
/** Explicit path to the .../native/turing-sdk directory (overrides discovery). */
const TURING_SDK_DIR_ENV = "WORKBUDDY_TURING_SDK_DIR";
/** T-Sec-assigned channel id (overrides the value baked into product.json). */
const TURING_CHANNEL_ID_ENV = "WORKBUDDY_TURING_CHANNEL_ID";
/** `WORKBUDDY_TURING_ENABLED=0` disables the whole device-token path. */
const TURING_ENABLED_ENV = "WORKBUDDY_TURING_ENABLED";

/** Client-side refresh cadence (mirror of the desktop's DEFAULT_REFRESH_INTERVAL_MS). */
const REFRESH_MS = 5 * 60 * 1000;
const FETCH_TIMEOUT_MS = 18_000;
/** The overseas channel the international desktop build is registered under. */
const DEFAULT_CHANNEL_ID = 400111;

interface TuringBinding {
  isSupported(): boolean;
  getLoadError?(): string | null;
  configure(
    channelId: number,
    productName: string,
    productVersion: string,
    keychainStorageEnabled?: boolean,
  ): unknown;
  fetchDeviceToken(options: {
    usingCachedMessage?: boolean;
    includesOutdatedMessage?: boolean;
    includesDeviceInfo?: boolean;
    timeoutMs?: number;
  }): Promise<string>;
}

interface DesktopInstall {
  nativeDir: string;
  productName: string;
  productVersion: string;
  channelId: number;
}

export interface DeviceTokenOptions {
  /** A device token supplied directly (plugin options win over env). */
  deviceToken?: string;
  /** Explicit .../native/turing-sdk directory. */
  turingSdkDir?: string;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function readJsonRecord(file: string): Record<string, unknown> | undefined {
  try {
    if (!existsSync(file)) return undefined;
    return asRecord(JSON.parse(readFileSync(file, "utf8")));
  } catch {
    return undefined;
  }
}

function integerEnv(name: string): number | undefined {
  const raw = readEnvSafe(name);
  if (raw === "") return undefined;
  const value = Number(raw);
  return Number.isInteger(value) && value > 0 && value <= 2_147_483_647 ? value : undefined;
}

/** Candidate install roots, per platform. Order is preference order. */
function appRoots(platform: NodeJS.Platform): string[] {
  const home = homedir();
  if (platform === "win32") {
    const roots: string[] = [];
    const local = process.env.LOCALAPPDATA;
    if (local) {
      roots.push(join(local, "Programs", "WorkBuddyAI"));
      roots.push(join(local, "WorkBuddyAI"));
    }
    for (const key of ["ProgramFiles", "ProgramW6432", "ProgramFiles(x86)"] as const) {
      const base = process.env[key];
      if (base) roots.push(join(base, "WorkBuddyAI"));
    }
    return roots;
  }
  if (platform === "darwin") {
    return [
      "/Applications/WorkBuddy AI.app",
      "/Applications/WorkBuddyAI.app",
      join(home, "Applications", "WorkBuddy AI.app"),
      join(home, "Applications", "WorkBuddyAI.app"),
    ];
  }
  return [];
}

function resourcesDir(root: string, platform: NodeJS.Platform): string {
  return platform === "darwin" ? join(root, "Contents", "Resources") : join(root, "resources");
}

function nativeDirUsable(dir: string): boolean {
  return (
    existsSync(join(dir, "index.cjs")) &&
    existsSync(join(dir, "build", "Release", "turing_sdk.node"))
  );
}

/**
 * Locate the Turing SDK inside an installed WorkBuddy desktop app and read the
 * T-Sec channel id / product identity the addon must be configured with.
 */
function discoverInstall(
  platform: NodeJS.Platform,
  explicitDir?: string,
): DesktopInstall | undefined {
  const candidates: string[] = [];
  if (explicitDir) candidates.push(explicitDir);
  const envDir = readEnvSafe(TURING_SDK_DIR_ENV);
  if (envDir) candidates.push(envDir);
  for (const root of appRoots(platform)) {
    candidates.push(
      join(resourcesDir(root, platform), "app.asar.unpacked", "native", "turing-sdk"),
    );
  }

  for (const nativeDir of candidates) {
    if (!nativeDirUsable(nativeDir)) continue;
    // <resources>/app.asar.unpacked/native/turing-sdk -> <resources>
    const resources = join(nativeDir, "..", "..", "..");
    const product = readJsonRecord(join(resources, "app.asar.unpacked", "cli", "product.json"));
    const config = asRecord(product?.config);
    const turing = asRecord(config?.turingSdk);
    const channelId =
      integerEnv(TURING_CHANNEL_ID_ENV) ??
      (typeof turing?.channelId === "number" ? turing.channelId : undefined) ??
      DEFAULT_CHANNEL_ID;
    const manifest = readJsonRecord(join(resources, "install-manifest.json"));
    return {
      nativeDir,
      productName:
        (typeof product?.productName === "string" && product.productName) || "WorkBuddy AI",
      productVersion:
        (typeof manifest?.appVersion === "string" && manifest.appVersion) ||
        (typeof product?.productVersion === "string" && product.productVersion) ||
        "",
      channelId,
    };
  }
  return undefined;
}

// --- native binding cache ---------------------------------------------------
// The addon caches its fingerprint internally and refuses a channelId change
// after the first configure(), so both are memoised per process.
let loaded:
  | { key: string; binding: TuringBinding; productName: string; productVersion: string }
  | undefined;
let configuredKey: string | undefined;

function loadBinding(install: DesktopInstall): TuringBinding | undefined {
  const key = `${install.nativeDir}::${install.channelId}`;
  if (loaded?.key === key) return loaded.binding;
  try {
    const require = createRequire(import.meta.url);
    const mod = asRecord(require(install.nativeDir));
    const binding = mod as unknown as TuringBinding;
    if (typeof binding?.isSupported !== "function" || !binding.isSupported()) {
      logWarn(
        `device-token: Turing SDK unavailable (${binding?.getLoadError?.() ?? "unsupported"})`,
      );
      return undefined;
    }
    loaded = {
      key,
      binding,
      productName: install.productName,
      productVersion: install.productVersion,
    };
    return binding;
  } catch (error) {
    logWarn(`device-token: could not load Turing SDK (${errorMessage(error)})`);
    return undefined;
  }
}

function ensureConfigured(install: DesktopInstall, binding: TuringBinding): void {
  const key = `${install.nativeDir}::${install.channelId}`;
  if (configuredKey === key) return;
  binding.configure(install.channelId, install.productName, install.productVersion, false);
  configuredKey = key;
  logPlugin(`device-token: Turing SDK configured (channelId=${install.channelId})`);
}

// --- token cache ------------------------------------------------------------
let cached: { key: string; token: string; at: number } | undefined;
let inflight: Promise<string | undefined> | undefined;

// Discovery is a handful of existsSync probes; memoise it per explicit-dir so
// an idle chat loop does not re-stat the install tree on every request.
const installMemo = new Map<string, DesktopInstall | undefined>();
function discoverInstallCached(
  platform: NodeJS.Platform,
  explicitDir?: string,
): DesktopInstall | undefined {
  const memoKey = `${platform}::${explicitDir ?? ""}`;
  const hit = installMemo.get(memoKey);
  if (hit) return hit;
  const found = discoverInstall(platform, explicitDir);
  // Only memoise a hit: an install that appears later must be picked up.
  if (found) installMemo.set(memoKey, found);
  return found;
}

/**
 * Resolve the `X-Device-Token` value for a chat request, or undefined when no
 * token can be produced (unsupported platform, app not installed, no env
 * override). Never throws.
 */
export async function resolveDeviceToken(
  region: WBRegion,
  options: DeviceTokenOptions = {},
): Promise<string | undefined> {
  const explicit =
    (options.deviceToken ?? "").trim() ||
    (region === "cn" ? readEnvSafe(DEVICE_TOKEN_ENV_CN) : "") ||
    readEnvSafe(DEVICE_TOKEN_ENV);
  if (explicit) return explicit;

  if (readEnvSafe(TURING_ENABLED_ENV).toLowerCase() === "0") return undefined;
  const platform = process.platform;
  if (platform !== "win32" && platform !== "darwin") return undefined;

  const install = discoverInstallCached(platform, options.turingSdkDir);
  if (!install) return undefined;
  const key = `${install.nativeDir}::${install.channelId}`;

  const now = Date.now();
  if (cached && cached.key === key && now - cached.at < REFRESH_MS) return cached.token;
  if (inflight) return inflight;

  inflight = fetchToken(install, key).finally(() => {
    inflight = undefined;
  });
  return inflight;
}

async function fetchToken(install: DesktopInstall, key: string): Promise<string | undefined> {
  const binding = loadBinding(install);
  if (!binding) return undefined;
  try {
    ensureConfigured(install, binding);
  } catch (error) {
    logWarn(`device-token: configure failed (${errorMessage(error)})`);
    return undefined;
  }
  try {
    const token = await binding.fetchDeviceToken({
      usingCachedMessage: true,
      includesOutdatedMessage: true,
      includesDeviceInfo: true,
      timeoutMs: FETCH_TIMEOUT_MS,
    });
    const trimmed = typeof token === "string" ? token.trim() : "";
    if (!trimmed) {
      logWarn("device-token: Turing SDK returned an empty token");
      return undefined;
    }
    cached = { key, token: trimmed, at: Date.now() };
    logPlugin(`device-token: minted Turing token (${trimmed.length} chars)`);
    return trimmed;
  } catch (error) {
    logWarn(`device-token: fetch failed (${errorMessage(error)})`);
    return undefined;
  }
}
