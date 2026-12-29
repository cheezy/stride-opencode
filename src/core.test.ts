// The hook logic on normalised calls, OpenCode V1's adapter in front of it, and
// a whole V1 run compared with the one recorded before the two were separated
// (W3381).
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createCore, type Core } from "./core";
import recorded from "./fixtures/v1-lifecycle.json";
import { runLifecycle, type Server } from "./fixtures/v1-lifecycle";
import { V1_IDS, v1After, v1AfterArgs, v1Before, v1BeforeArgs, v1PluginInput } from "./fixtures/v1-payloads";
import type { FinishedHostCall, HostCall, HostOptions, HostResult } from "./host-call";
import { StridePlugin } from "./index";
import { tellAgent } from "./notices";
import { v1Call, v1Event, v1FinishedCall, v1Result } from "./v1";

const API = "https://stride.test";
const CLAIM = `curl -sS -X POST ${API}/api/tasks/claim -d '{}'`;
const COMPLETE = (id: number) => `curl -sS -X PATCH ${API}/api/tasks/${id}/complete -d '{}'`;
const REVIEWED = (id: number) => `curl -sS -X PATCH ${API}/api/tasks/${id}/mark_reviewed -d '{}'`;
const NOTICE = "[stride-opencode] Plugin update available";

let dirs: string[] = [];
let requests: { method: string; path: string; body: string }[] = [];
const saved = {
  fetch: globalThis.fetch,
  versionCheck: process.env.STRIDE_OPENCODE_VERSION_CHECK,
  advisory: process.env.STRIDE_OPENCODE_ADVISORY,
};

const recordFetch = (async (url: string | URL | Request, init: RequestInit = {}) => {
  const path = String(url).replace(API, "");
  requests.push({ method: init.method ?? "GET", path, body: String(init.body ?? "") });
  if (path.endsWith("/tasks/next?response_view=slim")) return Response.json({ data: { identifier: "W77" } });
  if (path.includes("api.github.com")) return Response.json({ tag_name: "v99.0.0" });
  return Response.json({});
}) as typeof globalThis.fetch;

/** A project folder; `sections` become the commands of its .stride.md. */
function project(sections: Record<string, string[]> | null): string {
  const dir = mkdtempSync(join(tmpdir(), "stride-oc-core-"));
  dirs.push(dir);
  writeFileSync(join(dir, ".stride_auth.md"), `- **API URL:** \`${API}\`\n- **API Token:** \`core_test_tok\`\n`);
  if (sections) {
    const text = Object.entries(sections).map(([name, lines]) => `## ${name}\n\`\`\`bash\n${lines.join("\n")}\n\`\`\`\n`);
    writeFileSync(join(dir, ".stride.md"), `# Stride\n${text.join("\n")}`);
  }
  return dir;
}

const options = (projectDir: string): HostOptions => ({
  projectDir,
  heartbeat: { fetch: recordFetch, now: () => 1_800_000_000_000, env: {}, pluginVersion: "1.0.0" },
});
const coreFor = (projectDir: string): Core => createCore(options(projectDir));

/** A call no host's payload was involved in. */
const call = (command: string, more: Partial<HostCall> = {}): HostCall => ({
  toolName: "bash",
  command,
  toolArgs: { command },
  sessionId: "session-1",
  callId: "call-1",
  ...more,
});

function finished(command: string, text: string, more: Partial<FinishedHostCall> = {}) {
  let shown = text;
  const result: HostResult = {
    readText: () => text,
    shownText: () => shown,
    append: (added) => void (shown += added),
    silentText: "",
  };
  const done: FinishedHostCall = { ...call(command), result, fallbackSessionId: "", ...more };
  return { call: done, shown: () => shown };
}

const claimReply = (id: number) =>
  JSON.stringify({
    data: { id, identifier: `W${id}`, title: "T", status: "in_progress", needs_review: true },
    hook: { name: "before_doing", env: { TASK_ID: String(id), COLUMN_NAME: "Doing" } },
    claim_id: id + 700,
  });
const doneReply = (id: number, needsReview: boolean, ...hooks: object[]) =>
  JSON.stringify({ data: { id, identifier: `W${id}`, needs_review: needsReview }, hooks });

const read = (dir: string, name: string) => readFileSync(join(dir, name), "utf8");
const cache = (dir: string) => JSON.parse(read(dir, ".stride-env-cache")) as Record<string, string>;
const puts = () => requests.filter((r) => r.method === "PUT").map((r) => r.path);
const settle = () => new Promise((r) => setTimeout(r, 20));

beforeEach(() => {
  requests = [];
  globalThis.fetch = recordFetch;
  process.env.STRIDE_OPENCODE_VERSION_CHECK = "0";
  delete process.env.STRIDE_OPENCODE_ADVISORY;
});

afterEach(async () => {
  await settle();
  globalThis.fetch = saved.fetch;
  for (const [name, value] of [
    ["STRIDE_OPENCODE_VERSION_CHECK", saved.versionCheck],
    ["STRIDE_OPENCODE_ADVISORY", saved.advisory],
  ] as const) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
  dirs = [];
});

describe("the core", () => {
  it("core before: a normalised completion call runs after_doing and reports a block on failure", async () => {
    const dir = project({ after_doing: ['echo "$HOOK_NAME" >> log.txt', "test -f ready.txt || exit 3"] });
    const core = coreFor(dir);

    const block = JSON.parse((await core.before(call(COMPLETE(42)))) ?? "null");
    expect(block).toMatchObject({ hook: "after_doing", status: "failed", exit_code: 3, command_index: 1 });
    expect(block).not.toHaveProperty("duration_ms");

    writeFileSync(join(dir, "ready.txt"), "");
    expect(await core.before(call(COMPLETE(42)))).toBeNull();
    expect(read(dir, "log.txt")).toBe("after_doing\nafter_doing\n");
    // One upload before the section, and one after it only when it passed.
    expect(puts()).toEqual(Array(3).fill("/api/tasks/42/changed_files"));
  });

  it("core before: a completion with an empty after_doing section still uploads the diff once", async () => {
    const dir = project({ before_doing: ["true"] });
    expect(await coreFor(dir).before(call(COMPLETE(42)))).toBeNull();
    expect(puts()).toEqual(["/api/tasks/42/changed_files"]);
  });

  it("core before: a project with no .stride.md runs nothing", async () => {
    const dir = project(null);
    expect(await coreFor(dir).before(call(COMPLETE(42)))).toBeNull();
    await settle();
    expect(requests).toEqual([]);
    expect(existsSync(join(dir, ".stride-changed-files.json"))).toBe(false);
    expect(existsSync(join(dir, ".stride"))).toBe(false);
  });

  it("core before: any other call runs nothing", async () => {
    const dir = project({ after_doing: ["touch ran.txt"], before_doing: ["touch ran.txt"] });
    const core = coreFor(dir);
    for (const command of ["", "ls", CLAIM, REVIEWED(42)]) expect(await core.before(call(command))).toBeNull();
    expect(existsSync(join(dir, "ran.txt"))).toBe(false);
  });

  it("core before: a protected skill is refused and an ordinary one is not", async () => {
    const core = coreFor(project({}));
    const skill = (name: string) => core.before(call("", { toolName: "skill", toolArgs: { name } }));
    expect(JSON.parse((await skill("stride-claiming-tasks")) ?? "null").decision).toBe("block");
    expect(await skill("stride-workflow")).toBeNull();
    expect(await core.before(call("", { toolName: "read", toolArgs: { name: "stride-claiming-tasks" } }))).toBeNull();
  });

  it("core after: a normalised claim call runs before_doing and saves the task file", async () => {
    const dir = project({ before_doing: ['echo "$HOOK_NAME $TASK_IDENTIFIER $COLUMN_NAME" >> log.txt'] });
    const claim = finished(CLAIM, claimReply(42));
    await coreFor(dir).after(claim.call);
    expect(read(dir, "log.txt")).toBe("before_doing W42 Doing\n");
    expect(JSON.parse(read(dir, ".stride/.task-W42.json")).identifier).toBe("W42");
    expect(cache(dir)).toMatchObject({ TASK_ID: "42", TASK_CLAIM_ID: "742" });
    expect(claim.shown()).toBe(claimReply(42));
  });

  it("core after: a claim with no result keeps the cached task and still clears the loop state", async () => {
    const dir = project({ before_doing: ["touch ran.txt"] });
    const core = coreFor(dir);
    await core.after(finished(CLAIM, claimReply(42)).call);
    writeFileSync(join(dir, ".stride/.loop-state.json"), "{}");
    await core.after(finished(CLAIM, "", { result: null }).call);
    expect(cache(dir).TASK_ID).toBe("42");
    expect(existsSync(join(dir, ".stride/.loop-state.json"))).toBe(false);
    expect(existsSync(join(dir, "ran.txt"))).toBe(true);
  });

  it("core after: a claim in a project with no .stride.md still saves the task", async () => {
    const dir = project(null);
    await coreFor(dir).after(finished(CLAIM, claimReply(42)).call);
    expect(cache(dir).TASK_ID).toBe("42");
    expect(existsSync(join(dir, ".stride/.task-W42.json"))).toBe(true);
  });

  it("core after: a non-text result is read without throwing", async () => {
    const dir = project({ before_doing: ["echo ran >> log.txt"] });
    const core = coreFor(dir);
    const outputs = [undefined, null, {}, { output: 7 }, { output: null, result: { a: 1 } }, [], 7, true];
    for (const output of outputs) {
      await core.after(finished(CLAIM, "", { result: v1Result(output) }).call);
    }
    expect(read(dir, "log.txt")).toBe("ran\n".repeat(outputs.length));
    // A reply that came as an object is still read.
    await core.after(finished(CLAIM, "", { result: v1Result(JSON.parse(claimReply(42))) }).call);
    expect(cache(dir).TASK_ID).toBe("42");
  });

  it("core after: a result is not read unless a hook matched", async () => {
    let reads = 0;
    const result: HostResult = { readText: () => ((reads += 1), ""), shownText: () => null, append: () => {}, silentText: "" };
    const core = coreFor(project({}));
    await core.after(finished("ls", "", { result }).call);
    expect(reads).toBe(0);
    await core.after(finished(CLAIM, "", { result }).call);
    expect(reads).toBe(1);
  });

  describe("core after: a result that cannot be turned into text", () => {
    const circular: Record<string, unknown> = {};
    circular.self = circular;
    const unreadable = () => v1Result({ output: null, result: circular });

    it("still runs the claim's before_doing section and keeps the cached task", async () => {
      const dir = project({ before_doing: ["echo ran >> log.txt"] });
      const core = coreFor(dir);
      await core.after(finished(CLAIM, claimReply(42)).call);
      await core.after(finished(CLAIM, "", { result: unreadable() }).call);
      expect(read(dir, "log.txt")).toBe("ran\nran\n");
      expect(cache(dir).TASK_ID).toBe("42");
    });

    it("still runs a completion's before_review section and records no completion", async () => {
      const dir = project({ before_review: ["echo ran >> log.txt"] });
      await coreFor(dir).after(finished(COMPLETE(42), "", { result: unreadable() }).call);
      expect(read(dir, "log.txt")).toBe("ran\n");
      expect(existsSync(join(dir, ".stride/.loop-state.json"))).toBe(false);
    });
  });

  describe("core after: the base ref a claim saves", () => {
    const git = (dir: string, ...args: string[]) =>
      execFileSync("git", ["-c", "user.name=T", "-c", "user.email=t@example.com", ...args], { cwd: dir, encoding: "utf8" }).trim();

    it("is the commit HEAD names", async () => {
      const dir = project({});
      git(dir, "init", "-q");
      git(dir, "commit", "-q", "--allow-empty", "-m", "one");
      await coreFor(dir).after(finished(CLAIM, claimReply(42)).call);
      expect(cache(dir)).toMatchObject({ TASK_BASE_REF: git(dir, "rev-parse", "HEAD"), TASK_BASE_REF_TRUSTED: "1" });
    });

    describe("after a claim the server refused", () => {
      const REFUSED = JSON.stringify({ error: "Task is already claimed" });
      let dir: string;
      let core: Core;
      let held: Record<string, string>;

      beforeEach(async () => {
        dir = project({ before_doing: ["echo ran >> log.txt"] });
        git(dir, "init", "-q");
        git(dir, "commit", "-q", "--allow-empty", "-m", "one");
        core = coreFor(dir);
        await core.after(finished(CLAIM, claimReply(42)).call);
        held = cache(dir);
        git(dir, "commit", "-q", "--allow-empty", "-m", "work on 42");
      });

      const expectHeld = () => {
        expect(held).toMatchObject({ TASK_ID: "42", TASK_BASE_REF: git(dir, "rev-parse", "HEAD~1") });
        expect(cache(dir)).toEqual(held);
      };

      it("stays the one of the task in hand, whose name it keeps too", async () => {
        await core.after(finished(CLAIM, REFUSED).call);
        expectHeld();
        expect(read(dir, "log.txt")).toBe("ran\nran\n");
      });

      it("stays when the refusal comes among other text", async () => {
        await core.after(finished(CLAIM, `claiming\n${REFUSED}\n409\n`).call);
        expectHeld();
      });

      it("stays after a restart of the plugin", async () => {
        await coreFor(dir).after(finished(CLAIM, REFUSED).call);
        expectHeld();
      });

      it("sends the work committed before it with the completion", async () => {
        writeFileSync(join(dir, "work.txt"), "done\n");
        git(dir, "add", "work.txt");
        git(dir, "commit", "-q", "-m", "more work");
        await core.after(finished(CLAIM, REFUSED).call);
        await core.before(call(COMPLETE(42)));
        const sent = requests.filter((r) => r.method === "PUT");
        expect(sent[0].path).toBe("/api/tasks/42/changed_files");
        const { data } = JSON.parse(sent[0].body).changed_files;
        expect(JSON.parse(atob(data)).map((f: { path: string }) => f.path)).toContain("work.txt");
      });

      it("moves on with the next claim that is accepted", async () => {
        await core.after(finished(CLAIM, REFUSED).call);
        await core.after(finished(CLAIM, claimReply(43)).call);
        expect(cache(dir)).toMatchObject({ TASK_ID: "43", TASK_BASE_REF: git(dir, "rev-parse", "HEAD") });
      });

      it("is not written when no task is in hand", async () => {
        const other = project({});
        git(other, "init", "-q");
        git(other, "commit", "-q", "--allow-empty", "-m", "one");
        await coreFor(other).after(finished(CLAIM, REFUSED).call);
        expect(existsSync(join(other, ".stride-env-cache"))).toBe(false);
      });
    });

    it("is absent in a repository with no commits, never the word HEAD", async () => {
      const dir = project({});
      git(dir, "init", "-q");
      await coreFor(dir).after(finished(CLAIM, claimReply(42)).call);
      expect(cache(dir).TASK_ID).toBe("42");
      expect(cache(dir)).not.toHaveProperty("TASK_BASE_REF");
      expect(cache(dir)).not.toHaveProperty("TASK_BASE_REF_TRUSTED");
    });
  });

  it("core after: the loop state names the call's session, then the fallback, then unknown", async () => {
    const dir = project({});
    const core = coreFor(dir);
    const session = async (more: Partial<FinishedHostCall>) => {
      await core.after(finished(COMPLETE(42), doneReply(42, false), more).call);
      return JSON.parse(read(dir, ".stride/.loop-state.json")).session_id;
    };
    expect(await session({ fallbackSessionId: "other" })).toBe("session-1");
    expect(await session({ sessionId: "", fallbackSessionId: "other" })).toBe("other");
    expect(await session({ sessionId: "" })).toBe("unknown");
  });

  it("core after: silence is not reported as an unparsable reply, a cut reply is", async () => {
    const core = coreFor(project({}));
    const stderr = process.stderr.write;
    let said = "";
    process.stderr.write = ((text: string) => ((said += text), true)) as typeof process.stderr.write;
    try {
      const silent = finished(COMPLETE(42), "(nothing)");
      await core.after({ ...silent.call, result: { ...silent.call.result!, silentText: "(nothing)" } });
      await core.after(finished(COMPLETE(42), "").call);
      expect(said).toBe("");
      await core.after(finished(COMPLETE(42), '{"data":').call);
      expect(said).toContain("completion response was unparsable");
    } finally {
      process.stderr.write = stderr;
    }
  });

  it("core after: a review runs after_review and after_goal, then forgets the task", async () => {
    const line = 'echo "$HOOK_NAME $TASK_ID $GOAL_ID" >> log.txt';
    const dir = project({ after_review: [line], after_goal: [line] });
    const core = coreFor(dir);
    await core.after(finished(CLAIM, claimReply(42)).call);
    const goal = { name: "after_goal", env: { TASK_ID: "42", GOAL_ID: "9" } };
    const review = finished(REVIEWED(42), doneReply(42, true, goal));
    await core.after(review.call);
    expect(read(dir, "log.txt")).toBe("after_review 42 \nafter_goal 42 9\n");
    expect(review.shown()).toContain('"hook":"after_goal","status":"success"');
    expect(existsSync(join(dir, ".stride-env-cache"))).toBe(false);
  });

  describe("core: two calls at once keep separate state", () => {
    it("two completions at once in two sessions: only the failing one is refused, and each uploads its own task", async () => {
      const dir = project({ after_doing: ["mkdir taken || exit 3", "sleep 0.1"] });
      const core = coreFor(dir);
      const blocks = await Promise.all([
        core.before(call(COMPLETE(41), { sessionId: "session-1", callId: "call-1" })),
        core.before(call(COMPLETE(42), { sessionId: "session-2", callId: "call-2" })),
      ]);
      expect(blocks.filter((b) => b === null)).toHaveLength(1);
      expect(blocks.filter((b) => b !== null).map((b) => JSON.parse(b!).exit_code)).toEqual([3]);
      expect([...new Set(puts())].sort()).toEqual(["/api/tasks/41/changed_files", "/api/tasks/42/changed_files"]);
    });

    it("two finished completions at once: each result gets only its own notice", async () => {
      const dir = project({ before_review: ['mkdir taken || { echo "second" >&2; exit 4; }'] });
      const core = coreFor(dir);
      const both = [41, 42].map((id) => finished(COMPLETE(id), doneReply(id, false)));
      await Promise.all(both.map((one) => core.after(one.call)));
      const told = both.map((one, i) => one.shown().slice(doneReply(41 + i, false).length));
      expect(told.filter((t) => t === "")).toHaveLength(1);
      expect(told.filter((t) => t.includes('"exit_code":4'))).toHaveLength(1);
    });

    it("many finished completions at once: each section gets its own reply's env", async () => {
      const dir = project({ before_review: ['echo "$REPLY_OF" >> log.txt'] });
      const core = coreFor(dir);
      const ids = Array.from({ length: 12 }, (_, i) => 40 + i);
      const reply = (id: number) => doneReply(id, false, { name: "before_review", env: { REPLY_OF: String(id) } });
      await Promise.all(ids.map((id) => core.after(finished(COMPLETE(id), reply(id)).call)));
      expect(read(dir, "log.txt").trim().split("\n").sort()).toEqual(ids.map(String));
    });

    it("a cut-off reply still falls back to the saved response", async () => {
      const dir = project({ before_review: ['echo "$REPLY_OF" >> log.txt'] });
      const core = coreFor(dir);
      const reply = doneReply(42, false, { name: "before_review", env: { REPLY_OF: "saved" } });
      mkdirSync(join(dir, ".stride"), { recursive: true });
      writeFileSync(join(dir, ".stride/.last-api-response.json"), reply);
      await core.after(finished(COMPLETE(42), reply.slice(0, 40)).call);
      expect(read(dir, "log.txt")).toBe("saved\n");
    });

    it("two instances at once: each section gets its own task", async () => {
      const sections = { before_doing: ['echo "$TASK_IDENTIFIER" >> log.txt', "sleep 0.05", 'echo "$TASK_IDENTIFIER" >> log.txt'] };
      const [one, two] = [project(sections), project(sections)];
      await Promise.all([
        coreFor(one).after(finished(CLAIM, claimReply(41)).call),
        coreFor(two).after(finished(CLAIM, claimReply(42)).call),
      ]);
      expect(read(one, "log.txt")).toBe("W41\nW41\n");
      expect(read(two, "log.txt")).toBe("W42\nW42\n");
      expect([cache(one).TASK_CLAIM_ID, cache(two).TASK_CLAIM_ID]).toEqual(["741", "742"]);
    });
  });

  it("core event: a child session's calls never store its key, and its parent's do", async () => {
    const dir = project({});
    const core = coreFor(dir);
    await core.event({ kind: "child-session", sessionId: "child", parentId: "parent" });
    await core.before(call("", { sessionId: "child" }));
    await core.before(call("", { sessionId: "" }));
    expect(existsSync(join(dir, ".stride/.session-key"))).toBe(false);
    await core.before(call("", { sessionId: "parent" }));
    expect(existsSync(join(dir, ".stride/.session-key"))).toBe(true);
  });

  it("core event: an idle session is prompted once, and only when the host can", async () => {
    process.env.STRIDE_OPENCODE_ADVISORY = "1";
    const core = coreFor(project({}));
    await core.after(finished(COMPLETE(42), doneReply(42, false)).call);
    const prompts: string[] = [];
    const idle = (sessionId: string, prompt: ((t: string) => Promise<unknown>) | null) =>
      core.event({ kind: "session-idle", sessionId, prompt });
    const prompt = async (text: string) => prompts.push(text);
    await idle("session-1", null);
    await idle("", prompt);
    expect(prompts).toEqual([]);
    await Promise.all([idle("session-1", prompt), idle("session-1", prompt)]);
    await idle("session-1", prompt);
    expect(prompts).toHaveLength(1);
    expect(prompts[0]).toContain("W77");
  });
});

describe("a paragraph added to a result", () => {
  const added = (text: string) => {
    const one = finished("ls", text);
    tellAgent(one.call.result, "notice");
    return one.shown();
  };
  it("is set off by a blank line from text that is there", () => expect(added("output")).toBe("output\n\nnotice"));
  it("starts at once in an empty result", () => expect(added("")).toBe("notice"));
  it("goes nowhere without a result", () => expect(() => tellAgent(null, "notice")).not.toThrow());

  it("carries the update notice without a blank line into an empty result", async () => {
    process.env.STRIDE_OPENCODE_VERSION_CHECK = "1";
    const core = createCore({ ...options(project({})), versionCheck: { fetch: recordFetch } });
    await settle();
    const quiet = finished("true", "");
    await core.after(quiet.call);
    expect(quiet.shown().startsWith(NOTICE)).toBe(true);
  });
});

describe("the V1 adapter", () => {
  it("V1 adapter: turns both V1 payloads into the same normalised call", () => {
    const same = (before: HostCall, after: FinishedHostCall) => {
      const { result, fallbackSessionId, ...rest } = after;
      expect(rest).toEqual(before);
      return rest;
    };
    expect(same(v1Call(...v1Before(CLAIM)), v1FinishedCall(...v1After(CLAIM, "x")))).toEqual({
      toolName: "bash",
      command: CLAIM,
      toolArgs: { command: CLAIM },
      sessionId: V1_IDS.sessionID,
      callId: V1_IDS.callID,
    });
    const args = { subagent_type: "task-explorer", prompt: CLAIM };
    const task = { tool: "task" };
    expect(same(v1Call(...v1BeforeArgs(args, task)), v1FinishedCall(...v1AfterArgs(args, "x", task)))).toMatchObject({
      toolName: "task",
      command: "",
      toolArgs: args,
    });
  });

  it("V1 adapter: a finished call never takes its result for the command", () => {
    const [input] = v1After("", "x");
    expect(v1FinishedCall(input, { args: { command: CLAIM }, output: CLAIM }).command).toBe("");
  });

  it("V1 adapter: missing ids become empty strings", async () => {
    for (const input of [{}, undefined, null, { sessionID: 7, callID: 7 }, { sessionID: null, callID: null }]) {
      expect(v1Call(input)).toMatchObject({ toolName: "", command: "", sessionId: "", callId: "" });
      expect(v1FinishedCall(input, undefined)).toMatchObject({ sessionId: "", callId: "", fallbackSessionId: "", result: null });
    }
    // An id that could name a file outside .stride/ is no id.
    expect(v1Call({ callID: "../x" }).callId).toBe("");
    expect(v1FinishedCall({ input: { sessionID: "nested" } }, "")).toMatchObject({ sessionId: "", fallbackSessionId: "nested" });

    const dir = project({ before_doing: ["touch ran.txt"] });
    const ids = { sessionID: undefined, callID: undefined };
    await coreFor(dir).after(v1FinishedCall(...v1After(CLAIM, claimReply(42), ids)));
    expect(existsSync(join(dir, "ran.txt"))).toBe(true);
  });

  it("V1 adapter: a notice from the core is appended to output.output", async () => {
    const dir = project({ before_review: ["exit 4"] });
    const { heartbeat } = options(dir);
    process.env.STRIDE_OPENCODE_VERSION_CHECK = "1";
    const hooks = (await StridePlugin({
      ...v1PluginInput(dir),
      heartbeat,
      versionCheck: { fetch: recordFetch },
    } as never)) as unknown as Record<string, (i: unknown, o: unknown) => Promise<void>>;
    const after = async ([input, result]: [unknown, { output: string }]) => {
      await hooks["tool.execute.after"](input, result);
      return result.output;
    };
    await settle();
    // The stale-install notice waits for a result that is not a Stride reply.
    const reply = doneReply(42, false);
    const told = await after(v1After(COMPLETE(42), reply));
    expect(told).toStartWith(`${reply}\n\n{"hook":"before_review","status":"failed"`);
    expect(told).not.toContain(NOTICE);
    expect(await after(v1AfterArgs({}, "text", { tool: "read" }))).toStartWith(`text\n\n${NOTICE}`);
    expect(await after(v1AfterArgs({}, "text", { tool: "read" }))).toBe("text");
    // A Stride result that is empty gets the notice alone.
    expect(await after(v1AfterArgs({ command: COMPLETE(42) }, ""))).toStartWith('{"hook":"before_review"');
  });

  it("V1 adapter: a result with no text cannot carry a notice, and none is not an empty one", () => {
    for (const output of [undefined, null, ""]) expect(v1Result(output)).toBeNull();
    for (const output of [{}, { output: 7 }, "text", 7]) {
      const result = v1Result(output)!;
      expect(result.shownText()).toBeNull();
      result.append("notice");
      expect(output).toEqual(output === "text" || output === 7 ? output : { ...(output as object) });
    }
    const empty = { output: "" };
    const result = v1Result(empty)!;
    expect([result.shownText(), result.readText()]).toEqual(["", ""]);
    result.append("notice");
    expect(empty.output).toBe("notice");
  });

  it("V1 adapter: a refused call throws the core's text", async () => {
    const dir = project({ after_doing: ["exit 3"] });
    const hooks = (await StridePlugin(v1PluginInput(dir) as never)) as unknown as Record<
      string,
      (i: unknown, o: unknown) => Promise<void>
    >;
    const thrown = await hooks["tool.execute.before"](...v1Before(COMPLETE(42))).catch((e: Error) => e.message);
    expect(JSON.parse(String(thrown))).toMatchObject({ hook: "after_doing", exit_code: 3 });
  });

  it("V1 adapter: of the session events, only a child session, a busy one, an idle one and a deleted one become events", async () => {
    const created = (info: unknown) => v1Event({ type: "session.created", properties: { info } }, undefined, "/p");
    expect(created({ id: "c", parentID: "p" })).toEqual({ kind: "child-session", sessionId: "c", parentId: "p" });
    for (const info of [undefined, null, {}, { id: "c" }, { id: "c", parentID: "" }, { id: 7, parentID: "p" }]) {
      expect(created(info)).toBeNull();
    }
    expect(v1Event(undefined, undefined, "/p")).toBeNull();
    expect(v1Event({ type: "session.updated", properties: { sessionID: "s" } }, undefined, "/p")).toBeNull();
    for (const client of [undefined, {}, { session: {} }]) {
      expect(v1Event({ type: "session.idle" }, client, "/p")).toEqual({ kind: "session-idle", sessionId: "", prompt: null });
    }
    const sent: unknown[] = [];
    const client = { session: { promptAsync: async (request: unknown) => sent.push(request) } };
    expect(v1Event({ type: "session.deleted", properties: { sessionID: "s", info: {} } }, client, "/p")).toEqual({
      kind: "session-idle",
      sessionId: "s",
      prompt: null,
      deleted: true,
    });
    const status = (type: unknown) =>
      v1Event({ type: "session.status", properties: { sessionID: "s", status: { type } } }, client, "/p");
    for (const type of ["busy", "retry"]) expect(status(type)).toEqual({ kind: "session-busy", sessionId: "s" });
    for (const type of ["idle", undefined]) expect(status(type)).toBeNull();
    const idle = v1Event({ type: "session.idle", properties: { sessionID: "s" } }, client, "/p");
    if (idle?.kind === "session-idle") await idle.prompt?.("go");
    expect(sent).toEqual([
      { path: { id: "s" }, query: { directory: "/p" }, body: { parts: [{ type: "text", text: "go", synthetic: true }] } },
    ]);
  });
});

describe("the boundary between the core and its hosts", () => {
  /** Every module but the two adapters and the two that only pass them on. */
  const NEUTRAL = readdirSync(import.meta.dir).filter(
    (name) => name.endsWith(".ts") && !name.endsWith(".test.ts") && !["v1.ts", "v2.ts", "index.ts", "plugin.ts"].includes(name),
  );
  /** Imports of a host's package or adapter, and the names of V1's and V2's own fields and events. */
  const HOST =
    /@opencode-ai|@opencode\/|["']\.\/(?:v1|v2|index|plugin)["']|sessionID|callID|parentID|promptAsync|\.output\b|(?<!\.)\.args\b|tool\.execute|execute\.(?:before|after)|session\.(?:idle|created|execution)/;
  const source = (name: string) => readFileSync(join(import.meta.dir, name), "utf8");
  const code = (name: string) => source(name).replace(/\/\*[\s\S]*?\*\/|^\s*\/\/.*$/gm, "");

  it("names no host in the core or in any module it uses", () => {
    expect(NEUTRAL).toContain("core.ts");
    for (const name of NEUTRAL) expect([name, HOST.exec(code(name))?.[0]]).toEqual([name, undefined]);
    // The same search does find them where they belong.
    for (const word of ["@opencode-ai", "sessionID", "callID", "promptAsync"]) expect(code("v1.ts")).toContain(word);
    for (const word of ["@opencode/", "sessionID", "execute.before"]) expect(code("v2.ts")).toContain(word);
    for (const name of ["v1.ts", "v2.ts"]) expect(HOST.test(code(name))).toBe(true);
  });

  it("keeps the files index.ts was split into under 600 lines", () => {
    const split = [
      ...["core.ts", "host-call.ts", "hook-context.ts", "diff-upload.ts", "section-runner.ts", "notices.ts"],
      ...["session-watch.ts", "stride-command.ts", "stride-reply.ts", "subagent-steps.ts", "task-record.ts"],
      ...["v1.ts", "v2.ts", "index.ts"],
    ];
    for (const name of split) expect(source(name).split("\n").length).toBeLessThan(600);
  });
});

it("V1: a full claim, completion and review run gives the same requests and files as before the split", async () => {
  expect(await runLifecycle(StridePlugin as unknown as Server)).toEqual(recorded as never);
});
