// What Stride does around a tool call, whichever host makes the call (W3381).
//
// An adapter turns a host's payloads into the shapes of ./host-call, calls
// before(), after() and event(), and refuses the call when before() returns a
// text. Nothing here, nor in the modules it calls, imports a host's package or
// reads a host's payload, and an adapter holds no Stride rule. ./v1 is OpenCode
// V1's and ./v2 is V2's.
import {
  ENV_CACHE_FILE,
  clearEnvCache,
  clearLoopState,
  readCanonicalResponse,
  writeCanonicalResponse,
} from "./capture";
import { readClaimOutput } from "./claim-reply";
import {
  clearDiffUploadState,
  clearStaleSnapshot,
  finalizeAfterDoing,
  selfHealChangedFilesUpload,
} from "./diff-upload";
import { readCacheIds } from "./heartbeat";
import { createContext, inBackground, type HookContext } from "./hook-context";
import type { HookResult } from "./hook-exec";
import type { FinishedHostCall, HostCall, HostEvent, HostOptions } from "./host-call";
import { deliverStopNotice, startVersionNotice, tellAgent } from "./notices";
import { parseStrideMd, type HookName } from "./parser";
import { readText } from "./runtime";
import { executeCommands, formatBlockJson, formatHookResultJson, routeAfterGoal } from "./section-runner";
import { createSessionWatch } from "./session-watch";
import { gateToolCall } from "./skill-gate";
import {
  agentStepPost,
  agentStepPre,
  completeTarget,
  newStepBudget,
  postStepComplete,
  type StepBudget,
} from "./step-events";
import { clearStateLinks, strideDirIsLink } from "./state-file";
import { detectHook } from "./stride-command";
import { extractHookEnvFromResponse, type EnvCache } from "./stride-reply";
import { createSubagentSteps } from "./subagent-steps";
import {
  downloadClaimedAttachments,
  finalizeBeforeDoing,
  recordClaim,
  recordCompletion,
} from "./task-record";
import { createWaiting, type Waiting } from "./waiting";

export interface Core {
  /** Before a tool call. The returned text refuses the call; null lets it run. */
  before(call: HostCall): Promise<string | null>;
  /** After a tool call. Notices go to the call's own result. */
  after(call: FinishedHostCall): Promise<void>;
  /** A session event, or a dispatch that failed. */
  event(event: HostEvent): Promise<void>;
}

const readStrideMd = (ctx: HookContext) => readText(`${ctx.projectDir}/.stride.md`);

// (W3334, port of stride W3274) The explorer, planner and reviewer step events
// around a subagent dispatch that OpenCode V1 makes through its `task` tool,
// which returns when the subagent is done. A call that returns before that has
// a `dispatch` and goes to ./subagent-steps. Only the subagent's type and the
// call's id are read; never the prompt or description. Fire-and-forget and
// never throws.
function fireAgentStep(ctx: HookContext, send: typeof agentStepPre, call: HostCall): void {
  if (call.toolName !== "task") return;
  inBackground(() => send(ctx.heartbeatDeps(), call.toolArgs, call.callId));
}

// (W3334, port of stride W3273) Complete started and the skipped steps,
// once ## after_doing has passed, awaited (bounded) so the post lands while
// the claim is still held. Never throws.
async function sendCompleteStarted(ctx: HookContext, command: string, budget: StepBudget): Promise<void> {
  try {
    await postStepComplete(ctx.heartbeatDeps(), command, budget);
  } catch {
    // never fatal
  }
}

/**
 * The after_doing run around a completion that is about to go out: the diff,
 * the section, and the complete-started event. Returns the failed section's
 * JSON, which refuses the completion, or null.
 */
async function runAfterDoing(ctx: HookContext, command: string): Promise<string | null> {
  const strideMd = await readStrideMd(ctx);
  if (!strideMd) return null;

  const commands = parseStrideMd(strideMd, "after_doing");
  // (W3285) after_doing's outcome posts and complete started share one
  // 2-second budget for this run.
  const stepBudget = newStepBudget();

  // (W1093) Early per-file diff snapshot — capture and upload BEFORE the
  // gate commands run, so a slow or timed-out after_doing gate can't kill
  // the process before the diff upload completes. It runs even when the
  // user's .stride.md has no after_doing commands.
  await finalizeAfterDoing(ctx, command);

  if (commands.length > 0) {
    // Only a completion naming the cached task reports after_doing.
    const target = completeTarget(command);
    const result = await executeCommands(
      ctx,
      "after_doing",
      commands,
      undefined,
      target === null ? undefined : { hook: "after_doing", want: target, budget: stepBudget },
    );
    // Block the tool call (like exit 2 in bash hooks)
    if (result.status === "failed") return formatBlockJson(result);

    // (W1093) Refresh the per-file diff snapshot after after_doing succeeds —
    // the gate commands may have changed files since the early capture above.
    // PUT to the Stride server (G162 + G174).
    await finalizeAfterDoing(ctx, command);
  }

  // (W3334) after_doing passed: complete started goes out now, before
  // the completion request, never after it.
  await sendCompleteStarted(ctx, command, stepBudget);
  return null;
}

/**
 * (W1637) The single JSON-text view of the response. A complete reply is
 * `ownText` itself, and is also saved to the canonical file
 * (`.stride/.last-api-response.json`) over a stale one, the bash hook's
 * `capture_canonical_response`. A cut-off or empty one leaves that file alone
 * and is replaced by it: the agent's API curl tees the full response there, so
 * it still carries the whole payload when the host truncates what the plugin
 * gets. The file is never read back for a complete reply, because another call
 * finishing at the same time may have replaced it. Never throws.
 */
async function responseView(projectDir: string, ownText: string): Promise<string> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(ownText);
  } catch {
    const fromFile = await readCanonicalResponse(projectDir);
    return fromFile == null ? ownText : JSON.stringify(fromFile);
  }
  await writeCanonicalResponse(projectDir, parsed);
  return ownText;
}

/** The result as text, or "" when there is none or the host's cannot be turned into text. */
function readResult(call: FinishedHostCall): string {
  try {
    return call.result?.readText() ?? "";
  } catch {
    return "";
  }
}

/** Says on stderr, and in the call's own result, that its section failed. */
function reportFailedSection(call: FinishedHostCall, total: number, result: HookResult): void {
  // (W1495) Distinguish a timeout from an ordinary failure, mirroring
  // the bash hook's dual stderr phrasing.
  if (result.timed_out) {
    process.stderr.write(
      `Stride ${result.hook} hook command ${(result.command_index ?? 0) + 1}/${total} timed out after ${Math.ceil((result.budget_ms ?? 0) / 1000)}s budget: ${result.failed_command}\n`,
    );
  } else {
    process.stderr.write(`Stride ${result.hook} hook failed: ${result.failed_command}\n`);
  }
  if (result.stderr) {
    process.stderr.write(result.stderr + "\n");
  }
  // (D520) The section ran after the call, so it cannot be stopped; the
  // agent gets the same JSON a failing after_doing blocks with, and its
  // duration.
  tellAgent(call.result, formatHookResultJson(result));
}

/** What the call's own reply leaves for the section that runs after it. */
interface ReplyRecord {
  /** One JSON-text view of the response: see {@link responseView}. */
  responseText: string;
  /** The server's env for this hook. */
  hookEnv: EnvCache;
  /** (W2530) The claimed task whose attachments this call downloads. */
  claimed: Record<string, unknown> | null;
  /** The server refused the claim, so the task in hand stays the current one. */
  claimRefused: boolean;
  /** The task a completion left held for review, or "". */
  reviewHeldTid: string;
}

/** Reads a finished Stride call's reply and writes down what it says. */
async function recordReply(
  ctx: HookContext,
  call: FinishedHostCall,
  hookName: HookName,
  resetAdvisory: () => void,
  waiting: Waiting,
): Promise<ReplyRecord> {
  // (D517) A claim command can print other text around the reply. The
  // claim id, the hook env and the task file come only from the one reply
  // found in THIS call's own output. With no reply there, the TASK_*
  // identity still falls back to the saved response through responseText.
  // Every other command's output is read as before.
  const resultText = readResult(call);
  const claim =
    hookName === "before_doing"
      ? readClaimOutput(resultText, readCacheIds(ctx.projectDir)?.cid ?? "")
      : null;
  const ownText = claim ? claim.text : resultText;

  // (W1497/W1637) One JSON-text view of the response for every consumer
  // below — the claim-time derivation, the per-hook server env extraction,
  // and the after_goal detection + env.
  const responseText = await responseView(ctx.projectDir, ownText);

  if (claim) {
    // (W2150) A claim opens a new task window, so the previous completion's
    // loop-state record is stale. Cleared unconditionally on ANY command
    // matching the claim URL — success or failure — mirroring stride-hook.sh.
    // Deliberately BEFORE the look at `call.result`: a claim whose output
    // the harness dropped must still invalidate the record, or a stale
    // completion survives into the next task window.
    await clearLoopState(ctx.projectDir);
    resetAdvisory();
    if (strideDirIsLink(ctx.projectDir)) {
      process.stderr.write(
        "stride: .stride is a link, so it is not used: no heartbeat, step report or task file. Make it a real folder.\n",
      );
    }
    // A refused claim gave no task, so the one in hand keeps its id and its base.
    if (claim.kind === "refused") {
      return { responseText, hookEnv: {}, claimed: null, claimRefused: true, reviewHeldTid: "" };
    }
    const { env, claimed } = call.result
      ? await recordClaim(ctx, claim, responseText, call.result)
      : { env: {}, claimed: null };
    // (W3388) From here on a prompt of this session, or of a subagent of it, is a wait.
    if (call.result) waiting.claimed(call.sessionId);
    return { responseText, hookEnv: env, claimed, claimRefused: false, reviewHeldTid: "" };
  }

  const hookEnv = extractHookEnvFromResponse(responseText, hookName);
  let reviewHeldTid = "";
  if (hookName === "before_review") {
    // (W1094) Changed-files upload self-heal — runs on the FRESH before_review
    // budget and re-uploads the snapshot when no healthy 2xx is on record for
    // the current task. Placed before the look at .stride.md so it runs
    // even when there is no before_review section to execute.
    await selfHealChangedFilesUpload(ctx, call.command, hookEnv);
    reviewHeldTid = await recordCompletion(ctx, call, ownText, responseText);
  }
  return { responseText, hookEnv, claimed: null, claimRefused: false, reviewHeldTid };
}

/** The hook after a claim, a completion or a review. */
async function runAfterCall(
  ctx: HookContext,
  call: FinishedHostCall,
  hookName: HookName,
  resetAdvisory: () => void,
  waiting: Waiting,
): Promise<void> {
  const reply = await recordReply(ctx, call, hookName, resetAdvisory, waiting);

  const strideMd = await readStrideMd(ctx);
  const commands = strideMd ? parseStrideMd(strideMd, hookName) : [];
  // An empty or absent section counts as passed.
  let primarySucceeded = true;

  if (commands.length > 0) {
    // (W1497) Deliver the server-supplied entry for THIS hook ephemerally.
    // hookName here is only before_doing/before_review/after_review, so
    // the after_goal entry can never reach primary commands.
    const result = await executeCommands(
      ctx,
      hookName,
      commands,
      reply.hookEnv,
      /^[0-9]{1,18}$/.test(reply.reviewHeldTid)
        ? { hook: "before_review", want: reply.reviewHeldTid, review: true, budget: newStepBudget() }
        : undefined,
    );
    if (result.status === "failed") {
      primarySucceeded = false;
      reportFailedSection(call, commands.length, result);
    }
  }

  if (hookName === "before_doing") {
    // (D142) Capture TASK_BASE_REF only now — AFTER the ## before_doing
    // section ran its `git pull` — so the base is the post-pull branch point.
    // Runs even when the section failed (the claim already succeeded and a
    // partially-run section still leaves HEAD more accurate than the pre-pull
    // value), and when there is no .stride.md at all. Not after a refused
    // claim: a new base would leave the work that the task in hand has
    // already committed out of its diff.
    if (!reply.claimRefused) await finalizeBeforeDoing(ctx);
    await downloadClaimedAttachments(ctx, reply.claimed);
    return;
  }
  if (!strideMd) return;

  // (W1638) The after_goal reliability fallback is keyed off the
  // claim-cached TASK_ID. Resolve it HERE, before the after_review cleanup
  // wipes the env cache (memory + disk) — otherwise a truncated last-child
  // /mark_reviewed would clear TASK_ID out from under the fallback and the
  // guarantee could never fire on the after_review path.
  let taskId: string | undefined;
  if (primarySucceeded) {
    await ctx.loadEnvCacheIfEmpty();
    taskId = ctx.envCache.TASK_ID;
  }

  // Clean up env cache and snapshot after the final hook in the lifecycle.
  // Runs regardless of primary success/failure.
  if (hookName === "after_review") {
    ctx.envCache = {};
    await clearStaleSnapshot(ctx);
    await clearDiffUploadState(ctx);
    // (W1496) Remove the persisted cache too, so the cleared in-memory
    // state can't be rehydrated from disk. (The bash hook's after_goal
    // carve-out — keeping the cache when after_goal was just routed — is
    // out of scope here; opencode has always cleared unconditionally.)
    await clearEnvCache(ctx.projectDir);
  }

  if (primarySucceeded) {
    await routeAfterGoal(ctx, {
      strideMd,
      responseText: reply.responseText,
      taskId,
      result: call.result,
    });
  }
}

export function createCore(options: HostOptions): Core {
  const ctx = createContext(options);
  const sessions = createSessionWatch(ctx.projectDir);
  const subagents = createSubagentSteps();
  const waiting = createWaiting(ctx.heartbeatDeps, options.heartbeat?.waitDelayMs, options.heartbeat?.turnDelayMs);
  const deliverVersionNotice = startVersionNotice(options.versionCheck);

  return {
    async before(call) {
      // (D604) The skills' own commands write in .stride/ with > and tee, which
      // follow a link, so the links there go before a command runs.
      if (call.command) clearStateLinks(ctx.projectDir, ENV_CACHE_FILE);
      // (W3253) The heartbeat goes first, before any early return, and reads
      // nothing of the call. Fire-and-forget. (W3265) Only the call's own
      // session id is read, for the session signal's key.
      sessions.noteSessionKey(call.sessionId);
      ctx.fireHeartbeat();
      // (W3406) A session that calls a tool is at work, whatever its events said.
      waiting.handle({ kind: "session-busy", sessionId: call.sessionId });

      // --- Skill-activation gate ---
      // Block direct activation of internal Stride sub-skills unless the
      // stride-workflow orchestrator wrote the activation marker. Non-skill
      // tool calls and non-Stride skills fall through to the hook below.
      const gateResult = gateToolCall(call.toolName, call.toolArgs, ctx.projectDir);
      if (gateResult !== "allow") return JSON.stringify(gateResult);

      // (W3334) A subagent dispatch's started event, once the gate let it run.
      const { dispatch } = call;
      if (dispatch) inBackground(() => subagents.started(ctx.heartbeatDeps(), call.sessionId, dispatch));
      else fireAgentStep(ctx, agentStepPre, call);

      return detectHook("before", call.command) ? runAfterDoing(ctx, call.command) : null;
    },

    async after(call) {
      deliverVersionNotice(call);
      // (W3253) Deliver a stop notice from an earlier 409, then heartbeat.
      deliverStopNotice(ctx, call);
      sessions.noteSessionKey(call.sessionId);
      ctx.fireHeartbeat();
      // (W3334) A subagent dispatch's finished event. Never reads the result.
      const { dispatch } = call;
      if (dispatch) {
        // The host names the child here too, in case its creation event was missed.
        const sessionId = dispatch.childSessionId;
        if (sessionId) {
          const child = { kind: "child-session", sessionId, parentId: call.sessionId } as const;
          waiting.handle(child);
          await sessions.handle(child);
        }
        inBackground(() => subagents.returned(ctx.heartbeatDeps(), dispatch));
      } else fireAgentStep(ctx, agentStepPost, call);

      const hookName = detectHook("after", call.command);
      if (hookName) await runAfterCall(ctx, call, hookName, sessions.resetAdvisory, waiting);
    },

    async event(event) {
      if (event.kind === "failed-dispatch") return subagents.failed(event.key);
      waiting.handle(event);
      if (event.kind === "session-idle") {
        inBackground(() => subagents.ended(ctx.heartbeatDeps(), event.sessionId));
      }
      if (event.kind === "session-idle" || event.kind === "child-session") return sessions.handle(event);
    },
  };
}
