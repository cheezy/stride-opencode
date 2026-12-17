// (W3265) The session signal between tasks — the port of stride 1.96.0
// (W3261). The contract is the session-signal part of
// stride/docs/porting-live-reporting.md and the reference is
// stride_heartbeat_main and the stride_session_* functions of
// stride/hooks/stride-hook.sh.
//
// While a task is claimed only the heartbeat (heartbeat.ts) goes out. While no
// task is claimed — and a completed task kept for after_goal counts as no
// claim — the plugin posts one session signal to
// POST <API URL>/api/agent_sessions/signal at most once a minute, so /agents
// shows the session Between tasks rather than Idle.
//
// ONLY THE SHA-256 OF THE SESSION ID LEAVES THE MACHINE. The id is read from
// the top-level `sessionID` of a tool hook's input and nowhere else (never the
// tool arguments, which can carry a token); only its hash is stored, in
// .stride/.session-key, and only that hash is sent.
//
// Never fatal: every exported entry point swallows its own errors, the post is
// never awaited on the tool path, and it has the heartbeat's 2-second limit.
// A signal never writes a stop notice and never stops anything.

import { createHash } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readFileSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import {
  COMPLETED,
  ENV_CACHE,
  HEARTBEAT_PLUGIN,
  HEARTBEAT_TIMEOUT_MS,
  HEARTBEAT_UA,
  RESPONSE_READ_CAP,
  STRIDE_MD,
  errorCodeOf,
  heartbeatLog,
  idsValid,
  isClaimed,
  isDue,
  liveReportingEnvOff,
  liveReportingFileOff,
  maybeHeartbeat,
  readAuth,
  readCacheIds,
  readFirstLine,
  stampPath,
  stateDir,
  writeAtomic,
  type HeartbeatDeps,
} from "./heartbeat";

/** The signal's own stamp, separate from the heartbeat's. */
export const SIGNAL_STAMP = ".session-signal-last";
/** Present once a 404 has been logged, so an older server is logged once. */
export const SIGNAL_404 = ".session-signal-404";
/** The SHA-256 hex of this session's id. Never the id itself. */
export const SESSION_KEY = ".session-key";

/** The two activities a signal may name; anything else names none. */
export type SignalActivity = "after_review" | "after_goal";

/** True when a runtime session id is safe to hash: 1-64 of [A-Za-z0-9_.:-]. */
export function sessionIdOk(id: unknown): id is string {
  return typeof id === "string" && /^[A-Za-z0-9_.:-]{1,64}$/.test(id);
}

/** The session key for an id: its lowercase SHA-256 hex, or null when unsafe. */
export function sessionKeyFor(id: unknown): string | null {
  if (!sessionIdOk(id)) return null;
  return createHash("sha256").update(id, "utf8").digest("hex");
}

/**
 * The session id of a tool hook's input: its top-level `sessionID` only.
 * Never `input.input` or the tool arguments, which can carry a token.
 */
export function topLevelSessionId(input: unknown): string | null {
  try {
    const id = (input as { sessionID?: unknown } | null)?.sessionID;
    return typeof id === "string" ? id : null;
  } catch {
    return null;
  }
}

/** The stored key: exactly 64 lowercase hex characters, else null. */
export function readSessionKey(root: string): string | null {
  const line = readFirstLine(join(stateDir(root), SESSION_KEY));
  return line !== null && /^[0-9a-f]{64}$/.test(line) ? line : null;
}

function isSymlink(path: string): boolean {
  try {
    return lstatSync(path).isSymbolicLink();
  } catch {
    return false;
  }
}

/**
 * Stores the hash of a session id in .stride/.session-key, for the paths that
 * have no hook input (the section runner). Only in a project that has
 * .stride.md, never through a symlinked .stride/ or key file, and never a
 * rewrite of an unchanged key. Best-effort, silent, never throws.
 */
export function writeSessionKey(root: string, id: unknown): void {
  try {
    if (!existsSync(join(root, STRIDE_MD))) return;
    const key = sessionKeyFor(id);
    if (key === null) return;
    const dir = stateDir(root);
    if (isSymlink(dir)) return;
    const file = join(dir, SESSION_KEY);
    if (isSymlink(file)) return;
    if (readFirstLine(file) === key) return;
    mkdirSync(dir, { recursive: true });
    writeAtomic(file, `${key}\n`);
  } catch {
    // never fatal
  }
}

/**
 * The request body: compact JSON in stride's fixed key order, built by hand so
 * every port sends the same bytes. agent_name and client are left out, never
 * escaped, outside their charsets; activity only for after_review/after_goal.
 */
export function buildSignalBody(
  key: string,
  agent: string,
  activity: string | undefined,
  version: string | null,
): string {
  let body = `{"session_key":"${key}"`;
  if (agent !== "" && agent.length <= 255 && /^[A-Za-z0-9 ._:()/+-]+$/.test(agent)) {
    body += `,"agent_name":"${agent}"`;
  }
  if (activity === "after_review" || activity === "after_goal") {
    body += `,"activity":"${activity}"`;
  }
  if (version && version.length <= 40 && /^[A-Za-z0-9.+-]+$/.test(version)) {
    body += `,"client":{"plugin":"${HEARTBEAT_PLUGIN}","version":"${version}"}`;
  }
  return `${body}}`;
}

/**
 * Acts on one signal response. Logs only fixed fields prefixed `signal`; never
 * writes .heartbeat-stopped or .heartbeat-notice — a session has no claim to
 * lose, so a 409 here is logged like any other failure.
 */
export function handleSignalResponse(
  root: string,
  status: number,
  text: string,
  clientExit: number,
  nowMs: number,
): void {
  try {
    const err = errorCodeOf(text);
    const seen = join(stateDir(root), SIGNAL_404);
    if (status >= 200 && status <= 299) {
      try {
        unlinkSync(seen);
      } catch {
        // not there
      }
      if (!/"directive"\s*:\s*null/.test(text)) {
        heartbeatLog(root, `signal http=${status} directive_ignored`, nowMs);
      }
      return;
    }
    if (status === 404) {
      // An older server has no signal route: say so once, not every minute.
      if (existsSync(seen)) return;
      writeAtomic(seen, "1\n");
      heartbeatLog(root, `signal http=404 error=${err || "not_found"} (logged once)`, nowMs);
      return;
    }
    const code = status >= 100 && status <= 599 ? String(status) : "000";
    heartbeatLog(
      root,
      `signal http=${code} curl_exit=${clientExit}${err ? ` error=${err}` : ""}`,
      nowMs,
    );
  } catch {
    // never fatal
  }
}

/** The post. Never rejects; the same request shape as postHeartbeat. */
export async function postSignal(
  deps: HeartbeatDeps,
  body: string,
  auth: { url: string; token: string },
): Promise<void> {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), deps.timeoutMs ?? HEARTBEAT_TIMEOUT_MS);
  (timer as { unref?: () => void }).unref?.();
  let status = 0;
  let text = "";
  let clientExit = 0;
  try {
    const resp = await deps.fetch(`${auth.url}/api/agent_sessions/signal`, {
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
    handleSignalResponse(deps.root, status, text, clientExit, deps.now());
  } catch {
    // never fatal
  }
}

/**
 * Records the cache's task:claim pair in .stride/.heartbeat-completed once a
 * completion has been proven (`data` is the success body's `.data`). The pair
 * is written only when `data.id` names the cache's task. Never throws.
 */
export function recordCompletedClaim(root: string, data: Record<string, unknown> | null): void {
  try {
    if (!data) return;
    const ids = readCacheIds(root);
    if (!ids || !idsValid(ids.tid, ids.cid)) return;
    const id = data.id;
    const idText =
      typeof id === "number" && Number.isSafeInteger(id)
        ? String(id)
        : typeof id === "string" && /^[0-9]{1,18}$/.test(id)
          ? id
          : null;
    if (idText !== ids.tid) return;
    mkdirSync(stateDir(root), { recursive: true });
    writeAtomic(join(stateDir(root), COMPLETED), `${ids.tid}:${ids.cid}\n`);
  } catch {
    // never fatal
  }
}

function readStamp(path: string): string | null {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return null;
  }
}

/** The two stamps' due flags, or null when neither post can go out. */
function dueStamps(deps: HeartbeatDeps, nowSec: number): { signal: boolean } | null {
  const { root } = deps;
  if (!existsSync(join(root, STRIDE_MD))) return null;
  if (liveReportingEnvOff(deps.env)) return null;
  const heartbeat = isDue(readStamp(stampPath(root)), nowSec);
  const signal = isDue(readStamp(join(stateDir(root), SIGNAL_STAMP)), nowSec);
  // Neither post is due: stop before reading anything else.
  return heartbeat || signal ? { signal } : null;
}

/**
 * The signal's remaining gates, in stride's order: the .stride.md opt-out,
 * the auth file, the session key. Returns what the post needs, or null.
 */
function gatherSignal(root: string): { auth: { url: string; token: string }; key: string } | null {
  let strideMd = "";
  try {
    strideMd = readFileSync(join(root, STRIDE_MD), "utf8");
  } catch {
    return null;
  }
  if (liveReportingFileOff(strideMd)) return null;
  const auth = readAuth(root);
  if (!auth) return null;
  const key = readSessionKey(root);
  return key ? { auth, key } : null;
}

/** Stamps BEFORE sending; false (so nothing is sent) when it cannot. */
function stampSignal(root: string, nowSec: number): boolean {
  try {
    mkdirSync(stateDir(root), { recursive: true });
  } catch {
    return false;
  }
  return writeAtomic(join(stateDir(root), SIGNAL_STAMP), `${nowSec}\n`);
}

/**
 * Live reporting in stride_heartbeat_main's gate order: with a claim, the
 * heartbeat; without one, the session signal. Synchronous up to the stamp
 * write; returns the in-flight post, or null when nothing is sent. Never
 * throws. `activity` comes only from the section runner, in-process — the
 * tool events pass none, so an inherited HOOK_NAME can never name one.
 */
export function maybeLiveReport(
  deps: HeartbeatDeps,
  activity?: SignalActivity,
): Promise<void> | null {
  try {
    const { root } = deps;
    const nowSec = Math.floor(deps.now() / 1000);
    const due = dueStamps(deps, nowSec);
    if (!due) return null;
    const ids = existsSync(join(root, ENV_CACHE)) ? readCacheIds(root) : null;
    if (ids && isClaimed(root, ids)) return maybeHeartbeat(deps);
    // No claim: the session signal, at most once a minute.
    if (!due.signal) return null;
    const send = gatherSignal(root);
    if (!send || !stampSignal(root, nowSec)) return null;
    const body = buildSignalBody(send.key, ids?.agent ?? "", activity, deps.pluginVersion);
    return postSignal(deps, body, send.auth).catch(() => {});
  } catch {
    return null;
  }
}
