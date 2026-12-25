import type { Plugin } from "@opencode-ai/plugin";
import { parseStrideMd, buildCommandList, type HookName } from "./parser";
import { gateToolCall } from "./skill-gate";
import {
  advisoryEnabled,
  decideAdvisoryContinuation,
  resetInjectionCounter,
} from "./advisory-continuation";
import {
  executeHookCommands,
  resolveHookTimeoutMs,
  type HookResult,
} from "./hook-exec";
import {
  captureChangedFiles,
  resolveSnapshotBase,
  resolveStrideApiUrl,
  resolveStrideApiToken,
  putChangedFiles,
  taskSkipsDiffUpload,
  recordDiffUploadState,
  readDiffUploadState,
  markDiffUploadUnresolved,
  writeEnvCache,
  readEnvCache,
  clearEnvCache,
  writeCanonicalResponse,
  readCanonicalResponse,
  getAfterGoalStatus,
  clearLoopState,
  readLoopState,
  writeLoopState,
  loopStateSafe,
  completedAtNow,
} from "./capture";
import { writeTaskFile, removeTaskFile } from "./task-file";
import { downloadAttachments, removeAttachments } from "./attachments";
import {
  checkPluginCurrent,
  versionCheckEnabled,
  readInstalledVersion,
  versionText,
  type PackageJsonReader,
} from "./version-check";
import { takeStopNotice, plainClaimId, readCacheIds, type HeartbeatDeps } from "./heartbeat";
import { CLAIM_WARNING, readClaimOutput } from "./claim-reply";
import {
  agentStepPost,
  agentStepPre,
  dispatchArgs,
  postStepClaim,
  postStepComplete,
  completeTarget,
  newStepBudget,
  type StepBudget,
} from "./step-events";
import { startHookOutcome, type HookOutcomeRequest } from "./hook-outcome";
import {
  maybeLiveReport,
  recordCompletedClaim,
  topLevelSessionId,
  writeSessionKey,
  type SignalActivity,
} from "./session-signal";

// Re-export parser functions for backwards compatibility
export { parseStrideMd, buildCommandList, buildCommandList as filterCommands, type HookName } from "./parser";
export { gateSkillActivation, gateToolCall, SKILL_ACTIVATION_TOOLS, PROTECTED_SUB_SKILLS } from "./skill-gate";
export {
  captureChangedFiles,
  resolveSnapshotBase,
  extractApiBase,
  extractToken,
  resolveStrideApiUrl,
  resolveStrideApiToken,
  putChangedFiles,
  taskSkipsDiffUpload,
  recordDiffUploadState,
  readDiffUploadState,
  markDiffUploadUnresolved,
  writeEnvCache,
  readEnvCache,
  clearEnvCache,
  writeCanonicalResponse,
  readCanonicalResponse,
  getAfterGoalStatus,
  ENV_CACHE_FILE,
  CANONICAL_RESPONSE_FILE,
  LOOP_STATE_FILE,
  clearLoopState,
  writeLoopState,
  loopStateSafe,
  completedAtNow,
  type LoopStateRecord,
  AUTH_FILE,
  TRUNC_MARKER,
  BIN_PLACEHOLDER,
  MAX_LINES,
  type ChangedFile,
  type AfterGoalStatus,
} from "./capture";
export {
  executeHookCommands,
  resolveHookTimeoutMs,
  HOOK_TIMEOUTS_MS,
  KILL_GRACE_MS,
  TIMEOUT_EXIT_CODE,
  type HookResult,
  type CommandOutput,
  type ExecOptions,
} from "./hook-exec";
export {
  writeTaskFile,
  removeTaskFile,
  taskFileStem,
  taskFilePath,
  TASK_FILE_IDENTIFIER,
  TASK_FILE_STRING_ID,
} from "./task-file";
export {
  CLAIM_WARNING,
  readClaimOutput,
  topLevelObjects,
  type ClaimOutput,
  type ClaimOutputKind,
  type TopLevelObject,
} from "./claim-reply";
export {
  downloadAttachments,
  removeAttachments,
  sanitiseAttachmentName,
  ATTACHMENT_FILE_BYTES,
  ATTACHMENT_MAX_FILES,
  ATTACHMENT_TOTAL_BYTES,
  ATTACHMENT_BUDGET_SECONDS,
} from "./attachments";

// --- Stride API call detection ---

const CLAIM_PATTERN = /\/api\/tasks\/claim/;
const COMPLETE_PATTERN = /\/api\/tasks\/[^/]+\/complete/;
const MARK_REVIEWED_PATTERN = /\/api\/tasks\/[^/]+\/mark_reviewed/;

// (D127, D309) Extract the authoritative task id from a /complete or
// /mark_reviewed command URL. The after_doing finalize and before_review
// self-heal paths always process such a command, whose URL carries the real
// task id — preferring it over the env-cache TASK_ID guards against a stale or
// corrupt cache targeting the changed_files PUT at the wrong (previous) task.
// Pure string parse, no network call. Two id forms are accepted, the two the
// server resolves: a numeric database id, or a task identifier (G/W/D plus
// digits, e.g. W2185). Before D309 only the numeric form was read, so an
// identifier URL fell through to the env cache — stale whenever the claim
// response was concealed — and the diff went to the previous task with no
// error. A claim/next URL or any other segment still yields null (the caller
// then falls back to the env-cache id). The closed class is what makes the
// captured id safe to interpolate into the changed_files PUT path: no slash,
// dot, percent, query or fragment can enter it. This capturing regex is
// intentionally distinct from the structural COMPLETE_PATTERN /
// MARK_REVIEWED_PATTERN above, which route on shape (any segment) rather than
// identity.
const TASK_ID_FROM_COMMAND_PATTERN =
  /\/api\/tasks\/(\d+|[GWD]\d+)\/(?:complete|mark_reviewed)/;

export function taskIdFromCommand(command: string): string | null {
  const match = TASK_ID_FROM_COMMAND_PATTERN.exec(command);
  return match ? match[1] : null;
}

/**
 * (W2150) Mirror of stride-hook.sh:loop_state_payload_ok. A payload describes a
 * SUCCESSFUL completion only when `.data.identifier` is a non-empty string AND
 * `.data.needs_review` is a real boolean. Every failure body the API emits
 * (422, 404, validation errors) lacks `.data` entirely and falls through to
 * null, so a failed completion records nothing — this one predicate is the
 * whole of that acceptance criterion.
 *
 * Reads ONLY `.data`, never a bare root object: extractEnvFromResponse falls
 * back to the root and additionally String()s needs_review, so it is unusable
 * here — a stringified "false" is exactly what the Stop gate's
 * `type == "boolean"` test rejects. Never throws.
 */
export function loopStateFieldsFrom(
  raw: string | null | undefined,
): { identifier: string; needsReview: boolean } | null {
  if (!raw) return null;
  const root = peelPayloadRoot(raw);
  if (!root) return null; // truncated body -> no write
  const data = root.data;
  if (!data || typeof data !== "object" || Array.isArray(data)) return null; // 422 -> no write
  const rec = data as Record<string, unknown>;
  const identifier = rec.identifier;
  const needsReview = rec.needs_review;
  if (typeof identifier !== "string" || identifier.length === 0) return null;
  if (typeof needsReview !== "boolean") return null; // stringified -> no write
  return { identifier, needsReview };
}

/**
 * (W2300) The `.data` object of a response body, or null. Success is read from
 * the body because the handler never sees an HTTP status: every claim or
 * completion failure the API returns (409, 422, 500) carries `error`/`errors`
 * and no `data`, and a truncated body does not parse. Unlike
 * extractEnvFromResponse this never falls back to the bare root and never
 * coerces a field, so what it returns is the object exactly as the server sent
 * it. Never throws.
 */
export function taskDataFrom(
  raw: string | null | undefined,
): Record<string, unknown> | null {
  if (!raw) return null;
  const root = peelPayloadRoot(raw);
  if (!root) return null;
  const data = root.data;
  if (!data || typeof data !== "object" || Array.isArray(data)) return null;
  return data as Record<string, unknown>;
}

/**
 * (W2150/D226) Is this canonical-file payload demonstrably THIS completion's?
 * The file survives across calls, so an unguarded fallback records the previous
 * claim as a completion that never happened. Two guards, both required:
 * `.hooks` is an array (a completion bundles plural `hooks`; a claim carries
 * singular `hook`), AND `.data.id` equals the id the intercepted command routed
 * on. This is the only path that records anything when the harness truncates a
 * large SUCCESS.
 */
export function canonicalBelongsToCompletion(
  raw: string | null | undefined,
  taskId: string | null | undefined,
): boolean {
  if (!raw || !taskId) return false;
  const root = peelPayloadRoot(raw);
  if (!root || !Array.isArray(root.hooks)) return false;
  const data = root.data;
  if (!data || typeof data !== "object" || Array.isArray(data)) return false;
  const id = (data as Record<string, unknown>).id;
  if (id === undefined || id === null) return false;
  return String(id) === taskId;
}

/** What OpenCode V1's shell tool sends for a command that printed nothing. */
const V1_NO_OUTPUT = "(no output)";

/**
 * (W2150) Is this raw body a GENUINE parse failure, as opposed to absent or
 * merely uninteresting? The shell distinguishes two silent-no-write cases on
 * purpose: a 422 legitimately records nothing and is not announced, but an
 * UNPARSABLE body means the completion may well have succeeded server-side
 * with the evidence simply lost. The non-empty guard keeps "no body at all"
 * out of a channel that claims a body failed to parse, and a well-formed
 * `false` or `null` body is parsable and so is never announced. (D520) V1's
 * shell tool never sends an empty text: it writes V1_NO_OUTPUT instead.
 */
export function isUnparsableBody(raw: string | null | undefined): boolean {
  if (!raw || raw === V1_NO_OUTPUT) return false;
  try {
    JSON.parse(raw);
    return false;
  } catch {
    return true;
  }
}

/**
 * (W2150) Best-effort session id for the loop-state record. Nothing else in
 * this plugin reads it today, so the shape is probed defensively rather than
 * assumed; the caller maps an unusable value to "unknown".
 */
export function extractSessionId(input: unknown): string {
  const direct = (input as { sessionID?: unknown })?.sessionID;
  if (typeof direct === "string" && direct) return direct;
  const nested = (input as { input?: { sessionID?: unknown } })?.input?.sessionID;
  if (typeof nested === "string" && nested) return nested;
  return "";
}


interface EnvCache {
  [key: string]: string;
}

// --- Stride API call routing ---

export function detectHook(
  phase: "before" | "after",
  command: string,
): HookName | null {
  if (phase === "after") {
    if (CLAIM_PATTERN.test(command)) return "before_doing";
    if (MARK_REVIEWED_PATTERN.test(command)) return "after_review";
    if (COMPLETE_PATTERN.test(command)) return "before_review";
  } else if (phase === "before") {
    if (COMPLETE_PATTERN.test(command)) return "after_doing";
  }
  return null;
}

// --- Tool payload extraction helpers ---
//
// OpenCode V1 passes a tool's arguments as `args`: on the input of
// `tool.execute.after`, on the output of `tool.execute.before`
// (packages/opencode/src/session/tools.ts at v1.19.6; the payloads are in
// ./fixtures/v1-payloads). V1 never sends the nested `.input` shape; it is kept
// because no source says which host it was written for. These helpers treat
// their arguments as `unknown`.

/** The `args.command` string of a hook's input or output, or "". */
function argsCommand(payload: unknown): string {
  const command = (payload as { args?: { command?: unknown } | null } | null | undefined)?.args
    ?.command;
  return typeof command === "string" ? command : "";
}

/**
 * Pull the shell command string from a tool.execute payload. Pass the output of
 * `tool.execute.before` too, which is where OpenCode puts the arguments.
 */
export function extractCommand(input: unknown, output?: unknown): string {
  const inner = (input as { input?: { command?: unknown; args?: unknown } | null } | null | undefined)
    ?.input;
  const first = Array.isArray(inner?.args) ? inner.args[0] : undefined;
  for (const nested of [inner?.command, first]) {
    if (typeof nested === "string" && nested) return nested;
  }
  return argsCommand(input) || argsCommand(output);
}

/** Pull the tool name from a tool.execute.before payload. */
export function extractToolName(input: unknown): string {
  return (
    (input as { tool?: string })?.tool ??
    (input as { input?: { tool?: string } })?.input?.tool ??
    ""
  );
}

/** Pull the tool arguments from a tool.execute.before input/output pair. */
export function extractToolArgs(input: unknown, output: unknown): unknown {
  return (
    (output as { args?: unknown })?.args ??
    (input as { input?: unknown })?.input ??
    undefined
  );
}

// (W2302) Any call to the Stride API, not only the three that fire hooks:
// /api/tasks/* (next, claim, complete, PATCH, batch, unclaim, after_goal, ...)
// and /api/agent/*.
const STRIDE_API_CALL_PATTERN = /\/api\/(?:tasks|agent)\b/;

export function isStrideApiCall(toolInput: unknown): boolean {
  return STRIDE_API_CALL_PATTERN.test(extractCommand(toolInput));
}

/** True when a tool result carries plain text the notice can be appended to. */
export function hasTextOutput(toolOutput: unknown): toolOutput is { output: string } {
  return (
    typeof toolOutput === "object" &&
    toolOutput !== null &&
    typeof (toolOutput as { output?: unknown }).output === "string"
  );
}

/**
 * Adds a paragraph to a tool result's text, the only part of an after hook that
 * the agent sees: OpenCode shows it neither the plugin's stdout nor its stderr.
 */
function tellAgent(toolOutput: unknown, text: string): void {
  if (!hasTextOutput(toolOutput)) return;
  toolOutput.output = [toolOutput.output, text].filter(Boolean).join("\n\n");
}

// --- Environment variable extraction from claim response ---

export function extractEnvFromResponse(responseText: string): EnvCache {
  const env: EnvCache = {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(responseText);
  } catch {
    // Response not JSON — skip env extraction
    return env;
  }

  if (!parsed || typeof parsed !== "object") return env;

  // tool_response may arrive in three shapes depending on the host:
  //   1. {"stdout": "<api-json-string>", ...} — Bash-tool wrapper shape used
  //      by some hosts (Claude Code). Peel the .stdout layer and parse.
  //   2. {"data": {...}}                      — raw wrapped API response
  //   3. {"id": ...}                          — raw unwrapped API response
  let data: unknown;

  const outerStdout = (parsed as { stdout?: unknown }).stdout;
  if (typeof outerStdout === "string") {
    try {
      const inner = JSON.parse(outerStdout) as { data?: unknown } | null;
      data = (inner && inner.data) || inner;
    } catch {
      // .stdout not JSON — fall through to shapes 2/3
    }
  }

  if (!data) {
    data = (parsed as { data?: unknown }).data || parsed;
  }

  if (!data || typeof data !== "object") return env;
  const rec = data as Record<string, unknown>;

  if (rec.id) env.TASK_ID = String(rec.id);
  if (rec.identifier) env.TASK_IDENTIFIER = rec.identifier as string;
  if (rec.title) env.TASK_TITLE = rec.title as string;
  if (rec.status) env.TASK_STATUS = rec.status as string;
  if (rec.complexity) env.TASK_COMPLEXITY = rec.complexity as string;
  if (rec.priority) env.TASK_PRIORITY = rec.priority as string;
  if (rec.needs_review !== undefined)
    env.TASK_NEEDS_REVIEW = String(rec.needs_review);
  if (rec.description) env.TASK_DESCRIPTION = rec.description as string;

  return env;
}

// --- Response payload peeling (shared by after-goal detection and hook env) ---

/**
 * Coerce the `tool.execute.after` `output` argument to the JSON-text view of
 * the response payload — a string as-is, an object's `.output`/`.result`
 * string, or the JSON-serialized object itself. Returns "" when there is
 * nothing to read.
 */
export function coerceOutputText(output: unknown): string {
  if (output == null) return "";
  if (typeof output === "string") return output;
  if (typeof output === "object") {
    let wrapped = (output as { output?: unknown }).output;
    // An empty-string .output counts as absent so a populated .result still
    // wins — preserves the pre-W1497 claim-branch fallthrough semantics.
    if (wrapped == null || wrapped === "") {
      wrapped = (output as { result?: unknown }).result ?? wrapped;
    }
    if (typeof wrapped === "string") return wrapped;
    if (wrapped != null) return JSON.stringify(wrapped);
    return JSON.stringify(output);
  }
  return "";
}

/**
 * Parse the response text and peel the Bash-tool `{stdout: "<json>"}`
 * wrapper (if present), landing at the payload ROOT — where `hook`/`hooks`
 * live as siblings of `data`. Returns null when the text is not a JSON
 * object. Handles the same three payload shapes as extractEnvFromResponse
 * (which peels one level deeper, to `.data`).
 */
export function peelPayloadRoot(
  responseText: string,
): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(responseText);
    let payload: unknown = parsed;
    if (
      parsed &&
      typeof parsed === "object" &&
      typeof (parsed as { stdout?: unknown }).stdout === "string"
    ) {
      try {
        payload = JSON.parse((parsed as { stdout: string }).stdout);
      } catch {
        payload = parsed;
      }
    }
    if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
      return null;
    }
    return payload as Record<string, unknown>;
  } catch {
    return null;
  }
}

// --- Canonical response file: capture + file-first resolution (W1637) ---

/**
 * (W1637) Best-effort capture of the current `tool.execute.after` response to
 * the canonical file (`${projectDir}/.stride/.last-api-response.json`), the
 * read side of stride D118/W1609 ported to opencode. Writes ONLY when
 * `coerceOutputText(output)` is complete valid JSON — a truncated or empty
 * output parses as invalid and is skipped, so it never overwrites a good
 * prior-call file, while a valid current output DOES overwrite a stale one
 * (mirrors the bash hook's `capture_canonical_response`). Never throws.
 */
async function captureCanonicalResponse(
  projectDir: string,
  output: unknown,
): Promise<void> {
  const text = coerceOutputText(output);
  if (!text) return;
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    // Incomplete/invalid JSON (e.g. a harness-truncated response) — leave any
    // prior valid capture in place rather than clobbering it with garbage.
    return;
  }
  await writeCanonicalResponse(projectDir, parsed);
}

/**
 * (W1637) Resolve the single JSON-text view of the response, preferring the
 * canonical file over the harness-truncatable `output`. The agent's API curl
 * tees the FULL response to the canonical file, so when opencode hands the
 * plugin a truncated `output`, the file still carries the complete payload
 * (including any `after_goal` entry and its GOAL_* env). Falls back to
 * `coerceOutputText(output)` when the file is absent, unreadable, or invalid —
 * so detection and env extraction keep working exactly as before when no file
 * is present. Call AFTER {@link captureCanonicalResponse} so a valid current
 * output has already refreshed the file.
 */
async function preferCanonicalResponseText(
  projectDir: string,
  output: unknown,
): Promise<string> {
  const fromFile = await readCanonicalResponse(projectDir);
  if (fromFile != null) {
    try {
      return JSON.stringify(fromFile);
    } catch {
      // A value that cannot be re-serialized — fall back to the tool output.
    }
  }
  return coerceOutputText(output);
}

// --- After-goal detection ---

/**
 * Detect an `after_goal` entry in the response's `hooks` array. Mirrors
 * stride-hook.sh:response_has_after_goal (W504).
 *
 * The `output` argument matches what opencode passes to `tool.execute.after`
 * — either a string, an object with a `.output` or `.result` string, or a
 * raw object payload.
 */
export function responseHasAfterGoal(output: unknown): boolean {
  const payload = peelPayloadRoot(coerceOutputText(output));
  if (!payload) return false;
  const hooks = payload.hooks;
  if (!Array.isArray(hooks)) return false;

  return hooks.some(
    (h) =>
      h &&
      typeof h === "object" &&
      (h as { name?: unknown }).name === "after_goal",
  );
}

// --- Server-supplied hook env extraction (W1497) ---

/**
 * Extract the server-supplied env for the named hook from an API response.
 * Mirrors stride-hook.sh:extract_hook_env: claim responses carry a SINGULAR
 * `hook` object, complete/mark_reviewed carry a `hooks` ARRAY — both are
 * candidates. Returns {} when the response carries no matching entry (older
 * servers omit hooks entirely — that is not an error), so keys the server
 * omits are simply absent, never invented.
 *
 * TASK_BASE_REF (and its D142 TASK_BASE_REF_TRUSTED marker) are dropped — they
 * are the client-owned diff anchor and its trust flag, and must never be
 * server-overridden or server-spoofed. HOOK_NAME IS returned (callers deliver
 * it ephemerally but exclude it from the persisted cache, where a stale value
 * would mislead later hooks).
 */
export function extractHookEnvFromResponse(
  responseText: string,
  hookName: HookName,
): EnvCache {
  const root = peelPayloadRoot(responseText);
  if (!root) return {};

  const candidates: unknown[] = Array.isArray(root.hooks) ? [...root.hooks] : [];
  if (root.hook && typeof root.hook === "object" && !Array.isArray(root.hook)) {
    candidates.push(root.hook);
  }

  const entry = candidates.find(
    (h) =>
      h && typeof h === "object" && (h as { name?: unknown }).name === hookName,
  );
  if (!entry) return {};

  const rawEnv = (entry as { env?: unknown }).env;
  if (!rawEnv || typeof rawEnv !== "object" || Array.isArray(rawEnv)) return {};

  const env: EnvCache = {};
  for (const [key, value] of Object.entries(rawEnv)) {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) continue;
    if (key === "TASK_BASE_REF" || key === "TASK_BASE_REF_TRUSTED") continue;
    if (typeof value === "string") env[key] = value;
    else if (typeof value === "number" || typeof value === "boolean")
      env[key] = String(value);
    // null/object/array values are skipped — no invented values
  }
  return env;
}

/**
 * (D517) The variables the server documents for a claim's before_doing hook. A
 * claim's output is untrusted, so its env block sets these and nothing else:
 * never TASK_CLAIM_ID or the diff base, and never PATH or the like.
 */
const CLAIM_ENV_KEYS: ReadonlySet<string> = new Set([
  "TASK_ID",
  "TASK_IDENTIFIER",
  "TASK_TITLE",
  "TASK_DESCRIPTION",
  "TASK_STATUS",
  "TASK_COMPLEXITY",
  "TASK_PRIORITY",
  "TASK_NEEDS_REVIEW",
  "BOARD_ID",
  "BOARD_NAME",
  "COLUMN_ID",
  "COLUMN_NAME",
  "AGENT_NAME",
  "HOOK_NAME",
]);

/**
 * (D517) The before_doing env of a claim's own reply, or null when the reply is
 * not proven to be the task being recorded: its `data.id`, and the env block's
 * own TASK_ID when it names one, must be `taskId`. A refused claim has no
 * `data.id`, and output with no reply arrives here as "".
 */
export function claimHookEnv(
  replyText: string,
  taskId: string | undefined,
): EnvCache | null {
  const id = taskDataFrom(replyText)?.id;
  if (id === undefined || id === null || String(id) !== taskId) return null;
  const env = Object.fromEntries(
    Object.entries(extractHookEnvFromResponse(replyText, "before_doing")).filter(([key]) =>
      CLAIM_ENV_KEYS.has(key),
    ),
  );
  return (env.TASK_ID ?? taskId) === taskId ? env : null;
}

// --- Plugin export ---

export const StridePlugin: Plugin = async (input) => {
  const { directory, worktree, $ } = input;
  // (W2152) The SDK client, used only by the advisory continuation. Absent in
  // the test suite's `as never` instantiations, so every use is guarded.
  const { client } = input as unknown as {
    client?: { session?: { promptAsync?: (o: unknown) => Promise<unknown> } };
  };
  // (W1495) Test-only injection: PluginInput is a closed type, so tiny hook
  // budgets and kill-grace ride in via the same `as never` cast the tests
  // already use to instantiate the plugin.
  const { hookTimeoutsMs, killGraceMs } = input as unknown as {
    hookTimeoutsMs?: Partial<Record<HookName, number>>;
    killGraceMs?: number;
  };
  // (W2302) Test-only injection for the stale-install notice, same cast.
  const { versionCheck } = input as unknown as {
    versionCheck?: {
      fetch?: typeof globalThis.fetch;
      readPackageJson?: PackageJsonReader;
      timeoutMs?: number;
    };
  };
  // (W3253) Test-only injection for the claim heartbeat, same cast. Production
  // uses the global fetch, the real clock and process.env.
  const { heartbeat: heartbeatInject } = input as unknown as {
    heartbeat?: {
      fetch?: typeof globalThis.fetch;
      now?: () => number;
      timeoutMs?: number;
      env?: Record<string, string | undefined>;
      pluginVersion?: string | null;
    };
  };
  // OpenCode V1 reports "/" as the worktree of a folder outside version control
  // (packages/opencode/src/project/project.ts at v1.19.6), where no .stride.md is.
  const projectDir = worktree && worktree !== "/" ? worktree : directory;
  let envCache: EnvCache = {};

  // (W3253) The plugin's own version for the heartbeat's `client` field, read
  // once. Null leaves `client` out of the body, as stride does.
  let heartbeatPluginVersion: string | null = null;
  if (heartbeatInject && "pluginVersion" in heartbeatInject) {
    heartbeatPluginVersion = heartbeatInject.pluginVersion ?? null;
  } else {
    try {
      const v = readInstalledVersion();
      heartbeatPluginVersion = v ? versionText(v) : null;
    } catch {
      heartbeatPluginVersion = null;
    }
  }

  // (W3253, port of stride W3188) Fire one heartbeat if one is due. Never
  // awaited and never throws: a heartbeat must not block, slow or fail a tool
  // call or a hook. It reads nothing from any tool input or output.
  // (W3265, port of stride W3261) With no claim it sends the session signal
  // instead; `activity` is passed only by the section runner, in-process.
  function heartbeatDeps(): HeartbeatDeps {
    return {
      root: projectDir,
      env: heartbeatInject?.env ?? process.env,
      now: heartbeatInject?.now ?? Date.now,
      fetch:
        heartbeatInject?.fetch ??
        (((...args: Parameters<typeof globalThis.fetch>) =>
          globalThis.fetch(...args)) as typeof globalThis.fetch),
      timeoutMs: heartbeatInject?.timeoutMs,
      pluginVersion: heartbeatPluginVersion,
    };
  }

  function fireHeartbeat(activity?: SignalActivity): void {
    try {
      const pending = maybeLiveReport(heartbeatDeps(), activity);
      if (pending) pending.then(undefined, () => {});
    } catch {
      // never fatal
    }
  }

  // (W3334, port of stride W3274) The explorer, planner and reviewer step
  // events around a subagent dispatch through OpenCode's `task` tool. Only the
  // `subagent_type` argument and the call's `callID` are read; never the
  // prompt or description. Fire-and-forget and never throws.
  function fireAgentStep(phase: "pre" | "post", toolInput: unknown, toolOutput: unknown): void {
    try {
      if (extractToolName(toolInput) !== "task") return;
      const deps = heartbeatDeps();
      const args = phase === "pre" ? dispatchArgs(toolInput, toolOutput) : dispatchArgs(toolInput, undefined);
      const pending =
        phase === "pre" ? agentStepPre(deps, args, toolInput) : agentStepPost(deps, args, toolInput);
      if (pending) pending.then(undefined, () => {});
    } catch {
      // never fatal
    }
  }

  // (W3334, port of stride W3273) Complete started and the skipped steps,
  // once ## after_doing has passed, awaited (bounded) so the post lands while
  // the claim is still held. Never throws.
  async function sendCompleteStarted(command: string, budget: StepBudget): Promise<void> {
    try {
      await postStepComplete(heartbeatDeps(), command, budget);
    } catch {
      // never fatal
    }
  }

  // (W3265) Child sessions (a subagent's session, which OpenCode creates with
  // a parentID) never become sessions of their own: their tool calls keep the
  // parent's key. Filled from session.created events; bounded.
  const childSessions = new Set<string>();
  function noteChildSession(event: { type?: string; properties?: Record<string, unknown> }): void {
    try {
      if (event?.type !== "session.created") return;
      const info = event.properties?.info as { id?: unknown; parentID?: unknown } | undefined;
      if (typeof info?.id !== "string" || typeof info.parentID !== "string" || !info.parentID) return;
      if (childSessions.size >= 1024) childSessions.clear();
      childSessions.add(info.id);
    } catch {
      // never fatal
    }
  }

  // (W3265) Store the SHA-256 of this tool call's top-level sessionID for the
  // session signal. Never the tool arguments; never the raw id.
  function noteSessionKey(toolInput: unknown): void {
    try {
      const id = topLevelSessionId(toolInput);
      if (id === null || childSessions.has(id)) return;
      writeSessionKey(projectDir, id);
    } catch {
      // never fatal
    }
  }
  const snapshotPath = `${projectDir}/.stride-changed-files.json`;
  // (D142) The trust-guard judgment for the snapshot base is resolved ONCE per
  // task window and memoized. The early after_doing capture (before the section
  // commands run) sees the pre-push origin refs, so it is authoritative for the
  // whole window — a later ## after_doing `git push` moving origin/main must
  // never make a correct base look stale and recompute it to HEAD (empty
  // snapshot). Reset on each before_doing claim (a new task window).
  let snapBaseResolved: string | undefined;
  let snapBaseResolvedDone = false;

  // Capture git HEAD as TASK_BASE_REF so finalize_after_doing has an anchor.
  async function captureBaseRef(): Promise<string | undefined> {
    try {
      const result = await $`git rev-parse HEAD`
        .cwd(projectDir)
        .quiet()
        .nothrow();
      const rev = result.stdout.toString().trim();
      return rev || undefined;
    } catch {
      return undefined;
    }
  }

  // (D142) Run the base through the trust guard once per task window and
  // memoize the judgment (see the SNAP_BASE fields above).
  async function resolvedSnapshotBase(): Promise<string | undefined> {
    if (!snapBaseResolvedDone) {
      snapBaseResolved = await resolveSnapshotBase(
        $,
        projectDir,
        envCache.TASK_BASE_REF,
        envCache.TASK_BASE_REF_TRUSTED === "1",
      );
      snapBaseResolvedDone = true;
    }
    return snapBaseResolved;
  }

  // (D142) Rewrite TASK_BASE_REF AFTER the ## before_doing section has run. The
  // section's `git pull` moves HEAD, so a base captured at claim time (before
  // the section) anchors the after_doing diff at the PRE-pull commit and the
  // snapshot spans another clone's pulled work (the D132/W1678 incident). Runs
  // regardless of the section's exit code — the claim already succeeded, and a
  // partially-run section still leaves HEAD more accurate than the pre-pull
  // value. Stamps TASK_BASE_REF_TRUSTED so resolveSnapshotBase's branch-point
  // rule does not second-guess a base this capture wrote (the task branch point
  // by construction). Skips silently when HEAD is unresolvable (not a git repo)
  // — the claim block already left the cache with no inherited base.
  async function finalizeBeforeDoing(): Promise<void> {
    const baseRef = await captureBaseRef();
    if (!baseRef) return;
    envCache.TASK_BASE_REF = baseRef;
    envCache.TASK_BASE_REF_TRUSTED = "1";
    await writeEnvCache(projectDir, envCache);
  }

  // (W2530) Download a proven claim's attachments into
  // .stride/attachments/<STEM>/ — the port of stride-hook.sh, which calls
  // download_task_attachments after finalize_before_doing. Runs AFTER the
  // ## before_doing section, so a download of up to 120 s never delays it, and
  // on both of that route's exits. `task` is the claim's own `.data` (never the
  // canonical file), or null when this call proved no task. Never fatal.
  async function downloadClaimedAttachments(
    task: Record<string, unknown> | null,
  ): Promise<void> {
    if (!task) return;
    try {
      await downloadAttachments(projectDir, task);
    } catch {
      // never fatal: downloadAttachments does not throw, this is belt and braces
    }
  }

  // Remove a stale .stride-changed-files.json from a prior task so the new
  // task's after_doing capture starts from a clean slate.
  async function clearStaleSnapshot(): Promise<void> {
    try {
      await Bun.file(snapshotPath).unlink();
    } catch {
      // File didn't exist — that's the expected path
    }
  }

  // (W1094) Remove a stale .stride-diff-upload-state from a prior task — a
  // leftover 2xx would otherwise suppress the new task's before_review
  // self-heal retry.
  const uploadStatePath = `${projectDir}/.stride-diff-upload-state`;
  async function clearDiffUploadState(): Promise<void> {
    try {
      await Bun.file(uploadStatePath).unlink();
    } catch {
      // File didn't exist — that's the expected path
    }
  }

  // (W1496) Lazily rehydrate the env cache from disk after a plugin restart.
  // Only fires when the in-memory cache is empty; a populated cache always
  // wins. Mirrors the bash hook's source-the-cache-every-invocation pattern.
  async function loadEnvCacheIfEmpty(): Promise<void> {
    if (Object.keys(envCache).length > 0) return;
    envCache = await readEnvCache(projectDir);
  }

  // Write the changed-files snapshot after after_doing succeeds, then
  // fire-and-forget PUT it to the Stride server (G162 + G174). (W2997) The
  // on-disk snapshot is deleted after a 2xx PUT and kept after a failure so
  // the before_review retry still has it; a no-review task captures and sends
  // nothing at all.
  async function finalizeAfterDoing(command: string): Promise<void> {
    await loadEnvCacheIfEmpty();
    // PUT target: the task id preferentially resolved from the /complete
    // command URL (D127) — authoritative even when the env cache is stale or
    // corrupt — falling back to the claim env cache's TASK_ID only when the URL
    // carries no id. Resolved FIRST because the W2997 no-review gate needs it.
    const taskId = taskIdFromCommand(command) ?? envCache.TASK_ID;
    // (W2997, port of stride W2993) A task that needs no review sends no diff:
    // no base resolution, no capture, no snapshot file (remove one an earlier
    // attempt left), no PUT and no upload-state record. The flag comes only
    // from the server-written env cache, and an absent flag means upload.
    if (taskSkipsDiffUpload(taskId, envCache)) {
      await clearStaleSnapshot();
      return;
    }
    // (D142) Resolve the base through the trust guard once per task window (see
    // resolvedSnapshotBase) so an inherited/stale base never anchors the diff at
    // another clone's pulled work, and an after_doing `git push` cannot empty
    // the snapshot by advancing origin/main past a correct base.
    const snapBase = await resolvedSnapshotBase();
    let snapshot: { path: string; diff: string }[] = [];
    try {
      snapshot = await captureChangedFiles($, projectDir, snapBase);
      await Bun.write(snapshotPath, JSON.stringify(snapshot, null, 2) + "\n");
    } catch {
      // Best-effort — never throw from the capture path
    }

    // PUT prerequisites: the task id above, plus URL + token resolved from
    // $projectDir/.stride_auth.md (primary, D54) with the intercepted
    // /complete command literals as the back-compat fallback. Missing any of
    // them is a silent no-op (the on-disk snapshot remains the fallback for
    // older servers). (W2997) A 2xx deletes the snapshot inside the helper.
    const apiBase = await resolveStrideApiUrl(projectDir, command);
    const token = await resolveStrideApiToken(projectDir, command);
    const httpCode = await putChangedFiles(
      apiBase,
      token,
      taskId,
      snapshot,
      snapshotPath,
    );
    // (W1094) Record the outcome after every actual PUT attempt so the
    // before_review self-heal can verify it on a fresh budget. A skipped PUT
    // (null — missing prerequisites) deliberately records nothing: missing
    // state means "no healthy upload on record" and the retry re-checks the
    // same prerequisites itself. (D142) The resolved base rides along so the
    // self-heal reuses this task window's judgment instead of re-resolving
    // against origin refs the section's own push may have moved.
    if (httpCode !== null && taskId) {
      await recordDiffUploadState(projectDir, taskId, httpCode, snapBase);
    }
  }

  // (W1094) Self-heal for the changed_files upload. The after_doing gate can
  // burn the whole hook budget, killing the process before or during the
  // snapshot PUT — or the PUT itself returned non-2xx. before_review (the
  // tool.execute.after pass on the same /complete call) runs on a FRESH budget,
  // so it verifies the recorded outcome and re-captures + re-PUTs when no
  // healthy upload is on record for the current task. Best-effort: never throws.
  async function selfHealChangedFilesUpload(
    command: string,
    hookEnv: EnvCache = {},
  ): Promise<void> {
    await loadEnvCacheIfEmpty();
    // (D127) Prefer the id from the /complete|/mark_reviewed command URL over
    // the env cache, so a stale cache can't self-heal the wrong task; the
    // env-cache TASK_ID remains the fallback when the URL carries no id.
    const taskId = taskIdFromCommand(command) ?? envCache.TASK_ID;
    if (!taskId) return;

    // (W2997, port of stride W2993) No diff for a no-review task. Not
    // optional: the skipped finalize wrote no upload-state record, and a
    // missing record otherwise reads as a failed upload, so the retry below
    // would capture and send the diff anyway. The server's before_review hook
    // env overrides the cache (as in the stride plugin), so a cached `false`
    // with a server `true` still uploads — the server decides.
    if (taskSkipsDiffUpload(taskId, { ...envCache, ...hookEnv })) return;

    // Healthy 2xx recorded for THIS task → do not re-upload (snapshot semantics
    // anchor at after_doing time; avoid pointless API load). Short-circuit
    // BEFORE resolving credentials so a healthy state never reads them.
    const state = await readDiffUploadState(projectDir);
    if (state && state.taskId === taskId && /^2/.test(state.httpCode)) return;

    const apiBase = await resolveStrideApiUrl(projectDir, command);
    const token = await resolveStrideApiToken(projectDir, command);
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
            $,
            projectDir,
            envCache.TASK_BASE_REF,
            envCache.TASK_BASE_REF_TRUSTED === "1",
          );
    // Re-capture against the resolved base ref and re-PUT.
    let snapshot: { path: string; diff: string }[] = [];
    try {
      snapshot = await captureChangedFiles($, projectDir, snapBase);
      await Bun.write(snapshotPath, JSON.stringify(snapshot, null, 2) + "\n");
    } catch {
      // Best-effort — never throw from the capture path
    }
    const httpCode = await putChangedFiles(
      apiBase,
      token,
      taskId,
      snapshot,
      snapshotPath,
    );
    if (httpCode !== null) {
      await recordDiffUploadState(projectDir, taskId, httpCode, snapBase);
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
        await markDiffUploadUnresolved(projectDir);
      }
    }
  }

  async function readStrideMd(): Promise<string | null> {
    const path = `${projectDir}/.stride.md`;
    try {
      const file = Bun.file(path);
      if (await file.exists()) {
        return await file.text();
      }
    } catch {
      // File not found or unreadable
    }
    return null;
  }

  async function executeCommands(
    hookName: HookName,
    commands: string[],
    extraEnv?: EnvCache,
    // (W3285, port of stride W3280) The section reports its outcome when set.
    outcome?: HookOutcomeRequest,
  ): Promise<HookResult> {
    await loadEnvCacheIfEmpty();
    // (D95) The env cache rides the child environment, never shell text, so
    // user-controlled values (e.g. task titles) cannot inject shell syntax.
    // process.env is filtered because undefined values are not env data.
    // (W1497) extraEnv is the server-supplied entry for THIS hook — applied
    // last so server values win, ephemeral so it never touches envCache.
    // (D520) after_doing runs before the call, so no reply names it: HOOK_NAME
    // is set here for every section.
    const childEnv: Record<string, string> = {};
    for (const [k, v] of Object.entries(process.env)) {
      if (v !== undefined) childEnv[k] = v;
    }
    Object.assign(childEnv, envCache, { HOOK_NAME: hookName }, extraEnv ?? {});

    // (W3285) started is awaited before the first command, so it spends none of
    // the section's own budget; finished or failed is awaited before the result
    // returns, so it lands before a blocking failure reaches the agent.
    const report = outcome ? await startHookOutcome(heartbeatDeps(), outcome) : null;

    // (W1495) Execution — sh -c per line, section budget, group-kill on
    // expiry — lives in hook-exec.ts.
    const result = await executeHookCommands(hookName, commands, {
      cwd: projectDir,
      env: childEnv,
      budgetMs: resolveHookTimeoutMs(hookName, hookTimeoutsMs),
      killGraceMs,
      // (W3253) No tool call happens while a section runs, so heartbeat
      // between its commands (never before the first) when one is due.
      // (W3265) after_review and after_goal name their activity in the signal.
      beforeCommand: () =>
        fireHeartbeat(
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
  function formatHookResultJson(result: HookResult): string {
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

  // (W793/W1638) Run the local `## after_goal` section with the given hook env
  // and emit its structured HookResult to stdout for the agent to forward via
  // PATCH /api/tasks/:goal_id/after_goal. An empty or absent section is a
  // silent no-op (back-compat — the server's grace-window worker promotes the
  // goal). Shared by the fast path (file/output detection) and the W1638
  // fresh-GET reliability fallback, so `## after_goal` runs at most once per
  // completion regardless of which detector fired.
  async function runAfterGoalSection(
    strideMd: string,
    extraEnv: EnvCache,
    toolOutput: unknown,
  ): Promise<void> {
    const agCommands = parseStrideMd(strideMd, "after_goal");
    if (agCommands.length === 0) return;
    const agResult = await executeCommands("after_goal", agCommands, extraEnv);
    const text = formatHookResultJson(agResult);
    process.stdout.write(text + "\n");
    // (D520) The agent forwards this result, passed or failed.
    tellAgent(toolOutput, text);
  }

  // (W2152) Advisory-continuation state, per plugin instance.
  //
  // `advisoryInFlight` is set SYNCHRONOUSLY before the first await: two
  // session.idle events in one tick would otherwise both read count 0 from
  // disk and both prompt. `advisoryMemCounts` mirrors the on-disk counter so a
  // counter file removed mid-session (an `after_doing` `git clean -xdf` is not
  // hypothetical) cannot turn a bounded advisory into a self-driven prompt loop
  // — this mechanism re-triggers itself, so that is a runaway, not a hiccup.
  const advisoryInFlight = new Set<string>();
  const advisoryMemCounts = new Map<string, number>();

  // (W2302) Stale-install notice, once per plugin instance (one OpenCode run).
  //
  // The lookup starts here and is never awaited: session start and every tool
  // call proceed at full speed whether or not GitHub answers. When it settles
  // with a line, the first ordinary tool result after that carries it, and the
  // flag makes sure no later one does. No Stride API reply is ever used as the
  // carrier -- this plugin and the agent both parse those as JSON. "Once" is
  // per OpenCode process, so the carrier can be a subagent's tool result.
  let versionNotice: string | null = null;
  let versionNoticeSettled = false;
  let versionNoticeDone = false;
  try {
    if (versionCheckEnabled(process.env)) {
      checkPluginCurrent({
        fetch:
          versionCheck?.fetch ??
          (((...args: Parameters<typeof globalThis.fetch>) =>
            globalThis.fetch(...args)) as typeof globalThis.fetch),
        readPackageJson: versionCheck?.readPackageJson,
        timeoutMs: versionCheck?.timeoutMs,
      }).then(
        (line) => {
          versionNotice = line;
          versionNoticeSettled = true;
        },
        () => {
          versionNoticeSettled = true;
        },
      );
    } else {
      versionNoticeDone = true;
    }
  } catch {
    versionNoticeDone = true;
  }

  function deliverVersionNotice(toolInput: unknown, toolOutput: unknown): void {
    try {
      if (versionNoticeDone || !versionNoticeSettled) return;
      if (versionNotice === null) {
        versionNoticeDone = true;
        return;
      }
      // Not a usable carrier: wait for the next tool result, flag unspent.
      if (isStrideApiCall(toolInput) || !hasTextOutput(toolOutput)) return;
      toolOutput.output = `${toolOutput.output}\n\n${versionNotice}`;
      versionNoticeDone = true;
    } catch {
      // Advisory only: a failure here must never touch the tool call.
    }
  }

  // (W3253, port of stride W3189) Hand a pending stop notice to the model once,
  // by appending stride's fixed text to this tool's result. OpenCode has no
  // PostToolUse JSON channel, so the result text is the carrier, as for the
  // version notice. A Stride API call (whose reply is parsed as JSON) or a
  // result with no text is not a usable carrier: the notice stays on disk for
  // the next one. Runs before the due and opt-out checks of the heartbeat.
  function deliverStopNotice(toolInput: unknown, toolOutput: unknown): void {
    try {
      if (isStrideApiCall(toolInput) || !hasTextOutput(toolOutput)) return;
      const text = takeStopNotice(projectDir);
      if (text === null) return;
      toolOutput.output = `${toolOutput.output}\n\n${text}`;
    } catch {
      // never fatal to the tool call
    }
  }

  return {
    // (W2152) Loop continuation — advisory, OFF unless STRIDE_OPENCODE_ADVISORY
    // is explicitly enabled.
    //
    // NOT a gate. This runtime dispatches the event hook as
    // `void hook["event"]?.(...)` inside a synchronous Effect.sync
    // (packages/opencode/src/plugin/index.ts:259), discarding whatever we
    // return, while every other hook goes through Plugin.trigger and is
    // awaited. So nothing here can refuse a stop; when enabled this STARTS A
    // NEW TURN after the old one already ended. See the CHANGELOG entry.
    //
    // The try/catch is not decoration: because the dispatch is `void` with no
    // .catch, an escaping rejection becomes an unhandled rejection in the host
    // process rather than a no-op.
    event: async ({ event }: { event: { type?: string; properties?: Record<string, unknown> } }) => {
      noteChildSession(event);
      const sessionId =
        typeof event?.properties?.sessionID === "string" ? event.properties.sessionID : "";
      // Tracks whether THIS invocation made the reservation. Releasing
      // unconditionally in the finally would let any early return -- a bounced
      // concurrent idle, or any other event carrying a sessionID -- clear a
      // reservation still held by an in-flight invocation, after which a later
      // idle reserves afresh and two decides run concurrently on one budget.
      let reserved = false;
      try {
        if (event?.type !== "session.idle") return;
        if (!advisoryEnabled(process.env)) return;
        if (typeof client?.session?.promptAsync !== "function") return;
        if (!sessionId) return;
        // Reserved synchronously, before any await.
        if (advisoryInFlight.has(sessionId)) return;
        advisoryInFlight.add(sessionId);
        reserved = true;

        const decision = await decideAdvisoryContinuation({
          projectDir,
          sessionId,
          fetch: ((...args: Parameters<typeof globalThis.fetch>) =>
            globalThis.fetch(...args)) as typeof globalThis.fetch,
          memCounts: advisoryMemCounts,
        });
        if (!decision.inject) return;

        await client.session.promptAsync({
          path: { id: sessionId },
          query: { directory: projectDir },
          body: { parts: [{ type: "text", text: decision.text, synthetic: true }] },
        });
      } catch {
        // The budget stays spent on a delivery failure: retrying is how a
        // bounded mechanism becomes unbounded, and the cost is one missed
        // advisory.
        try {
          process.stderr.write(
            "stride: advisory continuation could not be delivered; continuing\n",
          );
        } catch {
          // best effort
        }
      } finally {
        if (reserved) advisoryInFlight.delete(sessionId);
      }
    },

    "tool.execute.before": async (input, output) => {
      // (W3253) The heartbeat goes first, before any early return, and reads
      // neither argument. Fire-and-forget. (W3265) Only the top-level
      // sessionID is read, for the session signal's key.
      noteSessionKey(input);
      fireHeartbeat();

      // --- Skill-activation gate ---
      // Block direct activation of internal Stride sub-skills unless the
      // stride-workflow orchestrator wrote the activation marker. Non-skill
      // tool calls and non-Stride skills fall through to the bash hook below.
      const toolName = extractToolName(input);
      const toolArgs = extractToolArgs(input, output);
      if (toolName) {
        const gateResult = gateToolCall(toolName, toolArgs, projectDir);
        if (gateResult !== "allow") {
          throw new Error(JSON.stringify(gateResult));
        }
      }

      // (W3334) A subagent dispatch's started event, once the gate let it run.
      fireAgentStep("pre", input, output);

      // Extract command from tool input
      const command = extractCommand(input, output);
      if (!command) return;

      const hookName = detectHook("before", command);
      if (!hookName) return;

      const strideMd = await readStrideMd();
      if (!strideMd) return;

      const commands = parseStrideMd(strideMd, hookName);
      // (W3285) after_doing's outcome posts and complete started share one
      // 2-second budget for this run.
      const stepBudget = newStepBudget();
      // after_doing fires on PreToolUse-for-/complete; even when the user's
      // .stride.md has no after_doing commands, we still need to write the
      // diff snapshot so the upcoming /complete curl picks it up inline.
      if (commands.length === 0) {
        if (hookName === "after_doing") {
          await finalizeAfterDoing(command);
          await sendCompleteStarted(command, stepBudget);
        }
        return;
      }

      // (W1093) Early per-file diff snapshot — capture and upload BEFORE the
      // gate commands run, so a slow or timed-out after_doing gate can't kill
      // the process before the diff upload completes. Gated on hookName so it
      // stays inert for non-after_doing hooks. The post-loop call below remains
      // as a refresh once the gate commands succeed (they may change files).
      if (hookName === "after_doing") {
        await finalizeAfterDoing(command);
      }

      // Only a completion naming the cached task reports after_doing.
      const target = hookName === "after_doing" ? completeTarget(command) : null;
      const result = await executeCommands(
        hookName,
        commands,
        undefined,
        target === null ? undefined : { hook: "after_doing", want: target, budget: stepBudget },
      );

      if (result.status === "failed") {
        // Throw to block the tool call (like exit 2 in bash hooks)
        throw new Error(
          JSON.stringify({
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
          }),
        );
      }

      // (W1093) Refresh the per-file diff snapshot after after_doing succeeds —
      // the gate commands may have changed files since the early pre-loop
      // capture above. Fire-and-forget PUT to the Stride server (G162 + G174).
      if (hookName === "after_doing") {
        await finalizeAfterDoing(command);
        // (W3334) after_doing passed: complete started goes out now, before
        // the completion request, never after it.
        await sendCompleteStarted(command, stepBudget);
      }
    },

    "tool.execute.after": async (input, output) => {
      deliverVersionNotice(input, output);
      // (W3253) Deliver a stop notice from an earlier 409, then heartbeat.
      deliverStopNotice(input, output);
      noteSessionKey(input);
      fireHeartbeat();
      // (W3334) A subagent dispatch's finished event. Never reads the output.
      fireAgentStep("post", input, undefined);

      const command = extractCommand(input);
      if (!command) return;

      const hookName = detectHook("after", command);
      if (!hookName) return;

      // (D517) A claim command can print other text around the reply. The
      // claim id, the hook env and the task file come only from the one reply
      // found in THIS call's own output. With no reply there, the TASK_*
      // identity still falls back to the saved response through responseText.
      // Every other command's output is read as before.
      const claim =
        hookName === "before_doing"
          ? readClaimOutput(coerceOutputText(output), readCacheIds(projectDir)?.cid ?? "")
          : null;
      const ownOutput: unknown = claim ? claim.text : output;
      let claimEnv: EnvCache = {};

      // (W1637) Persist the current response to the canonical file when it is
      // complete valid JSON — a valid current output overwrites a stale
      // prior-call file; a truncated one leaves the good file intact.
      await captureCanonicalResponse(projectDir, ownOutput);

      // (W1497/W1637) One JSON-text view of the response for every consumer
      // below — the claim-time derivation, the per-hook server env extraction,
      // and the after_goal detection + env. Prefers the canonical file (which
      // the API curl tee'd in full) over the harness-truncatable `output`,
      // falling back to the raw output when no file is present.
      const responseText = await preferCanonicalResponseText(projectDir, ownOutput);

      // (W2530) The claimed task whose attachments this call downloads. Per
      // call, never plugin-scoped, so no other call's task can reach it.
      let claimedForAttachments: Record<string, unknown> | null = null;

      // (W2150) A claim opens a new task window, so the previous completion's
      // loop-state record is stale. Cleared unconditionally on ANY command
      // matching the claim URL — success or failure — mirroring stride-hook.sh.
      // Deliberately OUTSIDE the `&& output` guard below: a claim whose output
      // the harness dropped must still invalidate the record, or a stale
      // completion survives into the next task window.
      if (hookName === "before_doing") {
        await clearLoopState(projectDir);
        // (W2152) A claim opens a new task window, so the advisory budget for
        // the previous completion is moot. Same unconditional-on-any-claim
        // placement as the clear above.
        resetInjectionCounter(projectDir);
        advisoryMemCounts.clear();
      }

      // Cache environment variables from claim response
      if (claim && output) {
        let envExtracted = false;
        if (responseText) {
          // (W1496) Fresh assignment, not a merge — a prior task's leftover
          // fields must not survive into the new claim (mirrors the bash
          // hook's truncating rewrite of .stride-env-cache on claim). This also
          // strips any inherited TASK_BASE_REF / TASK_BASE_REF_TRUSTED — the
          // claim writes IDENTITY only; finalizeBeforeDoing writes the base
          // AFTER the ## before_doing section's `git pull` (D142/D132).
          envCache = { ...extractEnvFromResponse(responseText) };
          envExtracted = true;
        } else {
          await loadEnvCacheIfEmpty();
        }
        // (D142) A claim opens a new task window: reset the once-per-window
        // snapshot-base memoization so the next after_doing re-resolves.
        snapBaseResolvedDone = false;
        snapBaseResolved = undefined;
        // (W1497) Merge the server's before_doing hook env over the derived
        // task-record values — the server is the source of truth on
        // collision. HOOK_NAME stays out of the cache: persisting it would
        // deliver a stale routing value to later hooks (it still reaches
        // before_doing commands ephemerally via extraEnv below).
        // (D517) Only from this claim's own proven reply, never `responseText`.
        const provenEnv = claimHookEnv(claim.text, envCache.TASK_ID);
        claimEnv = provenEnv ?? {};
        const { HOOK_NAME: _ephemeralHookName, ...persistable } = claimEnv;
        Object.assign(envCache, persistable);
        // (W3253, port of stride W3188) TASK_CLAIM_ID from the claim response's
        // ROOT `claim_id`, a sibling of `data` and `hook`. Read from THIS call's
        // own output, never `responseText` (canonical-file-first, the D226
        // trap), and only when the response's `data.id` is the task TASK_ID
        // names. Anything else writes no key, so a server hook env can never
        // supply one and an older server's claim gets no heartbeat.
        delete envCache.TASK_CLAIM_ID;
        const claimId = plainClaimId(peelPayloadRoot(claim.text)?.claim_id);
        if (provenEnv !== null && claimId !== null) {
          envCache.TASK_CLAIM_ID = String(claimId);
        }
        // Clear any stale changed-files snapshot and upload-state from a prior
        // task (W1094 — a stale 2xx would suppress the new task's self-heal).
        await clearStaleSnapshot();
        await clearDiffUploadState();
        // (W1496) Persist the fully-populated cache so a host restart between
        // claim and complete doesn't lose TASK_ID/TASK_BASE_REF. Overwrites
        // any prior task's cache file. Gated on a successful extraction so a
        // claim with no readable response can't persist a stale prior-task
        // cache that was previously memory-only.
        if (envExtracted) {
          await writeEnvCache(projectDir, envCache);
          // (W3334, port of stride W3273) claim finished, in the background,
          // only when this claim's own response proved the task and its claim
          // id (TASK_CLAIM_ID is written only then).
          if (envCache.TASK_ID && envCache.TASK_CLAIM_ID) {
            try {
              const pending = postStepClaim(heartbeatDeps(), envCache.TASK_ID, envCache.TASK_CLAIM_ID);
              if (pending) pending.then(undefined, () => {});
            } catch {
              // never fatal
            }
          }
        } else if (readCacheIds(projectDir)?.cid) {
          // (D517) Nothing named a task, so the cached identity stays, but an
          // earlier claim's id must not go on sending heartbeats.
          await writeEnvCache(projectDir, envCache);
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
          await writeTaskFile(projectDir, claimed);
          // (W2530) The attachment list comes from this same own-output
          // object, for the same D226 reason; the download itself waits
          // until the ## before_doing section has run.
          claimedForAttachments = claimed;
        }
        // (D517) Tell the agent, in the tool result's text, when this claim
        // ends without its id on disk, where the heartbeat reads it. An older
        // server sends no id and a refused claim has nothing to report on.
        if (claim.kind === "reply" || claim.kind === "unreadable") {
          const saved = envCache.TASK_CLAIM_ID;
          if (saved === undefined || readCacheIds(projectDir)?.cid !== saved) {
            tellAgent(output, CLAIM_WARNING);
          }
        }
      }

      // (W1094) Changed-files upload self-heal — runs on the FRESH before_review
      // budget and re-uploads the snapshot when no healthy 2xx is on record for
      // the current task. Placed before the .stride.md early-return so it runs
      // even when there is no before_review section to execute.
      if (hookName === "before_review") {
        await selfHealChangedFilesUpload(
          command,
          extractHookEnvFromResponse(responseText, "before_review"),
        );
      }

      // (W2150) Record the loop state for a successful completion — the fleet
      // contract at .stride/.loop-state.json that stride's Stop gate reads out
      // of a shared checkout. Placed after the self-heal and before the primary
      // section, mirroring stride-hook.sh.
      // (W3285) The task a needs_review completion left held for review: only
      // that run reports before_review.
      let reviewHeldTid = "";
      if (hookName === "before_review") {
        try {
          // Tier 1 is THIS call's own output, NOT `responseText`:
          // preferCanonicalResponseText is canonical-file-first, and that file
          // survives across calls, so on a truncated or 422 completion it still
          // holds the previous CLAIM payload — which carries both fields and
          // would record a completion that never happened (D226).
          let fieldsSource = coerceOutputText(output);
          let fields = loopStateFieldsFrom(fieldsSource);
          if (
            !fields &&
            canonicalBelongsToCompletion(responseText, taskIdFromCommand(command))
          ) {
            fieldsSource = responseText;
            fields = loopStateFieldsFrom(responseText); // Tier 2, guarded
          }
          if (!fields && isUnparsableBody(coerceOutputText(output))) {
            // Mirrors stride-hook.sh: announce only a genuine parse failure,
            // never a 422 and never an absent body.
            process.stderr.write(
              "stride: completion response was unparsable; no loop state recorded\n",
            );
          }
          if (fields && loopStateSafe(fields.identifier)) {
            const sid = extractSessionId(input);
            await writeLoopState(projectDir, {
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
            recordCompletedClaim(projectDir, completed);
            await removeTaskFile(projectDir, completed);
            // (W2530) The attachments directory shares the task file's
            // proven-completion lifetime: a 422 or unproven body removes
            // nothing, because a retried completion may still need it.
            await removeAttachments(projectDir, completed);
          }
        } catch {
          // Never fatal to the already-succeeded /complete. coerceOutputText
          // JSON.stringify's a host-supplied object and can throw on a cycle.
        }
      }

      const strideMd = await readStrideMd();
      if (!strideMd) {
        // (D142) No .stride.md means no ## before_doing section to run, so
        // capturing the base now IS the post-section capture.
        if (hookName === "before_doing") {
          await finalizeBeforeDoing();
          await downloadClaimedAttachments(claimedForAttachments);
        }
        return;
      }

      const commands = parseStrideMd(strideMd, hookName);
      let primarySucceeded = true;

      if (commands.length > 0) {
        // (W1497) Deliver the server-supplied entry for THIS hook ephemerally.
        // hookName here is only before_doing/before_review/after_review, so
        // the after_goal entry can never reach primary commands.
        const result = await executeCommands(
          hookName,
          commands,
          claim ? claimEnv : extractHookEnvFromResponse(responseText, hookName),
          /^[0-9]{1,18}$/.test(reviewHeldTid)
            ? { hook: "before_review", want: reviewHeldTid, review: true, budget: newStepBudget() }
            : undefined,
        );
        if (result.status === "failed") {
          primarySucceeded = false;
          // (W1495) Distinguish a timeout from an ordinary failure, mirroring
          // the bash hook's dual stderr phrasing.
          if (result.timed_out) {
            process.stderr.write(
              `Stride ${hookName} hook command ${(result.command_index ?? 0) + 1}/${commands.length} timed out after ${Math.ceil((result.budget_ms ?? 0) / 1000)}s budget: ${result.failed_command}\n`,
            );
          } else {
            process.stderr.write(
              `Stride ${hookName} hook failed: ${result.failed_command}\n`,
            );
          }
          if (result.stderr) {
            process.stderr.write(result.stderr + "\n");
          }
          // (D520) The section ran after the call, so it cannot be stopped; the
          // agent gets the same JSON a failing after_doing throws.
          tellAgent(output, formatHookResultJson(result));
        }
      }
      // commands.length === 0 is treated as success (primary section was an
      // empty no-op — matches the original behavior at the pre-W793 early
      // return for that branch).

      // (D142) Capture TASK_BASE_REF only now — AFTER the ## before_doing
      // section ran its `git pull` — so the base is the post-pull branch point.
      // Runs even when the section failed (the claim already succeeded and a
      // partially-run section still leaves HEAD more accurate than the pre-pull
      // value). No-op for every other hook route.
      if (hookName === "before_doing") {
        await finalizeBeforeDoing();
        await downloadClaimedAttachments(claimedForAttachments);
      }

      // (W1638) The after_goal reliability fallback below is keyed off the
      // claim-cached TASK_ID. Resolve it HERE, before the after_review cleanup
      // wipes envCache (memory + disk) — otherwise a truncated last-child
      // /mark_reviewed would clear TASK_ID out from under the fallback and the
      // guarantee could never fire on the after_review path.
      const afterGoalEligible =
        primarySucceeded &&
        (hookName === "before_review" || hookName === "after_review");
      let afterGoalTaskId: string | undefined;
      if (afterGoalEligible) {
        await loadEnvCacheIfEmpty();
        afterGoalTaskId = envCache.TASK_ID;
      }

      // Clean up env cache and snapshot after the final hook in the lifecycle.
      // Runs regardless of primary success/failure (matches pre-W793 behavior
      // where the cleanup at lines 348-352 fired before the failure-logging
      // block at 354-360).
      if (hookName === "after_review") {
        envCache = {};
        await clearStaleSnapshot();
        await clearDiffUploadState();
        // (W1496) Remove the persisted cache too, so the cleared in-memory
        // state can't be rehydrated from disk. (The bash hook's after_goal
        // carve-out — keeping the cache when after_goal was just routed — is
        // out of scope here; opencode has always cleared unconditionally.)
        await clearEnvCache(projectDir);
      }

      // --- After-goal routing (W793 / mirrors stride v1.17.1 W504) ---
      // When /complete or /mark_reviewed finishes a goal's last child, run the
      // local `## after_goal` section as a blocking hook and write its
      // structured result to stdout for the agent to forward via
      // PATCH /api/tasks/:goal_id/after_goal. We do NOT throw — the primary curl
      // has already returned, so blocking would have no effect. Two independent
      // detectors feed one execution (`## after_goal` runs at most once).
      // `afterGoalEligible` and `afterGoalTaskId` were resolved above, before the
      // after_review cleanup, so the fallback survives on the /mark_reviewed path.

      // Fast path (W793/W1637): the after_goal entry present in the file-first
      // response — zero extra network cost. Detect against `responseText`, not
      // the raw `output` (a truncated output can drop the entry the canonical
      // file still carries; coerceOutputText passes the string through so
      // peeling behaves identically). GOAL_* rides the entry env, delivered
      // here and only here — never merged into envCache.
      let afterGoalHandled = false;
      if (afterGoalEligible && responseHasAfterGoal(responseText)) {
        await runAfterGoalSection(
          strideMd,
          extractHookEnvFromResponse(responseText, "after_goal"),
          output,
        );
        afterGoalHandled = true;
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
      if (afterGoalEligible && !afterGoalHandled) {
        // TASK_ID captured before the after_review cleanup (see above) so this
        // survives on both /complete and /mark_reviewed.
        const taskId = afterGoalTaskId;
        if (taskId) {
          const apiBase = await resolveStrideApiUrl(projectDir, command);
          const token = await resolveStrideApiToken(projectDir, command);
          const status = await getAfterGoalStatus(apiBase, token, taskId);
          if (status?.armed) {
            // GOAL_* rides the fresh result's env. GOAL_ID falls back to the
            // result's goalId when the server omits it from the hook env
            // (mirrors the bash hook's parent_id fallback).
            const agEnv: EnvCache = { ...status.env };
            if (!agEnv.GOAL_ID && status.goalId) agEnv.GOAL_ID = status.goalId;
            await runAfterGoalSection(strideMd, agEnv, output);
          }
        }
      }
    },
  };
};

// OpenCode takes only this object from the module. With a bare function as the
// default it calls every export as a plugin, and refuses to load a module that
// exports anything else, which this one does. A plugin loaded from a path must
// name its id. ./plugin is the entry package.json names and re-exports this
// object alone; the default stays here too for an opencode.json that names
// src/index.ts by path.
export default { id: "stride", server: StridePlugin };
