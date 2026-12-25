// OpenCode V2's side of the plugin (W3382): it turns V2's tool events into the
// shapes of ./host-call and holds no Stride rule. The events are in
// ./fixtures/v2-events, with the OpenCode source they were copied from.
//
// V2 gives each hook one event. A throw in `execute.before` stops the call. A
// throw in `execute.after` is a defect in V2 rather than a tool error
// (packages/plugin/src/promise/adapter.ts at v2.6.7), so that hook never throws.
//
// @opencode/plugin is imported for its types only: a V1 user does not have it.
import type { Plugin } from "@opencode/plugin";
import type { ToolHooks } from "@opencode/plugin/promise/tool";
import { createCore } from "./core";
import type { HostCall, HostOptions, HostResult } from "./host-call";
import { safeCallId } from "./step-events";

type BeforeEvent = ToolHooks["execute.before"];
type AfterEvent = ToolHooks["execute.after"];
type CompletedEvent = Extract<AfterEvent, { status: "completed" }>;

/** What V2's shell tool sends for a command that printed nothing: exit code 0 first, then any other. */
const V2_NO_OUTPUT = ["(no output, exit code 0)", "(no output)"];

/** A call from V2's event. `input` is what the model wrote, so it can be anything. */
export function v2Call(event: BeforeEvent | AfterEvent): HostCall {
  const command = (event.input as { command?: unknown } | null | undefined)?.command;
  return {
    toolName: event.tool,
    command: typeof command === "string" ? command : "",
    toolArgs: event.input,
    sessionId: event.sessionID,
    callId: safeCallId(event.id),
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
  const text = printed(event.result);
  return {
    readText: () => text,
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
    silentText: V2_NO_OUTPUT.find((silent) => silent === text) ?? V2_NO_OUTPUT[0],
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

/** What V2 calls once for each project folder it opens. */
export async function setup(ctx: Plugin.Context): Promise<void> {
  // Test-only, by the same cast as in ./v1. Never from `ctx.options`, which is
  // the user's own configuration.
  const { hookTimeoutsMs, killGraceMs, versionCheck, heartbeat } = ctx as unknown as Omit<HostOptions, "projectDir">;
  // The folder of the checkout, as V1's `worktree` is. `location.directory` is
  // the session's folder, which can be a subfolder with no .stride.md. Outside
  // version control V2 makes the two the same.
  const projectDir = ctx.location.project.directory;
  const core = createCore({ projectDir, hookTimeoutsMs, killGraceMs, versionCheck, heartbeat });

  await ctx.tool.hook("execute.before", async (event) => {
    const refusal = await core.before(v2Call(event));
    // V2 gives the agent this message as the call's error. It can hold a
    // command's output, so it goes nowhere else.
    if (refusal !== null) throw new Error(refusal);
  });

  await ctx.tool.hook("execute.after", async (event) => {
    // A call that failed has no reply to read, so nothing it did is proven, even
    // when it was stopped halfway. V1 does not report one either.
    if (event.status !== "completed") return;
    try {
      await core.after({ ...v2Call(event), result: v2Result(event), fallbackSessionId: "" });
    } catch {
      process.stderr.write("stride: the work after a tool call stopped on an unexpected error\n");
    }
  });
}
