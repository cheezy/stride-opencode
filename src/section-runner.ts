// Runs a section of .stride.md, words its result, and runs ## after_goal when a
// completion or a review finished a goal.
import { getAfterGoalStatus, resolveStrideApiToken, resolveStrideApiUrl } from "./capture";
import type { HookContext } from "./hook-context";
import { executeHookCommands, resolveHookTimeoutMs, type HookResult } from "./hook-exec";
import { startHookOutcome, type HookOutcomeRequest } from "./hook-outcome";
import type { HostResult } from "./host-call";
import { tellAgent } from "./notices";
import { parseStrideMd, type HookName } from "./parser";
import { extractHookEnvFromResponse, replyHasAfterGoal, type EnvCache } from "./stride-reply";

export async function executeCommands(
  ctx: HookContext,
  hookName: HookName,
  commands: string[],
  extraEnv?: EnvCache,
  // (W3285, port of stride W3280) The section reports its outcome when set.
  outcome?: HookOutcomeRequest,
): Promise<HookResult> {
  await ctx.loadEnvCacheIfEmpty();
  // (D95) The env cache rides the child environment, never shell text, so
  // user-controlled values (e.g. task titles) cannot inject shell syntax.
  // process.env is filtered because undefined values are not env data.
  // (W1497) extraEnv is the server-supplied entry for THIS hook — applied
  // last so server values win, ephemeral so it never touches ctx.envCache.
  // (D520) after_doing runs before the call, so no reply names it: HOOK_NAME
  // is set here for every section.
  const childEnv: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (v !== undefined) childEnv[k] = v;
  }
  Object.assign(childEnv, ctx.envCache, { HOOK_NAME: hookName }, extraEnv ?? {});

  // (W3285) started is awaited before the first command, so it spends none of
  // the section's own budget; finished or failed is awaited before the result
  // returns, so it lands before a blocking failure reaches the agent.
  const report = outcome ? await startHookOutcome(ctx.heartbeatDeps(), outcome) : null;

  // (W1495) Execution — sh -c per line, section budget, group-kill on
  // expiry — lives in hook-exec.ts.
  const result = await executeHookCommands(hookName, commands, {
    cwd: ctx.projectDir,
    env: childEnv,
    budgetMs: resolveHookTimeoutMs(hookName, ctx.hookTimeoutsMs),
    killGraceMs: ctx.killGraceMs,
    // (W3253) No tool call happens while a section runs, so heartbeat
    // between its commands (never before the first) when one is due.
    // (W3265) after_review and after_goal name their activity in the signal.
    beforeCommand: () =>
      ctx.fireHeartbeat(
        hookName === "after_review" || hookName === "after_goal" ? hookName : undefined,
      ),
  });
  if (report) await report.end(result);
  return result;
}

// Serialize a HookResult into the JSON shape stride-hook.sh emits on stdout
// (used by after_goal so the agent can forward {exit_code, output, duration}
// via PATCH /api/tasks/:goal_id/after_goal). Success and failure shapes
// mirror the bash version verbatim except for `duration_ms` (vs bash's
// `duration_seconds`) — opencode's HookResult tracks ms throughout.
export function formatHookResultJson(result: HookResult): string {
  if (result.status === "failed") {
    return JSON.stringify({
      hook: result.hook,
      status: "failed",
      failed_command: result.failed_command,
      command_index: result.command_index,
      exit_code: result.exit_code,
      // (W1495) Mirrors the bash hook's timed_out/budget_seconds failure
      // fields, in ms to match duration_ms.
      timed_out: result.timed_out ?? false,
      budget_ms: result.budget_ms,
      stdout: result.stdout,
      stderr: result.stderr,
      commands_completed: result.commands_completed,
      commands_remaining: result.commands_remaining,
      duration_ms: result.duration_ms,
    });
  }
  return JSON.stringify({
    hook: result.hook,
    status: "success",
    commands_completed: result.commands_completed,
    // (D65) Per-command output folded into the success JSON instead of stderr.
    commands_output: result.commands_output ?? [],
    duration_ms: result.duration_ms,
  });
}

/**
 * The text that blocks a call whose section failed. Unlike
 * {@link formatHookResultJson} it carries no `duration_ms`.
 */
export function formatBlockJson(result: HookResult): string {
  return JSON.stringify({
    hook: result.hook,
    status: "failed",
    failed_command: result.failed_command,
    command_index: result.command_index,
    exit_code: result.exit_code,
    timed_out: result.timed_out ?? false,
    budget_ms: result.budget_ms,
    stdout: result.stdout,
    stderr: result.stderr,
    commands_completed: result.commands_completed,
    commands_remaining: result.commands_remaining,
  });
}

// (W793/W1638) Run the local `## after_goal` section with the given hook env
// and emit its structured HookResult to stdout for the agent to forward via
// PATCH /api/tasks/:goal_id/after_goal. An empty or absent section is a
// silent no-op (back-compat — the server's grace-window worker promotes the
// goal). Shared by the fast path (file/output detection) and the W1638
// fresh-GET reliability fallback, so `## after_goal` runs at most once per
// completion regardless of which detector fired.
async function runAfterGoalSection(
  ctx: HookContext,
  strideMd: string,
  extraEnv: EnvCache,
  toolResult: HostResult | null,
): Promise<void> {
  const agCommands = parseStrideMd(strideMd, "after_goal");
  if (agCommands.length === 0) return;
  const agResult = await executeCommands(ctx, "after_goal", agCommands, extraEnv);
  const text = formatHookResultJson(agResult);
  process.stdout.write(text + "\n");
  // (D520) The agent forwards this result, passed or failed.
  tellAgent(toolResult, text);
}

// --- After-goal routing (W793 / mirrors stride v1.17.1 W504) ---
// When /complete or /mark_reviewed finishes a goal's last child, run the
// local `## after_goal` section as a blocking hook and write its
// structured result to stdout for the agent to forward via
// PATCH /api/tasks/:goal_id/after_goal. We do NOT block — the primary curl
// has already returned, so blocking would have no effect. Two independent
// detectors feed one execution (`## after_goal` runs at most once).
export async function routeAfterGoal(
  ctx: HookContext,
  opts: {
    strideMd: string;
    command: string;
    responseText: string;
    /** The claim-cached TASK_ID, read before the after_review cleanup emptied the cache. */
    taskId: string | undefined;
    result: HostResult | null;
  },
): Promise<void> {
  const { strideMd, command, responseText, taskId, result } = opts;

  // Fast path (W793/W1637): the after_goal entry present in the file-first
  // response — zero extra network cost. Detect against `responseText`, not
  // the call's raw result (a truncated one can drop the entry the canonical
  // file still carries). GOAL_* rides the entry env, delivered
  // here and only here — never merged into the env cache.
  if (replyHasAfterGoal(responseText)) {
    const env = extractHookEnvFromResponse(responseText, "after_goal");
    await runAfterGoalSection(ctx, strideMd, env, result);
    return;
  }

  // Reliability fallback (W1638 / mirrors stride D119 commit 9e2ad49): the
  // plugin captures whatever (truncatable) output the host hands it, so both
  // the output and the canonical-file capture are best-effort. A
  // hook-initiated fresh GET /api/tasks/:id/after_goal_status — keyed off the
  // claim-cached TASK_ID, credentials resolved like every other API call —
  // is the real guarantee: it detects an armed after_goal independent of the
  // intercepted output or the file. Runs only when the fast path found
  // nothing (de-duped — never both), and is best-effort: a missing TASK_ID,
  // an unreachable endpoint, or a not-armed result is a silent no-op (the
  // server's grace-window worker still promotes the goal).
  if (!taskId) return;
  const apiBase = await resolveStrideApiUrl(ctx.projectDir, command);
  const token = await resolveStrideApiToken(ctx.projectDir, command);
  const status = await getAfterGoalStatus(apiBase, token, taskId);
  if (!status?.armed) return;
  // GOAL_* rides the fresh result's env. GOAL_ID falls back to the
  // result's goalId when the server omits it from the hook env
  // (mirrors the bash hook's parent_id fallback).
  const agEnv: EnvCache = { ...status.env };
  if (!agEnv.GOAL_ID && status.goalId) agEnv.GOAL_ID = status.goalId;
  await runAfterGoalSection(ctx, strideMd, agEnv, result);
}
