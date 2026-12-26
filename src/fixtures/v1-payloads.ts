// What OpenCode V1 hands this plugin, copied from its source so the tests never
// invent a shape. Repository github.com/anomalyco/opencode, tag v1.19.6:
//
// - tool.execute.before and tool.execute.after:
//   packages/opencode/src/session/tools.ts, lines 104-126
// - the shell tool's result, and its text for a silent command:
//   packages/opencode/src/tool/shell.ts, lines 575-594
// - shell.env, and how its result is laid over V1's own environment:
//   packages/opencode/src/tool/shell.ts, `shellEnv`
// - the shell tool's name, still "bash" in V1:
//   packages/opencode/src/tool/shell/id.ts
// - the argument of server():
//   packages/opencode/src/plugin/index.ts, `const input: PluginInput`
// - the events of a permission prompt and of a question:
//   packages/schema/src/v1/permission.ts and question.ts, and when they are
//   sent: packages/opencode/src/permission/index.ts and question/index.ts
// - the worktree of a folder outside version control:
//   packages/opencode/src/project/project.ts, `fromDirectory`
//
// V1 puts a tool's arguments on the OUTPUT of tool.execute.before and on the
// INPUT of tool.execute.after. Check this file against the source when the
// supported V1 version moves.
import { $ } from "bun";

export const V1_IDS = { tool: "bash", sessionID: "ses_v1fixture", callID: "call_v1fixture" };

export type V1Ids = Partial<Record<keyof typeof V1_IDS, unknown>> & Record<string, unknown>;

export interface V1Result<Metadata> {
  title: string;
  metadata: Metadata;
  output: string;
  attachments: undefined;
}

/** The two arguments of tool.execute.before, for any tool's `args`. */
export function v1BeforeArgs(args: unknown, ids: V1Ids = {}): [V1Ids, { args: unknown }] {
  return [{ ...V1_IDS, ...ids }, { args }];
}

/** The two arguments of tool.execute.before for a shell command. */
export function v1Before(command: unknown, ids?: V1Ids): [V1Ids, { args: unknown }] {
  return v1BeforeArgs({ command }, ids);
}

/** The two arguments of tool.execute.after for any tool's `args` and result text. */
export function v1AfterArgs<Args>(
  args: Args,
  output: string,
  ids: V1Ids = {},
): [V1Ids & { args: Args }, V1Result<object>] {
  return [{ ...V1_IDS, ...ids, args }, { title: "", metadata: {}, output, attachments: undefined }];
}

/** The two arguments of tool.execute.after for a shell command that printed `stdout`. */
export function v1After(
  command: string,
  stdout: string,
  ids: V1Ids = {},
): [V1Ids & { args: { command: string } }, V1Result<{ output: string; exit: number; truncated: boolean }>] {
  const output = stdout || "(no output)";
  const [input, result] = v1AfterArgs({ command }, output, ids);
  return [input, { ...result, title: command, metadata: { output, exit: 0, truncated: false } }];
}

/** The two arguments of shell.env. V1 starts from an empty `env` and lays the result over its own. */
export function v1ShellEnv(cwd: string): [{ cwd: string; sessionID: string; callID: string }, { env: Record<string, string> }] {
  return [{ cwd, sessionID: V1_IDS.sessionID, callID: V1_IDS.callID }, { env: {} }];
}

/** Text that a prompt carries and the plugin must never pass on. */
export const V1_PRIVATE = "private words of a V1 prompt";

const v1Event = (type: string, properties: Record<string, unknown>) => ({ event: { type, properties } });
const tool = { messageID: "msg_v1fixture", callID: V1_IDS.callID };

/** The argument of the event hook for a prompt that opened. */
export const v1Asked = (kind: "permission" | "question", id: unknown, sessionID: unknown) =>
  v1Event(
    `${kind}.asked`,
    kind === "permission"
      ? { id, sessionID, permission: "bash", patterns: [V1_PRIVATE], metadata: { command: V1_PRIVATE }, always: [V1_PRIVATE], tool }
      : { id, sessionID, questions: [{ question: V1_PRIVATE, header: V1_PRIVATE, options: [] }], tool },
  );

/** The same for a prompt the user answered. */
export const v1Answered = (kind: "permission" | "question", requestID: unknown, sessionID: unknown) =>
  v1Event(`${kind}.replied`, { sessionID, requestID, ...(kind === "permission" ? { reply: "once" } : { answers: [[V1_PRIVATE]] }) });

/** The same for a prompt the user refused or closed. */
export const v1Refused = (kind: "permission" | "question", requestID: unknown, sessionID: unknown) =>
  kind === "permission"
    ? v1Event("permission.replied", { sessionID, requestID, reply: "reject" })
    : v1Event("question.rejected", { sessionID, requestID });

/** The argument of server(). V1 reports "/" as the worktree outside version control. */
export function v1PluginInput(directory: string, worktree: string = directory) {
  return {
    client: {},
    project: { id: "global", worktree },
    worktree,
    directory,
    experimental_workspace: { register() {} },
    serverUrl: new URL("http://localhost:4096"),
    $,
  };
}
