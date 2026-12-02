// Human-readable report formatting shared by the v1 (legacy hooks) and v2
// (opencode 2.4) plugin entry points.
import type { GrowthClosureReport, TasksReport } from "./growth.js";

/** Human lines for a growth closure report: one glyph + action + detail. */
export function formatClosureReport(report: GrowthClosureReport): string {
  if (report.disabled) return `growth[${report.region}]: disabled — ${report.error ?? ""}`;
  if (report.unsupported)
    return `growth[${report.region}]: enterprise account — no personal growth system`;
  const glyph = { ok: "✔", skipped: "→", failed: "✘" } as const;
  const lines = report.steps.map(
    (step) => `  ${glyph[step.status]} ${step.action}: ${step.detail}`,
  );
  const head = `growth[${report.region}]: ${report.ok ? "ok" : "completed with failures"}`;
  const rewards = report.rewards.length > 0 ? `\n  rewards: ${report.rewards.join(", ")}` : "";
  return [head, ...lines].join("\n") + rewards;
}

/** Human table for the task scan. */
export function formatTasksReport(report: TasksReport): string {
  if (report.unsupported)
    return `tasks[${report.region}]: enterprise account — no personal growth system`;
  if (!report.ok)
    return `tasks[${report.region}]: unavailable — ${report.error ?? "unknown error"}`;
  if (report.tasks.length === 0) return `tasks[${report.region}]: no tasks listed`;
  const lines = report.tasks.map((task) => {
    const state = task.claimed
      ? "claimed"
      : task.claimable
        ? "CLAIMABLE"
        : task.locked
          ? "locked"
          : `${task.current}/${task.target}`;
    const reward = [
      task.credit > 0 ? `+${task.credit}c` : "",
      task.energy > 0 ? `+${task.energy}e` : "",
    ]
      .filter(Boolean)
      .join(" ");
    return `  ${task.claimable ? "★" : " "} ${task.code} — ${task.title || "(untitled)"} ${reward} [${state}]`;
  });
  const head = `tasks[${report.region}]: ${report.tasks.length} listed, ${report.claimableCount} claimable`;
  return [head, ...lines].join("\n");
}
