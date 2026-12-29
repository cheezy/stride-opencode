// What OpenCode V2 hands this plugin, copied from its source so the tests never
// invent a shape. Repository github.com/anomalyco/opencode, tag v2.6.7:
//
// - the events of execute.before and execute.after:
//   packages/plugin/src/promise/tool.ts, `ToolHooks`
// - what the host does with a callback's event and with its throw:
//   packages/plugin/src/promise/adapter.ts
// - the shell tool's name, arguments and result, and a command moved to the
//   background: packages/core/src/tool/plugin/shell.ts
// - its text for a silent command, and its remark on a failed one:
//   packages/core/src/shell/result.ts
// - the text of a cut output: packages/core/src/shell.ts, `result`, and
//   packages/core/src/tool-output.ts, `cutNote`
// - the skill tool's argument: packages/core/src/tool/plugin/skill.ts
// - a tool call made by a Code Mode script: packages/core/src/tool.ts
// - the subagent tool's arguments, result and errors:
//   packages/core/src/tool/plugin/subagent.ts. A dispatch the user declines, or
//   one that is stopped, gets no execute.after at all: packages/core/src/tool.ts
//   and packages/core/src/permission.ts
// - the session events: packages/schema/src/session-event.ts, and when they are
//   sent: packages/core/src/session/execution.ts
// - the events of a permission prompt and of a form, which is how the question
//   tool asks: packages/schema/src/permission.ts and form.ts, and when they are
//   sent: packages/core/src/permission.ts, form.ts and tool/plugin/question.ts
// - the events of a shell command: packages/schema/src/shell.ts, and its
//   metadata: packages/core/src/tool/plugin/shell.ts
// - the event of a background job: packages/schema/src/job.ts
// - the event stream, and how it closes: packages/plugin/src/promise/event.ts
//   and adapter.ts, `makeStreams`
// - the event of the shell hook create.before: packages/plugin/src/promise/shell.ts.
//   Its env already holds OpenCode's own variables, and the command gets that
//   env alone: packages/core/src/shell.ts
// - the argument of setup(): packages/plugin/src/promise/plugin.ts, `Context`,
//   and packages/schema/src/location.ts
//
// V2 puts a tool's arguments on `input` of both events. Check this file against
// the source when the supported V2 version moves, and run `bun run test:host`.
//
// A real V2.6.7 was also asked what it sends (W3385). That added what no source
// file above shows in one place: `info` on a tool's events, the `_tag` of an
// error, and the envelope of a session event.
import type { Plugin } from "@opencode/plugin";
import type { ShellCreateBefore } from "@opencode/plugin/promise/shell";
import type { ToolHooks } from "@opencode/plugin/promise/tool";
import type { v2Event } from "../v2";

export type V2Before = ToolHooks["execute.before"];
export type V2After = ToolHooks["execute.after"];
export type V2Completed = Extract<V2After, { status: "completed" }>;
export type V2Result = V2Completed["result"];
type V2Ids = Partial<Record<keyof typeof V2_IDS, unknown>>;

export const V2_IDS = {
  tool: "shell",
  codemode: false,
  sessionID: "ses_v2fixture",
  agent: "build",
  messageID: "msg_v2fixture",
  id: "call_v2fixture",
};

/** What both events say about the call: V2's description of the tool goes with its name. */
function v2Ids(ids: V2Ids = {}) {
  const all = { ...V2_IDS, ...ids };
  const info = { name: all.tool, id: all.tool, options: { codemode: false }, description: "", execute() {} };
  return { ...all, info };
}

/** The error of a call that failed. */
const toolError = (message: string) => ({ _tag: "Tool.Error", message });

/** The event of execute.before, for any tool's `input`. */
export const v2BeforeInput = (input: unknown, ids?: V2Ids) => ({ ...v2Ids(ids), input }) as unknown as V2Before;

/** The event of execute.before for a shell command. */
export const v2Before = (command: unknown, ids?: V2Ids) => v2BeforeInput({ command }, ids);

/** The event of create.before for a command whose environment is `env` so far. */
export const v2ShellCreate = (command: string, env: ShellCreateBefore["env"] = {}): ShellCreateBefore => ({
  command,
  cwd: "/",
  timeout: 120_000,
  shell: "/bin/sh",
  env,
});

/** The event of execute.after for a call that completed with `result`. */
export const v2Completed = (input: unknown, result: V2Result, ids?: V2Ids) =>
  ({ ...v2Ids(ids), input, status: "completed", result }) as unknown as V2Completed;

/** The event of execute.after for a call that failed, such as a command that could not start. */
export const v2Failed = (command: string, message: string) =>
  ({ ...v2Ids(), input: { command }, status: "error", error: toolError(message) }) as unknown as V2After;

const SUBAGENT = { tool: "subagent" };

/** The event of execute.before for the subagent tool. */
export const v2Subagent = (input: unknown, ids: V2Ids = {}) => v2BeforeInput(input, { ...SUBAGENT, ...ids });

/** The event of execute.after for a subagent call. The subagent, in session `childID`, has only just started. */
export function v2SubagentReturned(input: unknown, childID: string, ids: V2Ids = {}): V2Completed {
  const text = `The subagent is working in the background (sessionID: ${childID}).`;
  const running = { sessionID: childID, status: "running" };
  const result: V2Result = { output: { ...running, output: text }, content: [{ type: "text", text }], metadata: running };
  return v2Completed(input, result, { ...SUBAGENT, ...ids });
}

/** The event of execute.after for a subagent call that failed, such as one naming an agent that does not exist. */
export const v2SubagentFailed = (input: unknown, message: string, ids: V2Ids = {}) =>
  ({ ...v2Ids({ ...SUBAGENT, ...ids }), input, status: "error", error: toolError(message) }) as unknown as V2After;

type V2Event = Parameters<typeof v2Event>[0];
let eventCount = 0;
const sessionEvent = (type: string, data: Record<string, unknown>, envelope: object = {}) => {
  const id = `evt_${++eventCount}`;
  const durable = { aggregateID: data.sessionID, seq: eventCount, version: 1 };
  return { id, created: 1_800_000_000_000, type, durable, ...envelope, data } as unknown as V2Event;
};

/** A new session; a subagent's has a parent. */
export const v2Created = (sessionID: string, parentID?: string) => {
  const location = { directory: "/secret/folder" };
  const parent = parentID !== undefined && { parentID };
  return sessionEvent("session.created", { sessionID, location, ...parent, title: "secret title" }, { location });
};

/** A session that went idle. V2 sends no folder with it. */
export const v2Ended = (sessionID: string, how: "succeeded" | "failed" | "interrupted" = "succeeded", reason = "user") =>
  sessionEvent(`session.execution.${how}`, {
    sessionID,
    ...(how === "failed" && { error: { message: "secret error" } }),
    ...(how === "interrupted" && { reason }),
  });

/** A session that began to work. */
export const v2Started = (sessionID: unknown) => sessionEvent("session.execution.started", { sessionID });
export const v2Deleted = (sessionID: unknown) => sessionEvent("session.deleted", { sessionID });

/** Text that a prompt carries and the plugin must never pass on. */
export const V2_PRIVATE = "private words of a V2 prompt";
/** These events are sent once and not kept, so they have no `durable`. */
const promptEvent = (type: string, data: Record<string, unknown>) => sessionEvent(type, data, { durable: undefined });

/** A permission prompt that opened, or a question, which V2 asks with a form. */
export const v2Asked = (kind: "permission" | "question", id: unknown, sessionID: unknown) =>
  kind === "permission"
    ? promptEvent("permission.asked", {
        ...{ id, sessionID, action: "shell", resources: [V2_PRIVATE], save: [V2_PRIVATE] },
        ...{ metadata: { command: V2_PRIVATE }, source: { type: "tool", messageID: V2_IDS.messageID, callID: V2_IDS.id } },
      })
    : promptEvent("form.created", {
        form: {
          ...{ id, sessionID, title: V2_PRIVATE, metadata: { kind: "question" } },
          fields: [{ type: "string", key: "q0", label: V2_PRIVATE }],
        },
      });

/** A prompt the user answered. */
export const v2Answered = (kind: "permission" | "question", id: unknown, sessionID: unknown) =>
  kind === "permission"
    ? promptEvent("permission.replied", { sessionID, requestID: id, reply: "once" })
    : promptEvent("form.replied", { id, sessionID, answer: { q0: V2_PRIVATE } });

/** A prompt the user refused or closed. */
export const v2Refused = (kind: "permission" | "question", id: unknown, sessionID: unknown) =>
  kind === "permission"
    ? promptEvent("permission.replied", { sessionID, requestID: id, reply: "reject" })
    : promptEvent("form.cancelled", { id, sessionID });

/** A shell command that began to run, for the call of a session. */
export const v2ShellStarted = (id: unknown, sessionID: unknown) =>
  promptEvent("shell.created", {
    info: {
      ...{ id, status: "running", command: V2_PRIVATE, cwd: "/secret/folder", shell: "/bin/bash", file: "/tmp/sh.txt" },
      ...{ metadata: { sessionID, callID: V2_IDS.id, background: true }, time: { started: 1_800_000_000_000 } },
    },
  });
export const v2ShellExited = (id: unknown) => promptEvent("shell.exited", { id, exit: 0, status: "exited" });
export const v2ShellDeleted = (id: unknown) => promptEvent("shell.deleted", { id });

/** A job that runs in the background, or that ended. */
export const v2Job = (id: unknown, sessionID: unknown, status: unknown, kind = "codemode") =>
  promptEvent("experimental.job.updated", {
    info: { kind, id, sessionID, status, title: V2_PRIVATE, time: { started: 1_800_000_000_000 } },
  });

interface ShellRun {
  /** The exit code, or null for a command that SIGTERM ended. */
  exit?: number | null;
  /** The file with the whole output, when V2 cut it. */
  savedTo?: string;
}

/** What the shell tool returns for a command that printed `stdout`. */
export function v2ShellResult(stdout: string, { exit = 0, savedTo }: ShellRun = {}): V2Result {
  const truncated = savedTo !== undefined;
  const ended = exit === null ? { signal: "SIGTERM" } : {};
  const remark = `Exit code: ${exit ?? "143 (SIGTERM)"}`;
  return {
    output: {
      ...{ output: stdout, exitCode: exit, truncated, wallTimeSeconds: 1, ...ended },
      ...(truncated && { fullOutputPath: savedTo }),
    },
    content: [
      { type: "text", text: stdout || (exit === 0 ? "(no output, exit code 0)" : "(no output)") },
      ...(exit === 0 ? [] : [{ type: "text" as const, text: remark }]),
    ],
    metadata: { status: "completed", truncated, ...ended, ...(exit !== null && { exit }) },
  };
}

/** The event of execute.after for a shell command that printed `stdout`. */
export const v2After = (command: string, stdout: string, run?: ShellRun, ids?: V2Ids) =>
  v2Completed({ command }, v2ShellResult(stdout, run), ids);

/** The text of a cut output: its ends, and between them what was cut and where the whole is. */
export const v2CutText = (whole: string, savedTo: string) =>
  [whole.slice(0, 20), `[part of line 1 of 1 cut (9 KB); full output saved to ${savedTo}]`, whole.slice(-20)].join("\n\n");

/** A command still running in the background. V2 leaves out `output` for one it found again after a restart. */
export function v2Background(command: string, restarted = false): V2Completed {
  const moved = "Command moved to the background (shell ID: sh_1).\nPID: 7\nOutput is streaming to: /tmp/sh_1.txt";
  const result: V2Result = {
    content: [
      { type: "text", text: moved },
      { type: "text", text: "You will be notified automatically when the command finishes." },
    ],
    metadata: { status: "running", truncated: false, shellID: "sh_1", pid: 7 },
  };
  const output = { output: moved, exitCode: null, truncated: false, shellID: "sh_1", pid: 7, fullOutputPath: "/tmp/sh_1.txt" };
  return v2Completed({ command, background: true }, restarted ? result : { ...result, output });
}

export interface V2Host {
  ctx: Plugin.Context;
  before(event: V2Before): Promise<V2Before>;
  after(event: V2After): Promise<V2After>;
  /** What V2 does before it starts a shell command. The hook gets the event itself, not a copy. */
  create(event: ShellCreateBefore): Promise<ShellCreateBefore>;
  /** Sends a session event to every subscriber, and lets it be handled. */
  emit(event: V2Event): Promise<void>;
  /** Ends every subscription with an error. */
  breakStream(): Promise<void>;
  /** How many subscriptions are open. */
  listening(): number;
  /** What session.synthetic was called with. */
  prompts: unknown[];
}

/**
 * V2's ctx.event.subscribe. Written by hand and not as an async generator, whose
 * return() would wait behind the next() that is pending.
 */
function eventStream() {
  interface Subscription {
    types: readonly string[] | undefined;
    queue: V2Event[];
    wake: () => void;
    error?: Error;
  }
  const open = new Set<Subscription>();
  const subscribe = ({ types, signal }: { types?: readonly string[]; signal?: AbortSignal } = {}) => ({
    [Symbol.asyncIterator]() {
      const own: Subscription = { types, queue: [], wake: () => {} };
      const close = () => {
        open.delete(own);
        own.wake();
      };
      open.add(own);
      signal?.addEventListener("abort", close, { once: true });
      if (signal?.aborted) close();
      return {
        async next(): Promise<IteratorResult<V2Event>> {
          while (open.has(own)) {
            const value = own.queue.shift();
            if (value) return { done: false, value };
            await new Promise<void>((resolve) => (own.wake = resolve));
          }
          if (own.error) throw own.error;
          return { done: true, value: undefined };
        },
        async return(): Promise<IteratorResult<V2Event>> {
          close();
          return { done: true, value: undefined };
        },
      };
    },
  });
  const wakeAll = async (change: (own: Subscription) => void) => {
    for (const own of [...open]) {
      change(own);
      own.wake();
    }
    await new Promise((resolve) => setTimeout(resolve, 1));
  };
  return {
    subscribe,
    listening: () => open.size,
    emit: (event: V2Event) =>
      wakeAll((own) => {
        if (!own.types || own.types.includes(event.type)) own.queue.push(event);
      }),
    breakStream: () =>
      wakeAll((own) => {
        own.error = new Error("secret stream error");
        open.delete(own);
      }),
  };
}

/**
 * A stand-in for the part of V2 that a plugin's setup() sees, and the two calls
 * V2 makes to its hooks. As V2's adapter does, a callback gets a copy of the
 * event, and only what it may change is copied back. Outside version control V2
 * reports the session's folder as the project's.
 */
export function v2Host(directory: string, project: string = directory, more: object = {}): V2Host {
  const hooks = new Map<string, (event: unknown) => Promise<void> | void>();
  const { subscribe, ...stream } = eventStream();
  const prompts: unknown[] = [];
  const hook = async (name: string, callback: (event: unknown) => Promise<void> | void) => {
    hooks.set(name, callback);
    return { dispose: async () => {} };
  };
  const ctx = {
    location: { directory, project: { id: "global", directory: project, canonical: project } },
    options: {},
    tool: { hook },
    shell: { hook },
    event: { subscribe },
    session: { synthetic: async (input: unknown) => void prompts.push(input) },
    ...more,
  } as unknown as Plugin.Context;
  const trigger = async <Event extends object>(name: string, event: Event, changeable: string[]): Promise<Event> => {
    const copy = { ...event } as Record<string, unknown>;
    await hooks.get(name)?.(copy);
    return Object.assign(event, Object.fromEntries(changeable.filter((key) => key in copy).map((key) => [key, copy[key]])));
  };
  return {
    ctx,
    ...stream,
    prompts,
    before: (event) => trigger("execute.before", event, ["tool", "input"]),
    after: (event) => trigger("execute.after", event, event.status === "completed" ? ["result"] : ["error"]),
    create: async (event) => {
      await hooks.get("create.before")?.(event);
      return event;
    },
  };
}
