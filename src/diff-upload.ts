// The diff a reviewer reads: captured around the after_doing section, sent to
// the server as changed_files, and sent again from before_review when no upload
// succeeded.
import {
  captureChangedFiles,
  markDiffUploadUnresolved,
  putChangedFiles,
  readDiffUploadState,
  recordDiffUploadState,
  resolveSnapshotBase,
  resolveStrideApiToken,
  resolveStrideApiUrl,
  taskSkipsDiffUpload,
  writeStateFile,
} from "./capture";
import type { HookContext } from "./hook-context";
import { removeFile } from "./runtime";
import { taskIdFromCommand } from "./stride-command";
import type { EnvCache } from "./stride-reply";

/** The captured diff, in the project root until its upload succeeds. */
const SNAPSHOT_FILE = ".stride-changed-files.json";
const snapshotPath = (ctx: HookContext) => `${ctx.projectDir}/${SNAPSHOT_FILE}`;

// (D142) Run the base through the trust guard once per task window and
// memoize the judgment (see snapBase in ./hook-context).
async function resolvedSnapshotBase(ctx: HookContext): Promise<string | undefined> {
  if (!ctx.snapBaseDone) {
    ctx.snapBase = await resolveSnapshotBase(
      ctx.projectDir,
      ctx.envCache.TASK_BASE_REF,
      ctx.envCache.TASK_BASE_REF_TRUSTED === "1",
    );
    ctx.snapBaseDone = true;
  }
  return ctx.snapBase;
}

// Remove a stale .stride-changed-files.json from a prior task so the new
// task's after_doing capture starts from a clean slate.
export async function clearStaleSnapshot(ctx: HookContext): Promise<void> {
  await removeFile(snapshotPath(ctx));
}

// (W1094) Remove a stale .stride-diff-upload-state from a prior task — a
// leftover 2xx would otherwise suppress the new task's before_review
// self-heal retry.
export async function clearDiffUploadState(ctx: HookContext): Promise<void> {
  await removeFile(`${ctx.projectDir}/.stride-diff-upload-state`);
}

// Write the changed-files snapshot after after_doing succeeds, then
// fire-and-forget PUT it to the Stride server (G162 + G174). (W2997) The
// on-disk snapshot is deleted after a 2xx PUT and kept after a failure so
// the before_review retry still has it; a no-review task captures and sends
// nothing at all.
export async function finalizeAfterDoing(ctx: HookContext, command: string): Promise<void> {
  await ctx.loadEnvCacheIfEmpty();
  // PUT target: the task id preferentially resolved from the /complete
  // command URL (D127) — authoritative even when the env cache is stale or
  // corrupt — falling back to the claim env cache's TASK_ID only when the URL
  // carries no id. Resolved FIRST because the W2997 no-review gate needs it.
  const taskId = taskIdFromCommand(command) ?? ctx.envCache.TASK_ID;
  // (W2997, port of stride W2993) A task that needs no review sends no diff:
  // no base resolution, no capture, no snapshot file (remove one an earlier
  // attempt left), no PUT and no upload-state record. The flag comes only
  // from the server-written env cache, and an absent flag means upload.
  if (taskSkipsDiffUpload(taskId, ctx.envCache)) {
    await clearStaleSnapshot(ctx);
    return;
  }
  // (D142) Resolve the base through the trust guard once per task window (see
  // resolvedSnapshotBase) so an inherited/stale base never anchors the diff at
  // another clone's pulled work, and an after_doing `git push` cannot empty
  // the snapshot by advancing origin/main past a correct base.
  const snapBase = await resolvedSnapshotBase(ctx);
  let snapshot: { path: string; diff: string }[] = [];
  try {
    snapshot = await captureChangedFiles(ctx.projectDir, snapBase);
    await writeStateFile(ctx.projectDir, SNAPSHOT_FILE, JSON.stringify(snapshot, null, 2) + "\n");
  } catch {
    // Best-effort — never throw from the capture path
  }

  // PUT prerequisites: the task id above, plus URL + token resolved from
  // $ctx.projectDir/.stride_auth.md (primary, D54) with the intercepted
  // /complete command literals as the back-compat fallback. Missing any of
  // them is a silent no-op (the on-disk snapshot remains the fallback for
  // older servers). (W2997) A 2xx deletes the snapshot inside the helper.
  const apiBase = await resolveStrideApiUrl(ctx.projectDir, command);
  const token = await resolveStrideApiToken(ctx.projectDir, command);
  const httpCode = await putChangedFiles(
    apiBase,
    token,
    taskId,
    snapshot,
    snapshotPath(ctx),
  );
  // (W1094) Record the outcome after every actual PUT attempt so the
  // before_review self-heal can verify it on a fresh budget. A skipped PUT
  // (null — missing prerequisites) deliberately records nothing: missing
  // state means "no healthy upload on record" and the retry re-checks the
  // same prerequisites itself. (D142) The resolved base rides along so the
  // self-heal reuses this task window's judgment instead of re-resolving
  // against origin refs the section's own push may have moved.
  if (httpCode !== null && taskId) {
    await recordDiffUploadState(ctx.projectDir, taskId, httpCode, snapBase);
  }
}

// (W1094) Self-heal for the changed_files upload. The after_doing gate can
// burn the whole hook budget, killing the process before or during the
// snapshot PUT — or the PUT itself returned non-2xx. before_review (the
// tool.execute.after pass on the same /complete call) runs on a FRESH budget,
// so it verifies the recorded outcome and re-captures + re-PUTs when no
// healthy upload is on record for the current task. Best-effort: never throws.
export async function selfHealChangedFilesUpload(
  ctx: HookContext,
  command: string,
  hookEnv: EnvCache = {},
): Promise<void> {
  await ctx.loadEnvCacheIfEmpty();
  // (D127) Prefer the id from the /complete|/mark_reviewed command URL over
  // the env cache, so a stale cache can't self-heal the wrong task; the
  // env-cache TASK_ID remains the fallback when the URL carries no id.
  const taskId = taskIdFromCommand(command) ?? ctx.envCache.TASK_ID;
  if (!taskId) return;

  // (W2997, port of stride W2993) No diff for a no-review task. Not
  // optional: the skipped finalize wrote no upload-state record, and a
  // missing record otherwise reads as a failed upload, so the retry below
  // would capture and send the diff anyway. The server's before_review hook
  // env overrides the cache (as in the stride plugin), so a cached `false`
  // with a server `true` still uploads — the server decides.
  if (taskSkipsDiffUpload(taskId, { ...ctx.envCache, ...hookEnv })) return;

  // Healthy 2xx recorded for THIS task → do not re-upload (snapshot semantics
  // anchor at after_doing time; avoid pointless API load). Short-circuit
  // BEFORE resolving credentials so a healthy state never reads them.
  const state = await readDiffUploadState(ctx.projectDir);
  if (state && state.taskId === taskId && /^2/.test(state.httpCode)) return;

  const apiBase = await resolveStrideApiUrl(ctx.projectDir, command);
  const token = await resolveStrideApiToken(ctx.projectDir, command);
  if (!apiBase || !token) return;

  // (D142) Prefer the base finalizeAfterDoing resolved and persisted for THIS
  // task — re-resolving here would re-judge against origin refs the
  // after_doing section's own `git push` may have moved (a correct base would
  // look stale and recompute to HEAD, emptying the snapshot). Only when no
  // persisted judgment exists (process killed before any PUT) run the trust
  // guard fresh — the retry must never resurrect a stale base the primary
  // capture would have refused.
  const snapBase =
    state && state.taskId === taskId && state.base !== undefined
      ? state.base
      : await resolveSnapshotBase(
          ctx.projectDir,
          ctx.envCache.TASK_BASE_REF,
          ctx.envCache.TASK_BASE_REF_TRUSTED === "1",
        );
  // Re-capture against the resolved base ref and re-PUT.
  let snapshot: { path: string; diff: string }[] = [];
  try {
    snapshot = await captureChangedFiles(ctx.projectDir, snapBase);
    await writeStateFile(ctx.projectDir, SNAPSHOT_FILE, JSON.stringify(snapshot, null, 2) + "\n");
  } catch {
    // Best-effort — never throw from the capture path
  }
  const httpCode = await putChangedFiles(
    apiBase,
    token,
    taskId,
    snapshot,
    snapshotPath(ctx),
  );
  if (httpCode !== null) {
    await recordDiffUploadState(ctx.projectDir, taskId, httpCode, snapBase);
    // (W1658) before_review is the LAST upload retry. A non-2xx here — an
    // error status or a transport failure (putChangedFiles returns 0) — means
    // the changed_files diff is definitively lost for this task. Surface it
    // LOUDLY, distinct from the per-attempt warning inside putChangedFiles,
    // and append an `unresolved=yes` marker so the failure is queryable rather
    // than silently swallowed. Fail-soft: this never vetoes the
    // already-succeeded /complete. A later successful PUT calls
    // recordDiffUploadState, which overwrites the file and clears the mark.
    if (httpCode < 200 || httpCode >= 300) {
      console.error(
        `stride-hook: CHANGED_FILES UPLOAD UNRESOLVED for task ${taskId} (HTTP ${httpCode}) after the before_review retry — the review will show NO file diffs. Re-run the changed_files PUT to recover.`,
      );
      await markDiffUploadUnresolved(ctx.projectDir);
    }
  }
}
