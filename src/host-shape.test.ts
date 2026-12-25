// The plugin as OpenCode V1 loads and calls it. The payloads come from
// ./fixtures/v1-payloads, which names the OpenCode source files and tag they
// were copied from.
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { V1_IDS, v1After, v1Before, v1BeforeArgs, v1PluginInput } from "./fixtures/v1-payloads";
import * as index from "./index";
import { detectHook, extractCommand, isStrideApiCall } from "./index";

type Hook = (i: unknown, o?: unknown) => Promise<void>;
type Hooks = Record<"tool.execute.before" | "tool.execute.after", Hook>;
type Server = (i: unknown) => Promise<Hooks>;

const ROOT = join(import.meta.dir, "..");
const CLAIM = "curl -sS -X POST http://localhost:1/api/tasks/claim -d '{}'";
const COMPLETE = "curl -sS -X PATCH http://localhost:1/api/tasks/42/complete -d '{}'";
const REVIEWED = "curl -sS -X PATCH http://localhost:1/api/tasks/42/mark_reviewed -d '{}'";

/** What is wrong with an entry module, or null. */
function entryFault(mod: Record<string, unknown>): string | null {
  const names = Object.keys(mod);
  if (names.length !== 1 || names[0] !== "default") return `exports ${names.join(", ") || "nothing"}`;
  const plugin = mod.default as { id?: unknown; server?: unknown } | null;
  if (typeof plugin !== "object" || plugin === null) return "the default export is not an object";
  if (plugin.id !== "stride") return "the id is not stride";
  if (typeof plugin.server !== "function") return "server is not a function";
  return null;
}

/** The module at a package.json path, read the way OpenCode imports it. */
async function entryModule(file: string): Promise<Record<string, unknown>> {
  return (await import(resolve(ROOT, file))) as Record<string, unknown>;
}

function packageJson() {
  return JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8"));
}

describe("V1 entry", () => {
  const server = () => {};

  it("V1 entry: the entry module has one export, an object with id and server()", async () => {
    const mod = await entryModule(packageJson().main);
    expect(entryFault(mod)).toBeNull();
    expect((mod.default as { server: unknown }).server).toBe(index.StridePlugin);
  });

  it("V1 entry: main, module and every package export name that module", () => {
    const pkg = packageJson();
    expect(pkg.main).toBe("src/plugin.ts");
    expect(pkg.module).toBe("src/plugin.ts");
    expect(pkg.exports).toEqual({ ".": "./src/plugin.ts", "./server": "./src/plugin.ts" });
  });

  it("V1 entry: a module with any extra export fails the entry test", () => {
    const good = { default: { id: "stride", server } };
    expect(entryFault(good)).toBeNull();
    expect(entryFault({ ...good, PROTECTED_SUB_SKILLS: [] })).toBe("exports default, PROTECTED_SUB_SKILLS");
    expect(entryFault({ ...good, StridePlugin: server })).toBe("exports default, StridePlugin");
    expect(entryFault({ ...good, nothing: undefined })).toBe("exports default, nothing");
    expect(entryFault({ ...index })).toContain("SKILL_ACTIVATION_TOOLS");
  });

  it("V1 entry: a wrong default export fails the entry test", () => {
    expect(entryFault({})).toBe("exports nothing");
    expect(entryFault({ StridePlugin: server })).toBe("exports StridePlugin");
    expect(entryFault({ default: server })).toBe("the default export is not an object");
    expect(entryFault({ default: null })).toBe("the default export is not an object");
    expect(entryFault({ default: { server } })).toBe("the id is not stride");
    expect(entryFault({ default: { id: "stride", server: {} } })).toBe("server is not a function");
  });

  it("V1 entry: src/index.ts still loads for a config that names it by path", async () => {
    expect(index.default).toBe((await entryModule(packageJson().main)).default as typeof index.default);
    expect(index.default).toMatchObject({ id: "stride", server: index.StridePlugin });
  });
});

describe("reading the command from V1 payloads", () => {
  const command = (pair: unknown[]) => extractCommand(pair[0], pair[1]);

  it("reads args.command from the output of before and the input of after", () => {
    expect(command(v1Before(COMPLETE))).toBe(COMPLETE);
    expect(extractCommand(v1After(CLAIM, "{}")[0])).toBe(CLAIM);
  });

  it("prefers the input's command over the output's", () => {
    expect(extractCommand(v1After("a", "")[0], { args: { command: "b" } })).toBe("a");
  });

  it("never takes a tool's result text for a command", () => {
    const [input, output] = v1After("", CLAIM);
    expect(extractCommand(input, output)).toBe("");
  });

  it("gives an empty string for args that are missing or not an object", () => {
    for (const args of [undefined, null, 7, true, COMPLETE, [COMPLETE], {}, { filePath: COMPLETE }]) {
      expect(command(v1BeforeArgs(args))).toBe("");
      expect(extractCommand({ ...V1_IDS, args })).toBe("");
    }
    for (const output of [undefined, null, {}, COMPLETE]) expect(command([V1_IDS, output])).toBe("");
  });

  it("gives an empty string for a command that is empty or not a string", () => {
    for (const value of ["", undefined, null, 7, [COMPLETE], { url: COMPLETE }]) {
      expect(command(v1Before(value))).toBe("");
      expect(extractCommand({ ...V1_IDS, args: { command: value } })).toBe("");
    }
  });

  it("gives an empty string for a nested command that is empty or not a string", () => {
    for (const value of ["", null, 7, [COMPLETE], { url: COMPLETE }]) {
      expect(extractCommand({ input: { command: value } })).toBe("");
      expect(extractCommand({ input: { args: [value] } })).toBe("");
    }
    for (const args of [null, COMPLETE, { 0: COMPLETE }, []]) expect(extractCommand({ input: { args } })).toBe("");
    for (const input of [null, 7, COMPLETE]) expect(extractCommand({ input })).toBe("");
  });

  it("falls through a nested command that is not a string to the next place", () => {
    expect(extractCommand({ input: { command: 7, args: [COMPLETE] } })).toBe(COMPLETE);
    expect(extractCommand({ input: { command: 7 }, args: { command: COMPLETE } })).toBe(COMPLETE);
  });

  it("finds the hook of each lifecycle call", () => {
    const after = (c: string) => detectHook("after", extractCommand(v1After(c, "{}")[0]));
    expect(after(CLAIM)).toBe("before_doing");
    expect(after(COMPLETE)).toBe("before_review");
    expect(after(REVIEWED)).toBe("after_review");
    expect(after("ls")).toBeNull();
    expect(detectHook("before", command(v1Before(COMPLETE)))).toBe("after_doing");
    expect(detectHook("before", command(v1Before(CLAIM)))).toBeNull();
    expect(detectHook("before", command(v1Before(REVIEWED)))).toBeNull();
  });

  it("sees a Stride API call", () => {
    expect(isStrideApiCall(v1After(CLAIM, "{}")[0])).toBe(true);
    expect(isStrideApiCall(v1After("ls", "x")[0])).toBe(false);
  });
});

describe("the hooks server() returns, on V1 payloads", () => {
  const SECTIONS = ["before_doing", "after_doing", "before_review", "after_review", "after_goal"];
  const VERSION_CHECK = process.env.STRIDE_OPENCODE_VERSION_CHECK;
  let dir: string;
  let hooks: Hooks;

  const ran = () => (existsSync(join(dir, "ran.log")) ? readFileSync(join(dir, "ran.log"), "utf8") : "");
  const section = (name: string, body: string) => `## ${name}\n\`\`\`bash\n${body}\n\`\`\`\n\n`;
  const strideMd = (own: Record<string, string> = {}) =>
    writeFileSync(
      join(dir, ".stride.md"),
      SECTIONS.map((name) => section(name, own[name] ?? `echo "${name} $TASK_IDENTIFIER:$GOAL_ID" >> ran.log`)).join(""),
    );
  const serve = async (worktree?: string) => {
    const { default: plugin } = await entryModule(packageJson().main);
    return (plugin as { server: Server }).server(v1PluginInput(dir, worktree));
  };
  const task = { id: 42, identifier: "W42", title: "t", status: "in_progress", needs_review: false };
  const claimReply = JSON.stringify({
    data: task,
    claim_id: 777,
    hook: { name: "before_doing", env: { TASK_ID: "42", TASK_IDENTIFIER: "W42" } },
  });
  const goalReply = JSON.stringify({
    data: task,
    hooks: [{ name: "after_goal", env: { GOAL_ID: "9" } }],
  });
  const claim = () => hooks["tool.execute.after"](...v1After(CLAIM, claimReply));

  beforeEach(async () => {
    process.env.STRIDE_OPENCODE_VERSION_CHECK = "0";
    dir = mkdtempSync(join(tmpdir(), "stride-host-"));
    mkdirSync(join(dir, ".stride"));
    strideMd();
    hooks = await serve();
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
    if (VERSION_CHECK === undefined) delete process.env.STRIDE_OPENCODE_VERSION_CHECK;
    else process.env.STRIDE_OPENCODE_VERSION_CHECK = VERSION_CHECK;
  });

  it("V1 server(): the returned hooks run before_doing and after_doing against a temporary project's .stride.md", async () => {
    await claim();
    expect(ran()).toBe("before_doing W42:\n");
    await hooks["tool.execute.before"](...v1Before(COMPLETE));
    expect(ran()).toBe("before_doing W42:\nafter_doing W42:\n");
  });

  it("V1 after: a claim in input.args.command runs before_doing", async () => {
    await claim();
    expect(ran()).toBe("before_doing W42:\n");
    expect(JSON.parse(readFileSync(join(dir, ".stride-env-cache"), "utf8")).TASK_CLAIM_ID).toBe("777");
  });

  it("V1 before: a completion in output.args.command runs after_doing", async () => {
    await hooks["tool.execute.before"](...v1Before(COMPLETE));
    expect(ran()).toBe("after_doing :\n");
  });

  it("V1 before: a failing after_doing throws, so the completion never runs", async () => {
    strideMd({ after_doing: "exit 3" });
    await expect(hooks["tool.execute.before"](...v1Before(COMPLETE))).rejects.toThrow('"exit_code":3');
  });

  it("V1 after: a completion runs before_review, then after_goal when the reply arms it", async () => {
    await claim();
    await hooks["tool.execute.after"](...v1After(COMPLETE, goalReply));
    expect(ran()).toBe("before_doing W42:\nbefore_review W42:\nafter_goal W42:9\n");
  });

  it("V1 after: mark_reviewed runs after_review, then after_goal when the reply arms it", async () => {
    await claim();
    await hooks["tool.execute.after"](...v1After(REVIEWED, goalReply));
    expect(ran()).toBe("before_doing W42:\nafter_review W42:\nafter_goal :9\n");
  });

  it("V1 after: an unrelated command runs no hook", async () => {
    for (const other of ["ls", "curl http://localhost:1/api/tasks/next", "curl http://localhost:1/api/tasks/42"]) {
      await hooks["tool.execute.before"](...v1Before(other));
      await hooks["tool.execute.after"](...v1After(other, claimReply));
    }
    expect(ran()).toBe("");
  });

  it("V1 before: missing or non-object args run no hook and do not throw", async () => {
    for (const args of [undefined, null, 7, COMPLETE, [COMPLETE]]) {
      await hooks["tool.execute.before"](...v1BeforeArgs(args));
    }
    for (const output of [undefined, null, {}]) await hooks["tool.execute.before"](V1_IDS, output);
    expect(ran()).toBe("");
  });

  it("V1 before: an empty or non-string command runs no hook", async () => {
    for (const command of ["", undefined, null, 7, [COMPLETE], { url: COMPLETE }]) {
      await hooks["tool.execute.before"](...v1Before(command));
    }
    expect(ran()).toBe("");
  });

  it("V1 before: the nested input.command shape still works", async () => {
    await hooks["tool.execute.before"]({ input: { command: COMPLETE } });
    expect(ran()).toBe("after_doing :\n");
  });

  /** Runs an after event and returns what its result text gained. */
  const added = async (command: string, reply: string) => {
    const [input, result] = v1After(command, reply);
    await hooks["tool.execute.after"](input, result);
    expect(result.output.startsWith(reply)).toBe(true);
    return result.output.slice(reply.length).trim();
  };

  it("V1 after: a failing section adds its result to the tool's text, the only part the agent sees", async () => {
    const reply = JSON.stringify({ data: task, hooks: [] });
    for (const [name, command, text] of [
      ["before_doing", CLAIM, claimReply],
      ["before_review", COMPLETE, reply],
      ["after_review", REVIEWED, reply],
    ]) {
      strideMd({ [name]: "echo why >&2; exit 3" });
      const result = JSON.parse(await added(command, text));
      expect(result).toMatchObject({ hook: name, status: "failed", exit_code: 3, timed_out: false });
      expect(result.stderr).toContain("why");
      expect(JSON.stringify(result)).not.toContain("curl");
    }
  });

  it("V1 after: after_goal adds its result to the tool's text, passed or failed", async () => {
    expect(JSON.parse(await added(COMPLETE, goalReply))).toMatchObject({ hook: "after_goal", status: "success" });
    strideMd({ after_goal: "exit 4" });
    expect(JSON.parse(await added(COMPLETE, goalReply))).toMatchObject({
      hook: "after_goal",
      status: "failed",
      exit_code: 4,
    });
  });

  it("V1 after: a passing section adds nothing to the tool's text", async () => {
    const reply = JSON.stringify({ data: task, hooks: [] });
    expect(await added(CLAIM, claimReply)).toBe("");
    expect(await added(COMPLETE, reply)).toBe("");
    expect(await added(REVIEWED, reply)).toBe("");
    expect(ran()).toContain("after_review");
  });

  it("V1 after: a failing section does not throw when the result has no text", async () => {
    strideMd({ before_doing: "echo ran >> ran.log; exit 3" });
    const [input] = v1After(CLAIM, claimReply);
    for (const result of [undefined, null, {}, { output: 7 }]) await hooks["tool.execute.after"](input, result);
    expect(ran()).toBe("ran\n".repeat(4));
  });

  it("V1 server(): every section gets its own name in HOOK_NAME", async () => {
    strideMd(Object.fromEntries(SECTIONS.map((name) => [name, 'echo "$HOOK_NAME" >> ran.log'])));
    await claim();
    await hooks["tool.execute.before"](...v1Before(COMPLETE));
    await hooks["tool.execute.after"](...v1After(COMPLETE, goalReply));
    await hooks["tool.execute.after"](...v1After(REVIEWED, JSON.stringify({ data: task, hooks: [] })));
    expect(ran()).toBe("before_doing\nafter_doing\nbefore_review\nafter_goal\nafter_review\n");
  });

  it("V1 after: a completion that printed nothing is not reported as unparsable", async () => {
    const write = process.stderr.write;
    let text = "";
    process.stderr.write = ((chunk: unknown) => ((text += String(chunk)), true)) as typeof write;
    try {
      await hooks["tool.execute.after"](...v1After(COMPLETE, ""));
      expect(text).toBe("");
      await hooks["tool.execute.after"](...v1After(COMPLETE, "{cut"));
      expect(text).toContain("completion response was unparsable");
    } finally {
      process.stderr.write = write;
    }
  });

  it("V1 server(): a folder outside git, whose worktree is /, uses its own .stride.md", async () => {
    hooks = await serve("/");
    await claim();
    await hooks["tool.execute.before"](...v1Before(COMPLETE));
    expect(ran()).toBe("before_doing W42:\nafter_doing W42:\n");
  });

  it("V1 server(): a session in a subfolder uses the worktree's .stride.md", async () => {
    const { default: plugin } = await entryModule(packageJson().main);
    hooks = await (plugin as { server: Server }).server(v1PluginInput(join(dir, "sub"), dir));
    await claim();
    expect(ran()).toBe("before_doing W42:\n");
  });

  const git = (...args: string[]) => {
    const result = Bun.spawnSync(["git", "-c", "commit.gpgsign=false", ...args], { cwd: dir });
    if (result.exitCode !== 0) throw new Error(result.stderr.toString());
    return result.stdout.toString().trim();
  };

  it("server(): with no $ from the host it records the base ref and sends the diff", async () => {
    git("init", "-q");
    git("config", "user.email", "test@test.local");
    git("config", "user.name", "Test");
    writeFileSync(join(dir, "work.txt"), "one\n");
    git("add", "work.txt");
    git("commit", "-q", "-m", "one");
    writeFileSync(join(dir, ".stride_auth.md"), "- **API URL:** `http://localhost:1`\n- **API Token:** `test`\n");

    const { $: _shell, ...withoutShell } = v1PluginInput(dir);
    const { default: plugin } = await entryModule(packageJson().main);
    hooks = await (plugin as { server: Server }).server(withoutShell);
    const reply = JSON.parse(claimReply);
    reply.data.needs_review = true;
    reply.hook.env.TASK_NEEDS_REVIEW = "true";
    await hooks["tool.execute.after"](...v1After(CLAIM, JSON.stringify(reply)));
    const cache = JSON.parse(readFileSync(join(dir, ".stride-env-cache"), "utf8"));
    expect(cache.TASK_BASE_REF).toBe(git("rev-parse", "HEAD"));

    writeFileSync(join(dir, "work.txt"), "two\n");
    const realFetch = globalThis.fetch;
    const sent: string[] = [];
    globalThis.fetch = (async (_url: unknown, init?: { body?: unknown }) => {
      sent.push(String(init?.body ?? "null"));
      return new Response("{}", { status: 200 });
    }) as unknown as typeof fetch;
    try {
      await hooks["tool.execute.before"](...v1Before(COMPLETE));
    } finally {
      globalThis.fetch = realFetch;
    }
    const upload = sent.map((body) => JSON.parse(body)?.changed_files?.data).find(Boolean) ?? "";
    const files = JSON.parse(Buffer.from(upload, "base64").toString("utf8")) as { path: string; diff: string }[];
    expect(files.find((file) => file.path === "work.txt")?.diff).toContain("+two");
  });

  it("server(): with no git installed a claim still runs before_doing", async () => {
    const bin = join(dir, "bin");
    mkdirSync(bin);
    symlinkSync("/bin/sh", join(bin, "sh"));
    const path = process.env.PATH;
    process.env.PATH = bin;
    try {
      await claim();
    } finally {
      process.env.PATH = path;
    }
    expect(ran()).toBe("before_doing W42:\n");
    expect(JSON.parse(readFileSync(join(dir, ".stride-env-cache"), "utf8")).TASK_BASE_REF).toBeUndefined();
  });
});
