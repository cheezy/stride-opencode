// What the plugin writes down about a task: its env and task file when a claim
// succeeds, and the loop state when its completion does.
import { downloadAttachments, removeAttachments } from "./attachments";
import { completedAtNow, loopStateSafe, writeEnvCache, writeLoopState } from "./capture";
import { CLAIM_WARNING, type ClaimOutput } from "./claim-reply";
import { clearDiffUploadState, clearStaleSnapshot } from "./diff-upload";
import { plainClaimId, readCacheIds } from "./heartbeat";
import { inBackground, type HookContext } from "./hook-context";
import type { FinishedHostCall, HostResult } from "./host-call";
import { tellAgent } from "./notices";
import { runGit } from "./runtime";
import { recordCompletedClaim } from "./session-signal";
import { postStepClaim } from "./step-events";
import { taskIdFromCommand } from "./stride-command";
import {
  canonicalBelongsToCompletion,
  claimHookEnv,
  extractEnvFromResponse,
  isUnparsableReply,
  loopStateFieldsFrom,
  peelPayloadRoot,
  taskDataFrom,
  type EnvCache,
} from "./stride-reply";
import { removeTaskFile, writeTaskFile } from "./task-file";

// Capture git HEAD as TASK_BASE_REF so finalize_after_doing has an anchor.
async function captureBaseRef(ctx: HookContext): Promise<string | undefined> {
  // --verify: without it a repository with no commits answers the word HEAD.
  const { stdout } = await runGit(ctx.projectDir, ["rev-parse", "--verify", "HEAD"]);
  return stdout.trim() || undefined;
}

// (D142) Rewrite TASK_BASE_REF AFTER the ## before_doing section has run. The
// section's `git pull` moves HEAD, so a base captured at claim time (before
// the section) anchors the after_doing diff at the PRE-pull commit and the
// snapshot spans another clone's pulled work (the D132/W1678 incident). Runs
// regardless of the section's exit code — the claim already succeeded, and a
// partially-run section still leaves HEAD more accurate than the pre-pull
// value. Stamps TASK_BASE_REF_TRUSTED so resolveSnapshotBase's branch-point
// rule does not second-guess a base this capture wrote (the task branch point
// by construction). Skips silently when HEAD is unresolvable (no git repo or commit)
// — the claim block already left the cache with no inherited base.
export async function finalizeBeforeDoing(ctx: HookContext): Promise<void> {
  const baseRef = await captureBaseRef(ctx);
  if (!baseRef) return;
  ctx.envCache.TASK_BASE_REF = baseRef;
  ctx.envCache.TASK_BASE_REF_TRUSTED = "1";
  await writeEnvCache(ctx.projectDir, ctx.envCache);
}

// (W2530) Download a proven claim's attachments into
// .stride/attachments/<STEM>/ — the port of stride-hook.sh, which calls
// download_task_attachments after finalize_before_doing. Runs AFTER the
// ## before_doing section, so a download of up to 120 s never delays it, and
// on both of that route's exits. `task` is the claim's own `.data` (never the
// canonical file), or null when this call proved no task. Never fatal.
export async function downloadClaimedAttachments(
  ctx: HookContext,
  task: Record<string, unknown> | null,
): Promise<void> {
  if (!task) return;
  try {
    await downloadAttachments(ctx.projectDir, task);
  } catch {
    // never fatal: downloadAttachments does not throw, this is belt and braces
  }
}

/**
 * Takes over the task a claim's reply names: its env, its claim id and its task
 * file. Returns the env of its before_doing hook, and the claimed task whose
 * attachments this call downloads. Both are per call, never kept in the
 * context, so no other call's task can reach them.
 */
export async function recordClaim(
  ctx: HookContext,
  claim: ClaimOutput,
  responseText: string,
  result: HostResult,
): Promise<{ env: EnvCache; claimed: Record<string, unknown> | null }> {
  let envExtracted = false;
  if (responseText) {
    // (W1496) Fresh assignment, not a merge — a prior task's leftover
    // fields must not survive into the new claim (mirrors the bash
    // hook's truncating rewrite of .stride-env-cache on claim). This also
    // strips any inherited TASK_BASE_REF / TASK_BASE_REF_TRUSTED — the
    // claim writes IDENTITY only; finalizeBeforeDoing writes the base
    // AFTER the ## before_doing section's `git pull` (D142/D132).
    ctx.envCache = { ...extractEnvFromResponse(responseText) };
    envExtracted = true;
  } else {
    await ctx.loadEnvCacheIfEmpty();
  }
  // (D142) A claim opens a new task window: reset the once-per-window
  // snapshot-base memoization so the next after_doing re-resolves.
  ctx.snapBaseDone = false;
  ctx.snapBase = undefined;
  // (W1497) Merge the server's before_doing hook env over the derived
  // task-record values — the server is the source of truth on
  // collision. HOOK_NAME stays out of the cache: persisting it would
  // deliver a stale routing value to later hooks (it still reaches
  // before_doing commands ephemerally from the env this returns).
  // (D517) Only from this claim's own proven reply, never `responseText`.
  const provenEnv = claimHookEnv(claim.text, ctx.envCache.TASK_ID);
  const env = provenEnv ?? {};
  const { HOOK_NAME: _ephemeralHookName, ...persistable } = env;
  Object.assign(ctx.envCache, persistable);
  // (W3253, port of stride W3188) TASK_CLAIM_ID from the claim response's
  // ROOT `claim_id`, a sibling of `data` and `hook`. Read from THIS call's
  // own output, never `responseText` (canonical-file-first, the D226
  // trap), and only when the response's `data.id` is the task TASK_ID
  // names. Anything else writes no key, so a server hook env can never
  // supply one and an older server's claim gets no heartbeat.
  delete ctx.envCache.TASK_CLAIM_ID;
  const claimId = plainClaimId(peelPayloadRoot(claim.text)?.claim_id);
  if (provenEnv !== null && claimId !== null) {
    ctx.envCache.TASK_CLAIM_ID = String(claimId);
  }
  // Clear any stale changed-files snapshot and upload-state from a prior
  // task (W1094 — a stale 2xx would suppress the new task's self-heal).
  await clearStaleSnapshot(ctx);
  await clearDiffUploadState(ctx);
  // (W1496) Persist the fully-populated cache so a host restart between
  // claim and complete doesn't lose TASK_ID/TASK_BASE_REF. Overwrites
  // any prior task's cache file. Gated on a successful extraction so a
  // claim with no readable response can't persist a stale prior-task
  // cache that was previously memory-only.
  if (envExtracted) {
    await writeEnvCache(ctx.projectDir, ctx.envCache);
    // (W3334, port of stride W3273) claim finished, in the background,
    // only when this claim's own response proved the task and its claim
    // id (TASK_CLAIM_ID is written only then).
    if (ctx.envCache.TASK_ID && ctx.envCache.TASK_CLAIM_ID) {
      const { TASK_ID, TASK_CLAIM_ID } = ctx.envCache;
      inBackground(() => postStepClaim(ctx.heartbeatDeps(), TASK_ID, TASK_CLAIM_ID));
    }
  } else if (readCacheIds(ctx.projectDir)?.cid) {
    // (D517) Nothing named a task, so the cached identity stays, but an
    // earlier claim's id must not go on sending heartbeats.
    await writeEnvCache(ctx.projectDir, ctx.envCache);
  }
  // (W2300) Save the claimed task to .stride/.task-<stem>.json. The data
  // comes from THIS call's own output and never from `responseText`:
  // that view is canonical-file-first, and the canonical file outlives
  // the call, so a truncated claim would otherwise save the PREVIOUS
  // task under its name (the D226 trap). A body that does not parse, or
  // carries no `.data` object, saves nothing. A failed save is announced
  // by writeTaskFile and never fails the claim.
  const claimed = taskDataFrom(claim.text);
  if (claimed) {
    await writeTaskFile(ctx.projectDir, claimed);
    // (W2530) The attachment list comes from this same own-output
    // object, for the same D226 reason; the download itself waits
    // until the ## before_doing section has run.
  }
  // (D517) Tell the agent, in the tool result's text, when this claim
  // ends without its id on disk, where the heartbeat reads it. An older
  // server sends no id and a refused claim has nothing to report on.
  if (claim.kind === "reply" || claim.kind === "unreadable") {
    const saved = ctx.envCache.TASK_CLAIM_ID;
    if (saved === undefined || readCacheIds(ctx.projectDir)?.cid !== saved) {
      tellAgent(result, CLAIM_WARNING);
    }
  }
  return { env, claimed };
}

// (W2150) Record the loop state for a successful completion — the fleet
// contract at .stride/.loop-state.json that stride's Stop gate reads out
// of a shared checkout. Placed after the self-heal and before the primary
// section, mirroring stride-hook.sh.
// Returns the id of the task a needs_review completion left held for review, or
// "": (W3285) only that run reports before_review.
export async function recordCompletion(
  ctx: HookContext,
  call: FinishedHostCall,
  ownText: string,
  responseText: string,
): Promise<string> {
  let reviewHeldTid = "";
  try {
    // Tier 1 is THIS call's own output, NOT `responseText`:
    // that view is canonical-file-first, and that file
    // survives across calls, so on a truncated or 422 completion it still
    // holds the previous CLAIM payload — which carries both fields and
    // would record a completion that never happened (D226).
    let fieldsSource = ownText;
    let fields = loopStateFieldsFrom(fieldsSource);
    if (
      !fields &&
      canonicalBelongsToCompletion(responseText, taskIdFromCommand(call.command))
    ) {
      fieldsSource = responseText;
      fields = loopStateFieldsFrom(responseText); // Tier 2, guarded
    }
    if (!fields && isUnparsableReply(ownText, call.result?.silentText ?? "")) {
      // Mirrors stride-hook.sh: announce only a genuine parse failure,
      // never a 422 and never an absent body.
      process.stderr.write(
        "stride: completion response was unparsable; no loop state recorded\n",
      );
    }
    if (fields && loopStateSafe(fields.identifier)) {
      const sid = call.sessionId || call.fallbackSessionId;
      await writeLoopState(ctx.projectDir, {
        identifier: fields.identifier,
        needs_review: fields.needsReview,
        completed_at: completedAtNow(),
        session_id: loopStateSafe(sid) ? sid : "unknown",
      });
    }
    // (W2300) A proven completion ends the claimed task file's useful
    // life. `fields` is non-null only for a body that proved success
    // (Tier 1) or a canonical file proven to be THIS completion (Tier 2),
    // so a 422, a truncated body or an unparsable one deletes nothing.
    // The stem is re-derived from the same `.data` with the same rule the
    // write used — not gated on loopStateSafe, a different charset — so a
    // file named after the numeric id is found too.
    if (fields) {
      const completed = taskDataFrom(fieldsSource);
      if (fields.needsReview && loopStateSafe(fields.identifier)) {
        reviewHeldTid = String(completed?.id ?? "");
      }
      // (W3265, port of stride W3261) The claim this proven completion
      // ended is no claim from now on, so the cache kept for after_goal
      // sends the session signal, never a heartbeat whose 409 would hand
      // the agent the stop message.
      recordCompletedClaim(ctx.projectDir, completed);
      await removeTaskFile(ctx.projectDir, completed);
      // (W2530) The attachments directory shares the task file's
      // proven-completion lifetime: a 422 or unproven body removes
      // nothing, because a retried completion may still need it.
      await removeAttachments(ctx.projectDir, completed);
    }
  } catch {
    // Never fatal to the already-succeeded /complete.
  }
  return reviewHeldTid;
}
