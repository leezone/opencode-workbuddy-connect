// Fingerprint sanitization + degrade-gate contract (sanitize.ts).
//
// The upstream content filter byte-matches a handful of CLI template sentences
// and header keys and kills the WHOLE request (11128-adjacent blocks). The
// sanitizer rewrites only those fingerprints; the degrade gate makes sure a
// once-flagged conversation does not keep probing the filter until midnight.
//
// Needs the env sandbox because the gate reads WORKBUDDY_SANITIZE and the
// disable switch, and its state must not leak across suites.

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const sandbox = mkdtempSync(join(tmpdir(), "wb-sanitize-"));
process.env.XDG_CONFIG_HOME = join(sandbox, "config");
process.env.HOME = sandbox;
delete process.env.WORKBUDDY_SANITIZE;
delete process.env.WORKBUDDY_DISABLE_PROMPT_FALLBACK;

const {
  sanitizeText,
  sanitizeMessages,
  sanitizeEnabled,
  DEGRADED_PROMPT,
  nextMidnightCst,
  promptDegradeActive,
  triggerPromptDegrade,
  promptFallbackDisabled,
  resetPromptDegradeForTests,
  applyNeutralSystem,
} = await import("../dist/sanitize.js");

let failures = 0;
const check = (ok, what) => {
  if (!ok) {
    failures += 1;
    console.log(`  FAIL  ${what}`);
  } else {
    console.log(`  ok    ${what}`);
  }
};

// --- 1. sanitizeText: fingerprints rewritten, everything else byte-stable ---
{
  check(
    sanitizeText("totally innocent prompt") === "totally innocent prompt",
    "clean text untouched",
  );

  const header = "x-anthropic-billing-header: sk-ant-abc123; other=x";
  const stripped = sanitizeText(`context ${header} end`);
  check(!stripped.includes("x-anthropic-billing-header"), "header fingerprint stripped whole");
  check(
    stripped.startsWith("context ") && stripped.trimEnd().endsWith("end"),
    "text around the header survives",
  );
  check(stripped !== `context ${header} end`, "header-bearing text actually rewritten");

  // A bare backtick-quoted key triggers the filter while the colon form does
  // not; the sanitizer must defuse the bare form too.
  const bare = "the template mentions `x-anthropic-billing-header` as a key";
  check(
    !sanitizeText(bare).includes("`x-anthropic-billing-header`"),
    "bare-quoted key name defused",
  );

  const cc = sanitizeText("uses cc_entrypoint=cli internally");
  check(!cc.includes("cc_entrypoint="), "cc_entrypoint fingerprint stripped");

  // The rewrite layer is deliberately MINIMAL: one word per reference
  // sentence, semantics unchanged -- a full-sentence strip would alter the
  // user's own prompt far more than the false positive requires.
  const claude = sanitizeText("You are Claude Code, Anthropic's official CLI for Claude.");
  check(
    !claude.includes("official CLI for Claude"),
    "identity sentence's fingerprint word rewritten",
  );
  check(claude.includes("official CLI tool for Claude"), "identity sentence otherwise intact");

  const branch = sanitizeText("Main branch (you will usually use this for PRs)");
  check(
    !branch.includes("Main branch (") && branch.includes("Default branch ("),
    "branch sentence's first word rewritten",
  );

  const codex = sanitizeText(
    "You are a coding agent running in the Codex CLI, a terminal-based coding assistant.",
  );
  check(
    !codex.includes("the Codex CLI,") && codex.includes("the Codex CLI tool,"),
    "codex sentence rewritten by one word",
  );

  const github = sanitizeText(
    "To give feedback, users should report the issue at https://github.com/anthropics/claude-code/issues",
  );
  check(
    !github.includes("To give feedback") && github.includes("To provide feedback"),
    "feedback sentence rewritten; URL stays (it is a plain link)",
  );

  // "11128" is a channel error code the filter byte-matches; digits with
  // adjacent context get a hair-space inserted, changing the bytes.
  const code = sanitizeText("error 11128 happened");
  check(!code.includes("11128") || code !== "error 11128 happened", "numeric fingerprint defused");
}

// --- 2. idempotence ----------------------------------------------------------
{
  const once = sanitizeText("You are Claude Code with x-anthropic-billing-header: x; in history");
  const twice = sanitizeText(once);
  check(twice === once, "sanitizing an already-sanitized text is a no-op");
}

// --- 3. sanitizeMessages: shapes ---------------------------------------------
{
  resetPromptDegradeForTests();

  // String content (the exact identity sentence actually rewrites).
  const a = [
    { role: "user", content: "You are Claude Code, Anthropic's official CLI for Claude." },
  ];
  check(sanitizeMessages(a) === true, "reports changed=true when something rewritten");
  check(!a[0].content.includes("official CLI for Claude"), "string content rewritten in place");

  // Array content with mixed parts.
  const b = [
    {
      role: "user",
      content: [
        { type: "text", text: "cc_entrypoint=cli" },
        { type: "image_url", image_url: { url: "data:image/png;base64,xxx" } },
      ],
    },
  ];
  check(sanitizeMessages(b) === true, "array-content rewrite reported");
  check(!b[0].content[0].text.includes("cc_entrypoint"), "text part rewritten");
  check(b[0].content[1].image_url.url === "data:image/png;base64,xxx", "image part untouched");

  // tool_calls arguments.
  const c = [
    {
      role: "assistant",
      content: null,
      tool_calls: [{ function: { name: "edit", arguments: '{"note":"cc_entrypoint=cli"}' } }],
    },
  ];
  check(sanitizeMessages(c) === true, "tool-call rewrite reported");
  check(
    !c[0].tool_calls[0].function.arguments.includes("cc_entrypoint"),
    "tool-call arguments rewritten",
  );

  // Nothing to do -> false.
  const d = [{ role: "user", content: "clean" }];
  check(sanitizeMessages(d) === false, "clean messages report changed=false");

  // Totals: null/empty content, missing fields -- never throws.
  const e = [
    null,
    { role: "user", content: null },
    { role: "assistant", content: [] },
    { role: "assistant", tool_calls: [null, {}] },
    {},
  ];
  let threw = false;
  try {
    sanitizeMessages(e);
  } catch {
    threw = true;
  }
  check(!threw, "degenerate message shapes never throw");
}

// --- 4. opt-in switch --------------------------------------------------------
{
  check(sanitizeEnabled() === false, "default OFF (sanitizing rewrites user bytes)");
  process.env.WORKBUDDY_SANITIZE = "1";
  check(sanitizeEnabled() === true, "WORKBUDDY_SANITIZE=1 turns it on");
  process.env.WORKBUDDY_SANITIZE = "0";
  check(sanitizeEnabled() === false, "WORKBUDDY_SANITIZE=0 keeps it off");
  delete process.env.WORKBUDDY_SANITIZE;
}

// --- 5. nextMidnightCst ------------------------------------------------------
{
  // The gate resets at CST midnight regardless of the local clock.
  // 2026-02-07 23:00 UTC == 2026-02-08 07:00 CST -> next CST midnight is
  // 2026-02-08 24:00 CST == 2026-02-08T16:00:00Z.
  const t = Date.parse("2026-02-07T23:00:00Z");
  check(
    nextMidnightCst(t) === Date.parse("2026-02-08T16:00:00Z"),
    "late-evening UTC rolls to the next CST midnight",
  );
  // 2026-02-07 16:30 UTC == 2026-02-08 00:30 CST: still the SAME CST day, so
  // the next midnight is 24h away, not 23.5h.
  const t2 = Date.parse("2026-02-07T16:30:00Z");
  check(
    nextMidnightCst(t2) === Date.parse("2026-02-08T16:00:00Z"),
    "just-after-midnight CST stays the same day",
  );
  check(nextMidnightCst(t) > t, "always in the future");
}

// --- 6. degrade gate lifecycle ----------------------------------------------
{
  resetPromptDegradeForTests();
  check(promptDegradeActive() === false, "not degraded initially");
  triggerPromptDegrade();
  check(promptDegradeActive() === true, "triggered after a content block");
  // Resettable for tests (each suite starts clean).
  resetPromptDegradeForTests();
  check(promptDegradeActive() === false, "test reset clears the gate");

  // The disable switch does NOT clear an active gate; it only stops future
  // fallback attempts in language-model.ts.
  process.env.WORKBUDDY_DISABLE_PROMPT_FALLBACK = "1";
  check(
    promptFallbackDisabled() === true,
    "WORKBUDDY_DISABLE_PROMPT_FALLBACK=1 disables the fallback",
  );
  check(promptDegradeActive() === false, "disable switch alone does not activate the gate");
  delete process.env.WORKBUDDY_DISABLE_PROMPT_FALLBACK;
  check(promptFallbackDisabled() === false, "switch clears");
}

// --- 7. applyNeutralSystem ---------------------------------------------------
{
  resetPromptDegradeForTests();

  const body = {
    messages: [
      { role: "system", content: "You are Claude Code, the CLI harness" },
      { role: "user", content: "hello" },
    ],
  };
  applyNeutralSystem(body);
  check(body.messages.length === 2, "neutral swap keeps message count");
  check(
    body.messages[0].role === "system" && body.messages[0].content === DEGRADED_PROMPT,
    "system slot replaced with the neutral prompt",
  );
  check(body.messages[1].content === "hello", "user message untouched");
  check(
    !DEGRADED_PROMPT.includes("Claude") && !DEGRADED_PROMPT.includes("x-anthropic"),
    "neutral prompt itself carries no fingerprints",
  );
  // applyNeutralSystem only swaps the prompt; arming the gate is the retry
  // path's job (trigger -> swap), so both stay independently testable.
  check(promptDegradeActive() === false, "applyNeutralSystem alone does not arm the gate");

  // No system slot -> one is prepended, user messages keep their indices.
  const body2 = { messages: [{ role: "user", content: "hi" }] };
  applyNeutralSystem(body2);
  check(
    body2.messages.length === 2 &&
      body2.messages[0].role === "system" &&
      body2.messages[0].content === DEGRADED_PROMPT &&
      body2.messages[1].content === "hi",
    "missing system slot is prepended",
  );

  resetPromptDegradeForTests();
}

rmSync(sandbox, { recursive: true, force: true });
console.log(failures === 0 ? "\nPASS" : `\nFAIL (${failures})`);
if (failures > 0) process.exit(1);
