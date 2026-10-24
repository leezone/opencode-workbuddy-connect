// Growth-domain closure: activity report, buddy travel state machine (intl),
// streak tier redeem + lottery (CN), task scan/reward claim, and the official
// compensation query->claim. Everything mirrors the reference gateway's
// scheduled tasks (internal/scheduler/{travel,streak,compensation}.go and
// scripts/probe_active.py), reshaped into non-throwing, report-shaped calls
// fired only from an explicit tool invocation.
//
// Routing note: the workbuddy web domains serve both routing generations of
// the growth family -- the verified live pair uses `/v2/activity/growth/...`
// while the web growth center's task claim is verified WITHOUT the prefix.
// growthCall() probes the primary shape and falls back once on 404, so a path
// that only exists in one generation still works.

import crypto from "node:crypto";
import {
  baseUrlFor,
  chatHeaders,
  resolveWorkBuddyCredentials,
  type WorkBuddyCredentials,
  type WorkBuddyProviderOptions,
} from "./auth.js";
import {
  BUDDY_AGREEMENT_PATH,
  BUDDY_FIRST_PATH,
  BUDDY_TRAVEL_DEPART_PATH,
  BUDDY_TRAVEL_STATUS_PATH,
  CHECKIN_DISABLE_ENV,
  COMPENSATION_CLAIM_PATH,
  COMPENSATION_STATUS_PATH,
  GROWTH_BUDDY_CLAIM_PATH,
  GROWTH_BUDDY_INFO_PATH,
  LOTTERY_DRAW_PATH,
  LOTTERY_SUMMARY_PATH,
  REPORT_PATH,
  STREAK_PATH,
  STREAK_REDEEM_PATH,
  TASK_CLAIM_BASE_PATH,
  TASKS_LIST_PATH,
  type WBRegion,
} from "./constants.js";
import { envBool } from "./env-helpers.js";
import { errorMessage, logPlugin, logWarn } from "./log.js";
import {
  activityHeaders,
  billingHeaders,
  dailyCheckin,
  numberField,
  requestBilling,
} from "./quota.js";

// --- shared shapes -----------------------------------------------------------

export type GrowthStep = {
  action: string;
  status: "ok" | "skipped" | "failed";
  detail: string;
};

export type GrowthClosureReport = {
  region: WBRegion;
  /** false only when every mutation step failed; skips count as success. */
  ok: boolean;
  steps: GrowthStep[];
  /** Compact "+300c +5e" style reward summary across successful steps. */
  rewards: string[];
  /** Kill-switch env stopped the whole closure. */
  disabled?: boolean;
  /** Enterprise credential: the upstream rejects every growth endpoint. */
  unsupported?: boolean;
  error?: string;
};

/** Envelope from requestBilling, narrowed to what the steps read. */
type CallResult = Awaited<ReturnType<typeof requestBilling>>;

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function ok(action: string, detail: string): GrowthStep {
  return { action, status: "ok", detail };
}
function skipped(action: string, detail: string): GrowthStep {
  return { action, status: "skipped", detail };
}
function failed(action: string, detail: string): GrowthStep {
  return { action, status: "failed", detail };
}

function stepMessage(res: CallResult): string {
  return `code=${res.code} ${res.msg || `HTTP ${res.status}`}`.trim();
}

/** The closure is a mutation batch; the check-in kill switch gates all of it. */
function closureDisabledBy(): string | undefined {
  return envBool(CHECKIN_DISABLE_ENV) ? CHECKIN_DISABLE_ENV : undefined;
}

/**
 * One growth-domain call with the 404 fallback: `primary` is probed first and
 * `alternate` (the other routing generation, same path) once on 404. Every
 * growth call carries the desktop-client identity headers -- those endpoints
 * are gated on them (verified live on the international point).
 */
async function growthCall(
  cred: WorkBuddyCredentials,
  options: WorkBuddyProviderOptions,
  method: "GET" | "POST",
  primary: string,
  body?: Record<string, unknown>,
  alternate?: string,
): Promise<CallResult> {
  const headers = activityHeaders(cred, options);
  let res = await requestBilling(cred, method, primary, body, headers);
  if (res.status === 404 && alternate && res.code === -1) {
    res = await requestBilling(cred, method, alternate, body, headers);
  }
  return res;
}

/**
 * Behavior-event report (`POST /v2/report`): one `chat_request_send` event,
 * body is an ARRAY and `userId` is mandatory -- without it the server answers
 * 200 and silently drops the event (probe-verified). Lights the streak and
 * unlocks the `first_buddy` adoption prerequisite. Idempotent per day.
 */
export async function reportActivity(
  region: WBRegion,
  options: WorkBuddyProviderOptions = {},
): Promise<GrowthStep> {
  void region;
  try {
    const cred = await resolveWorkBuddyCredentials(options);
    if (cred.enterpriseId)
      return skipped("activity", "enterprise account: no personal growth system");
    if (!cred.uid)
      return skipped(
        "activity",
        "credential carries no uid -- the event would be silently dropped",
      );
    const now = Date.now();
    const cid = `wb-active-${now}`;
    // The CLI's real event shape (probe_active.py / report.go), verbatim.
    const event = {
      eventCode: "chat_request_send",
      timestamp: now,
      reportDelay: 0,
      mode: "craft",
      conversationId: cid,
      requestId: cid,
      inputLength: 12,
      requestModelId: "deepseek-v4-flash",
      requestModelName: "DeepSeek V4 Flash",
      isPlan: false,
      isAutoExecuteTerminal: false,
      isAutoModify: false,
      codebaseEnable: false,
      maxToken: 0,
      maxSteps: 0,
      temperature: 0,
      maxRetries: 0,
      mentionContexts: [],
      knowledgeId: [],
      knowledgeName: [],
      codebaseId: "",
      mentionContextCount: 0,
      command: "",
      expertId: "",
      recommendId: "",
      skillId: "",
      skillCount: 0,
      totalCount: 0,
      fileUri: "",
      presentAt: now,
      traceId: "",
      rootRequestId: cid,
      parentConversationId: cid,
      agentName: "default",
      agentType: "conversation",
      userId: cred.uid,
    };
    // /v2/report is NOT part of the X-Product-Code-gated family (reference:
    // the product headers scope /billing/meter/* only) -- plain CLI headers.
    const res = await requestBilling(
      cred,
      "POST",
      REPORT_PATH,
      [event],
      billingHeaders(cred, options),
    );
    if (res.code === 0) return ok("activity", "chat_request_send reported (streak lit)");
    return failed("activity", stepMessage(res));
  } catch (error) {
    return failed("activity", errorMessage(error));
  }
}

/** Compact "+300c +5e" fragment from ad-hoc credit/energy numbers. */
function rewardText(credit: number, energy: number): string {
  const parts: string[] = [];
  if (credit > 0) parts.push(`+${credit}c`);
  if (energy > 0) parts.push(`+${energy}e`);
  return parts.join(" ");
}

// --- international: buddy travel state machine -------------------------------

/**
 * One step of the travel state machine, exactly one action per call (the
 * reference scheduler's cadence):
 *   buddy null  -> agree (idempotent) -> adopt (+300c, gated on the activity
 *                  report; a 400 "first_buddy task not completed yet" is the
 *                  expected shape and is skipped, retried next day)
 *   arrived     -> claim with record_id (+reward_credit)
 *   idle        -> depart (locations 1-4 have identical yields)
 *   otherwise   -> skip
 * If the status endpoint itself is unavailable (routing generation mismatch),
 * falls back to the verified live pair: buddy present -> empty-body claim.
 */
async function travelFlow(
  cred: WorkBuddyCredentials,
  options: WorkBuddyProviderOptions,
): Promise<GrowthStep[]> {
  const steps: GrowthStep[] = [];
  const info = await growthCall(
    cred,
    options,
    "GET",
    GROWTH_BUDDY_INFO_PATH,
    undefined,
    "/activity/growth/buddy/info",
  );
  if (info.code !== 0) {
    steps.push(failed("buddy info", stepMessage(info)));
    return steps;
  }
  const buddy = asRecord(info.data.buddy);
  if (!buddy) {
    const agree = await growthCall(cred, options, "POST", withV2(BUDDY_AGREEMENT_PATH), {
      agree: true,
    });
    if (agree.code !== 0) {
      steps.push(failed("buddy agreement", stepMessage(agree)));
      return steps;
    }
    const first = await growthCall(cred, options, "POST", withV2(BUDDY_FIRST_PATH), {});
    if (first.code === 0) {
      const credit = numberField(first.data, "credit");
      const energy = numberField(first.data, "energy");
      steps.push(ok("buddy adopt", `adopted first buddy ${rewardText(credit, energy)}`.trim()));
    } else if (first.status === 400 && /first_buddy task not completed yet/i.test(first.msg)) {
      // Expected until the activity report has lit the task. Never retried
      // within the same day (the upstream hates retry storms).
      steps.push(skipped("buddy adopt", "adoption gate not reached yet (needs chat activity)"));
    } else {
      steps.push(failed("buddy adopt", stepMessage(first)));
    }
    return steps;
  }
  const status = await growthCall(
    cred,
    options,
    "GET",
    withV2(BUDDY_TRAVEL_STATUS_PATH),
    undefined,
    BUDDY_TRAVEL_STATUS_PATH,
  );
  if (status.code !== 0) {
    // Routing generation mismatch or transient: the empty-body claim against
    // the verified live endpoint is still the honest best effort.
    const claim = await growthCall(cred, options, "POST", GROWTH_BUDDY_CLAIM_PATH, {});
    if (claim.code === 0) steps.push(ok("travel claim", claim.msg || "travel reward claimed"));
    else steps.push(failed("travel status", stepMessage(status)));
    return steps;
  }
  const state = typeof status.data.state === "string" ? status.data.state : "";
  if (state === "arrived") {
    const recordId = numberField(status.data, "record_id");
    const claim = await growthCall(cred, options, "POST", GROWTH_BUDDY_CLAIM_PATH, {
      record_id: recordId,
    });
    if (claim.code === 0) {
      const credit = numberField(claim.data, "reward_credit");
      steps.push(ok("travel claim", `travel reward collected ${rewardText(credit, 0)}`.trim()));
    } else {
      steps.push(failed("travel claim", stepMessage(claim)));
    }
    return steps;
  }
  if (state === "idle") {
    if (status.data.daily_limit_reached === true) {
      steps.push(skipped("travel depart", "already dispatched today"));
      return steps;
    }
    // Locations 1-4 share the same yield/duration ranges -- no optimal pick.
    const depart = await growthCall(cred, options, "POST", withV2(BUDDY_TRAVEL_DEPART_PATH), {
      location_id: 4,
    });
    if (depart.code === 0) steps.push(ok("travel depart", "buddy dispatched"));
    else steps.push(failed("travel depart", stepMessage(depart)));
    return steps;
  }
  if (state === "traveling") {
    steps.push(skipped("travel", "buddy is traveling"));
    return steps;
  }
  steps.push(skipped("travel", `unknown travel state ${state || "(none)"}`));
  return steps;
}

/** /v2 prefix of a growth path (the verified live generation). */
function withV2(path: string): string {
  return path.startsWith("/v2/") ? path : `/v2${path}`;
}

// --- CN: streak redeem + lottery ---------------------------------------------

/**
 * Streak tiers (7/14/28 days) mint credits/energy/makeup cards/lottery
 * chances on redemption. Unlocked-but-unclaimed tiers are redeemed; "locked"
 * and "claimed" are skipped; a 403 "insufficient consecutive days" on the
 * redeem call is the expected refusal shape and is skipped (idempotent).
 * Afterwards every available lottery chance is drawn.
 */
async function streakFlow(
  cred: WorkBuddyCredentials,
  options: WorkBuddyProviderOptions,
): Promise<GrowthStep[]> {
  const steps: GrowthStep[] = [];
  const full = await growthCall(cred, options, "GET", withV2(STREAK_PATH), undefined, STREAK_PATH);
  if (full.code !== 0) {
    steps.push(failed("streak status", stepMessage(full)));
    return steps;
  }
  const redemption = asRecord(full.data.redemption_status) ?? {};
  const tierStatuses: Record<string, string> = {
    "7d": String(redemption.tier_7d_status ?? ""),
    "14d": String(redemption.tier_14d_status ?? ""),
    "28d": String(redemption.tier_28d_status ?? ""),
  };
  const tiers = Array.isArray(redemption.tiers) ? redemption.tiers : [];
  for (const entry of tiers) {
    const tier = asRecord(entry);
    if (!tier) continue;
    const id = typeof tier.tier === "string" ? tier.tier : "";
    if (!id) continue;
    const status = tierStatuses[id] ?? "";
    if (status === "locked" || status === "claimed") continue;
    const redeem = await growthCall(cred, options, "POST", withV2(STREAK_REDEEM_PATH), {
      tier: id,
      client_token: crypto.randomUUID(),
    });
    if (redeem.code === 0) {
      const credit = numberField(tier, "credit");
      const energy = numberField(tier, "energy");
      const chances = numberField(tier, "chances");
      steps.push(
        ok(
          `streak redeem ${id}`,
          `redeemed ${id} tier ${rewardText(credit, energy)} +${chances} lottery`.trim(),
        ),
      );
    } else if (redeem.status === 403) {
      // "连续登录天数不足": unlock condition drifted between the status snapshot
      // and the redeem -- expected, skip silently like the reference.
      steps.push(skipped(`streak redeem ${id}`, "tier not unlocked (consecutive days short)"));
    } else {
      steps.push(failed(`streak redeem ${id}`, stepMessage(redeem)));
    }
  }
  const summary = await growthCall(
    cred,
    options,
    "GET",
    withV2(LOTTERY_SUMMARY_PATH),
    undefined,
    LOTTERY_SUMMARY_PATH,
  );
  if (summary.code !== 0) {
    steps.push(failed("lottery summary", stepMessage(summary)));
    return steps;
  }
  const chances = numberField(summary.data, "chances");
  if (chances <= 0) {
    steps.push(skipped("lottery", "no chances available"));
    return steps;
  }
  // Hard cap: a server-side accounting glitch must not loop forever.
  const draws = Math.min(chances, 20);
  let prizes = 0;
  for (let i = 0; i < draws; i += 1) {
    const draw = await growthCall(cred, options, "POST", withV2(LOTTERY_DRAW_PATH), {
      client_token: crypto.randomUUID(),
    });
    if (draw.code !== 0) {
      steps.push(failed(`lottery draw ${i + 1}`, stepMessage(draw)));
      break;
    }
    prizes += 1;
    steps.push(ok(`lottery draw ${i + 1}`, compact(draw.data)));
  }
  if (prizes > 0) steps.push(ok("lottery", `${prizes}/${chances} chances drawn`));
  return steps;
}

function compact(value: unknown): string {
  const text = JSON.stringify(value) ?? "";
  return text.length > 160 ? `${text.slice(0, 160)}…` : text || "(no payload)";
}

// --- closure orchestrator ----------------------------------------------------

/**
 * The full closure in one explicit call, mirroring the reference's scheduled
 * order: activity report first (idempotent per day; also the adoption
 * prerequisite), then the region's mutations. CN: check-in -> streak redeem ->
 * lottery. International: the buddy travel state machine.
 */
export async function growthClosure(
  region: WBRegion,
  options: WorkBuddyProviderOptions = {},
): Promise<GrowthClosureReport> {
  const env = closureDisabledBy();
  if (env) {
    return {
      region,
      ok: true,
      steps: [],
      rewards: [],
      disabled: true,
      error: `Disabled by ${env}=1. Unset that variable to re-enable.`,
    };
  }
  try {
    const cred = await resolveWorkBuddyCredentials(options);
    if (cred.enterpriseId) {
      return {
        region,
        ok: true,
        steps: [skipped("growth", "enterprise account: no personal growth system")],
        rewards: [],
        unsupported: true,
      };
    }
    const steps: GrowthStep[] = [];
    const activity = await reportActivity(region, options);
    steps.push(activity);
    if (region === "intl") {
      steps.push(...(await travelFlow(cred, options)));
    } else {
      const checkin = await dailyCheckin(region, options);
      if (checkin.status === "claimed") steps.push(ok("checkin", checkin.message));
      else if (checkin.status === "already") steps.push(ok("checkin", checkin.message));
      else if (checkin.status === "none") steps.push(skipped("checkin", checkin.message));
      else steps.push(failed("checkin", checkin.message));
      steps.push(...(await streakFlow(cred, options)));
    }
    const rewards = steps
      .filter((s) => s.status === "ok")
      .map((s) => s.detail)
      .filter((d) => /\+\d|^adopted/.test(d));
    const okSteps = steps.filter((s) => s.status === "ok").length;
    const failedSteps = steps.filter((s) => s.status === "failed").length;
    logPlugin(
      `growth[${region}]: closure done ok=${okSteps} skipped=${steps.length - okSteps - failedSteps} failed=${failedSteps}`,
    );
    return { region, ok: failedSteps === 0, steps, rewards };
  } catch (error) {
    const message = errorMessage(error);
    logWarn(`growth[${region}]: closure failed (${message})`);
    return { region, ok: false, steps: [], rewards: [], error: message };
  }
}

// --- task scan + reward claim -------------------------------------------------

export type TaskView = {
  code: string;
  title: string;
  description: string;
  credit: number;
  energy: number;
  locked: boolean;
  claimed: boolean;
  current: number;
  target: number;
  /** Progress met and reward not yet collected (local derivation). */
  claimable: boolean;
  acceptStatus: string;
  status: string;
};

export type TasksReport = {
  ok: boolean;
  region: WBRegion;
  tasks: TaskView[];
  claimableCount: number;
  unsupported?: boolean;
  error?: string;
};

/**
 * Read-only scan of the growth task list (`GET /v2/activity/growth/tasks`).
 * Progress arrives as either a flat current/target pair or a
 * `progress: {current, target}` object depending on task type -- both parsed.
 */
export async function listGrowthTasks(
  region: WBRegion,
  options: WorkBuddyProviderOptions = {},
): Promise<TasksReport> {
  try {
    const cred = await resolveWorkBuddyCredentials(options);
    if (cred.enterpriseId) {
      return { ok: true, region, tasks: [], claimableCount: 0, unsupported: true };
    }
    const res = await growthCall(
      cred,
      options,
      "GET",
      withV2(TASKS_LIST_PATH),
      undefined,
      TASKS_LIST_PATH,
    );
    if (res.code !== 0) {
      return { ok: false, region, tasks: [], claimableCount: 0, error: stepMessage(res) };
    }
    const rows = Array.isArray(res.data.tasks) ? res.data.tasks : [];
    const tasks: TaskView[] = [];
    for (const row of rows) {
      const record = asRecord(row);
      if (!record) continue;
      const code = typeof record.task_code === "string" ? record.task_code : "";
      if (!code) continue;
      let current = numberField(record, "current");
      let target = numberField(record, "target");
      const progress = asRecord(record.progress);
      if (
        progress &&
        (numberField(progress, "target") > 0 || numberField(progress, "current") > 0)
      ) {
        current = numberField(progress, "current");
        target = numberField(progress, "target");
      }
      const acceptStatus = typeof record.accept_status === "string" ? record.accept_status : "";
      const status = typeof record.status === "string" ? record.status : "";
      const claimed = acceptStatus === "claimed";
      tasks.push({
        code,
        title: typeof record.title === "string" ? record.title : "",
        description: typeof record.description === "string" ? record.description : "",
        credit: numberField(record, "reward_credit"),
        energy: numberField(record, "reward_energy"),
        locked: record.locked === true,
        claimed,
        current,
        target,
        claimable: !claimed && !record.locked && target > 0 && current >= target,
        acceptStatus,
        status,
      });
    }
    return {
      ok: true,
      region,
      tasks,
      claimableCount: tasks.filter((t) => t.claimable).length,
    };
  } catch (error) {
    return {
      ok: false,
      region,
      tasks: [],
      claimableCount: 0,
      error: errorMessage(error),
    };
  }
}

export type TaskClaimResult = {
  code: string;
  ok: boolean;
  /** 0 when already claimed (idempotent, not a fault). */
  credit: number;
  energy: number;
  already: boolean;
  error?: string;
};

/**
 * Claims one completed task's reward. The web growth-center shape is
 * authoritative: the code rides in the PATH with no body and an
 * `x-client-platform: web` header (the CLI-domain body-shaped variant the
 * reference first tried answers 400 "task not completed" -- wrong generation).
 * Duplicate claims answer `already_claimed: true`, which is a result, not an
 * error.
 */
export async function claimTaskReward(
  region: WBRegion,
  taskCode: string,
  options: WorkBuddyProviderOptions = {},
): Promise<TaskClaimResult> {
  const miss = (error: string): TaskClaimResult => ({
    code: taskCode,
    ok: false,
    credit: 0,
    energy: 0,
    already: false,
    error,
  });
  try {
    const cred = await resolveWorkBuddyCredentials(options);
    if (cred.enterpriseId) return miss("enterprise account: no personal growth system");
    const base = baseUrlFor(cred, options);
    // Web growth-center header shape (browser parity): web platform marker,
    // Referer pinned to the growth center, standard credential auth.
    const headers = {
      ...chatHeaders(cred, options),
      "Content-Type": "application/json",
      "x-client-platform": "web",
      Referer: `${base}/profile/growth-center`,
    };
    const claimPath = `${TASK_CLAIM_BASE_PATH}/${encodeURIComponent(taskCode)}/claim`;
    const res = await requestBilling(cred, "POST", claimPath, undefined, headers);
    if (res.code !== 0) return miss(stepMessage(res));
    const already = res.data.already_claimed === true;
    const credit = numberField(res.data, "credit");
    const energy = numberField(res.data, "energy");
    logPlugin(
      `tasks[${region}]: claim ${taskCode} -> ${already ? "already claimed" : rewardText(credit, energy) || "ok"}`,
    );
    return { code: taskCode, ok: true, credit, energy, already };
  } catch (error) {
    return miss(errorMessage(error));
  }
}

// --- official compensation ----------------------------------------------------

export type CompensationReport = {
  ok: boolean;
  region: WBRegion;
  /** A compensation campaign is in effect right now. */
  active: boolean;
  /** This campaign was already claimed. */
  claimed: boolean;
  creditNum: number;
  endTime: string;
  /** active && !claimed && creditNum > 0 -- the claim precondition. */
  pending: boolean;
  unsupported?: boolean;
  error?: string;
};

/**
 * Compensation status (`/billing/meter/compensation-status`). active=false is
 * a NORMAL 200 ("no campaign"), not a fault -- the three states "no campaign",
 * "already claimed" and "query failed" must never collapse into one shape
 * (reference issue #189: a deadline-bound compensation expired silently
 * because failures looked like "nothing to claim").
 */
export async function compensationStatus(
  region: WBRegion,
  options: WorkBuddyProviderOptions = {},
): Promise<CompensationReport> {
  const base: CompensationReport = {
    ok: false,
    region,
    active: false,
    claimed: false,
    creditNum: 0,
    endTime: "",
    pending: false,
  };
  try {
    const cred = await resolveWorkBuddyCredentials(options);
    if (cred.enterpriseId) return { ...base, ok: true, unsupported: true };
    // Meter family: the /v2 generation is what the plugin verified for CN.
    const res = await growthCall(
      cred,
      options,
      "POST",
      withV2(COMPENSATION_STATUS_PATH),
      {},
      COMPENSATION_STATUS_PATH,
    );
    if (res.code !== 0) return { ...base, error: stepMessage(res) };
    const active = res.data.active === true;
    const claimed = res.data.claimed === true;
    const creditNum = numberField(res.data, "credit_num");
    const endTime = typeof res.data.end_time === "string" ? res.data.end_time : "";
    return {
      ok: true,
      region,
      active,
      claimed,
      creditNum,
      endTime,
      pending: active && !claimed && creditNum > 0,
    };
  } catch (error) {
    return { ...base, error: errorMessage(error) };
  }
}

export type CompensationClaimResult = {
  ok: boolean;
  region: WBRegion;
  /** "claimed" minted, "none" nothing pending, "already" claimed before. */
  status: "claimed" | "none" | "already" | "failed";
  credit: number;
  message: string;
};

/**
 * Query-then-claim. The status query runs first and gates the mutation; a
 * query failure aborts the claim (never blind-fire against a dead read).
 */
export async function claimCompensation(
  region: WBRegion,
  options: WorkBuddyProviderOptions = {},
): Promise<CompensationClaimResult> {
  const status = await compensationStatus(region, options);
  if (status.error) {
    return {
      ok: false,
      region,
      status: "failed",
      credit: 0,
      message: `status query failed: ${status.error}`,
    };
  }
  if (status.unsupported) {
    return {
      ok: false,
      region,
      status: "none",
      credit: 0,
      message: "enterprise accounts have no compensation system",
    };
  }
  if (!status.active) {
    return {
      ok: true,
      region,
      status: "none",
      credit: 0,
      message: "no compensation campaign active",
    };
  }
  if (status.claimed) {
    return {
      ok: true,
      region,
      status: "already",
      credit: 0,
      message: "compensation already claimed",
    };
  }
  if (status.creditNum <= 0) {
    return {
      ok: true,
      region,
      status: "none",
      credit: 0,
      message: "campaign active but no credit pending",
    };
  }
  try {
    const cred = await resolveWorkBuddyCredentials(options);
    const res = await growthCall(
      cred,
      options,
      "POST",
      withV2(COMPENSATION_CLAIM_PATH),
      {},
      COMPENSATION_CLAIM_PATH,
    );
    if (res.code === 0) {
      const credit = numberField(res.data, "credit") || status.creditNum;
      logPlugin(`compensation[${region}]: claimed +${credit}c (ends ${status.endTime})`);
      return {
        ok: true,
        region,
        status: "claimed",
        credit,
        message: `claimed +${credit}c (deadline ${status.endTime || "unknown"})`,
      };
    }
    return {
      ok: false,
      region,
      status: "failed",
      credit: 0,
      message: `pending ${status.creditNum}c but claim refused: ${stepMessage(res)}`,
    };
  } catch (error) {
    return {
      ok: false,
      region,
      status: "failed",
      credit: 0,
      message: `claim failed: ${errorMessage(error)}`,
    };
  }
}
