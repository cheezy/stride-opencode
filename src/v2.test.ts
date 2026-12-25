// The plugin as OpenCode V2 loads and calls it. The events come from
// ./fixtures/v2-events, which names the OpenCode source files and tag they were
// copied from. (W3382)
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runLifecycle, type Server } from "./fixtures/v1-lifecycle";
import {
  V2_IDS,
  v2After,
  v2Background,
  v2Before,
  v2BeforeInput,
  v2Completed,
  v2Created,
  v2CutText,
  v2Ended,
  v2Failed,
  v2Host,
  v2ShellResult,
  v2SubagentReturned,
  type V2After,
  type V2Completed,
  type V2Host,
  type V2Result,
} from "./fixtures/v2-events";
import { StridePlugin, default as byPath } from "./index";
import plugin from "./plugin";
import { sessionKeyFor } from "./session-signal";
import { v2Call, v2Result } from "./v2";

const ROOT = join(import.meta.dir, "..");
const API = "https://stride.test";
const CLAIM = `curl -sS -X POST ${API}/api/tasks/claim -d '{}'`;
const COMPLETE = `curl -sS -X PATCH ${API}/api/tasks/42/complete -d '{}'`;
const REVIEWED = `curl -sS -X PATCH ${API}/api/tasks/42/mark_reviewed -d '{}'`;
const SECTIONS = ["before_doing", "after_doing", "before_review", "after_review", "after_goal"];
const TASK_FILE = ".stride/.task-W42.json";
const LOOP_STATE = ".stride/.loop-state.json";
const WARNING = "Stride: the plugin could not save a claim id";
const SHOW_VERSION_NOTICE = {
  readPackageJson: () => JSON.stringify({ name: "opencode-stride", version: "1.0.0" }),
};

const task = { id: 42, identifier: "W42", title: "T", status: "in_progress", needs_review: true };
const claimReply = JSON.stringify({
  data: task,
  claim_id: 777,
  hook: { name: "before_doing", env: { TASK_ID: "42", TASK_IDENTIFIER: "W42" } },
});
const doneReply = (...hooks: object[]) => JSON.stringify({ data: { ...task, status: "completed" }, hooks });

let dir: string;
let host: V2Host;
let requests: { method: string; path: string; body: string }[];
let stdout: string;
let stderr: string;
const saved = {
  fetch: globalThis.fetch,
  versionCheck: process.env.STRIDE_OPENCODE_VERSION_CHECK,
  allowDirect: process.env.STRIDE_ALLOW_DIRECT,
  stdout: process.stdout.write,
  stderr: process.stderr.write,
};

const fakeFetch = (async (url: string | URL | Request, init: RequestInit = {}) => {
  requests.push({ method: init.method ?? "GET", path: String(url).replace(API, ""), body: String(init.body ?? "") });
  return Response.json(String(url).includes("api.github.com") ? { tag_name: "v99.0.0" } : {});
}) as typeof globalThis.fetch;
const HEARTBEAT = { fetch: fakeFetch, now: () => 1_800_000_000_000, env: {}, pluginVersion: "1.0.0" };

const has = (name: string) => existsSync(join(dir, name));
const read = (name: string) => readFileSync(join(dir, name), "utf8");
const cache = () => JSON.parse(read(".stride-env-cache")) as Record<string, string>;
const ran = () => (has("ran.log") ? read("ran.log") : "");
const settle = () => new Promise((r) => setTimeout(r, 20));
const section = (name: string, body: string) => `## ${name}\n\`\`\`bash\n${body}\n\`\`\`\n\n`;
/** A .stride.md whose sections log their name and task; `own` replaces a section's commands. */
const strideMd = (own: Record<string, string> = {}) =>
  writeFileSync(
    join(dir, ".stride.md"),
    SECTIONS.map((name) => section(name, own[name] ?? `echo "${name} $TASK_IDENTIFIER" >> ran.log`)).join(""),
  );
const serve = async (directory = dir, project = dir, more: object = {}) => {
  const served = v2Host(directory, project, { heartbeat: HEARTBEAT, versionCheck: { fetch: fakeFetch }, ...more });
  await plugin.setup(served.ctx);
  return served;
};
/** The text the agent reads: every text part of the result, or its string. */
const shown = (event: V2After) => {
  const content = event.status === "completed" ? event.result.content : undefined;
  if (typeof content === "string") return content;
  return (content ?? []).map((part) => (part.type === "text" ? part.text : "")).join("\n\n");
};
const claim = () => host.after(v2After(CLAIM, claimReply));

beforeEach(async () => {
  process.env.STRIDE_OPENCODE_VERSION_CHECK = "0";
  delete process.env.STRIDE_ALLOW_DIRECT;
  requests = [];
  stdout = "";
  stderr = "";
  globalThis.fetch = fakeFetch;
  process.stdout.write = ((chunk: unknown) => ((stdout += String(chunk)), true)) as typeof process.stdout.write;
  process.stderr.write = ((chunk: unknown) => ((stderr += String(chunk)), true)) as typeof process.stderr.write;
  dir = realpathSync(mkdtempSync(join(tmpdir(), "stride-v2-")));
  writeFileSync(join(dir, ".stride_auth.md"), `- **API URL:** \`${API}\`\n- **API Token:** \`v2_test_tok\`\n`);
  strideMd();
  host = await serve();
});

afterEach(async () => {
  await settle();
  globalThis.fetch = saved.fetch;
  process.stdout.write = saved.stdout;
  process.stderr.write = saved.stderr;
  for (const [name, value] of [
    ["STRIDE_OPENCODE_VERSION_CHECK", saved.versionCheck],
    ["STRIDE_ALLOW_DIRECT", saved.allowDirect],
  ] as const) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  rmSync(dir, { recursive: true, force: true });
});

describe("V2 entry", () => {
  it("V2 entry: the default export has a string id, setup() and server()", () => {
    expect(plugin).toEqual({ id: "stride", server: StridePlugin, setup: expect.any(Function) });
    // An `effect` would be a second V2 plugin beside setup().
    expect(plugin).not.toHaveProperty("effect");
    expect(byPath).toBe(plugin);
  });

  // V2 looks for the package's `server` export and then its root, by the
  // package's own name in both cases: from the project for an installed package,
  // from inside a clone (packages/plugin/src/host.ts, `resolve`, at v2.6.7).
  // That module itself needs the newer Bun that V2 is built with.
  for (const [how, folder, from] of [
    ["installed from github:", "node_modules/opencode-stride", "."],
    ["cloned into .opencode/plugins/", ".opencode/plugins/stride-opencode", ".opencode/plugins/stride-opencode"],
  ] as const) {
    it(`V2 entry: the package ${how} resolves to the entry module and loads`, async () => {
      const target = join(dir, folder);
      mkdirSync(target, { recursive: true });
      cpSync(join(ROOT, "package.json"), join(target, "package.json"));
      cpSync(join(ROOT, "src"), join(target, "src"), { recursive: true });
      const entry = join(target, "src/plugin.ts");
      for (const specifier of ["opencode-stride/server", "opencode-stride"]) {
        expect(Bun.resolveSync(specifier, join(dir, from))).toBe(entry);
      }
      const module = (await import(entry)) as { default: typeof plugin };
      expect(Object.keys(module)).toEqual(["default"]);
      expect(module.default).toMatchObject({ id: "stride", setup: expect.any(Function), server: expect.any(Function) });
    });
  }

  it("V2 entry: both host packages are optional, and neither is imported at run time", () => {
    const pkg = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8"));
    for (const name of ["@opencode-ai/plugin", "@opencode/plugin"]) {
      expect(pkg.peerDependencies).toHaveProperty([name]);
      expect(pkg.peerDependenciesMeta[name]).toEqual({ optional: true });
    }
    const imports = (file: string) =>
      new Bun.Transpiler({ loader: "ts" }).scanImports(readFileSync(join(ROOT, "src", file), "utf8")).map((i) => i.path);
    for (const file of ["v1.ts", "v2.ts"]) {
      expect(imports(file)).toContain("./core");
      expect(imports(file).filter((path) => path.startsWith("@opencode"))).toEqual([]);
    }
  });
});

describe("V2 before", () => {
  it("V2 before: a completion through the shell tool runs after_doing", async () => {
    await claim();
    await host.before(v2Before(COMPLETE));
    expect(ran()).toBe("before_doing W42\nafter_doing W42\n");
    expect(requests.map((r) => `${r.method} ${r.path}`)).toContain("PUT /api/tasks/42/changed_files");
  });

  it("V2 before: a failing after_doing throws, so the completion never runs", async () => {
    strideMd({ after_doing: "echo fine >> ran.log\necho private words >&2; exit 3" });
    const error = await host.before(v2Before(COMPLETE)).catch((thrown: Error) => thrown);
    expect(JSON.parse((error as Error).message)).toMatchObject({
      hook: "after_doing",
      status: "failed",
      exit_code: 3,
      failed_command: "echo private words >&2; exit 3",
      command_index: 1,
    });
    // The agent alone gets the section's output.
    expect(stdout + stderr).not.toContain("private words");
  });

  it("V2 before: a claim, a review and an unrelated command run nothing", async () => {
    for (const command of [CLAIM, REVIEWED, "ls", `curl ${API}/api/tasks/42`]) await host.before(v2Before(command));
    expect(ran()).toBe("");
  });

  it("V2 before: a non-object input runs nothing and does not throw", async () => {
    for (const input of [undefined, null, 7, true, COMPLETE, [COMPLETE]]) {
      const event = v2BeforeInput(input);
      expect((await host.before(event)).input).toBe(input);
      await host.after(v2Completed(input, v2ShellResult(doneReply())));
    }
    expect(ran()).toBe("");
  });

  it("V2 before: a command that is missing or not a string runs nothing and does not throw", async () => {
    for (const command of [undefined, null, 7, "", [COMPLETE], { url: COMPLETE }]) {
      await host.before(v2Before(command));
      await host.after(v2Completed({ command }, v2ShellResult(doneReply())));
    }
    expect(ran()).toBe("");
  });

  it("V2 before: a Code Mode shell call runs the same hook", async () => {
    await host.before(v2Before(COMPLETE, { codemode: true, id: "call_inner" }));
    expect(ran()).toBe("after_doing \n");
  });

  it("V2 before: a failing after_doing stops a Code Mode shell call too", async () => {
    strideMd({ after_doing: "exit 3" });
    await expect(host.before(v2Before(COMPLETE, { codemode: true }))).rejects.toThrow('"exit_code":3');
  });

  it("V2 before: the script that Code Mode runs is not taken for a command", async () => {
    await host.before(v2BeforeInput({ code: `await tools.shell({ command: \`${COMPLETE}\` })` }, { tool: "execute" }));
    expect(ran()).toBe("");
  });
});

describe("V2 skill", () => {
  const skill = (input: unknown) => host.before(v2BeforeInput(input, { tool: "skill" }));
  const mark = (startedAt: number) => {
    mkdirSync(join(dir, ".stride"), { recursive: true });
    writeFileSync(join(dir, ".stride/.orchestrator_active"), JSON.stringify({ started_at: new Date(startedAt).toISOString() }));
  };

  it("V2 skill: a Stride sub-skill named in input.id is refused without the marker", async () => {
    await expect(skill({ id: "stride-claiming-tasks" })).rejects.toThrow("Activate stride:stride-workflow first");
    mark(Date.now() - 5 * 60 * 60 * 1000);
    await expect(skill({ id: "stride-claiming-tasks" })).rejects.toThrow("stale");
  });

  it("V2 skill: a sub-skill runs under the marker, and the orchestrator and other skills always do", async () => {
    await skill({ id: "stride-workflow" });
    await skill({ id: "frontend-design" });
    mark(Date.now());
    await skill({ id: "stride-claiming-tasks" });
  });

  it("V2 skill: a call that hides the sub-skill behind another name is refused", async () => {
    await expect(skill({ name: "stride-workflow", id: "stride-claiming-tasks" })).rejects.toThrow('"block"');
  });

  it("V2 skill: a call whose skill cannot be read is refused, not passed as another plugin's skill", async () => {
    for (const input of [undefined, null, 7, {}, { id: 7 }, { skillID: "stride-claiming-tasks" }]) {
      await expect(skill(input)).rejects.toThrow("could not read which skill");
    }
  });
});

describe("V2 after", () => {
  it("V2 after: a claim saves the task file and runs before_doing", async () => {
    await claim();
    expect(ran()).toBe("before_doing W42\n");
    expect(JSON.parse(read(TASK_FILE))).toEqual(task);
    expect(cache()).toMatchObject({ TASK_ID: "42", TASK_CLAIM_ID: "777" });
  });

  it("V2 after: a completion runs before_review, and mark_reviewed runs after_review and after_goal", async () => {
    await claim();
    const done = await host.after(v2After(COMPLETE, doneReply()));
    expect(has(TASK_FILE)).toBe(false);
    expect(JSON.parse(read(LOOP_STATE))).toMatchObject({ identifier: "W42", needs_review: true, session_id: V2_IDS.sessionID });
    await host.after(v2After(REVIEWED, doneReply({ name: "after_goal", env: { GOAL_ID: "9" } })));
    expect(ran()).toBe("before_doing W42\nbefore_review W42\nafter_review W42\nafter_goal \n");
    expect(shown(done)).toBe(doneReply());
  });

  it("V2 after: a notice is added to the result's content", async () => {
    strideMd({ before_review: "echo why >&2; exit 3" });
    const event = v2After(COMPLETE, doneReply());
    const { output } = event.result;
    await host.after(event);
    const [reply, notice] = shown(event).split("\n\n");
    expect(reply).toBe(doneReply());
    expect(JSON.parse(notice!)).toMatchObject({ hook: "before_review", status: "failed", exit_code: 3 });
    // Only the text the agent reads changes.
    expect(event.result.output).toBe(output!);
  });

  it("V2 after: the update notice rides on an ordinary result, once, and never on a Stride reply", async () => {
    delete process.env.STRIDE_OPENCODE_VERSION_CHECK;
    host = await serve(dir, dir, { versionCheck: { fetch: fakeFetch, ...SHOW_VERSION_NOTICE } });
    await settle();
    expect(shown(await claim())).toBe(claimReply);
    expect(shown(await host.after(v2After("ls", "a.txt")))).toStartWith("a.txt\n\n[stride-opencode] Plugin update available");
    expect(shown(await host.after(v2After("ls", "a.txt")))).toBe("a.txt");
  });

  it("V2 after: a failed call runs no before_review and saves no task file", async () => {
    await host.after(v2Failed(CLAIM, "Unable to execute command"));
    expect(has(TASK_FILE)).toBe(false);
    await claim();
    const failed = v2Failed(COMPLETE, "Unable to execute command");
    await host.after(failed);
    expect(ran()).toBe("before_doing W42\n");
    expect(has(LOOP_STATE)).toBe(false);
    expect(has(TASK_FILE)).toBe(true);
    expect(failed).toMatchObject({ status: "error", error: { message: "Unable to execute command" } });
  });

  it("V2 after: a claim moved to the background saves no task file, and the agent is told", async () => {
    for (const restarted of [false, true]) {
      const event = await host.after(v2Background(CLAIM, restarted));
      expect(has(TASK_FILE)).toBe(false);
      expect(shown(event)).toStartWith("Command moved to the background");
      expect(shown(event)).toContain(WARNING);
    }
  });

  it("V2 after: a background shell result is not read as a response", async () => {
    await claim();
    for (const restarted of [false, true]) await host.after(v2Background(COMPLETE, restarted));
    expect(has(LOOP_STATE)).toBe(false);
    expect(has(TASK_FILE)).toBe(true);
    // Its text is about the move; it is not a reply that would not parse.
    expect(stderr).toBe("");
  });

  it("V2 after: a command that a signal ended has the same null exit code, and is still read", async () => {
    await host.after(v2After(CLAIM, claimReply, { exit: null }));
    expect(JSON.parse(read(TASK_FILE))).toEqual(task);
  });

  it("V2 after: a truncated claim is read from the saved canonical response", async () => {
    mkdirSync(join(dir, ".stride"));
    writeFileSync(join(dir, ".stride/.last-api-response.json"), claimReply);
    const event = await host.after(v2After(CLAIM, v2CutText(claimReply, "/tmp/sh_1.txt"), { savedTo: "/tmp/sh_1.txt" }));
    expect(ran()).toBe("before_doing W42\n");
    expect(cache().TASK_ID).toBe("42");
    // The saved response can be an earlier call's, so it proves no claim id and
    // no task file, on V1 as well, and the agent is told.
    expect(cache()).not.toHaveProperty("TASK_CLAIM_ID");
    expect(has(TASK_FILE)).toBe(false);
    expect(shown(event)).toContain(WARNING);
  });

  it("V2 after: a truncated completion is recorded from the saved response", async () => {
    await claim();
    writeFileSync(join(dir, ".stride/.last-api-response.json"), doneReply());
    await host.after(v2After(COMPLETE, v2CutText(doneReply(), "/tmp/sh_1.txt"), { savedTo: "/tmp/sh_1.txt" }));
    expect(JSON.parse(read(LOOP_STATE))).toMatchObject({ identifier: "W42" });
    expect(has(TASK_FILE)).toBe(false);
  });

  it("V2 after: a truncated completion with no saved response records nothing", async () => {
    await claim();
    rmSync(join(dir, ".stride/.last-api-response.json"));
    await host.after(v2After(COMPLETE, v2CutText(doneReply(), "/tmp/sh_1.txt"), { savedTo: "/tmp/sh_1.txt" }));
    expect(has(LOOP_STATE)).toBe(false);
    expect(has(TASK_FILE)).toBe(true);
    expect(stderr).toContain("unparsable");
  });

  it("V2 after: a completion that printed nothing is not reported as unparsable", async () => {
    for (const exit of [0, 22, null]) await host.after(v2After(COMPLETE, "", { exit }));
    expect(stderr).toBe("");
    await host.after(v2After(COMPLETE, "{cut"));
    expect(stderr).toContain("unparsable");
  });

  it("V2 after: a Code Mode result carries no notice, and the next ordinary result does", async () => {
    delete process.env.STRIDE_OPENCODE_VERSION_CHECK;
    host = await serve(dir, dir, { versionCheck: { fetch: fakeFetch, ...SHOW_VERSION_NOTICE } });
    await settle();
    expect(shown(await host.after(v2After("ls", "a.txt", {}, { codemode: true })))).toBe("a.txt");
    const outer = v2Completed({ code: "…" }, { content: [{ type: "text", text: "done" }] }, { tool: "execute" });
    expect(shown(await host.after(outer))).toContain("Plugin update available");
  });

  it("V2 after: a Code Mode claim is read like any other", async () => {
    await host.after(v2After(CLAIM, claimReply, {}, { codemode: true }));
    expect(ran()).toBe("before_doing W42\n");
    expect(has(TASK_FILE)).toBe(true);
  });

  it("V2 after: a result that cannot be read never makes the hook throw", async () => {
    // V2 treats a throw here as a defect, not as the tool's error.
    for (const result of [undefined, null]) {
      await host.after(v2Completed({ command: CLAIM }, result as unknown as V2Result));
    }
    const broken = v2After(CLAIM, claimReply);
    Object.defineProperty(broken.result, "metadata", { get: () => { throw new Error("private words"); } });
    await host.after(broken);
    expect(stderr).toBe("stride: the work after a tool call stopped on an unexpected error\n".repeat(3));
  });
});

describe("V2's content forms", () => {
  const text = (value: string) => ({ type: "text" as const, text: value });
  const file = { type: "file" as const, uri: "file:///a.png", mime: "image/png" };
  const result = (content: V2Result["content"], ids?: object) => {
    const event = v2Completed({ command: CLAIM }, { output: "structured", content }, ids);
    return { event, result: v2Result(event) };
  };

  it("V2 after: each content form is read, and a notice keeps its form", () => {
    for (const [content, reads, shows, after] of [
      ["one", "one", "one", "one+a+b"],
      [[text("one")], "one", "one", [text("one+a+b")]],
      [[text("one"), text("Exit code: 22")], "one", "Exit code: 22", [text("one"), text("Exit code: 22+a+b")]],
      [[file, text("one")], "one", "one", [file, text("one+a+b")]],
      [[text("one"), file], "one", "one", [text("one+a+b"), file]],
      [[file], "", "", [file, text("+a+b")]],
      [[text("")], "", "", [text("+a+b")]],
    ] as const) {
      const before = structuredClone(content) as V2Result["content"];
      const { event, result: read } = result(content as V2Result["content"]);
      expect(read.readText()).toBe(reads);
      expect(read.shownText()).toBe(shows);
      read.append("+a");
      read.append("+b");
      expect(event.result.content).toEqual(after as never);
      expect(event.result.output).toBe("structured");
      // V2 may share the parts it handed over.
      expect(content).toEqual(before as never);
    }
  });

  it("V2 after: absent or empty content reads as nothing and cannot carry a notice", () => {
    for (const content of [undefined, "", []] as V2Result["content"][]) {
      const { event, result: read } = result(content);
      const original = event.result;
      expect(read.readText()).toBe("");
      expect(read.shownText()).toBeNull();
      read.append("+a");
      // With content, V2 would no longer show the agent `output`.
      expect(event.result).toBe(original);
    }
  });

  it("V2 after: a Code Mode result is read but cannot carry a notice", () => {
    const { event, result: read } = result([text("one")], { codemode: true });
    expect(read.readText()).toBe("one");
    expect(read.shownText()).toBeNull();
    read.append("+a");
    expect(event.result.content).toEqual([text("one")]);
  });

  it("V2 after: both of V2's texts for a silent command count as silence", () => {
    for (const [exit, silent] of [[0, "(no output, exit code 0)"], [1, "(no output)"], [null, "(no output)"]] as const) {
      const read = v2Result(v2After(CLAIM, "", { exit }));
      expect(read.readText()).toBe(silent);
      expect(read.silentText).toBe(silent);
    }
    expect(v2Result(v2After(CLAIM, "one")).silentText).not.toBe("one");
  });

  it("V2 call: gives the core the tool, command, arguments, session and call id", () => {
    const input = { command: CLAIM, workdir: "/p" };
    expect(v2Call(v2BeforeInput(input))).toEqual({
      toolName: "shell",
      command: CLAIM,
      toolArgs: input,
      sessionId: V2_IDS.sessionID,
      callId: V2_IDS.id,
    });
    for (const id of ["../../etc", "a b", "", undefined]) expect(v2Call(v2BeforeInput(input, { id })).callId).toBe("");
  });
});

describe("V2 setup", () => {
  it("V2 setup: a session in a subfolder uses the project's .stride.md", async () => {
    host = await serve(join(dir, "sub"), dir);
    await claim();
    expect(ran()).toBe("before_doing W42\n");
    expect(has(TASK_FILE)).toBe(true);
  });

  it("V2 setup: the heartbeat and the session signal go out for the call's own session", async () => {
    await claim();
    await host.before(v2BeforeInput({ filePath: "a.txt" }, { tool: "read" }));
    await settle();
    const posts = requests.filter((r) => r.method === "POST").map((r) => `${r.path} ${r.body}`).join("\n");
    expect(posts).toContain('"claim_id":777');
    expect(posts).toContain(String(sessionKeyFor(V2_IDS.sessionID)));
    expect(posts).not.toContain(V2_IDS.sessionID);
  });

  it("V2 setup: returns the clean-up that V2 calls when the plugin unloads", async () => {
    const served = v2Host(dir);
    const cleanUp = await plugin.setup(served.ctx);
    expect(served.listening()).toBe(1);
    expect(cleanUp()).toBeUndefined();
    expect(served.listening()).toBe(0);
  });

  /**
   * V1's hooks over the V2 plugin: each V1 payload becomes the event V2 sends
   * for the same call. A V1 subagent is done when its call returns; on V2 the
   * end of its session follows.
   */
  const asV1: Server = async (input) => {
    const { directory, worktree, heartbeat, versionCheck } = input as Record<string, string>;
    const { client } = input as { client: { session: { promptAsync: (request: object) => Promise<void> } } };
    const synthetic = ({ sessionID, text }: { sessionID: string; text: string }) =>
      client.session.promptAsync({
        path: { id: sessionID },
        query: { directory },
        body: { parts: [{ type: "text", text, synthetic: true }] },
      });
    const v2 = v2Host(directory!, worktree, { heartbeat, versionCheck, session: { synthetic } });
    await plugin.setup(v2.ctx);
    const tools: Record<string, string> = { bash: "shell", task: "subagent" };
    const ids = (call: Record<string, unknown>) => ({
      tool: tools[call.tool as string] ?? call.tool,
      sessionID: call.sessionID,
      id: call.callID,
    });
    const v2Args = (tool: unknown, { name, subagent_type, ...rest }: Record<string, unknown>) => {
      if (tool === "skill") return { id: name };
      return tool === "task" ? { ...rest, agent: subagent_type } : rest;
    };
    return {
      "tool.execute.before": async (call, output) => {
        const { args } = output as { args: Record<string, unknown> };
        const { tool } = call as { tool: string };
        await v2.before(v2BeforeInput(v2Args(tool, args), ids(call as never)));
      },
      "tool.execute.after": async (call, output) => {
        const { tool, args } = call as { tool: string; args: Record<string, unknown> };
        if (tool === "task") {
          await v2.after(v2SubagentReturned(v2Args(tool, args), "ses_child", ids(call as never)));
          return v2.emit(v2Ended("ses_child"));
        }
        const shownResult = output as { output: string };
        const event = v2Completed(args, v2ShellResult(shownResult.output), ids(call as never));
        await v2.after(event);
        shownResult.output = shown(event as V2Completed);
      },
      event: async (payload) => {
        const { type, properties } = (payload as { event: { type: string; properties: unknown } }).event;
        const { sessionID, info } = properties as { sessionID: string; info: { id: string; parentID: string } };
        await v2.emit(type === "session.created" ? v2Created(info.id, info.parentID) : v2Ended(sessionID));
      },
    };
  };

  it("V2 setup: a claim-to-review run with a stand-in ctx gives the same requests and files as V1", async () => {
    // V2's subagent steps are kept in memory, without V1's stamp and sent markers.
    const V1_STEP_FILE = /\.stride\/\.(?:agent-step\..*|step-sent\.\d+\.\d+\.explorer-.*)$/;
    const run = async (server: Server) => {
      const steps = await runLifecycle(server);
      const files = steps.flatMap((step) => Object.keys(step.files)).filter((name) => V1_STEP_FILE.test(name));
      for (const step of steps) for (const name of files) delete step.files[name];
      return { steps, files };
    };
    const v1 = await run(StridePlugin as unknown as Server);
    const v2 = await run(asV1);
    expect(v1.files).not.toEqual([]);
    expect(v2.files).toEqual([]);
    expect(v1.steps.flatMap((step) => step.requests).length).toBeGreaterThan(10);
    expect(v1.steps.flatMap((step) => step.prompts)).toHaveLength(1);
    expect(v2.steps).toEqual(v1.steps);
  });
});
