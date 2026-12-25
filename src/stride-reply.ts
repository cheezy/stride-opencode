// What the Stride API's replies say: the claimed or completed task, the env of
// each hook, and whether a goal was finished. Pure functions of the reply's text.
import type { HookName } from "./parser";

export interface EnvCache {
  [key: string]: string;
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
export function isUnparsableReply(text: string, silentText: string): boolean {
  if (!text || text === silentText) return false;
  try {
    JSON.parse(text);
    return false;
  } catch {
    return true;
  }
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

/**
 * Detect an `after_goal` entry in the response's `hooks` array. Mirrors
 * stride-hook.sh:response_has_after_goal (W504).
 */
export function replyHasAfterGoal(responseText: string): boolean {
  const hooks = peelPayloadRoot(responseText)?.hooks;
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
