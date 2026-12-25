// The plugin as OpenCode itself loads and calls it. OpenCode 1.16.2 refuses a
// module that exports anything but functions unless its default export is
// `{ id, server }`, and it passes a tool's arguments as `args`: on the input of
// tool.execute.after, on the output of tool.execute.before.
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as entry from "./index";
import { extractCommand, isStrideApiCall } from "./index";

type Hook = (i: unknown, o?: unknown) => Promise<void>;
type Hooks = Record<"tool.execute.before" | "tool.execute.after", Hook>;

const CLAIM = "curl -sS -X POST http://localhost:1/api/tasks/claim -d '{}'";
const COMPLETE = "curl -sS -X PATCH http://localhost:1/api/tasks/42/complete -d '{}'";
const at = { tool: "bash", sessionID: "ses_1", callID: "call_1" };

describe("the module OpenCode loads", () => {
  it("default-exports an object with an id and a server function", () => {
    const plugin = entry.default as { id?: unknown; server?: unknown };
    expect(plugin.id).toBe("stride");
    expect(plugin.server).toBe(entry.StridePlugin);
  });

  it("is named by package.json as main and module", () => {
    const pkg = JSON.parse(readFileSync(join(import.meta.dir, "..", "package.json"), "utf8"));
    expect([pkg.main, pkg.module]).toEqual(["src/index.ts", "src/index.ts"]);
  });
});

describe("extractCommand on OpenCode's own payloads", () => {
  it("reads args.command of tool.execute.after's input", () => {
    expect(extractCommand({ ...at, args: { command: CLAIM } })).toBe(CLAIM);
  });

  it("reads args.command of tool.execute.before's output", () => {
    expect(extractCommand(at, { args: { command: COMPLETE } })).toBe(COMPLETE);
  });

  it("prefers the input's command over the output's", () => {
    expect(extractCommand({ ...at, args: { command: "a" } }, { args: { command: "b" } })).toBe("a");
  });

  it("gives an empty string for a tool with no command", () => {
    expect(extractCommand({ ...at, args: { filePath: "x" } }, { args: { filePath: "x" } })).toBe("");
  });

  it("gives an empty string for a command that is not a string", () => {
    expect(extractCommand({ ...at, args: { command: 7 } }, { args: { command: ["ls"] } })).toBe("");
  });

  it("gives an empty string for null args", () => {
    expect(extractCommand({ ...at, args: null }, { args: null })).toBe("");
  });

  it("does not read the result text of tool.execute.after as a command", () => {
    expect(extractCommand({ ...at, args: {} }, { title: "", output: CLAIM, metadata: {} })).toBe("");
  });

  it("still sees a Stride API call", () => {
    expect(isStrideApiCall({ ...at, args: { command: CLAIM } })).toBe(true);
    expect(isStrideApiCall({ ...at, args: { command: "ls" } })).toBe(false);
  });
});

describe("the hooks on OpenCode's own payloads", () => {
  let dir: string;
  let hooks: Hooks;
  const ran = () => (existsSync(join(dir, "ran.log")) ? readFileSync(join(dir, "ran.log"), "utf8") : "");
  const strideMd = (afterDoing: string) =>
    writeFileSync(
      join(dir, ".stride.md"),
      `## before_doing\n\`\`\`bash\necho "before_doing $TASK_IDENTIFIER" >> ran.log\n\`\`\`\n\n` +
        `## after_doing\n\`\`\`bash\n${afterDoing}\n\`\`\`\n`,
    );
  const claimed = () => ({
    title: "claim",
    output: JSON.stringify({
      data: { id: 42, identifier: "W42", title: "t", status: "in_progress" },
      claim_id: 777,
      hook: { name: "before_doing", env: { TASK_ID: "42", TASK_IDENTIFIER: "W42" } },
    }),
    metadata: {},
  });

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), "stride-host-"));
    mkdirSync(join(dir, ".stride"));
    strideMd('echo "after_doing $TASK_IDENTIFIER" >> ran.log');
    const { server } = entry.default as unknown as { server: (i: unknown) => Promise<Hooks> };
    hooks = await server({ directory: dir, worktree: dir, client: {}, project: {} });
  });

  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it("runs before_doing and saves the claim id after a claim", async () => {
    await hooks["tool.execute.after"]({ ...at, args: { command: CLAIM } }, claimed());
    expect(ran()).toBe("before_doing W42\n");
    expect(JSON.parse(readFileSync(join(dir, ".stride-env-cache"), "utf8")).TASK_CLAIM_ID).toBe("777");
  });

  it("runs after_doing before a completion", async () => {
    await hooks["tool.execute.after"]({ ...at, args: { command: CLAIM } }, claimed());
    await hooks["tool.execute.before"](at, { args: { command: COMPLETE } });
    expect(ran()).toBe("before_doing W42\nafter_doing W42\n");
  });

  it("refuses the completion when after_doing fails", async () => {
    strideMd("exit 3");
    await expect(hooks["tool.execute.before"](at, { args: { command: COMPLETE } })).rejects.toThrow();
  });

  it("runs nothing for any other command", async () => {
    await hooks["tool.execute.before"](at, { args: { command: "ls" } });
    await hooks["tool.execute.after"]({ ...at, args: { command: "ls" } }, { title: "", output: "x", metadata: {} });
    expect(ran()).toBe("");
  });
});
