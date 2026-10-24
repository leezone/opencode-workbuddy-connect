// MarkupRepair contract (dsml.ts): the upstream sometimes emits native tool
// calls as DSML text markup (｜｜DSML｜｜ calls>… </｜｜DSML｜｜ invoke>) instead of
// structured tool_calls. The state machine must restore those calls losslessly
// -- the concatenation invariant holds: every fed byte comes back as text or
// inside a converted call, nothing silently vanishes.
//
// Pure class tests: no network, no env, no sandbox needed.

const { MarkupRepair, collectToolNames } = await import("../dist/dsml.js");

let failures = 0;
const check = (ok, what) => {
  if (!ok) {
    failures += 1;
    console.log(`  FAIL  ${what}`);
  } else {
    console.log(`  ok    ${what}`);
  }
};

const OPEN = "<｜｜DSML｜｜ calls>";
const CLOSE = "</｜｜DSML｜｜ calls>";

function block(name, params, marks = {}) {
  const inner = Object.entries(params)
    .map(
      ([key, value]) =>
        `<｜｜DSML｜｜ parameter name="${key}"${marks[key] ? ' string="true"' : ""}>${value}</｜｜DSML｜｜ parameter>`,
    )
    .join("");
  return `${OPEN}<｜｜DSML｜｜ invoke name="${name}">${inner}</｜｜DSML｜｜ invoke>${CLOSE}`;
}

/** Feeds text in `chunkSizes`-sized deltas and concatenates the results. */
function runSplit(repair, text, chunkSizes) {
  let out = "";
  const calls = [];
  let i = 0;
  let k = 0;
  while (i < text.length) {
    const size = chunkSizes[k % chunkSizes.length];
    const delta = text.slice(i, i + size);
    i += size;
    k += 1;
    const fed = repair.feed(delta);
    out += fed.text;
    calls.push(...fed.calls);
  }
  out += repair.flush();
  return { out, calls };
}

// --- 1. clean text passes through untouched ---------------------------------
{
  const r = new MarkupRepair(new Set(["read_file"]), false);
  const { out, calls } = runSplit(r, "just answer text, no markup at all", [7]);
  check(out === "just answer text, no markup at all", "plain text verbatim");
  check(calls.length === 0, "no phantom calls from clean text");
  check(r.seen === 0 && r.converted === 0 && r.rejected === 0, "counters untouched");
}

// --- 2. a complete block converts losslessly --------------------------------
{
  const r = new MarkupRepair(new Set(["read_file"]), false);
  const { out, calls } = runSplit(
    r,
    `before ${block("read_file", { path: "src/main.ts", line: 42 })} after`,
    [5],
  );
  check(calls.length === 1, "one block -> one call");
  check(calls[0]?.name === "read_file", "call name restored");
  const parsed = calls[0] !== undefined ? JSON.parse(calls[0].arguments) : undefined;
  check(
    parsed?.path === "src/main.ts" && parsed?.line === 42,
    "parameters become the JSON arguments (non-JSON values stay strings, numbers coerce)",
  );
  check(out === "before  after", "markup consumed, surrounding text kept");
  check(r.converted === 1 && r.rejected === 0, "conversion counted");
}

// --- 3. split-boundary invariance (the opener straddles deltas) -------------
{
  const text = `a ${block("bash", { cmd: "ls -la" })} b`;
  const results = [];
  for (const sizes of [[1], [2], [3], [1, 7, 2], [13]]) {
    const r = new MarkupRepair(new Set(["bash"]), false);
    results.push(runSplit(r, text, sizes));
  }
  check(
    results.every((res) => res.calls.length === 1 && res.calls[0]?.name === "bash"),
    "one call at every chunking (1,2,3,mixed,13)",
  );
  check(
    results.every((res) => res.out === "a  b"),
    "text identical at every chunking",
  );
  check(
    results.every((res) => {
      const parsed = JSON.parse(res.calls[0]?.arguments ?? "null");
      return parsed?.cmd === "ls -la";
    }),
    "arguments JSON identical at every chunking",
  );
}

// --- 4. multiple calls in one stream ----------------------------------------
{
  const r = new MarkupRepair(new Set(["bash", "read_file"]), false);
  const text = `${block("bash", { cmd: "pwd" })} mid ${block("read_file", { path: "a" })}`;
  const { out, calls } = runSplit(r, text, [4]);
  check(
    calls.length === 2 && calls[0]?.name === "bash" && calls[1]?.name === "read_file",
    "two blocks -> two calls in order",
  );
  check(out === " mid ", "prose between blocks preserved");
}

// --- 5. prose that merely contains the opener stays prose -------------------
// An unterminated block past the size cap is prose, not markup: every fed byte
// must come back (round-trip identity), the opener included.
{
  const r = new MarkupRepair(new Set(["bash"]), false);
  const runaway =
    `${OPEN}<｜｜DSML｜｜ invoke name="bash"><｜｜DSML｜｜ parameter name="args">` +
    "x".repeat(300 * 1024);
  const { out, calls } = runSplit(r, runaway, [4096]);
  check(calls.length === 0, "unterminated oversized block converts nothing");
  check(out === runaway, "held bytes handed back verbatim on the size-cap trip");
}

// --- 6. flush returns the undecided tail ------------------------------------
{
  const r = new MarkupRepair(new Set(["bash"]), false);
  const fed = r.feed(`answer ${OPEN.slice(0, 6)}`);
  check(fed.text === "answer ", "decided prefix emitted");
  const tail = r.flush();
  check(
    fed.text + tail === `answer ${OPEN.slice(0, 6)}`,
    "held tail returned by flush, nothing dropped",
  );
}

// --- 7. retire: structured tool_calls win, held bytes return verbatim -------
{
  const r = new MarkupRepair(new Set(["bash"]), false);
  r.feed(`text ${OPEN.slice(0, 8)}`);
  const tail = r.retire();
  check(tail === OPEN.slice(0, 8), "retire hands back held bytes");
  const fed = r.feed(`${OPEN}${block("bash", "{}")}`);
  check(
    fed.text.includes(OPEN) && fed.calls.length === 0,
    "after retire the machine is inert: markup stays text",
  );
  check(!r.enabled, "retired machine reports disabled");
}

// --- 8. allowUnknown=false rejects foreign tool names ------------------------
{
  const r = new MarkupRepair(new Set(["read_file"]), false);
  const foreign = block("bash", { cmd: "x" });
  const { out, calls } = runSplit(r, foreign, [6]);
  check(calls.length === 0, "unknown tool name not converted when allowUnknown=false");
  check(out === foreign, "rejected block handed back byte-exact");
  check(r.rejected === 1, "rejection counted");
}

// --- 9. allowUnknown=true accepts names not in the request -------------------
{
  const r = new MarkupRepair(new Set([]), true);
  const { calls } = runSplit(r, block("mystery_tool", '{"a":1}'), [3]);
  check(
    calls.length === 1 && calls[0]?.name === "mystery_tool",
    "unknown name converted when allowUnknown=true",
  );
}

// --- 10. disabled machine is a no-op passthrough -----------------------------
{
  const r = new MarkupRepair(new Set([]), false);
  check(!r.enabled, "no names + no unknown -> disabled");
  const foreign = block("bash", { cmd: "y" });
  const { out, calls } = runSplit(r, foreign, [5]);
  check(out === foreign && calls.length === 0, "disabled machine passes bytes untouched");
}

// --- 11. collectToolNames ----------------------------------------------------
{
  const body = {
    tools: [{ function: { name: "alpha" } }, { name: "beta" }, { function: {} }, null, "junk"],
    messages: [
      { role: "assistant", tool_calls: [{ function: { name: "gamma" } }, null] },
      { role: "user", content: "hi" },
      null,
    ],
  };
  const names = collectToolNames(body);
  check(
    names.size === 3 && names.has("alpha") && names.has("beta") && names.has("gamma"),
    "collects from tools[] (both shapes) and history tool_calls; junk ignored",
  );
  check(collectToolNames({}).size === 0, "empty body -> empty set");
  check(
    collectToolNames({ tools: "junk", messages: 5 }).size === 0,
    "non-arrays -> empty set, no throw",
  );
}

// --- 12. string parameter marker ---------------------------------------------
// The web client marks string-valued parameters with string="true" so a JSON
// body is not double-decoded ("123" must stay a string, not become a number).
{
  const text = `${OPEN}<｜｜DSML｜｜ invoke name="write"><｜｜DSML｜｜ parameter name="content" string="true">123</｜｜DSML｜｜ parameter></｜｜DSML｜｜ invoke>${CLOSE}`;
  const r = new MarkupRepair(new Set(["write"]), false);
  const { calls } = runSplit(r, text, [9]);
  const args = calls[0] !== undefined ? JSON.parse(calls[0].arguments) : undefined;
  check(
    args?.content === "123",
    `string-marked parameter survives as a string (got ${JSON.stringify(args?.content)})`,
  );
}

console.log(failures === 0 ? "\nPASS" : `\nFAIL (${failures})`);
if (failures > 0) process.exit(1);
