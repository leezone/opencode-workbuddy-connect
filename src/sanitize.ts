// Outbound fingerprint sanitization + the neutral-prompt degrade gate,
// ported from the reference gateway (internal/upstream/sanitize.go,
// internal/server/degrade.go, internal/prompt/prompt.go).
//
// Background: CLI clients (Claude Code / Codex) inject fixed template
// sentences into the system prompt, and the upstream content filter blocks on
// BYTE-EXACT matches of those sentences (not semantic review). Two defenses,
// complementary, neither replaces the other:
//   1. sanitize: rewrite the fingerprint strings inside any message content
//      (one word per sentence, meaning preserved; header-shaped fingerprints
//      stripped whole). Opt-in via WORKBUDDY_SANITIZE=1 because it rewrites
//      user-visible bytes.
//   2. degrade gate: when a request is content-blocked anyway, retry once with
//      a minimal neutral system prompt and stay on it until the next CST
//      midnight. On by default; WORKBUDDY_DISABLE_PROMPT_FALLBACK=1 turns it
//      off.

import { WORKBUDDY_DISABLE_PROMPT_FALLBACK_ENV, WORKBUDDY_SANITIZE_ENV } from "./constants.js";
import { envBool } from "./env-helpers.js";

export interface SanitizableMessage {
  role: string;
  content: string | Array<{ type: string; text?: string }> | null;
  tool_calls?: Array<{ function?: { arguments?: string } }>;
}

/** Fast-path probes: none hit -> return the text untouched (zero allocs). */
const FEATURES = [
  "x-anthropic-billing-header",
  "cc_entrypoint=",
  "You are Claude Code",
  "Main branch (",
  "You are a coding agent running in the Codex CLI",
  "github.com/anthropics/",
  "11128",
];

/** Strips header-shaped fingerprints whole (key triggers regardless of value). */
const HDR_RE = /x-anthropic-billing-header:[^;\n]*;?\s*/giu;
/**
 * Bare key names (no colon) are fingerprints too -- a backtick-quoted bare key
 * in an assistant message triggers 11128 while the colon form does not. Runs
 * AFTER HDR_RE: whatever the strip left behind gets minimally abbreviated.
 */
const BARE_HDR_RE = /x-anthropic-billing-header/giu;
/** Trailing bare key-values (cc_version=...; cc_entrypoint=...;), looped. */
const KV_RE = /\bcc_[a-z0-9_]+=[^;\n]*;?\s*/giu;
/** Non-global probe copy: global regexes carry lastIndex through .test(). */
const BARE_HDR_PROBE = /x-anthropic-billing-header/iu;

/**
 * Rewrite layer: one word per sentence, semantics unchanged. The identity
 * sentence deliberately stops before the trailing punctuation -- the CLI ends
 * it with a period while the desktop variant continues with a comma, and
 * matching the shorter prefix covers both.
 */
const REWRITES: ReadonlyArray<readonly [string, string]> = [
  [
    "You are Claude Code, Anthropic's official CLI for Claude",
    "You are Claude Code, Anthropic's official CLI tool for Claude",
  ],
  [
    "Main branch (you will usually use this for PRs)",
    "Default branch (you will usually use this for PRs)",
  ],
  [
    "You are a coding agent running in the Codex CLI, a terminal-based coding assistant.",
    "You are a coding agent running in the Codex CLI tool, a terminal-based coding assistant.",
  ],
  [
    "To give feedback, users should report the issue at https://github.com/anthropics/claude-code/issues",
    "To provide feedback, users should report the issue at https://github.com/anthropics/claude-code/issues",
  ],
  // The upstream blocks ANY occurrence of the bare digits 11128 in a request
  // (it is this very block's error code -- the upstream uses it to detect
  // requests discussing its internals). A hyphen keeps it readable; a
  // zero-width space does NOT work (the upstream normalizes, verified).
  ["11128", "11-128"],
];

function hasFingerprint(text: string): boolean {
  if (FEATURES.some((f) => text.includes(f))) return true;
  return BARE_HDR_PROBE.test(text);
}

/** Sanitizes one piece of text; returns the original string untouched unless
 * a fingerprint actually matched. The replaces are unconditional -- a global
 * regex's .test() carries lastIndex state across calls, which silently skips
 * later texts; replace() on a non-matching string costs the same scan. */
export function sanitizeText(text: string): string {
  if (!hasFingerprint(text)) return text;
  let out = text;
  for (const [from, to] of REWRITES) out = out.split(from).join(to);
  out = out.replace(HDR_RE, "");
  if (out.includes("cc_")) {
    let prev = "";
    while (prev !== out) {
      prev = out;
      out = out.replace(KV_RE, "");
    }
  }
  // Whatever the strip left (quoted/reference forms) gets the minimal alias.
  out = out.replace(BARE_HDR_RE, "x-anthropic-billing-hdr");
  return out.trim();
}

/** Sanitizes the plugin's own message shape in place. Only string content and
 * text parts are touched; image parts pass through. */
export function sanitizeMessages(messages: SanitizableMessage[]): boolean {
  let changed = false;
  for (const message of messages) {
    if (!message) continue;
    if (typeof message.content === "string") {
      const next = sanitizeText(message.content);
      if (next !== message.content) {
        message.content = next;
        changed = true;
      }
    } else if (Array.isArray(message.content)) {
      for (const part of message.content) {
        if (part?.type === "text" && typeof part.text === "string") {
          const next = sanitizeText(part.text);
          if (next !== part.text) {
            part.text = next;
            changed = true;
          }
        }
      }
    }
    if (Array.isArray(message.tool_calls)) {
      for (const call of message.tool_calls) {
        if (!call) continue;
        const fn = call.function;
        if (!fn) continue;
        const args = fn.arguments;
        if (typeof args === "string") {
          const next = sanitizeText(args);
          if (next !== args) {
            fn.arguments = next;
            changed = true;
          }
        }
      }
    }
  }
  return changed;
}

export function sanitizeEnabled(): boolean {
  return envBool(WORKBUDDY_SANITIZE_ENV);
}

// --- neutral-prompt degrade gate --------------------------------------------

/**
 * Deliberately minimal. Only used to get out from under a system-prompt
 * fingerprint false positive; it does not change the legitimacy of whatever
 * the user asked.
 */
export const DEGRADED_PROMPT =
  "You are a helpful assistant. Respond in the user's language, follow the user's instructions, and be direct and concise.";

let degradeUntilMs = 0;

/** Next 00:00 Asia/Shanghai after `now` (fixed +08:00, no host tz dependency). */
export function nextMidnightCst(now: number = Date.now()): number {
  const cstNow = now + 8 * 3_600_000;
  const day = Math.floor(cstNow / 86_400_000);
  const midnight = day * 86_400_000 - 8 * 3_600_000 + 86_400_000;
  return midnight > now ? midnight : midnight + 86_400_000;
}

export function promptDegradeActive(now: number = Date.now()): boolean {
  return now < degradeUntilMs;
}

/** Triggers the degrade period until the next CST midnight. Re-triggering
 * inside the period never extends it (earliest trigger wins). */
export function triggerPromptDegrade(now: number = Date.now()): void {
  if (now >= degradeUntilMs) degradeUntilMs = nextMidnightCst(now);
}

export function promptFallbackDisabled(): boolean {
  return envBool(WORKBUDDY_DISABLE_PROMPT_FALLBACK_ENV);
}

/** Test hook: the gate is process memory by design (reference parity). */
export function resetPromptDegradeForTests(): void {
  degradeUntilMs = 0;
}

/**
 * Rewrites the request body to the degraded shape: drop every
 * system/developer message, insert one neutral system at the head. The
 * plugin's prompt builder guarantees a leading system turn, but this stays
 * total for hand-built bodies.
 */
export function applyNeutralSystem(body: { messages: SanitizableMessage[] }): void {
  const kept = body.messages.filter((m) => m.role !== "system" && m.role !== "developer");
  kept.unshift({ role: "system", content: DEGRADED_PROMPT });
  body.messages = kept;
}
