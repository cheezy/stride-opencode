// OpenCode V1's side of the plugin (W3381): it turns V1's payloads into the
// shapes of ./host-call and holds no Stride rule. The payloads are in
// ./fixtures/v1-payloads, with the OpenCode source they were copied from.
//
// V1 passes a tool's arguments as `args`: on the input of `tool.execute.after`,
// on the output of `tool.execute.before` (packages/opencode/src/session/tools.ts
// at v1.19.6). V1 never sends the nested `.input` shape; it is kept because no
// source says which host it was written for. The readers below treat their
// arguments as `unknown`.
import type { Plugin } from "@opencode-ai/plugin";
import { createCore } from "./core";
import { HOOKS_ACTIVE_ENV, hooksActiveValue } from "./hooks-active";
import {
  promptClosed,
  sessionBusy,
  promptOpened,
  type FinishedHostCall,
  type HostCall,
  type HostEvent,
  type HostOptions,
  type HostResult,
} from "./host-call";
import { safeCallId } from "./step-events";
import { callsStrideApi } from "./stride-command";
import { replyHasAfterGoal } from "./stride-reply";

/** What V1's shell tool sends for a command that printed nothing. */
const V1_NO_OUTPUT = "(no output)";

// --- Reading V1's payloads ---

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

/**
 * The arguments object of a `task` call: the before event's `output.args`, else
 * the input's `args`, else its nested `input` (hosts differ on which they fill).
 */
function dispatchArgs(input: unknown, output: unknown): unknown {
  const fromOutput = (output as { args?: unknown } | undefined)?.args;
  if (fromOutput && typeof fromOutput === "object") return fromOutput;
  const fromInput = (input as { args?: unknown } | undefined)?.args;
  if (fromInput && typeof fromInput === "object") return fromInput;
  return (input as { input?: unknown } | undefined)?.input;
}

/** The tool call id from a hook's input (`callID`), or "" when absent or outside its charset. */
export function readCallId(input: unknown): string {
  return safeCallId((input as { callID?: unknown } | null | undefined)?.callID);
}

/**
 * The session id of a tool hook's input: its top-level `sessionID` only.
 * Never `input.input` or the tool arguments, which can carry a token.
 */
export function topLevelSessionId(input: unknown): string | null {
  const id = (input as { sessionID?: unknown } | null | undefined)?.sessionID;
  return typeof id === "string" ? id : null;
}

/**
 * (W2150) Best-effort session id for the loop-state record, whose shape is
 * probed defensively rather than assumed; the core maps an unusable value to
 * "unknown".
 */
export function extractSessionId(input: unknown): string {
  const direct = topLevelSessionId(input);
  if (direct) return direct;
  const nested = (input as { input?: { sessionID?: unknown } })?.input?.sessionID;
  if (typeof nested === "string" && nested) return nested;
  return "";
}

/** True when a tool result carries plain text a notice can be appended to. */
export function hasTextOutput(toolOutput: unknown): toolOutput is { output: string } {
  return (
    typeof toolOutput === "object" &&
    toolOutput !== null &&
    typeof (toolOutput as { output?: unknown }).output === "string"
  );
}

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

/** True when a hook's input is a call to the Stride API. */
export function isStrideApiCall(toolInput: unknown): boolean {
  return callsStrideApi(extractCommand(toolInput));
}

/** True when what `tool.execute.after` got carries an `after_goal` hook. */
export function responseHasAfterGoal(output: unknown): boolean {
  return replyHasAfterGoal(coerceOutputText(output));
}

// --- V1's payloads as a normalised call ---

/**
 * A call from V1's input and output. A `task` call's arguments are read in
 * their own order; every other tool's go to the skill gate as they always did.
 */
export function v1Call(input: unknown, output?: unknown): HostCall {
  const toolName = extractToolName(input);
  return {
    toolName,
    command: extractCommand(input, output),
    toolArgs: toolName === "task" ? dispatchArgs(input, output) : extractToolArgs(input, output),
    sessionId: topLevelSessionId(input) ?? "",
    callId: readCallId(input),
  };
}

/** The result V1 passes as `tool.execute.after`'s output, or null for none. */
export function v1Result(output: unknown): HostResult | null {
  if (!output) return null;
  return {
    readText: () => coerceOutputText(output),
    shownText: () => (hasTextOutput(output) ? output.output : null),
    append(text) {
      if (hasTextOutput(output)) output.output += text;
    },
    silentText: V1_NO_OUTPUT,
  };
}

/**
 * A finished call. V1 has its arguments on the input here, so the output is
 * read as the result alone: its text is never taken for a command.
 */
export function v1FinishedCall(input: unknown, output: unknown): FinishedHostCall {
  const args = (input as { args?: unknown } | null | undefined)?.args;
  return {
    ...v1Call(input, { args }),
    result: v1Result(output),
    fallbackSessionId: extractSessionId(input),
  };
}

interface V1Client {
  session?: { promptAsync?: (request: unknown) => Promise<unknown> };
}

/**
 * (W3388) A prompt that opened or is over, or null. Of its properties only the
 * ids are read, never what is asked or answered.
 */
function v1Prompt(type: string | undefined, p: Record<string, unknown> | null | undefined): HostEvent | null {
  switch (type) {
    case "permission.asked":
      return promptOpened(p?.sessionID, p?.id, "permission");
    case "question.asked":
      return promptOpened(p?.sessionID, p?.id, "question");
    case "permission.replied":
    case "question.replied":
    case "question.rejected":
      return promptClosed(p?.requestID);
    default:
      return null;
  }
}

/** One of the events the core listens to, or null for any other. */
export function v1Event(
  event: { type?: string; properties?: Record<string, unknown> } | undefined,
  client: V1Client | undefined,
  projectDir: string,
): HostEvent | null {
  if (event?.type === "session.created") {
    const info = event.properties?.info as { id?: unknown; parentID?: unknown } | null | undefined;
    if (typeof info?.id !== "string" || typeof info.parentID !== "string" || !info.parentID) return null;
    return { kind: "child-session", sessionId: info.id, parentId: info.parentID };
  }
  if (event?.type === "session.status") {
    // Its "idle" comes with a session.idle of its own.
    const status = event.properties?.status as { type?: unknown } | null | undefined;
    return status?.type === "busy" || status?.type === "retry" ? sessionBusy(event.properties?.sessionID) : null;
  }
  if (event?.type !== "session.idle" && event?.type !== "session.deleted") return v1Prompt(event?.type, event?.properties);
  const id = event.properties?.sessionID;
  const sessionId = typeof id === "string" ? id : "";
  // V1 drops the prompts of a deleted session without a word, and there is no
  // turn to start in it (packages/opencode/src/session/session.ts at v1.19.6).
  if (event.type === "session.deleted") return { kind: "session-idle", sessionId, prompt: null, deleted: true };
  const session = client?.session;
  return {
    kind: "session-idle",
    sessionId,
    prompt:
      typeof session?.promptAsync === "function"
        ? async (text) =>
            session.promptAsync?.({
              path: { id: sessionId },
              query: { directory: projectDir },
              body: { parts: [{ type: "text", text, synthetic: true }] },
            })
        : null,
  };
}

// --- The plugin ---

export const StridePlugin: Plugin = async (input) => {
  const { directory, worktree } = input;
  // `client` is the SDK client, absent in the tests' `as never` instantiations.
  // The rest is test-only: PluginInput is a closed type, so it rides in on the
  // same cast.
  const { client, hookTimeoutsMs, killGraceMs, versionCheck, heartbeat } = input as unknown as Omit<
    HostOptions,
    "projectDir"
  > & { client?: V1Client };
  // V1 reports "/" as the worktree of a folder outside version control
  // (packages/opencode/src/project/project.ts at v1.19.6), where no .stride.md is.
  const projectDir = worktree && worktree !== "/" ? worktree : directory;
  const core = createCore({ projectDir, hookTimeoutsMs, killGraceMs, versionCheck, heartbeat });
  const active = hooksActiveValue(versionCheck?.readPackageJson);

  return {
    // V1 dispatches this hook as `void hook["event"]?.(...)` inside a
    // synchronous Effect.sync (packages/opencode/src/plugin/index.ts:259),
    // discarding whatever we return, while every other hook goes through
    // Plugin.trigger and is awaited. With no .catch there, an escaping
    // rejection would be an unhandled rejection in the host process.
    event: async ({ event }: { event: { type?: string; properties?: Record<string, unknown> } }) => {
      const known = v1Event(event, client, projectDir);
      if (known) await core.event(known);
    },

    "tool.execute.before": async (input, output) => {
      const refusal = await core.before(v1Call(input, output));
      // V1 refuses a tool call when this hook throws.
      if (refusal !== null) throw new Error(refusal);
    },

    "tool.execute.after": async (input, output) => core.after(v1FinishedCall(input, output)),

    // V1 lays this over its own environment, so the plugin's value replaces one
    // that OpenCode was started with (packages/opencode/src/tool/shell.ts at
    // v1.19.6). It takes all hooks of a plugin or none, so the variable is never
    // there without the two hooks above.
    "shell.env": async (_input, output) => {
      output.env[HOOKS_ACTIVE_ENV] = active;
    },
  };
};
