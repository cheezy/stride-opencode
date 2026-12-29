// OpenCode V2's side of the plugin (W3382, W3383): it turns V2's tool and
// session events into the shapes of ./host-call and holds no Stride rule. The
// events are in ./fixtures/v2-events, with the OpenCode source they were copied
// from.
//
// V2 gives each hook one event. A throw in `execute.before` stops the call. A
// throw in `execute.after` is a defect in V2 rather than a tool error
// (packages/plugin/src/promise/adapter.ts at v2.6.7), so that hook never throws.
//
// @opencode/plugin is imported for its types only: a V1 user does not have it.
import type { Plugin } from "@opencode/plugin";
import type { ToolHooks } from "@opencode/plugin/promise/tool";
import { createCore, type Core } from "./core";
import { HOOKS_ACTIVE_ENV, hooksActiveValue } from "./hooks-active";
import {
  promptClosed,
  sessionBusy,
  commandStarted,
  commandEnded,
  promptOpened,
  type HostCall,
  type HostDispatch,
  type HostEvent,
  type HostOptions,
  type HostResult,
} from "./host-call";
import { safeCallId } from "./step-events";

type BeforeEvent = ToolHooks["execute.before"];
type AfterEvent = ToolHooks["execute.after"];
type CompletedEvent = Extract<AfterEvent, { status: "completed" }>;

/** What V2's shell tool sends for a command that printed nothing: exit code 0 first, then any other. */
const V2_NO_OUTPUT = ["(no output, exit code 0)", "(no output)"];

const text = (value: unknown): string => (typeof value === "string" ? value : "");

/**
 * A call of V2's `subagent` tool, which always returns while the subagent still
 * works, or undefined for any other tool. Of the input only `agent` and
 * `sessionID` are read; the prompt and the description never are.
 */
function v2Dispatch(event: BeforeEvent | AfterEvent): HostDispatch | undefined {
  if (event.tool !== "subagent") return undefined;
  const input = event.input as { agent?: unknown; sessionID?: unknown } | null | undefined;
  const after = "status" in event;
  const child = after ? event.status === "completed" && event.result.metadata?.sessionID : input?.sessionID;
  return { agent: text(input?.agent), key: `${event.sessionID} ${event.id}`, childSessionId: text(child) };
}

/** A call from V2's event. `input` is what the model wrote, so it can be anything. */
export function v2Call(event: BeforeEvent | AfterEvent): HostCall {
  return {
    toolName: event.tool,
    command: text((event.input as { command?: unknown } | null | undefined)?.command),
    toolArgs: event.input,
    sessionId: event.sessionID,
    callId: safeCallId(event.id),
    dispatch: v2Dispatch(event),
  };
}

/**
 * The text a command printed, or "". The shell tool puts it in the first text
 * part; a later part is V2's own remark, such as "Exit code: 22", and would
 * break the reply's JSON. A command moved to the background has not answered
 * yet, so V2's text about the move is not its output. `exitCode` cannot tell
 * the two apart: it is also null when a signal ended the command.
 */
function printed(result: CompletedEvent["result"]): string {
  if (result.metadata?.status === "running") return "";
  const { content } = result;
  if (typeof content === "string") return content;
  return content?.find((part) => part.type === "text")?.text ?? "";
}

/**
 * The result of a call that completed. A notice cannot ride on a Code Mode
 * call, whose script gets `output` and not `content`, nor on a result without
 * content, where V2 shows `output` only as long as there is none.
 */
export function v2Result(event: CompletedEvent): HostResult {
  const reply = printed(event.result);
  return {
    readText: () => reply,
    shownText() {
      const { content } = event.result;
      if (event.codemode || !content?.length) return null;
      if (typeof content === "string") return content;
      return content.findLast((part) => part.type === "text")?.text ?? "";
    },
    append(added) {
      const { content } = event.result;
      if (event.codemode || !content?.length) return;
      event.result = { ...event.result, content: withText(content, added) };
    },
    silentText: V2_NO_OUTPUT.find((silent) => silent === reply) ?? V2_NO_OUTPUT[0],
  };
}

type Content = NonNullable<CompletedEvent["result"]["content"]>;

/** `content` in its own form with `added` at the end of its last text. Changes nothing in place. */
function withText(content: Content, added: string): Content {
  if (typeof content === "string") return content + added;
  const last = content.findLastIndex((part) => part.type === "text");
  if (last < 0) return [...content, { type: "text", text: added }];
  return content.map((part, i) => (i === last && part.type === "text" ? { ...part, text: part.text + added } : part));
}

/**
 * The events the plugin subscribes to. V2 sends one of the three
 * `session.execution` ones each time a session goes idle
 * (packages/core/src/session/execution.ts at v2.6.7). It has a `session.idle`
 * type too, but never sends it. The question tool asks with a form, so its
 * events are the form's (packages/core/src/tool/plugin/question.ts). When a
 * session is deleted, V2 itself answers its open prompts (the subscriptions to
 * SessionEvent.Deleted in packages/core/src/permission.ts and form.ts).
 *
 * (W3406) The start of an execution and the shell's events tell whether a turn is
 * really over: a command can go on in the background after it
 * (packages/schema/src/shell.ts and packages/core/src/tool/plugin/shell.ts). So can
 * a script, an image or a video, which V2 reports as a job once it is in the
 * background (packages/schema/src/job.ts). V2 calls that event experimental.
 */
const EVENTS = [
  "session.created",
  "session.deleted",
  "session.execution.started",
  "session.execution.succeeded",
  "session.execution.failed",
  "session.execution.interrupted",
  "permission.asked",
  "permission.replied",
  "form.created",
  "form.replied",
  "form.cancelled",
  "shell.created",
  "shell.exited",
  "shell.deleted",
  "experimental.job.updated",
] as const;

type V2Event = ReturnType<typeof subscribe> extends AsyncIterable<infer Event> ? Event : never;
type Prompt = Extract<HostEvent, { kind: "session-idle" }>["prompt"];

const subscribe = (ctx: Plugin.Context, signal: AbortSignal) =>
  ctx.event.subscribe({ types: [...EVENTS], signal });

/**
 * One of the events the core listens to, or null. `prompt` is passed on only
 * after a success: whoever stopped a session does not want it started again.
 *
 * (W3388) Of a prompt only its ids are read, never what is asked or answered. A
 * throw here would end the whole stream, so an event without its fields is null.
 */
export function v2Event(event: V2Event, prompt: Prompt): HostEvent | null {
  if (!event.data) return null;
  const sessionId = "sessionID" in event.data ? event.data.sessionID : "";
  switch (event.type) {
    case "permission.asked":
      return promptOpened(sessionId, event.data.id, "permission");
    case "permission.replied":
      return promptClosed(event.data.requestID);
    case "form.created":
      return promptOpened(event.data.form?.sessionID, event.data.form?.id, "question");
    case "form.replied":
    case "form.cancelled":
      return promptClosed(event.data.id);
    case "session.created":
      return event.data.parentID ? { kind: "child-session", sessionId, parentId: event.data.parentID } : null;
    case "session.deleted":
      return { kind: "session-idle", sessionId, prompt: null, deleted: true };
    case "session.execution.started":
      return sessionBusy(sessionId);
    // The host's shell tool puts the session in the metadata. Never the command.
    case "shell.created":
      return commandStarted(event.data.info?.id, event.data.info?.metadata?.sessionID);
    case "shell.exited":
    case "shell.deleted":
      return commandEnded(event.data.id);
    case "experimental.job.updated": {
      const { id, sessionID, status } = event.data.info ?? {};
      if (typeof id !== "string" || id === "") return null;
      // A status that is not known to be an end counts as work.
      const over = status === "completed" || status === "error" || status === "cancelled";
      return over ? commandEnded(`job ${id}`) : commandStarted(`job ${id}`, sessionID);
    }
    case "session.execution.interrupted":
      // The server resumes such a session when it starts again, or something
      // else has taken its work over, so it is not done, and for the waiting signal it is still busy.
      if (event.data.reason === "shutdown" || event.data.reason === "superseded") return null;
      return { kind: "session-idle", sessionId, prompt: null };
    case "session.execution.failed":
      return { kind: "session-idle", sessionId, prompt: null };
    case "session.execution.succeeded":
      return { kind: "session-idle", sessionId, prompt };
  }
}

/**
 * Passes V2's events to the core until `signal` aborts. A stream that breaks is
 * dropped without a word: the steps of subagents then have no end, an open wait
 * is over, and the tool hooks go on. Never rejects.
 */
async function follow(ctx: Plugin.Context, core: Core, promptFor: (sessionId: string) => Prompt, signal: AbortSignal) {
  try {
    for await (const event of subscribe(ctx, signal)) {
      const succeeded = event.type === "session.execution.succeeded" && event.data;
      const known = v2Event(event, succeeded ? promptFor(succeeded.sessionID) : null);
      // Not awaited: the advisory's own request can take seconds, and a
      // subagent's end must not wait for it. It never rejects.
      if (known) void core.event(known);
    }
  } catch {
    // dropped
  }
  void core.event({ kind: "events-ended" });
}

/** The sessions whose tool calls this instance keeps in mind, for the advisory. */
const OWN_SESSIONS = 1024;

/** What V2 calls once for each project folder it opens. It calls the returned function when the plugin unloads. */
export async function setup(ctx: Plugin.Context): Promise<() => void> {
  // Test-only, by the same cast as in ./v1. Never from `ctx.options`, which is
  // the user's own configuration.
  const { hookTimeoutsMs, killGraceMs, versionCheck, heartbeat } = ctx as unknown as Omit<HostOptions, "projectDir">;
  // The folder of the checkout, as V1's `worktree` is. `location.directory` is
  // the session's folder, which can be a subfolder with no .stride.md. Outside
  // version control V2 makes the two the same.
  const projectDir = ctx.location.project.directory;
  const core = createCore({ projectDir, hookTimeoutsMs, killGraceMs, versionCheck, heartbeat });
  const active = hooksActiveValue(versionCheck?.readPackageJson);

  // V2 sends every folder's session events to every instance, and an execution
  // event does not say its folder (packages/core/src/bus.ts and plugin.ts at
  // v2.6.7). So the advisory may only start a turn in a session that made a tool
  // call here, or it would start one for each folder that is open.
  const own = new Set<string>();
  const note = (sessionId: string) => {
    if (own.size >= OWN_SESSIONS && !own.has(sessionId)) own.clear();
    own.add(sessionId);
  };
  const promptFor = (sessionID: string): Prompt =>
    own.has(sessionID) && typeof ctx.session?.synthetic === "function"
      ? (text) => ctx.session.synthetic({ sessionID, text })
      : null;

  await ctx.tool.hook("execute.before", async (event) => {
    note(event.sessionID);
    const refusal = await core.before(v2Call(event));
    // V2 gives the agent this message as the call's error. It can hold a
    // command's output, so it goes nowhere else.
    if (refusal !== null) throw new Error(refusal);
  });

  await ctx.tool.hook("execute.after", async (event) => {
    note(event.sessionID);
    // A call that failed has no reply to read, so nothing it did is proven, even
    // when it was stopped halfway. V1 does not report one either.
    if (event.status !== "completed") {
      const dispatch = v2Dispatch(event);
      if (dispatch) await core.event({ kind: "failed-dispatch", key: dispatch.key });
      return;
    }
    try {
      await core.after({ ...v2Call(event), result: v2Result(event), fallbackSessionId: "" });
    } catch {
      process.stderr.write("stride: the work after a tool call stopped on an unexpected error\n");
    }
  });

  // Last, so the variable is never there while a tool hook is missing. If this
  // fails, setup() must fail with it: V2 then removes the tool hooks too
  // (packages/core/src/plugin.ts at v2.6.7). Left in place, they would run every
  // section a second time, beside the agent the skills tell to run them by hand.
  await ctx.shell.hook("create.before", (event) => {
    event.env[HOOKS_ACTIVE_ENV] = active;
  });

  const unload = new AbortController();
  void follow(ctx, core, promptFor, unload.signal);
  return () => unload.abort();
}
