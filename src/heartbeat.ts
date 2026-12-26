// (W3253) The claim heartbeat and the 409 stop message — the port of stride
// 1.95.0 (W3188, W3189). The contract is stride/docs/porting-live-reporting.md
// and the reference is the heartbeat block of stride/hooks/stride-hook.sh.
//
// While a task is claimed the plugin posts one fixed-shape heartbeat to
// POST <API URL>/api/tasks/<id>/activity at most once a minute, before
// and after each tool call and between the commands of a hook section.
// A 409 that says the claim is gone stops the heartbeat for that task:claim
// pair, and for three codes leaves a notice whose FIXED text is appended to the
// next tool result the model sees.
//
// THIS PATH NEVER READS THE TOOL INPUT OR OUTPUT. The tool input can carry a
// token; nothing here receives it. What is sent comes only from
// .stride-env-cache (task id, claim id, agent name), .stride_auth.md (URL and
// token) and the plugin's own package.json (its version).
//
// Never fatal: every exported entry point swallows its own errors, the post is
// never awaited on the tool path, and the post has a 2-second limit. Only
// node:fs, node:path and the global fetch are used, so it runs under bun and
// under node alike.

import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";

/** Seconds between posts. A stamp exactly this old is NOT due. */
export const HEARTBEAT_INTERVAL_S = 60;
/** The limit on connect and on the whole request, as stride's curl --max-time 2. */
export const HEARTBEAT_TIMEOUT_MS = 2_000;
/** The User-Agent every port sends, so all runtimes send the same bytes. */
export const HEARTBEAT_UA = "curl/8.0 (stride-heartbeat)";
/** The `client.plugin` value this port reports. */
export const HEARTBEAT_PLUGIN = "stride-opencode";
/**
 * The fixed stop message. ASCII with a hyphen, byte for byte stride's
 * STRIDE_STOP_NOTICE. Nothing from the server's response is ever added to it.
 */
export const STOP_NOTICE = "this task is no longer yours - stop and run the next-task step";
/** The 409 codes that mean this agent no longer holds the claim. */
export const NOTIFY_CODES: readonly string[] = [
  "claim_released",
  "claim_expired",
  "not_claim_holder",
];
/** heartbeat.log is rotated once to heartbeat.log.1 past this many bytes. */
export const LOG_ROTATE_BYTES = 65_536;

export const ENV_CACHE = ".stride-env-cache";
export const STRIDE_MD = ".stride.md";
const AUTH_FILE = ".stride_auth.md";
const STATE_DIR = ".stride";
const STAMP = "heartbeat-last";
const STOPPED = ".heartbeat-stopped";
/**
 * (W3265, port of stride W3261) The task:claim pair a proven completion
 * recorded. That pair is then no claim, so the cache kept for after_goal sends
 * the session signal instead of a heartbeat whose 409 would stop the agent.
 */
export const COMPLETED = ".heartbeat-completed";
const NOTICE = ".heartbeat-notice";
const SEEN_404 = ".heartbeat-404";
const LOG = "heartbeat.log";
export const RESPONSE_READ_CAP = 65_536;

export interface HeartbeatDeps {
  /** The project root: where .stride.md, .stride-env-cache and .stride/ live. */
  root: string;
  /** The environment the opt-out is read from. */
  env: Record<string, string | undefined>;
  /** Clock in milliseconds. */
  now: () => number;
  fetch: typeof globalThis.fetch;
  /** Overrides HEARTBEAT_TIMEOUT_MS (tests only). */
  timeoutMs?: number;
  /** The plugin's own version, or null when it could not be read. */
  pluginVersion: string | null;
}

export interface CacheIds {
  tid: string;
  cid: string;
  agent: string;
}

export function stateDir(root: string): string {
  return join(root, STATE_DIR);
}

export function stampPath(root: string): string {
  return join(stateDir(root), `.${STAMP}`);
}

function tmpSuffix(): string {
  return `${process.pid}.${Math.random().toString(36).slice(2, 10)}`;
}

/** True when STRIDE_LIVE_REPORTING is 0, false, off or no, in any case. */
export function liveReportingEnvOff(env: Record<string, string | undefined>): boolean {
  const v = env.STRIDE_LIVE_REPORTING;
  if (typeof v !== "string") return false;
  return ["0", "false", "off", "no"].includes(v.toLowerCase());
}

/**
 * True when .stride.md holds a `live_reporting: off` (or false, no, 0) line
 * outside a ``` fence. A fenced line is a hook command, never a setting. This
 * is stride's awk scanner, not parser.ts, whose fence rule differs.
 */
export function liveReportingFileOff(strideMd: string): boolean {
  let fence = false;
  for (const raw of strideMd.split("\n")) {
    if (/^[ \t]*```/.test(raw)) {
      fence = !fence;
      continue;
    }
    if (fence) continue;
    const line = raw.toLowerCase().replace(/\r$/, "");
    if (/^live_reporting:[ \t]*(off|false|no|0)[ \t]*$/.test(line)) return true;
  }
  return false;
}

/**
 * True when a heartbeat is due: the stamp is missing, not a number of at most
 * 12 digits, more than HEARTBEAT_INTERVAL_S old, or in the future.
 */
export function isDue(stampText: string | null, nowSec: number): boolean {
  if (stampText === null) return true;
  const last = (stampText.split("\n")[0] ?? "").replace(/\r$/, "");
  if (!/^[0-9]{1,12}$/.test(last)) return true;
  const age = nowSec - Number(last);
  return age > HEARTBEAT_INTERVAL_S || age < 0;
}

/**
 * TASK_ID, TASK_CLAIM_ID and AGENT_NAME from the JSON env cache, each "" when
 * absent or not a string. Null when the cache is missing or not a JSON object.
 * The cache is JSON written by this plugin, so stride's quote-aware awk (which
 * guards a shell-format cache against forged lines) has nothing to guard here.
 */
export function readCacheIds(root: string): CacheIds | null {
  try {
    const parsed: unknown = JSON.parse(readFileSync(join(root, ENV_CACHE), "utf8"));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    const rec = parsed as Record<string, unknown>;
    const str = (k: string): string => (typeof rec[k] === "string" ? (rec[k] as string) : "");
    return { tid: str("TASK_ID"), cid: str("TASK_CLAIM_ID"), agent: str("AGENT_NAME") };
  } catch {
    return null;
  }
}

/** The ids are usable: digits only, at most 18 of each. */
export function idsValid(tid: string, cid: string): boolean {
  return /^[0-9]{1,18}$/.test(tid) && /^[0-9]{1,18}$/.test(cid);
}

const URL_SHAPE = /^https?:\/\/[A-Za-z0-9._:-]+(\/[A-Za-z0-9._/-]*)?$/;
const LOOPBACK_HTTP = /^http:\/\/(localhost|127\.0\.0\.1)(:[0-9]+)?(\/[A-Za-z0-9._/-]*)?$/;
const TOKEN_SHAPE = /^[A-Za-z0-9._~+/=-]+$/;

/**
 * The API URL and token from .stride_auth.md and nothing else. The URL must be
 * https, or plain http to localhost or 127.0.0.1 exactly; the token must match
 * stride's charset, so a CR or LF can never reach a header. Null otherwise.
 */
export function readAuth(root: string): { url: string; token: string } | null {
  let text: string;
  try {
    text = readFileSync(join(root, AUTH_FILE), "utf8");
  } catch {
    return null;
  }
  const lines = text.split("\n");
  let url = "";
  for (const line of lines) {
    if (!line.includes("**API URL:**")) continue;
    const m = line.match(/https?:\/\/[A-Za-z0-9._:/-]+/);
    if (m) {
      url = m[0];
      break;
    }
  }
  url = url.replace(/\/$/, "");
  if (!URL_SHAPE.test(url)) return null;
  if (!url.startsWith("https://") && !LOOPBACK_HTTP.test(url)) return null;
  let token = "";
  for (const line of lines) {
    if (!line.includes("**API Token:**")) continue;
    const m = line.match(/`([^`]+)`/);
    if (m) {
      token = m[1];
      break;
    }
  }
  if (!TOKEN_SHAPE.test(token)) return null;
  return { url, token };
}

/**
 * The request body: compact JSON in stride's fixed key order, built by hand.
 * agent_name and client are left out, never escaped, outside their charsets.
 * (W3334, port of stride W3273) `events`, optional, is the events list without
 * its brackets, for a step event; the heartbeat passes none and its bytes are
 * unchanged.
 */
export function buildBody(
  cid: string,
  agent: string,
  version: string | null,
  events = '{"step":"heartbeat"}',
): string {
  let body = `{"claim_id":${cid}`;
  if (agent !== "" && agent.length <= 255 && /^[A-Za-z0-9 ._:()/+-]+$/.test(agent)) {
    body += `,"agent_name":"${agent}"`;
  }
  body += `,"events":[${events}]`;
  if (version && version.length <= 40 && /^[A-Za-z0-9.+-]+$/.test(version)) {
    body += `,"client":{"plugin":"${HEARTBEAT_PLUGIN}","version":"${version}"}`;
  }
  return `${body}}`;
}

/** Write through a temp file and a rename. False (and no temp left) on failure. */
export function writeAtomic(path: string, text: string): boolean {
  const tmp = `${path}.tmp.${tmpSuffix()}`;
  try {
    writeFileSync(tmp, text);
    renameSync(tmp, path);
    return true;
  } catch {
    try {
      unlinkSync(tmp);
    } catch {
      // no temp file to remove
    }
    return false;
  }
}

/**
 * One line to .stride/heartbeat.log, rotated once past LOG_ROTATE_BYTES. The
 * fields are fixed: task id, HTTP status, the client's exit code and a server
 * error code of [a-z_]. Never the token, a header or a response body.
 */
export function heartbeatLog(root: string, fields: string, nowMs: number): void {
  try {
    const dir = stateDir(root);
    mkdirSync(dir, { recursive: true });
    const log = join(dir, LOG);
    try {
      if (statSync(log).size > LOG_ROTATE_BYTES) renameSync(log, `${log}.1`);
    } catch {
      // no log yet
    }
    const stamp = new Date(nowMs).toISOString().replace(/\.\d{3}Z$/, "Z");
    appendFileSync(log, `${stamp} ${fields}\n`);
  } catch {
    // never fatal
  }
}

export function readFirstLine(path: string): string | null {
  try {
    return (readFileSync(path, "utf8").split("\n")[0] ?? "").replace(/\r$/, "");
  } catch {
    return null;
  }
}

/**
 * The first server error code in a response body, or "" when there is none.
 * Only [a-z_]{1,40} is ever taken, so no other server text reaches the log.
 */
export function errorCodeOf(text: string): string {
  const m = text.match(/"error"\s*:\s*"([a-z_]{1,40})"/);
  return m ? m[1] : "";
}

/**
 * Acts on one response. `status` is the HTTP status, or 0 when there was none
 * (a transport error or the timeout); `clientExit` mirrors curl's exit code so
 * the log lines read like stride's (0 an HTTP answer, 28 the timeout, 7 any
 * other transport failure).
 *
 * (W3334, port of stride W3273) `label`, optional, is the step a step event
 * reports: its log lines name it (`task=<id> step=<label>`), and an accepted
 * step post also refreshes the heartbeat stamp, since it proved the claim alive
 * just as a heartbeat would.
 */
export function handleResponse(
  root: string,
  tid: string,
  cid: string,
  status: number,
  text: string,
  clientExit: number,
  nowMs: number,
  label = "",
  noNotice = false,
): void {
  try {
    const err = errorCodeOf(text);
    const who = label ? `${tid} step=${label}` : tid;
    if (status >= 200 && status <= 299) {
      on2xx(root, who, status, text, nowMs);
      if (label) writeAtomic(stampPath(root), `${Math.floor(nowMs / 1000)}\n`);
      return;
    }
    if (status === 404) return on404(root, who, err, nowMs);
    if (status === 409) return on409(root, tid, cid, err, nowMs, who, noNotice);
    const code = status >= 100 && status <= 599 ? String(status) : "000";
    heartbeatLog(
      root,
      `task=${who} http=${code} curl_exit=${clientExit}${err ? ` error=${err}` : ""}`,
      nowMs,
    );
  } catch {
    // never fatal
  }
}

function on2xx(root: string, tid: string, status: number, text: string, nowMs: number): void {
  try {
    unlinkSync(join(stateDir(root), SEEN_404));
  } catch {
    // not there
  }
  // The directive is read and ignored while it is null (section 9).
  if (!/"directive"\s*:\s*null/.test(text)) {
    heartbeatLog(root, `task=${tid} http=${status} directive_ignored`, nowMs);
  }
}

// An older server has no activity route: say so once, not every minute.
function on404(root: string, tid: string, err: string, nowMs: number): void {
  const dir = stateDir(root);
  const seen = join(dir, SEEN_404);
  if (existsSync(seen)) return;
  try {
    mkdirSync(dir, { recursive: true });
    writeFileSync(seen, "");
  } catch {
    // best effort
  }
  heartbeatLog(root, `task=${tid} http=404 error=${err || "not_found"} (logged once)`, nowMs);
}

// The claim is gone: stop for this task:claim pair. The three claim-gone codes
// also leave a notice the next tool result carries to the model.
function on409(
  root: string,
  tid: string,
  cid: string,
  err: string,
  nowMs: number,
  who = tid,
  noNotice = false,
): void {
  const dir = stateDir(root);
  try {
    mkdirSync(dir, { recursive: true });
  } catch {
    // best effort
  }
  if (!noNotice && NOTIFY_CODES.includes(err)) {
    writeAtomic(join(dir, NOTICE), `${tid}:${cid} ${err}\n`);
  }
  try {
    writeFileSync(join(dir, STOPPED), `${tid}:${cid}\n`);
  } catch {
    // best effort
  }
  heartbeatLog(root, `task=${who} http=409 error=${err || "conflict"} stopped`, nowMs);
}

/** What a post's caller may need to know: whether the server answered, with which status, and how long it took. */
export interface PostOutcome {
  answered: boolean;
  /** The HTTP status, or 0 for no answer. */
  status: number;
  elapsedMs: number;
}

/**
 * (W3285, port of stride W3280) Per-post settings for a hook outcome: a limit
 * shorter than the usual one, and a 409 that stops the pair without leaving the
 * stop notice.
 */
export interface PostOptions {
  limitMs?: number;
  noNotice?: boolean;
}

/**
 * The post. Never rejects. The AbortController covers the request and the
 * body read; redirects are not followed, as stride's curl does not follow them.
 */
export async function postHeartbeat(
  deps: HeartbeatDeps,
  tid: string,
  cid: string,
  body: string,
  auth: { url: string; token: string },
  label = "",
  opts: PostOptions = {},
): Promise<PostOutcome> {
  // A real clock, not deps.now: the elapsed time spends a real time budget.
  const startedAt = performance.now();
  const ctrl = new AbortController();
  const timer = setTimeout(
    () => ctrl.abort(),
    opts.limitMs ?? deps.timeoutMs ?? HEARTBEAT_TIMEOUT_MS,
  );
  (timer as { unref?: () => void }).unref?.();
  let status = 0;
  let text = "";
  let clientExit = 0;
  try {
    const resp = await deps.fetch(`${auth.url}/api/tasks/${tid}/activity`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "User-Agent": HEARTBEAT_UA,
        Authorization: `Bearer ${auth.token}`,
      },
      body,
      redirect: "manual",
      signal: ctrl.signal,
    });
    status = resp.status;
    try {
      text = (await resp.text()).slice(0, RESPONSE_READ_CAP);
    } catch {
      text = "";
    }
  } catch {
    status = 0;
    clientExit = ctrl.signal.aborted ? 28 : 7;
  } finally {
    clearTimeout(timer);
  }
  try {
    handleResponse(deps.root, tid, cid, status, text, clientExit, deps.now(), label, opts.noNotice);
  } catch {
    // never fatal
  }
  return { answered: status !== 0, status, elapsedMs: performance.now() - startedAt };
}

/**
 * The heartbeat, in stride's gate order. Synchronous up to the stamp write, so
 * a second call in the same tick is never due; returns the in-flight post, or
 * null when nothing is sent. Never throws. The caller must not await it on the
 * tool path.
 */
export function maybeHeartbeat(deps: HeartbeatDeps): Promise<void> | null {
  try {
    const nowSec = Math.floor(deps.now() / 1000);
    const send = gatherHeartbeat(deps, nowSec);
    if (!send || !stampNow(deps.root, nowSec)) return null;
    const body = buildBody(send.ids.cid, send.ids.agent, deps.pluginVersion);
    return postHeartbeat(deps, send.ids.tid, send.ids.cid, body, send.auth).then(
      () => {},
      () => {},
    );
  } catch {
    return null;
  }
}

/** True when the cheap gates pass and the stamp says a heartbeat is due. */
function dueNow(deps: HeartbeatDeps, nowSec: number): boolean {
  const { root } = deps;
  if (!existsSync(join(root, STRIDE_MD))) return false;
  if (!existsSync(join(root, ENV_CACHE))) return false;
  if (liveReportingEnvOff(deps.env)) return false;
  let stampText: string | null = null;
  try {
    stampText = readFileSync(stampPath(root), "utf8");
  } catch {
    stampText = null;
  }
  return isDue(stampText, nowSec);
}

/**
 * The rest of stride's gates, in its order: due, ids, the stopped pair, the
 * .stride.md opt-out, the auth file. Returns what the post needs, or null.
 */
function gatherHeartbeat(
  deps: HeartbeatDeps,
  nowSec: number,
): { ids: CacheIds; auth: { url: string; token: string } } | null {
  if (!dueNow(deps, nowSec)) return null;
  const { root } = deps;
  const ids = readCacheIds(root);
  if (!ids || !isClaimed(root, ids)) return null;
  let strideMd = "";
  try {
    strideMd = readFileSync(join(root, STRIDE_MD), "utf8");
  } catch {
    return null;
  }
  if (liveReportingFileOff(strideMd)) return null;
  const auth = readAuth(root);
  return auth ? { ids, auth } : null;
}

/**
 * (W3265, port of stride W3261) The no-claim rule. A claim is held only while
 * the cache names a numeric task:claim pair (at most 18 digits each) that no
 * 409 stopped (.heartbeat-stopped) and no proven completion recorded
 * (.heartbeat-completed). With a claim only the heartbeat goes out; without
 * one only the session signal.
 *
 * (W3285) `ignoreCompleted` is for one caller: the before_review outcome of a
 * completion that left the task held for review.
 */
export function isClaimed(root: string, ids: CacheIds | null, ignoreCompleted = false): boolean {
  if (!ids || !idsValid(ids.tid, ids.cid)) return false;
  const pair = `${ids.tid}:${ids.cid}`;
  if (readFirstLine(join(stateDir(root), STOPPED)) === pair) return false;
  if (!ignoreCompleted && readFirstLine(join(stateDir(root), COMPLETED)) === pair) return false;
  return true;
}

/**
 * Stamps BEFORE sending, and reports failure when the stamp cannot be written:
 * an unwritable .stride/ must not turn into a post on every tool call.
 */
function stampNow(root: string, nowSec: number): boolean {
  try {
    mkdirSync(stateDir(root), { recursive: true });
  } catch {
    return false;
  }
  return writeAtomic(stampPath(root), `${nowSec}\n`);
}

/**
 * Takes a pending stop notice, once. The notice is claimed by renaming it, so
 * of two callers racing only one gets it; it is then deleted. It yields the
 * fixed STOP_NOTICE only while the env cache still names the same task:claim
 * pair — a notice left by an older claim is dropped silently. Callers deliver
 * it before the due and opt-out checks: a notice exists only because a
 * heartbeat went out, and the agent must still stop. Never throws.
 */
export function takeStopNotice(root: string): string | null {
  try {
    const notice = join(stateDir(root), NOTICE);
    if (!existsSync(notice)) return null;
    const taken = join(stateDir(root), `.heartbeat-notice-taken.${tmpSuffix()}`);
    try {
      renameSync(notice, taken);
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
    const pair = line.split(" ")[0] ?? "";
    const ids = readCacheIds(root);
    if (!ids || ids.tid === "" || ids.cid === "") return null;
    if (pair !== `${ids.tid}:${ids.cid}`) return null;
    return STOP_NOTICE;
  } catch {
    return null;
  }
}

/**
 * The claim id from a claim response's root `claim_id`: a positive safe
 * integer only (a JSON number, not a string), else null. An older server sends
 * none, so no TASK_CLAIM_ID is written and no heartbeat goes out.
 */
export function plainClaimId(value: unknown): number | null {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value <= 0) return null;
  return value;
}
