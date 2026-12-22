// (W3334) The step events — the port of stride 1.97.0 (W3273, W3274). The
// contract is sections 21 to 26 of stride/docs/porting-live-reporting.md and the
// reference is stride_step_post, stride_step_post_claim,
// stride_step_post_complete and stride_agent_step_main in
// stride/hooks/stride-hook.sh.
//
// While a task is claimed the plugin tells the server which workflow step the
// agent is in, on the heartbeat's route, POST <API URL>/api/tasks/<id>/activity:
//
//   - {"step":"claim","state":"finished"} after a claim whose own response
//     proved the task and carried a claim_id, in the background;
//   - {"step":"complete","state":"started"} plus one skipped event per
//     undispatched explorer, planner, implementation or reviewer step, once
//     ## after_doing has passed and before the completion request goes out,
//     awaited (bounded) so it lands while the claim is still held;
//   - {"step":"explorer"|"planner"|"reviewer","state":"started"} before a
//     subagent dispatch through OpenCode's `task` tool, and
//     {...,"state":"finished","duration_ms":N} after it returns.
//
// (W3285, port of stride W3280; section 24) While the claim is held, the
// after_doing section and, on a completion that waits for review, the
// before_review section also report what they did, one event per request:
// started, then finished or failed, with the attempt number. Never any output:
// a failed event carries only the command line, cut to 200 code points. The
// code and its reference functions are in src/hook-outcome.ts. No hook step is ever
// sent as skipped, and before_doing and after_review are never sent at all:
// the server refuses a whole request holding one with 422.
//
// FROM A DISPATCH ONLY TWO VALUES ARE READ: the `subagent_type` argument and
// the tool call's `callID`, each checked against a fixed charset. The prompt
// and description can carry task text or a token; nothing here reads them.
// The call id names local files only and is never sent.
//
// Never fatal: every exported entry point swallows its own errors and never
// throws, and every post has the heartbeat's 2-second limit.

import {
  existsSync,
  lstatSync,
  mkdirSync,
  openSync,
  closeSync,
  readFileSync,
  readdirSync,
  renameSync,
  unlinkSync,
} from "node:fs";
import { join } from "node:path";
import {
  ENV_CACHE,
  HEARTBEAT_TIMEOUT_MS,
  STRIDE_MD,
  buildBody,
  isClaimed,
  liveReportingEnvOff,
  liveReportingFileOff,
  postHeartbeat,
  readAuth,
  readCacheIds,
  stateDir,
  writeAtomic,
  type CacheIds,
  type HeartbeatDeps,
  type PostOptions,
  type PostOutcome,
} from "./heartbeat";

/** The workflow_steps names a skipped event may carry: the steps the server accepts. */
export const STEP_EVENT_NAMES: readonly string[] = [
  "explorer",
  "planner",
  "implementation",
  "reviewer",
];
/** The six reason codes a skipped event may carry; any other is left out. */
export const STEP_REASON_CODES: readonly string[] = [
  "decision_matrix_skip",
  "ran_inline",
  "hook_body_empty",
  "subsumed_by_task_spec",
  "folded_into_prior_step",
  "matrix_deviation",
];
/** With complete started, a request holds at most 20 events. */
export const MAX_SKIPPED = 19;
/** A skipped event's reason is cut to this many code points, as the server counts. */
export const REASON_MAX_CODE_POINTS = 200;
/** The server takes duration_ms in 0..2147483647. */
export const DURATION_MAX = 2_147_483_647;

const SUBAGENT_TYPE_SHAPE = /^[A-Za-z0-9:_.-]{1,64}$/;
const CALL_ID_SHAPE = /^[A-Za-z0-9_-]{1,64}$/;
const IDENTIFIER_SHAPE = /^[A-Za-z0-9_-]{1,64}$/;
const SENT = ".step-sent.";
const AGENT_STEP = ".agent-step.";
export const HOOK_ATTEMPT = ".hook-attempt.";
/** The foreground posts of one hook run share this much time. */
export const STEP_BUDGET_MS = 2_000;
/**
 * One hook run's shared budget. `down` stops every later foreground post of the
 * run: an earlier one got no answer or left less than a second.
 */
export interface StepBudget {
  spentMs: number;
  down: boolean;
}

export function newStepBudget(): StepBudget {
  return { spentMs: 0, down: false };
}

/**
 * The step a subagent type reports, or null for any other type: exact,
 * case-sensitive matches only. OpenCode names an agent after its file in
 * agents/, so this port's own explorer and reviewer are `task-explorer` and
 * `task-reviewer`; stride's `stride:` names and the generic `Plan` subagent
 * are kept for parity with the other ports.
 */
export function agentStepName(type: string): string | null {
  switch (type) {
    case "stride:task-explorer":
    case "task-explorer":
      return "explorer";
    case "Plan":
      return "planner";
    case "stride:task-reviewer":
    case "task-reviewer":
      return "reviewer";
    default:
      return null;
  }
}

/** Clamps a duration to the server's 0..2147483647. */
export function clampDuration(ms: number): number {
  if (!Number.isFinite(ms) || ms < 0) return 0;
  return ms > DURATION_MAX ? DURATION_MAX : Math.floor(ms);
}

/** One agent step event, keys in stride's fixed order; duration only when given. */
export function agentStepEvent(step: string, state: string, durationMs?: number): string {
  let ev = `{"step":"${step}","state":"${state}"`;
  if (durationMs !== undefined) ev += `,"duration_ms":${durationMs}`;
  return `${ev}}`;
}

/** The first `max` code points of a string, as jq's `.[0:n]` slices it. */
export function cutCodePoints(text: string, max: number): string {
  const points = Array.from(text);
  return points.length <= max ? text : points.slice(0, max).join("");
}

/**
 * A JSON string as jq's tojson writes it: JSON.stringify's escaping, plus DEL
 * (0x7f) as \u007f, which jq escapes and JSON.stringify leaves bare. A lone
 * surrogate becomes U+FFFD, as jq replaces it, rather than a \uDXXX escape.
 */
export function jqString(text: string): string {
  const wellFormed = text.replace(
    /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g,
    "\uFFFD",
  );
  return JSON.stringify(wellFormed).replace(/\u007f/g, "\\u007f");
}

/**
 * The skipped events for a completion payload, as compact JSON objects joined
 * by commas, or "": one per workflow_steps entry with dispatched false whose
 * name is an accepted step, in payload order, at most MAX_SKIPPED. Keys in a
 * fixed order: step, state, reason_code (only one of the six codes), reason
 * (only a string, cut to 200 code points). stride's jq filter, written out.
 */
export function skippedEvents(payload: unknown): string {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) return "";
  const steps = (payload as { workflow_steps?: unknown }).workflow_steps;
  if (!Array.isArray(steps)) return "";
  const out: string[] = [];
  for (const entry of steps) {
    if (out.length >= MAX_SKIPPED) break;
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
    const rec = entry as Record<string, unknown>;
    if (rec.dispatched !== false || typeof rec.name !== "string") continue;
    if (!STEP_EVENT_NAMES.includes(rec.name)) continue;
    let ev = `{"step":"${rec.name}","state":"skipped"`;
    if (typeof rec.reason_code === "string" && STEP_REASON_CODES.includes(rec.reason_code)) {
      ev += `,"reason_code":"${rec.reason_code}"`;
    }
    if (typeof rec.reason === "string") {
      ev += `,"reason":${jqString(cutCodePoints(rec.reason, REASON_MAX_CODE_POINTS))}`;
    }
    out.push(`${ev}}`);
  }
  return out.join(",");
}

/**
 * The task id a completion command names, for the step post: "cache" when the
 * URL carries the documented `$TASK_ID` variable (the id is then read from the
 * env cache), the number when it carries a literal numeric id (which must then
 * match the cache), and null for anything else — an identifier such as W47,
 * another variable, or a mark_reviewed call — which sends nothing.
 */
export function completeTarget(command: string): "cache" | string | null {
  if (/\/api\/tasks\/[^/\s]*\/mark_reviewed/.test(command)) return null;
  const m = command.match(/\/api\/tasks\/([^/\s]*)\/complete/);
  if (!m) return null;
  const seg = m[1];
  if (["$TASK_ID", "${TASK_ID}", '"$TASK_ID"', '"${TASK_ID}"'].includes(seg)) return "cache";
  if (/^[0-9]{1,18}$/.test(seg)) return seg;
  return null;
}

/**
 * The subagent type of a `task` tool call, or "" when absent or outside its
 * charset. Reads the `subagent_type` key of the arguments object and nothing
 * else: never the prompt, never the description.
 */
export function readDispatchType(args: unknown): string {
  try {
    if (!args || typeof args !== "object" || Array.isArray(args)) return "";
    const v = (args as { subagent_type?: unknown }).subagent_type;
    return typeof v === "string" && SUBAGENT_TYPE_SHAPE.test(v) ? v : "";
  } catch {
    return "";
  }
}

/** The tool call id from a hook's input (`callID`), or "" when absent or outside its charset. */
export function readCallId(input: unknown): string {
  try {
    if (!input || typeof input !== "object") return "";
    const v = (input as { callID?: unknown }).callID;
    return typeof v === "string" && CALL_ID_SHAPE.test(v) ? v : "";
  } catch {
    return "";
  }
}

/**
 * The arguments object of a `task` call: the before event's `output.args`, else
 * the input's `args`, else its nested `input` (hosts differ on which they fill).
 */
export function dispatchArgs(input: unknown, output: unknown): unknown {
  try {
    const fromOutput = (output as { args?: unknown } | undefined)?.args;
    if (fromOutput && typeof fromOutput === "object") return fromOutput;
    const fromInput = (input as { args?: unknown } | undefined)?.args;
    if (fromInput && typeof fromInput === "object") return fromInput;
    return (input as { input?: unknown } | undefined)?.input;
  } catch {
    return undefined;
  }
}

/** True when .stride/ is a real directory, not a symlink. */
export function strideDirReal(root: string): boolean {
  try {
    const st = lstatSync(stateDir(root));
    return st.isDirectory() && !st.isSymbolicLink();
  } catch {
    return false;
  }
}

/**
 * Creates the sent marker for step `name` of the pair, and fails when it
 * already exists, so of two calls racing the same step only one sends it. The
 * exclusive create also fails on a planted symlink rather than following it,
 * and a symlinked .stride/ makes no marker, so no step is sent through it.
 */
export function markSent(root: string, tid: string, cid: string, name: string): boolean {
  try {
    mkdirSync(stateDir(root), { recursive: true });
    if (!strideDirReal(root)) return false;
    const fd = openSync(join(stateDir(root), `${SENT}${tid}.${cid}.${name}`), "wx");
    closeSync(fd);
    return true;
  } catch {
    return false;
  }
}

/**
 * Removes the sent markers and dispatch stamps of every task:claim pair other
 * than this one: a dispatch whose after event never fired leaves its stamp,
 * and a marker of an older claim is never needed again.
 */
export function cleanOtherPairs(root: string, tid: string, cid: string): void {
  try {
    const dir = stateDir(root);
    if (!strideDirReal(root)) return;
    const keepSent = `${SENT}${tid}.${cid}.`;
    const keepStamp = `${AGENT_STEP}${tid}.${cid}.`;
    // (W3285) Another pair's attempt files too, so a new claim counts from 1.
    const keepAttempt = `${HOOK_ATTEMPT}${tid}.${cid}.`;
    for (const name of readdirSync(dir)) {
      if (![SENT, AGENT_STEP, HOOK_ATTEMPT].some((prefix) => name.startsWith(prefix))) continue;
      if ([keepSent, keepStamp, keepAttempt].some((prefix) => name.startsWith(prefix))) continue;
      try {
        unlinkSync(join(dir, name));
      } catch {
        // best effort
      }
    }
  } catch {
    // never fatal
  }
}

/** The pair the cheap gates admit (the reference's order, before any argument is read), or null. */
export function claimedPair(deps: HeartbeatDeps, review = false): CacheIds | null {
  try {
    const { root } = deps;
    if (!existsSync(join(root, STRIDE_MD))) return null;
    if (liveReportingEnvOff(deps.env)) return null;
    if (!existsSync(join(root, ENV_CACHE))) return null;
    const ids = readCacheIds(root);
    if (!ids || !isClaimed(root, ids, review)) return null;
    if (liveReportingFileOff(readFileSync(join(root, STRIDE_MD), "utf8"))) return null;
    return ids;
  } catch {
    return null;
  }
}

interface StepPost {
  /** The task id the caller expects, or "" for any. */
  wantTid: string;
  /** The claim id the caller expects, or "" for any. */
  wantCid: string;
  /** The step named in the log lines. */
  label: string;
  /** The events list, without its brackets. */
  events: string;
  /** The sent marker's name, or null for none. */
  mark: string | null;
  /**
   * A before_review outcome after a needs_review completion: it passes the
   * completed-claim gate, and its 409 leaves no stop notice.
   */
  review?: boolean;
  /** The hook run's shared budget, for a foreground post. */
  budget?: StepBudget;
}

/**
 * One step event request, behind every gate the heartbeat has: the ids come
 * from the env cache and must match what the caller expects; a pair a 409
 * stopped or a completion recorded, an opt-out or a missing auth file sends
 * nothing. The marker is made after every gate and before the post, and a
 * failed post is never retried. Returns the in-flight post, or null when
 * nothing is sent. Never throws, never rejects.
 */
export function postStep(deps: HeartbeatDeps, p: StepPost): Promise<PostOutcome | void> | null {
  try {
    if (p.budget?.down) return null;
    const ids = claimedPair(deps, p.review);
    if (!ids) return null;
    if (p.wantTid !== "" && p.wantTid !== ids.tid) return null;
    if (p.wantCid !== "" && p.wantCid !== ids.cid) return null;
    const auth = readAuth(deps.root);
    if (!auth) return null;
    // Nothing goes out through a symlinked .stride/, marker or not.
    if (existsSync(stateDir(deps.root)) && !strideDirReal(deps.root)) return null;
    if (p.mark !== null && !markSent(deps.root, ids.tid, ids.cid, p.mark)) return null;
    // A step post names no agent (the heartbeat already does).
    const body = buildBody(ids.cid, "", deps.pluginVersion, p.events);
    const opts: PostOptions = {
      noNotice: p.review,
      limitMs: p.budget ? postLimitMs(deps, p.budget) : undefined,
    };
    return postHeartbeat(deps, ids.tid, ids.cid, body, auth, p.label, opts).catch(() => {});
  } catch {
    return null;
  }
}

/** A foreground post's limit: the whole seconds left of the budget, at most 2. */
function postLimitMs(deps: HeartbeatDeps, budget: StepBudget): number {
  const wholeSeconds = Math.min(2, Math.floor((STEP_BUDGET_MS - budget.spentMs) / 1000));
  return Math.min(deps.timeoutMs ?? HEARTBEAT_TIMEOUT_MS, wholeSeconds * 1000);
}

/**
 * A post the caller waits for, charged to the run's budget. A fetch that
 * ignores its abort is raced against a timer. No answer, or under a second
 * left, stops the run's later posts. Never throws.
 */
export async function postForeground(deps: HeartbeatDeps, p: StepPost & { budget: StepBudget }): Promise<void> {
  const limit = postLimitMs(deps, p.budget) + 250;
  const startedAt = performance.now();
  const pending = postStep(deps, p);
  if (!pending) return;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const guard = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, limit);
    (timer as { unref?: () => void }).unref?.();
  });
  try {
    const outcome = await Promise.race([pending, guard]);
    p.budget.spentMs += outcome?.elapsedMs ?? performance.now() - startedAt;
    if (!outcome?.answered || STEP_BUDGET_MS - p.budget.spentMs < 1000) p.budget.down = true;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * After a successful claim: claim finished, in the background. `tid` and `cid`
 * are the ids this claim's own response proved; the env cache must already
 * name the same pair. Markers and stamps of every other pair are removed
 * first. Never awaited by the caller.
 */
export function postStepClaim(deps: HeartbeatDeps, tid: string, cid: string): Promise<unknown> | null {
  try {
    if (!/^[0-9]{1,18}$/.test(tid) || !/^[0-9]{1,18}$/.test(cid)) return null;
    cleanOtherPairs(deps.root, tid, cid);
    return postStep(deps, {
      wantTid: tid,
      wantCid: cid,
      label: "claim",
      events: '{"step":"claim","state":"finished"}',
      mark: "claim",
    });
  } catch {
    return null;
  }
}

/**
 * The completion's workflow_steps from .stride/.outcomes-<stem>.json, the file
 * the completing skill writes and merges into the body with --slurpfile. The
 * stem is the cached TASK_IDENTIFIER when it is a plain token, else the numeric
 * id. A symlinked .stride/ or file is never read. Null when there is none.
 */
export function readOutcomes(root: string, tid: string): unknown {
  try {
    if (!strideDirReal(root)) return null;
    let ident = "";
    try {
      const cache = JSON.parse(readFileSync(join(root, ENV_CACHE), "utf8")) as Record<string, unknown>;
      if (typeof cache.TASK_IDENTIFIER === "string" && IDENTIFIER_SHAPE.test(cache.TASK_IDENTIFIER)) {
        ident = cache.TASK_IDENTIFIER;
      }
    } catch {
      ident = "";
    }
    for (const stem of [ident, tid]) {
      if (!stem) continue;
      const path = join(stateDir(root), `.outcomes-${stem}.json`);
      try {
        const st = lstatSync(path);
        if (!st.isFile() || st.isSymbolicLink()) continue;
      } catch {
        continue;
      }
      try {
        return JSON.parse(readFileSync(path, "utf8")) as unknown;
      } catch {
        return null;
      }
    }
    return null;
  } catch {
    return null;
  }
}

/**
 * Complete started and the skipped events, once ## after_doing has passed on a
 * completion call. The caller awaits it, so it reaches the server while the
 * claim is still held (a no-review task is Done once the completion succeeds,
 * and a later post would get 409). Bounded: the post has its 2-second limit,
 * and a fetch that ignores its abort is raced against a timer. Never throws.
 */
export async function postStepComplete(
  deps: HeartbeatDeps,
  command: string,
  budget: StepBudget = newStepBudget(),
): Promise<void> {
  try {
    const target = completeTarget(command);
    if (target === null) return;
    const ids = readCacheIds(deps.root);
    if (!ids) return;
    const tid = target === "cache" ? ids.tid : target;
    if (!/^[0-9]{1,18}$/.test(tid)) return;
    let events = '{"step":"complete","state":"started"}';
    const skipped = skippedEvents(readOutcomes(deps.root, tid));
    if (skipped) events += `,${skipped}`;
    await postForeground(deps, { wantTid: tid, wantCid: "", label: "complete", events, mark: "complete", budget });
  } catch {
    // never fatal
  }
}

function stampFile(root: string, tid: string, cid: string, step: string, key: string): string {
  return join(stateDir(root), `${AGENT_STEP}${tid}.${cid}.${step}.${key}`);
}

/**
 * Before a `task` tool call: for a mapped subagent type, write the start stamp
 * (milliseconds) and post `started` in the background. Every cheap gate runs
 * before the arguments are touched. Without a call id the key is `_`, the last
 * start wins and no sent marker is made. Never throws; never awaited.
 */
export function agentStepPre(deps: HeartbeatDeps, args: unknown, input: unknown): Promise<unknown> | null {
  try {
    const ids = claimedPair(deps);
    if (!ids) return null;
    const step = agentStepName(readDispatchType(args));
    if (!step) return null;
    const key = readCallId(input) || "_";
    try {
      mkdirSync(stateDir(deps.root), { recursive: true });
      if (strideDirReal(deps.root)) writeAtomic(stampFile(deps.root, ids.tid, ids.cid, step, key), `${Math.floor(deps.now())}\n`);
    } catch {
      // no stamp: finished then carries no duration
    }
    return postStep(deps, {
      wantTid: ids.tid,
      wantCid: ids.cid,
      label: step,
      events: agentStepEvent(step, "started"),
      mark: key === "_" ? null : `${step}-s-${key}`,
    });
  } catch {
    return null;
  }
}

/**
 * Takes the start stamp with a rename, so of two racing posts only one reads
 * it. The start time in ms, or null when there is none, it is a symlink or not
 * a plain file, or it is not 1 to 15 digits.
 */
export function takeStamp(path: string): number | null {
  try {
    const st = lstatSync(path);
    if (!st.isFile() || st.isSymbolicLink()) return null;
  } catch {
    return null;
  }
  const taken = `${path}.taken.${process.pid}.${Math.random().toString(36).slice(2, 10)}`;
  try {
    renameSync(path, taken);
  } catch {
    return null;
  }
  let line = "";
  try {
    line = (readFileSync(taken, "utf8").split("\n")[0] ?? "").replace(/\r$/, "");
  } catch {
    line = "";
  }
  try {
    unlinkSync(taken);
  } catch {
    // best effort
  }
  return /^[0-9]{1,15}$/.test(line) ? Number(line) : null;
}

/** The step of the stamp a call id left, when the after event carries no type. */
function stepFromStamp(root: string, tid: string, cid: string, key: string): string | null {
  if (key === "_" || !strideDirReal(root)) return null;
  for (const step of ["explorer", "planner", "reviewer"]) {
    if (existsSync(stampFile(root, tid, cid, step, key))) return step;
  }
  return null;
}

/**
 * After a `task` tool call: post `finished` with duration_ms measured from the
 * start stamp, in the background. The type is read from the after event's
 * arguments when the host passes them, else the step is found from the stamp
 * the call id left. A missing or bad stamp (a lost before event) sends
 * `finished` with no duration, so the step still shows as done. The tool's
 * output is never read. Never throws; never awaited.
 */
export function agentStepPost(deps: HeartbeatDeps, args: unknown, input: unknown): Promise<unknown> | null {
  try {
    const ids = claimedPair(deps);
    if (!ids) return null;
    const key = readCallId(input) || "_";
    const type = readDispatchType(args);
    const step = type ? agentStepName(type) : stepFromStamp(deps.root, ids.tid, ids.cid, key);
    if (!step) return null;
    // Nothing is read through a symlinked .stride/.
    const start = strideDirReal(deps.root) ? takeStamp(stampFile(deps.root, ids.tid, ids.cid, step, key)) : null;
    const duration = start === null ? undefined : clampDuration(Math.floor(deps.now()) - start);
    return postStep(deps, {
      wantTid: ids.tid,
      wantCid: ids.cid,
      label: step,
      events: agentStepEvent(step, "finished", duration),
      mark: key === "_" ? null : `${step}-f-${key}`,
    });
  } catch {
    return null;
  }
}
