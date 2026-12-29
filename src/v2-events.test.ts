// The subagent steps, child sessions and session events on OpenCode V2. The
// events come from ./fixtures/v2-events, which names their source. (W3383)
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  V2_IDS,
  v2After,
  v2BeforeInput,
  v2Created,
  v2Deleted,
  v2Job,
  v2ShellDeleted,
  v2ShellExited,
  v2ShellStarted,
  v2Started,
  v2Ended,
  v2Host,
  v2Subagent,
  v2SubagentFailed,
  v2SubagentReturned,
  type V2Host,
} from "./fixtures/v2-events";
import plugin from "./plugin";
import { sessionKeyFor } from "./session-signal";
import { v2Call, v2Event } from "./v2";

const API = "https://stride.test";
const CLAIM = `curl -sS -X POST ${API}/api/tasks/claim -d '{}'`;
const COMPLETE = `curl -sS -X PATCH ${API}/api/tasks/42/complete -d '{}'`;
const SECRET = "Bearer leaked_secret_in_prompt";
const MAIN = V2_IDS.sessionID;

let dir: string;
let host: V2Host;
let unload: () => void;
let clock: number;
let requests: { path: string; body: string }[];
let stderr: string;
const saved = {
  fetch: globalThis.fetch,
  stderr: process.stderr.write,
  env: ["STRIDE_OPENCODE_ADVISORY", "STRIDE_OPENCODE_ADVISORY_MAX", "STRIDE_OPENCODE_VERSION_CHECK"].map(
    (name) => [name, process.env[name]] as const,
  ),
};

const fakeFetch = (async (url: string | URL | Request, init: RequestInit = {}) => {
  requests.push({ path: String(url).replace(API, ""), body: String(init.body ?? "") });
  return Response.json(String(url).includes("/tasks/next") ? { data: { identifier: "W77" } } : { accepted: 1, directive: null });
}) as typeof globalThis.fetch;

const settle = async () => {
  for (let i = 0; i < 4; i++) await new Promise((resolve) => setTimeout(resolve, 5));
};
const serve = async (more: object = {}) => {
  const heartbeat = { fetch: fakeFetch, now: () => clock, env: {}, pluginVersion: "1.0.0" };
  const served = v2Host(dir, dir, { heartbeat, ...more });
  unload = (await plugin.setup(served.ctx)) as () => void;
  return served;
};
const claim = async (id = 42) => {
  const data = { id, identifier: `W${id}`, title: "T", status: "in_progress", needs_review: false };
  await host.after(v2After(CLAIM, JSON.stringify({ data, claim_id: id + 700 })));
};
/** Every step event but the claim's, with the task it went to, as "42 explorer started". */
const steps = async () => {
  await settle();
  return requests.flatMap(({ path, body }) => {
    const task = /^\/api\/tasks\/(\d+)\/activity$/.exec(path)?.[1];
    if (!task) return [];
    const { events } = JSON.parse(body) as { events: { step: string; state: string; duration_ms?: number }[] };
    return events
      .filter(({ step }) => !["heartbeat", "claim"].includes(step))
      .map(({ step, state, duration_ms }) => [task, step, state, duration_ms].filter((part) => part !== undefined).join(" "));
  });
};
/** Every file the plugin keeps, by name and text. */
const stored = () =>
  readdirSync(join(dir, ".stride")).map((name) => `${name}: ${readFileSync(join(dir, ".stride", name), "utf8")}`);

const input = (agent: unknown, sessionID?: string) => ({
  agent,
  description: SECRET,
  prompt: SECRET,
  ...(sessionID !== undefined && { sessionID }),
});
interface Call {
  /** The call's id. */
  id?: unknown;
  /** The session that makes the call. */
  from?: string;
  /** The subagent session that a follow-up names. */
  to?: string;
}
const idsOf = ({ id = "call_1", from = MAIN }: Call) => ({ id, sessionID: from });
const start = (agent: unknown, call: Call = {}) => host.before(v2Subagent(input(agent, call.to), idsOf(call)));
const returns = (agent: unknown, child: string, call: Call = {}) =>
  host.after(v2SubagentReturned(input(agent, call.to), child, idsOf(call)));
const fails = (agent: unknown, call: Call = {}) => host.after(v2SubagentFailed(input(agent, call.to), "Unknown agent", idsOf(call)));
/** A dispatch whose call returns 20 ms later, as V2's does whatever the subagent goes on to do. */
const dispatch = async (agent: unknown, child: string, call: Call = {}) => {
  await start(agent, call);
  clock += 20;
  await returns(agent, child, call);
};
const ends = (session: string, ...how: Parameters<typeof v2Ended> extends [string, ...infer Rest] ? Rest : never) =>
  host.emit(v2Ended(session, ...how));

beforeEach(async () => {
  for (const [name] of saved.env) delete process.env[name];
  process.env.STRIDE_OPENCODE_VERSION_CHECK = "0";
  clock = 1_800_000_000_000;
  requests = [];
  stderr = "";
  globalThis.fetch = fakeFetch;
  process.stderr.write = ((chunk: unknown) => ((stderr += String(chunk)), true)) as typeof process.stderr.write;
  dir = mkdtempSync(join(tmpdir(), "stride-v2e-"));
  writeFileSync(join(dir, ".stride_auth.md"), `- **API URL:** \`${API}\`\n- **API Token:** \`v2_test_tok\`\n`);
  writeFileSync(join(dir, ".stride.md"), "## before_doing\n\n## after_doing\n");
  host = await serve();
});

afterEach(async () => {
  await settle();
  unload();
  globalThis.fetch = saved.fetch;
  process.stderr.write = saved.stderr;
  for (const [name, value] of saved.env) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  rmSync(dir, { recursive: true, force: true });
});

describe("V2 subagent: a dispatch", () => {
  it("V2 subagent: a task-explorer dispatch sends explorer started", async () => {
    await claim();
    await start("task-explorer");
    await settle();
    const body = '{"claim_id":742,"events":[{"step":"explorer","state":"started"}],"client":{"plugin":"stride-opencode","version":"1.0.0"}}';
    expect(requests).toContainEqual({ path: "/api/tasks/42/activity", body });
  });

  it("V2 subagent: each of Stride's agents reports its own step", async () => {
    await claim();
    const agents = ["task-explorer", "stride:task-explorer", "Plan", "task-reviewer", "stride:task-reviewer"];
    for (const [i, agent] of agents.entries()) await start(agent, { id: `call_${i}` });
    expect(await steps()).toEqual(["explorer", "explorer", "planner", "reviewer", "reviewer"].map((step) => `42 ${step} started`));
  });

  it("V2 subagent: the call's own return sends no finished event", async () => {
    await claim();
    await dispatch("task-explorer", "ses_child");
    expect(await steps()).toEqual(["42 explorer started"]);
  });

  it("V2 subagent: explorer finished is sent when the child session goes idle, with its duration", async () => {
    await claim();
    await dispatch("task-explorer", "ses_child");
    clock += 90_000;
    await ends("ses_child");
    expect(await steps()).toEqual(["42 explorer started", "42 explorer finished 90020"]);
  });

  it("V2 subagent: the prompt, the description and the ids are never sent, and no file holds them", async () => {
    await claim();
    await host.emit(v2Created("ses_child", MAIN));
    await dispatch("task-explorer", "ses_child", { id: "call_private" });
    await ends("ses_child");
    expect(await steps()).toHaveLength(2);
    const seen = [...requests.map(({ path, body }) => path + body), ...stored(), stderr].join("\n");
    for (const word of ["leaked_secret", "call_private", "ses_child", MAIN, "secret"]) expect(seen).not.toContain(word);
  });

  it("V2 subagent: another agent type sends nothing", async () => {
    await claim();
    for (const agent of ["general", "explore", "task-explorer ", "Task-Explorer", "plan", ""]) {
      await dispatch(agent, "ses_child");
      await ends("ses_child");
    }
    expect(await steps()).toEqual([]);
  });

  it("V2 subagent: an agent that is missing or not a string sends nothing", async () => {
    await claim();
    for (const agent of [undefined, null, 7, ["task-explorer"], { id: "task-explorer" }]) {
      await dispatch(agent, "ses_child");
      await ends("ses_child");
    }
    for (const nothing of [undefined, null, 7, "task-explorer"]) await host.before(v2Subagent(nothing));
    expect(await steps()).toEqual([]);
    expect(stderr).toBe("");
  });

  it("V2 subagent: another tool with the same arguments sends nothing", async () => {
    await claim();
    for (const tool of ["task", "shell", "read"]) await host.before(v2BeforeInput(input("task-explorer"), { tool }));
    expect(await steps()).toEqual([]);
  });

  it("V2 subagent: without a claim nothing is sent, also when the subagent ends under one", async () => {
    await dispatch("task-explorer", "ses_child");
    await claim();
    await ends("ses_child");
    expect(await steps()).toEqual([]);
  });

  it("V2 subagent: the opt-out in .stride.md stops the steps", async () => {
    await claim();
    writeFileSync(join(dir, ".stride.md"), "live_reporting: off\n");
    await dispatch("task-explorer", "ses_child");
    await ends("ses_child");
    expect(await steps()).toEqual([]);
  });
});

describe("V2 subagent: the end", () => {
  beforeEach(() => claim());

  it("V2 subagent: a second idle sends nothing more", async () => {
    await dispatch("task-explorer", "ses_child");
    for (let i = 0; i < 3; i++) await ends("ses_child");
    expect(await steps()).toEqual(["42 explorer started", "42 explorer finished 20"]);
  });

  it("V2 subagent: two ends in one tick send one finished event", async () => {
    await dispatch("task-explorer", "ses_child");
    await Promise.all([ends("ses_child"), ends("ses_child", "failed")]);
    expect(await steps()).toEqual(["42 explorer started", "42 explorer finished 20"]);
  });

  it("V2 subagent: a later round of the same child, not asked for by a call, sends nothing", async () => {
    await dispatch("task-reviewer", "ses_child");
    await ends("ses_child");
    clock += 5_000;
    await ends("ses_child", "interrupted");
    expect(await steps()).toEqual(["42 reviewer started", "42 reviewer finished 20"]);
  });

  it("V2 subagent: a child that failed or that the user stopped has finished too", async () => {
    await dispatch("task-explorer", "ses_a", { id: "call_a" });
    await ends("ses_a", "failed");
    await dispatch("task-reviewer", "ses_b", { id: "call_b" });
    await ends("ses_b", "interrupted", "user");
    expect(await steps()).toEqual([
      ...["42 explorer started", "42 explorer finished 20"],
      ...["42 reviewer started", "42 reviewer finished 20"],
    ]);
  });

  it("V2 subagent: a child that will go on is not finished until it ends", async () => {
    await dispatch("task-explorer", "ses_child");
    await ends("ses_child", "interrupted", "shutdown");
    await ends("ses_child", "interrupted", "superseded");
    expect(await steps()).toEqual(["42 explorer started"]);
    clock += 1_000;
    await ends("ses_child");
    expect(await steps()).toEqual(["42 explorer started", "42 explorer finished 1020"]);
  });

  it("V2 subagent: the end of another session finishes nothing", async () => {
    await dispatch("task-explorer", "ses_child");
    for (const other of [MAIN, "ses_other", "ses_chil", ""]) await ends(other);
    expect(await steps()).toEqual(["42 explorer started"]);
  });

  it("V2 subagent: a child that ends before the call returns is finished once, at its own end", async () => {
    await start("task-explorer");
    clock += 7;
    await ends("ses_child", "failed");
    clock += 1_000;
    await returns("task-explorer", "ses_child");
    await ends("ses_child");
    expect(await steps()).toEqual(["42 explorer started", "42 explorer finished 7"]);
  });

  it("V2 subagent: an end seen during one dispatch is not taken for a later one's", async () => {
    await start("task-explorer", { id: "call_a" });
    await ends("ses_b");
    await returns("task-explorer", "ses_a", { id: "call_a" });
    await dispatch("task-reviewer", "ses_b", { id: "call_b" });
    expect(await steps()).toEqual(["42 explorer started", "42 reviewer started"]);
  });

  it("V2 subagent: a clock that went back gives a duration of 0", async () => {
    await dispatch("task-explorer", "ses_child");
    clock -= 5_000;
    await ends("ses_child");
    expect(await steps()).toEqual(["42 explorer started", "42 explorer finished 0"]);
  });

  it("V2 subagent: a child that outlives its claim finishes nothing on the next task", async () => {
    await dispatch("task-explorer", "ses_old");
    await claim(43);
    await ends("ses_old");
    expect(await steps()).toEqual(["42 explorer started"]);
    await dispatch("task-explorer", "ses_new", { id: "call_2" });
    await ends("ses_new");
    expect((await steps()).slice(1)).toEqual(["43 explorer started", "43 explorer finished 20"]);
  });

  it("V2 subagent: a follow-up under a new claim to a child of the old one is a step of the new task", async () => {
    await dispatch("task-explorer", "ses_child");
    await claim(43);
    await dispatch("task-explorer", "ses_child", { to: "ses_child", id: "call_2" });
    await ends("ses_child");
    expect(await steps()).toEqual(["42 explorer started", "43 explorer started", "43 explorer finished 20"]);
  });
});

describe("V2 subagent: a follow-up", () => {
  beforeEach(() => claim());

  it("V2 subagent: a follow-up starts no second step", async () => {
    await dispatch("task-explorer", "ses_child");
    clock += 1_000;
    await dispatch("task-explorer", "ses_child", { to: "ses_child", id: "call_2" });
    clock += 1_000;
    await ends("ses_child");
    await ends("ses_child");
    expect(await steps()).toEqual(["42 explorer started", "42 explorer finished 2040"]);
  });

  it("V2 subagent: a follow-up to a running child that fails leaves the child's step to finish", async () => {
    await dispatch("task-explorer", "ses_child");
    await start("task-explorer", { to: "ses_child", id: "call_2" });
    await fails("task-explorer", { to: "ses_child", id: "call_2" });
    await ends("ses_child");
    expect(await steps()).toEqual(["42 explorer started", "42 explorer finished 20"]);
  });

  it("V2 subagent: a follow-up to a finished child is a new step with its own duration", async () => {
    await dispatch("task-reviewer", "ses_child");
    await ends("ses_child");
    clock += 60_000;
    await dispatch("task-reviewer", "ses_child", { to: "ses_child", id: "call_2" });
    clock += 500;
    await ends("ses_child");
    expect(await steps()).toEqual([
      ...["42 reviewer started", "42 reviewer finished 20"],
      ...["42 reviewer started", "42 reviewer finished 520"],
    ]);
  });

  it("V2 subagent: two follow-ups at once to a finished child are one step", async () => {
    await dispatch("task-reviewer", "ses_child");
    await ends("ses_child");
    const calls = [{ to: "ses_child", id: "call_2" }, { to: "ses_child", id: "call_3" }];
    for (const call of calls) await start("task-reviewer", call);
    for (const call of calls) await returns("task-reviewer", "ses_child", call);
    await ends("ses_child");
    expect((await steps()).slice(2)).toEqual(["42 reviewer started", "42 reviewer finished 0"]);
  });

  it("V2 subagent: an empty sessionID is a new dispatch, as V2 takes it", async () => {
    const [a, b] = [{ to: "", id: "call_a" }, { to: "", id: "call_b" }];
    await start("task-explorer", a);
    clock += 100;
    await start("task-explorer", b);
    await returns("task-explorer", "ses_a", a);
    await returns("task-explorer", "ses_b", b);
    await ends("ses_a");
    await ends("ses_b");
    expect(await steps()).toEqual([...Array(2).fill("42 explorer started"), "42 explorer finished 100", "42 explorer finished 0"]);
  });

  it("V2 subagent: when one of two follow-ups to a finished child fails, the other's step still ends", async () => {
    for (const [index, failing] of ["call_2", "call_3"].entries()) {
      const child = `ses_${index}`;
      const calls = ["call_2", "call_3"].map((id) => ({ to: child, id }));
      for (const call of calls) await start("task-reviewer", call);
      for (const call of calls) await (call.id === failing ? fails("task-reviewer", call) : returns("task-reviewer", child, call));
      clock += 60_000;
      await ends(child);
    }
    expect(await steps()).toEqual(Array(2).fill(["42 reviewer started", "42 reviewer finished 60000"]).flat());
  });

  it("V2 subagent: when both of two follow-ups to a finished child fail, nothing ends", async () => {
    const calls = ["call_2", "call_3"].map((id) => ({ to: "ses_child", id }));
    for (const call of calls) await start("task-reviewer", call);
    for (const call of calls) await fails("task-reviewer", call);
    await ends("ses_child");
    expect(await steps()).toEqual(["42 reviewer started"]);
  });

  it("V2 subagent: a follow-up sent again after a lost one ends, though the asking session goes idle first", async () => {
    await start("task-reviewer", { to: "ses_child", id: "call_2" });
    await dispatch("task-reviewer", "ses_child", { to: "ses_child", id: "call_3" });
    await ends(MAIN);
    clock += 1_000;
    await ends("ses_child");
    expect(await steps()).toEqual(["42 reviewer started", "42 reviewer finished 1020"]);
  });

  it("V2 subagent: a follow-up does not take an older end of its child, seen while another call waits", async () => {
    await start("task-explorer", { id: "call_waits", from: "ses_two" });
    await dispatch("task-reviewer", "ses_child", { id: "call_1" });
    await ends("ses_child");
    // A round of its own that no call asked for.
    await ends("ses_child");
    clock += 500;
    await dispatch("task-reviewer", "ses_child", { to: "ses_child", id: "call_2" });
    expect((await steps()).slice(1)).toEqual(["42 reviewer started", "42 reviewer finished 20", "42 reviewer started"]);
    clock += 60_000;
    await ends("ses_child");
    expect((await steps()).slice(4)).toEqual(["42 reviewer finished 60020"]);
  });

  it("V2 subagent: a follow-up does not take an end its child came to before the call returned", async () => {
    await start("task-reviewer", { id: "call_a" });
    await start("task-explorer", { id: "call_waits", from: "ses_two" });
    await ends("ses_child");
    await returns("task-reviewer", "ses_child", { id: "call_a" });
    await dispatch("task-reviewer", "ses_child", { to: "ses_child", id: "call_b" });
    clock += 60_000;
    await ends("ses_child");
    expect((await steps()).slice(2)).toEqual(["42 reviewer finished 0", "42 reviewer started", "42 reviewer finished 60020"]);
  });
});

describe("V2 subagent: a dispatch that never ran", () => {
  beforeEach(() => claim());

  it("V2 subagent: a failed dispatch sends no finished event and leaves no marker", async () => {
    await start("task-explorer");
    await fails("task-explorer");
    for (const session of ["ses_child", MAIN]) await ends(session);
    expect(await steps()).toEqual(["42 explorer started"]);
    expect(stored().filter((file) => /explorer|agent-step/.test(file.split(":")[0]!))).toEqual([]);
  });

  it("V2 subagent: the retry after a failed dispatch reports as usual, with the same call id too", async () => {
    await start("task-explorer");
    await fails("task-explorer");
    clock += 9_000;
    await dispatch("task-explorer", "ses_child");
    await ends("ses_child");
    expect((await steps()).slice(1)).toEqual(["42 explorer started", "42 explorer finished 20"]);
  });

  it("V2 subagent: a call id used again after a lost dispatch belongs to the new one", async () => {
    for (const next of ["task-reviewer", "task-explorer"]) {
      await start("task-explorer");
      clock += 60_000;
      await dispatch(next, `ses_${next}`);
      clock += 5_000;
      await ends(`ses_${next}`);
    }
    expect(await steps()).toEqual([
      ...["42 explorer started", "42 reviewer started", "42 reviewer finished 5020"],
      ...["42 explorer started", "42 explorer started", "42 explorer finished 5020"],
    ]);
  });

  it("V2 subagent: another agent's call that uses a lost dispatch's id does not end its step", async () => {
    await start("task-explorer");
    await dispatch("general", "ses_child");
    await ends("ses_child");
    expect(await steps()).toEqual(["42 explorer started"]);
  });

  it("V2 subagent: a failed dispatch does not touch another one that is under way", async () => {
    await start("task-reviewer", { id: "call_a" });
    await start("task-reviewer", { id: "call_b" });
    await fails("task-reviewer", { id: "call_a" });
    await returns("task-reviewer", "ses_b", { id: "call_b" });
    await ends("ses_b");
    expect(await steps()).toEqual(["42 reviewer started", "42 reviewer started", "42 reviewer finished 0"]);
  });

  it("V2 subagent: a follow-up the user declined does not finish when that child ends later", async () => {
    await start("task-explorer", { to: "ses_child" });
    // V2 sends no execute.after for it, and the asking session goes idle.
    await ends(MAIN, "interrupted");
    await ends("ses_child");
    expect(await steps()).toEqual(["42 explorer started"]);
  });

  it("V2 subagent: a call that names no child is not finished by a later end", async () => {
    await start("task-explorer");
    await returns("task-explorer", undefined as never);
    for (const session of ["", "undefined", MAIN]) await ends(session);
    expect(await steps()).toEqual(["42 explorer started"]);
  });
});

describe("V2 subagent: several at once", () => {
  beforeEach(() => claim());

  it("V2: two reviewer dispatches in one session each report one start and one finish", async () => {
    await start("task-reviewer", { id: "call_a" });
    clock += 100;
    await start("task-reviewer", { id: "call_b" });
    await returns("task-reviewer", "ses_b", { id: "call_b" });
    await returns("task-reviewer", "ses_a", { id: "call_a" });
    clock += 1_000;
    await ends("ses_b");
    clock += 1_000;
    await ends("ses_a");
    await ends("ses_a");
    expect(await steps()).toEqual([
      ...["42 reviewer started", "42 reviewer started"],
      ...["42 reviewer finished 1000", "42 reviewer finished 2100"],
    ]);
  });

  it("V2 subagent: a call id outside the file-name charset does not mix two dispatches up", async () => {
    const [a, b] = [{ id: "functions.subagent:0" }, { id: "functions.subagent:1" }];
    await start("task-reviewer", a);
    clock += 100;
    await start("task-reviewer", b);
    await returns("task-reviewer", "ses_b", b);
    await returns("task-reviewer", "ses_a", a);
    await ends("ses_b");
    await ends("ses_a");
    expect((await steps()).slice(2)).toEqual(["42 reviewer finished 0", "42 reviewer finished 100"]);
  });

  it("V2 subagent: the same call id in two sessions, or again in one, is a call of its own", async () => {
    await start("task-explorer", { id: "call_0" });
    await start("task-reviewer", { id: "call_0", from: "ses_two" });
    await returns("task-explorer", "ses_a", { id: "call_0" });
    await returns("task-reviewer", "ses_b", { id: "call_0", from: "ses_two" });
    // The next turn's first call, while the first subagent still works.
    clock += 50;
    await dispatch("Plan", "ses_c", { id: "call_0" });
    for (const child of ["ses_b", "ses_c", "ses_a"]) await ends(child);
    expect(await steps()).toEqual([
      ...["42 explorer started", "42 reviewer started", "42 planner started"],
      ...["42 reviewer finished 70", "42 planner finished 20", "42 explorer finished 70"],
    ]);
  });
});

describe("V2 child sessions", () => {
  const key = () => readFileSync(join(dir, ".stride/.session-key"), "utf8").trim();
  const readIn = (sessionID: string) => host.before(v2BeforeInput({ filePath: "a.txt" }, { tool: "read", sessionID }));

  it("V2 child: a session created with a parent keeps the parent's key", async () => {
    await readIn(MAIN);
    await host.emit(v2Created("ses_child", MAIN));
    await readIn("ses_child");
    expect(key()).toBe(sessionKeyFor(MAIN)!);
    await settle();
    expect(requests.map(({ body }) => body).join()).not.toContain(sessionKeyFor("ses_child")!);
  });

  it("V2 child: a child whose creation was missed is known from the call that started it", async () => {
    for (const agent of ["task-explorer", "general"]) {
      await dispatch(agent, `ses_${agent}`);
      await readIn(`ses_${agent}`);
      expect(key()).toBe(sessionKeyFor(MAIN)!);
    }
  });

  it("V2 child: a session without a parent is a session of its own", async () => {
    await host.emit(v2Created("ses_two"));
    await host.emit(v2Created("ses_three", ""));
    for (const session of ["ses_two", "ses_three"]) {
      await readIn(session);
      expect(key()).toBe(sessionKeyFor(session)!);
    }
  });

  it("V2 child: a call that names the main session as its follow-up does not make it a child", async () => {
    await start("task-explorer", { to: MAIN });
    await fails("task-explorer", { to: MAIN });
    await readIn("ses_two");
    await readIn(MAIN);
    expect(key()).toBe(sessionKeyFor(MAIN)!);
  });
});

describe("V2 events", () => {
  it("V2 events: the subscription ends when the plugin unloads", async () => {
    await claim();
    await dispatch("task-explorer", "ses_child");
    expect(host.listening()).toBe(1);
    unload();
    expect(host.listening()).toBe(0);
    await ends("ses_child");
    expect(await steps()).toEqual(["42 explorer started"]);
    unload();
    expect(stderr).toBe("");
  });

  it("V2 events: only the events the plugin uses are asked for", async () => {
    const asked: unknown[] = [];
    const subscribe = (options: { types: string[] }) => (asked.push(options.types), (async function* () {})());
    await serve({ event: { subscribe } });
    expect(asked).toEqual([
      [
        ...["session.created", "session.deleted", "session.execution.started"],
        ...["session.execution.succeeded", "session.execution.failed", "session.execution.interrupted"],
        ...["permission.asked", "permission.replied", "form.created", "form.replied", "form.cancelled"],
        ...["shell.created", "shell.exited", "shell.deleted", "experimental.job.updated"],
      ],
    ]);
  });

  it("V2 events: a broken stream is dropped quietly and tool hooks still work", async () => {
    await claim();
    await dispatch("task-explorer", "ses_child");
    await host.breakStream();
    expect(host.listening()).toBe(0);
    await ends("ses_child");
    expect(await steps()).toEqual(["42 explorer started"]);
    await claim(43);
    expect(existsSync(join(dir, ".stride/.task-W43.json"))).toBe(true);
    expect(stderr).toBe("");
  });

  it("V2 events: a host that cannot subscribe still gets the tool hooks", async () => {
    const throws = () => {
      throw new Error("private words");
    };
    for (const [id, event] of [undefined, {}, { subscribe: throws }].entries()) {
      host = await serve({ event });
      await claim(50 + id);
      expect(existsSync(join(dir, `.stride/.task-W${50 + id}.json`))).toBe(true);
    }
    expect(stderr).toBe("");
  });

  it("V2 events: each event becomes what the core listens to, or nothing", () => {
    const prompt = async () => {};
    const child = { kind: "child-session" as const, sessionId: "s", parentId: "p" };
    const idle = { kind: "session-idle" as const, sessionId: "s" };
    for (const [event, expected] of [
      [v2Created("s", "p"), child],
      [v2Created("s"), null],
      [v2Created("s", ""), null],
      [v2Ended("s"), { ...idle, prompt }],
      [v2Ended("s", "failed"), { ...idle, prompt: null }],
      [v2Ended("s", "interrupted", "user"), { ...idle, prompt: null }],
      [v2Ended("s", "interrupted", "inactivity"), { ...idle, prompt: null }],
      [v2Ended("s", "interrupted", "shutdown"), null],
      [v2Ended("s", "interrupted", "superseded"), null],
      [v2Deleted("s"), { ...idle, prompt: null, deleted: true }],
      [v2Started("s"), { kind: "session-busy", sessionId: "s" }],
      [v2Started(undefined), null],
      [v2ShellStarted("sh", "s"), { kind: "command-started", commandId: "sh", sessionId: "s" }],
      [v2ShellStarted("sh", undefined), null],
      [v2ShellExited("sh"), { kind: "command-ended", commandId: "sh" }],
      [v2Job("j", "s", "running"), { kind: "command-started", commandId: "job j", sessionId: "s" }],
      [v2Job("j", "s", "error"), { kind: "command-ended", commandId: "job j" }],
      [v2Job("j", "s", "completed"), { kind: "command-ended", commandId: "job j" }],
      [v2Job("j", "s", "cancelled"), { kind: "command-ended", commandId: "job j" }],
      [v2Job("j", "s", "paused"), { kind: "command-started", commandId: "job j", sessionId: "s" }],
      [v2Job("j", "s", undefined), { kind: "command-started", commandId: "job j", sessionId: "s" }],
      [v2Job("j", undefined, "running"), null],
      [v2Job("", "s", "completed"), null],
      [v2ShellDeleted("sh"), { kind: "command-ended", commandId: "sh" }],
    ] as const) {
      expect(v2Event(event, prompt)).toEqual(expected);
    }
    expect(v2Event(v2Ended("s"), null)).toEqual({ ...idle, prompt: null });
  });

  it("V2 call: only a subagent call has a dispatch, with its agent, call and child", () => {
    const key = `${MAIN} call_1`;
    const ids = { id: "call_1" };
    const agent = "task-explorer";
    for (const [event, expected] of [
      [v2Subagent(input(agent), ids), { agent, key, childSessionId: "" }],
      [v2Subagent(input(agent, "ses_c"), ids), { agent, key, childSessionId: "ses_c" }],
      [v2Subagent({ agent: 7, sessionID: 7 }, ids), { agent: "", key, childSessionId: "" }],
      [v2Subagent(null, ids), { agent: "", key, childSessionId: "" }],
      [v2SubagentReturned(input(agent), "ses_c", ids), { agent, key, childSessionId: "ses_c" }],
      // The child is the one V2 names, not the one the model asked for.
      [v2SubagentReturned(input(agent, "ses_asked"), "ses_c", ids), { agent, key, childSessionId: "ses_c" }],
      [v2SubagentFailed(input(agent, "ses_asked"), "no", ids), { agent, key, childSessionId: "" }],
      [v2BeforeInput(input(agent, "ses_c"), ids), undefined],
    ] as const) {
      expect(v2Call(event).dispatch).toEqual(expected);
    }
  });
});

describe("V2 idle", () => {
  const complete = async () => {
    await claim();
    const data = { id: 42, identifier: "W42", status: "completed", needs_review: false };
    await host.after(v2After(COMPLETE, JSON.stringify({ data, hooks: [] })));
  };
  const idle = async (...args: Parameters<typeof ends>) => {
    await ends(...args);
    await settle();
  };
  const asked = () => requests.filter(({ path }) => path.startsWith("/api/tasks/next")).length;

  it("V2 idle: with the advisory on, unclaimed work gives one follow-up message", async () => {
    process.env.STRIDE_OPENCODE_ADVISORY = "1";
    await complete();
    await idle(MAIN);
    expect(host.prompts).toEqual([{ sessionID: MAIN, text: expect.stringContaining("`W77` is claimable now") }]);
    for (let i = 0; i < 3; i++) await idle(MAIN);
    expect(host.prompts).toHaveLength(1);
    expect(asked()).toBe(1);
  });

  it("V2 idle: two idles in one tick give one follow-up message", async () => {
    process.env.STRIDE_OPENCODE_ADVISORY = "1";
    await complete();
    await Promise.all([idle(MAIN), idle(MAIN)]);
    expect(host.prompts).toHaveLength(1);
  });

  it("V2 idle: the limit can be raised, and a claim gives a new budget", async () => {
    process.env.STRIDE_OPENCODE_ADVISORY = "1";
    process.env.STRIDE_OPENCODE_ADVISORY_MAX = "2";
    await complete();
    for (let i = 0; i < 4; i++) await idle(MAIN);
    expect(host.prompts).toHaveLength(2);
    await complete();
    await idle(MAIN);
    expect(host.prompts).toHaveLength(3);
  });

  it("V2 idle: the count is saved before the message is sent", async () => {
    process.env.STRIDE_OPENCODE_ADVISORY = "1";
    let count = "";
    const synthetic = async () => {
      count = readFileSync(join(dir, ".stride/.opencode-advisory-continuations"), "utf8");
      throw new Error("private words");
    };
    host = await serve({ session: { synthetic } });
    await complete();
    await idle(MAIN);
    expect(count).toBe(`${MAIN}:W42 1\n`);
    expect(stderr).toBe("stride: advisory continuation could not be delivered; continuing\n");
    await idle(MAIN);
    expect(asked()).toBe(1);
  });

  it("V2 idle: the advisory is off unless it is turned on", async () => {
    await complete();
    for (const value of [undefined, "", "0", "off", "2"]) {
      if (value !== undefined) process.env.STRIDE_OPENCODE_ADVISORY = value;
      await idle(MAIN);
    }
    expect(host.prompts).toEqual([]);
    expect(asked()).toBe(0);
  });

  it("V2 idle: a session that failed or was stopped is not started again", async () => {
    process.env.STRIDE_OPENCODE_ADVISORY = "1";
    await complete();
    await idle(MAIN, "failed");
    for (const reason of ["user", "shutdown"]) await idle(MAIN, "interrupted", reason);
    expect(host.prompts).toEqual([]);
    expect(asked()).toBe(0);
  });

  it("V2 idle: of two instances on one project, only the one the session works in sends the message", async () => {
    process.env.STRIDE_OPENCODE_ADVISORY = "1";
    const works = host;
    await complete();
    const other = await serve();
    await other.emit(v2Ended(MAIN));
    await settle();
    expect(other.prompts).toEqual([]);
    expect(asked()).toBe(0);
    await works.emit(v2Ended(MAIN));
    await settle();
    expect(works.prompts).toHaveLength(1);
  });

  it("V2 idle: a host without a way to send the message is asked for nothing", async () => {
    process.env.STRIDE_OPENCODE_ADVISORY = "1";
    for (const session of [undefined, {}, { synthetic: "no" }]) {
      host = await serve({ session });
      await complete();
      await idle(MAIN);
    }
    expect(asked()).toBe(0);
    expect(stderr).toBe("");
  });

  it("V2 idle: a slow advisory does not hold up a subagent's end", async () => {
    process.env.STRIDE_OPENCODE_ADVISORY = "1";
    await complete();
    globalThis.fetch = (() => new Promise(() => {})) as unknown as typeof globalThis.fetch;
    await ends(MAIN);
    await claim(43);
    await dispatch("task-explorer", "ses_child");
    await ends("ses_child");
    expect(await steps()).toEqual(["43 explorer started", "43 explorer finished 20"]);
  });
});
