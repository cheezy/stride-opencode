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
// - the argument of setup(): packages/plugin/src/promise/plugin.ts, `Context`,
//   and packages/schema/src/location.ts
//
// V2 puts a tool's arguments on `input` of both events. Check this file against
// the source when the supported V2 version moves.
import type { Plugin } from "@opencode/plugin";
import type { ToolHooks } from "@opencode/plugin/promise/tool";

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

/** The event of execute.before, for any tool's `input`. */
export const v2BeforeInput = (input: unknown, ids: V2Ids = {}) => ({ ...V2_IDS, ...ids, input }) as unknown as V2Before;

/** The event of execute.before for a shell command. */
export const v2Before = (command: unknown, ids?: V2Ids) => v2BeforeInput({ command }, ids);

/** The event of execute.after for a call that completed with `result`. */
export const v2Completed = (input: unknown, result: V2Result, ids: V2Ids = {}) =>
  ({ ...V2_IDS, ...ids, input, status: "completed", result }) as unknown as V2Completed;

/** The event of execute.after for a call that failed, such as a command that could not start. */
export const v2Failed = (command: string, message: string) =>
  ({ ...V2_IDS, input: { command }, status: "error", error: { message } }) as unknown as V2After;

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
}

/**
 * A stand-in for the part of V2 that a plugin's setup() sees, and the two calls
 * V2 makes to its hooks. As V2's adapter does, a callback gets a copy of the
 * event, and only what it may change is copied back. Outside version control V2
 * reports the session's folder as the project's.
 */
export function v2Host(directory: string, project: string = directory, more: object = {}): V2Host {
  const hooks = new Map<string, (event: unknown) => Promise<void> | void>();
  const ctx = {
    location: { directory, project: { id: "global", directory: project, canonical: project } },
    options: {},
    tool: {
      hook: async (name: string, callback: (event: unknown) => Promise<void> | void) => {
        hooks.set(name, callback);
        return { dispose: async () => {} };
      },
    },
    ...more,
  } as unknown as Plugin.Context;
  const trigger = async <Event extends object>(name: string, event: Event, changeable: string[]): Promise<Event> => {
    const copy = { ...event } as Record<string, unknown>;
    await hooks.get(name)?.(copy);
    return Object.assign(event, Object.fromEntries(changeable.filter((key) => key in copy).map((key) => [key, copy[key]])));
  };
  return {
    ctx,
    before: (event) => trigger("execute.before", event, ["tool", "input"]),
    after: (event) => trigger("execute.after", event, event.status === "completed" ? ["result"] : ["error"]),
  };
}
