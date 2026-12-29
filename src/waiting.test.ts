// (W3388) The waiting signal, through the real plugin on OpenCode V1 and V2.
// The events come from ./fixtures, which name their source. Every prompt here
// waits 0 ms before it is reported, except where a test says otherwise.
import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { v1After, v1Answered, v1Asked, v1Before, v1PluginInput, V1_PRIVATE, v1Refused } from "./fixtures/v1-payloads";
import {
  v2After,
  v2Answered,
  v2Asked,
  v2Before,
  v2Created,
  v2Ended,
  v2Job,
  v2ShellExited,
  v2ShellStarted,
  v2Started,
  v2Host,
  V2_PRIVATE,
  v2Refused,
  v2Subagent,
  v2SubagentReturned,
} from "./fixtures/v2-events";
import type { PromptKind } from "./host-call";
import plugin from "./plugin";
import { v1Event } from "./v1";
import { v2Event } from "./v2";

const API = "https://stride.test";
const CLAIM = `curl -sS -X POST ${API}/api/tasks/claim -d '{}'`;
const COMPLETE = `curl -sS -X PATCH ${API}/api/tasks/42/complete -d '{}'`;
const MAIN = "ses_main";
const STARTED = "started permission";
const ASKED = "started question";
const ENDED = "finished";

/** What a test does to a host, in the plugin's own words. */
interface Driver {
  before(command: string, session?: string): Promise<unknown>;
  /** Gives the result as the agent gets it. */
  after(command: string, output: string, session?: string): Promise<unknown>;
  child(session: string, parent: string): Promise<unknown>;
  ask(kind: PromptKind, id: unknown, session?: unknown): Promise<unknown>;
  answer(kind: PromptKind, id: unknown, session?: unknown): Promise<unknown>;
  refuse(kind: PromptKind, id: unknown, session?: unknown): Promise<unknown>;
  idle(session?: string): Promise<unknown>;
  /** The session begins a turn. */
  busy(session?: string): Promise<unknown>;
  /** An event of the type of a prompt that opened, with `fields` in place of its own. */
  raw(type: string, fields: unknown): Promise<unknown>;
  unload(): void;
}

let dir: string;
let host: Driver;
let env: Record<string, string>;
let clock: number;
let requests: { url: string; headers: Record<string, string>; body: string }[];
/** The answer to a waiting signal, and to everything else. */
let answer: (init: RequestInit) => Response | Promise<Response>;
const accepted = () => Response.json({ accepted: 1, directive: null }, { status: 202 });
const refusal = (status: number, error = "invalid_event") => () => Response.json({ error }, { status });

const fakeFetch = (async (url: string | URL | Request, init: RequestInit = {}) => {
  const body = String(init.body ?? "");
  requests.push({ url: String(url), headers: init.headers as Record<string, string>, body });
  return body.includes("user_wait") ? answer(init) : accepted();
}) as typeof globalThis.fetch;

type Heartbeat = { waitDelayMs?: number; turnDelayMs?: number; timeoutMs?: number };
const heartbeatOf = (more: Heartbeat) => ({ fetch: fakeFetch, now: () => clock, env, pluginVersion: "1.0.0", waitDelayMs: 0, ...more });

async function startV1(more: Heartbeat = {}) {
  const hooks = (await plugin.server({ ...v1PluginInput(dir), heartbeat: heartbeatOf(more) } as never)) as unknown as Record<
    string,
    (...args: unknown[]) => Promise<void>
  >;
  const event = (type: string, properties: unknown) => hooks.event({ event: { type, properties } });
  return {
    before: (command, sessionID = MAIN) => hooks["tool.execute.before"](...v1Before(command, { sessionID })),
    async after(command, output, sessionID = MAIN) {
      // V1 gives nothing back: a plugin changes the result it was handed.
      const [input, result] = v1After(command, output, { sessionID });
      await hooks["tool.execute.after"](input, result);
      return result;
    },
    child: (id, parentID) => event("session.created", { info: { id, parentID } }),
    ask: (kind, id, session = MAIN) => hooks.event(v1Asked(kind, id, session)),
    answer: (kind, id, session = MAIN) => hooks.event(v1Answered(kind, id, session)),
    refuse: (kind, id, session = MAIN) => hooks.event(v1Refused(kind, id, session)),
    async idle(sessionID = MAIN) {
      await event("session.status", { sessionID, status: { type: "idle" } });
      await event("session.idle", { sessionID });
    },
    busy: (sessionID = MAIN) => event("session.status", { sessionID, status: { type: "busy" } }),
    raw: event,
    unload: () => {},
    hooks,
  } satisfies Driver & { hooks: unknown };
}

async function startV2(more: Heartbeat = {}) {
  const served = v2Host(dir, dir, { heartbeat: heartbeatOf(more) });
  const unload = (await plugin.setup(served.ctx)) as () => void;
  return {
    before: (command, sessionID = MAIN) => served.before(v2Before(command, { sessionID })),
    after: (command, output, sessionID = MAIN) => served.after(v2After(command, output, undefined, { sessionID })),
    child: (id, parentID) => served.emit(v2Created(id, parentID)),
    ask: (kind, id, session = MAIN) => served.emit(v2Asked(kind, id, session)),
    answer: (kind, id, session = MAIN) => served.emit(v2Answered(kind, id, session)),
    refuse: (kind, id, session = MAIN) => served.emit(v2Refused(kind, id, session)),
    idle: (session = MAIN) => served.emit(v2Ended(session)),
    busy: (session = MAIN) => served.emit(v2Started(session)),
    raw: (type, data) => served.emit({ id: "evt_raw", type, data } as never),
    unload,
    served,
  } satisfies Driver & { served: unknown };
}

const settle = async () => {
  for (let i = 0; i < 5; i++) await new Promise((resolve) => setTimeout(resolve, 5));
};
const reply = (id: number, claimId: number | null) =>
  JSON.stringify({ data: { id, identifier: `W${id}`, title: "T", status: "in_progress", needs_review: false }, claim_id: claimId ?? undefined });
/** Claims a task, and forgets what the claim itself sent. */
const claim = async (id = 42, { claimId = id + 700 as number | null, session = MAIN } = {}) => {
  await host.after(CLAIM, reply(id, claimId), session);
  await settle();
  requests = [];
};
/** The result of an ordinary call, as the agent gets it. */
const shown = async () => JSON.stringify(await host.after("ls", "a.txt"));
const complete = () => host.after(COMPLETE, JSON.stringify({ data: { id: 42, identifier: "W42", status: "completed", needs_review: false } }));
const signals = () => requests.filter(({ body }) => body.includes("user_wait"));
/** Each waiting signal the server got, as "started permission" or "finished". */
const waits = async () => {
  await settle();
  return signals().map(({ body }) => {
    const [{ state, kind }] = (JSON.parse(body) as { events: { state: string; kind?: string }[] }).events;
    return kind === undefined ? state : `${state} ${kind}`;
  });
};
const heartbeats = async () => {
  clock += 61_000;
  await host.before("ls");
  await settle();
  return requests.filter(({ body }) => body.includes("heartbeat")).length;
};
const strideMd = (more = "") => writeFileSync(join(dir, ".stride.md"), `${more}## before_doing\n\n## after_doing\n`);
/** Every file the plugin keeps, by name and text. */
const stored = () => {
  const names = readdirSync(dir, { recursive: true, withFileTypes: true }).filter((entry) => entry.isFile());
  return names.map(({ parentPath, name }) => `${name}: ${readFileSync(join(parentPath, name), "utf8")}`).join("\n");
};

const savedCheck = process.env.STRIDE_OPENCODE_VERSION_CHECK;
beforeEach(() => {
  process.env.STRIDE_OPENCODE_VERSION_CHECK = "0";
  dir = mkdtempSync(join(tmpdir(), "stride-wait-"));
  writeFileSync(join(dir, ".stride_auth.md"), `- **API URL:** \`${API}\`\n- **API Token:** \`wait_test_tok\`\n`);
  strideMd();
  env = {};
  clock = 1_800_000_000_000;
  requests = [];
  answer = accepted;
});
afterEach(async () => {
  await settle();
  host.unload();
  if (savedCheck === undefined) delete process.env.STRIDE_OPENCODE_VERSION_CHECK;
  else process.env.STRIDE_OPENCODE_VERSION_CHECK = savedCheck;
  rmSync(dir, { recursive: true, force: true });
});

/** How long a turn must be over in these tests. */
const TURN = 80;
/** The waiting signals once that time has passed. */
const turnWaits = async () => {
  await Bun.sleep(TURN + 20);
  return waits();
};

describe.each([
  ["V1", startV1 as (more?: Heartbeat) => Promise<Driver>],
  ["V2", startV2 as (more?: Heartbeat) => Promise<Driver>],
])("the waiting signal on OpenCode %s", (version, start) => {
  beforeEach(async () => {
    host = await start();
  });

  describe("a wait starts and ends", () => {
    it("a permission prompt reports one start of the kind permission", async () => {
      await claim();
      await host.ask("permission", "p1");
      expect(await waits()).toEqual([STARTED]);
    });

    it("a question reports one start of the kind question", async () => {
      await claim();
      await host.ask("question", "q1");
      expect(await waits()).toEqual([ASKED]);
    });

    it("going on after the answer reports the end once", async () => {
      await claim();
      for (const [kind, started] of [["permission", STARTED], ["question", ASKED]] as const) {
        requests = [];
        await host.ask(kind, "r1");
        expect(await waits()).toEqual([started]);
        await host.answer(kind, "r1");
        expect(await waits()).toEqual([started, ENDED]);
        await host.after("ls", "a.txt");
        await host.answer(kind, "r1");
        await host.idle();
        expect(await waits()).toEqual([started, ENDED]);
      }
    });

    it("a prompt that is answered before the delay is over reports nothing", async () => {
      host = await start({ waitDelayMs: 40 });
      await claim();
      await host.ask("permission", "p1");
      await host.answer("permission", "p1");
      await Bun.sleep(60);
      expect(await waits()).toEqual([]);
    });

    it("the end of an early prompt does not announce a younger one before its own delay", async () => {
      host = await start({ waitDelayMs: 150 });
      await claim();
      await host.ask("permission", "p1");
      await host.ask("permission", "p2");
      await host.answer("permission", "p1");
      expect(await waits()).toEqual([]);
      await Bun.sleep(180);
      expect(await waits()).toEqual([STARTED]);
    });
  });

  describe("two prompts at once", () => {
    it("two open prompts report one end, after the last is answered", async () => {
      await claim();
      await host.ask("permission", "p1");
      await host.ask("permission", "p2");
      await host.answer("permission", "p2");
      expect(await waits()).toEqual([STARTED]);
      await host.answer("permission", "p1");
      expect(await waits()).toEqual([STARTED, ENDED]);
    });

    it("two prompts at the same moment report one start", async () => {
      await claim();
      await Promise.all([host.ask("permission", "p1"), host.ask("permission", "p2")]);
      expect(await waits()).toEqual([STARTED]);
    });

    it("answering the first of two prompts reports no end", async () => {
      await claim();
      await host.ask("permission", "p1");
      await host.ask("permission", "p2");
      await waits();
      await host.answer("permission", "p1");
      expect(await waits()).toEqual([STARTED]);
    });

    it("a question beside a permission prompt changes the kind, and its answer changes it back", async () => {
      await claim();
      await host.ask("permission", "p1");
      await waits();
      await host.ask("question", "q1");
      expect(await waits()).toEqual([STARTED, ASKED]);
      await host.answer("question", "q1");
      expect(await waits()).toEqual([STARTED, ASKED, STARTED]);
    });

    it("the same request asked twice counts once", async () => {
      await claim();
      await host.ask("permission", "p1");
      await waits();
      await host.ask("permission", "p1");
      expect(await waits()).toEqual([STARTED]);
      await host.answer("permission", "p1");
      expect(await waits()).toEqual([STARTED, ENDED]);
    });

    it("the same request asked twice does not start its delay again", async () => {
      host = await start({ waitDelayMs: 60 });
      await claim();
      await host.ask("permission", "p1");
      await Bun.sleep(80);
      await host.ask("permission", "p1");
      await host.answer("permission", "p0");
      expect(await waits()).toEqual([STARTED]);
    });

    it("a reply to an unknown request is ignored", async () => {
      await claim();
      await host.answer("permission", "p0");
      expect(await waits()).toEqual([]);
      await host.ask("permission", "p1");
      await waits();
      await host.answer("permission", "p0");
      await host.answer("question", "p0");
      expect(await waits()).toEqual([STARTED]);
    });
  });

  describe("a prompt the user does not answer", () => {
    it("a refused prompt is ended by the next event of the same agent", async () => {
      await claim();
      await host.ask("permission", "p1");
      await waits();
      await host.refuse("permission", "p1");
      expect(await waits()).toEqual([STARTED, ENDED]);
    });

    it("a dismissed question is ended by the next event of the same agent", async () => {
      await claim();
      await host.ask("question", "q1");
      await waits();
      await host.refuse("question", "q1");
      expect(await waits()).toEqual([ASKED, ENDED]);
    });

    it("the end of the turn ends a wait that is still open", async () => {
      await claim();
      await host.ask("question", "q1");
      await host.ask("permission", "p1");
      await waits();
      // The user stopped the turn: neither host sends a reply to a permission prompt then.
      await host.idle();
      expect(await waits()).toEqual([ASKED, ENDED]);
    });

    it("a tool call that finishes beside an open prompt does not end the wait", async () => {
      await claim();
      await host.ask("permission", "p1");
      await waits();
      await host.before("ls");
      await host.after("ls", "a.txt");
      expect(await waits()).toEqual([STARTED]);
    });
  });

  describe("sessions", () => {
    it("an idle session ends the waits of that session only", async () => {
      await claim();
      await host.child("ses_sub", MAIN);
      await host.ask("permission", "p1", "ses_sub");
      await waits();
      await host.idle(MAIN);
      expect(await waits()).toEqual([STARTED]);
      await host.idle("ses_sub");
      expect(await waits()).toEqual([STARTED, ENDED]);
    });

    it("a prompt of another session in the same server is not reported", async () => {
      await claim();
      // It also works in this folder, and has a subagent of its own.
      await host.after("ls", "a.txt", "ses_other");
      await host.child("ses_other_sub", "ses_other");
      await host.ask("permission", "p1", "ses_other");
      await host.ask("question", "q1", "ses_other_sub");
      await host.ask("question", "q2", "ses_unseen");
      expect(await waits()).toEqual([]);
      // Nor does its reply end the wait of this one.
      await host.ask("permission", "p2");
      await waits();
      await host.answer("permission", "p1", "ses_other");
      expect(await waits()).toEqual([STARTED]);
    });

    it("a subagent's prompt is reported and ended by its own reply", async () => {
      // One subagent is older than the claim, and one was started by a subagent.
      await host.child("ses_sub", MAIN);
      await claim();
      await host.child("ses_deep", "ses_sub");
      for (const [i, session] of ["ses_sub", "ses_deep"].entries()) {
        requests = [];
        await host.ask("permission", `p${i}`, session);
        expect(await waits()).toEqual([STARTED]);
        await host.answer("permission", `p${i}`, session);
        expect(await waits()).toEqual([STARTED, ENDED]);
      }
    });

    it("a subagent is still known after a thousand others began", async () => {
      await claim();
      await host.child("ses_oldest", MAIN);
      await host.child("ses_again", MAIN);
      for (let i = 0; i < 1022; i++) await host.child(`ses_${i}`, "ses_other");
      // Heard of again, so it now counts as young, and the next two take the room of others.
      await host.child("ses_again", MAIN);
      await host.child("ses_next", "ses_other");
      await host.child("ses_new", MAIN);
      await host.ask("permission", "p1", "ses_oldest");
      expect(await waits()).toEqual([]);
      await host.ask("permission", "p2", "ses_again");
      expect(await waits()).toEqual([STARTED]);
      await host.ask("question", "q1", "ses_new");
      expect(await waits()).toEqual([STARTED, ASKED]);
    });

    it("sessions that name each other as parents are not followed for ever", async () => {
      await claim();
      await host.child("ses_a", "ses_b");
      await host.child("ses_b", "ses_a");
      await host.ask("permission", "p1", "ses_a");
      expect(await waits()).toEqual([]);
    });
  });

  describe("a turn that ends while a task is held", () => {
    beforeEach(async () => {
      host = await start({ turnDelayMs: TURN });
    });

    it("opencode_turn_end_starts_question_wait", async () => {
      await claim();
      await host.idle();
      expect(await waits()).toEqual([]);
      expect(await turnWaits()).toEqual([ASKED]);
      await host.idle();
      expect(await turnWaits()).toEqual([ASKED]);
      await host.busy();
      expect(await waits()).toEqual([ASKED, ENDED]);
      const events = signals().map(({ body }) => (JSON.parse(body) as { events: unknown[] }).events);
      expect(events).toEqual([
        [{ step: "user_wait", state: "started", kind: "question" }],
        [{ step: "user_wait", state: "finished" }],
      ]);
    });

    it("opencode_turn_end_with_running_work_sends_nothing", async () => {
      // The subagent began before the claim, and one of its own goes on after it.
      await host.child("ses_sub", MAIN);
      await host.child("ses_deep", "ses_sub");
      await host.busy("ses_sub");
      await claim();
      await host.busy("ses_deep");
      await host.idle();
      expect(await turnWaits()).toEqual([]);
      await host.idle("ses_sub");
      expect(await turnWaits()).toEqual([]);
      // Nothing works any more, and nothing started the next turn.
      await host.idle("ses_deep");
      expect(await turnWaits()).toEqual([ASKED]);
      await host.busy("ses_sub");
      expect(await waits()).toEqual([ASKED, ENDED]);
    });

    it("opencode_turn_end_with_work_of_another_session_starts_the_wait", async () => {
      await claim();
      await host.child("ses_theirs", "ses_other");
      await host.busy("ses_other");
      await host.busy("ses_theirs");
      await host.idle();
      expect(await turnWaits()).toEqual([ASKED]);
      await host.idle("ses_other");
      expect(await waits()).toEqual([ASKED]);
    });

    it("opencode_refused_stop_sends_nothing", async () => {
      await claim();
      await host.idle();
      await waits();
      await host.busy();
      expect(await turnWaits()).toEqual([]);
      // Work that begins in the delay counts as well.
      await host.idle();
      await host.child("ses_sub", MAIN);
      await host.busy("ses_sub");
      expect(await turnWaits()).toEqual([]);
    });

    it("opencode_turn_end_without_claim_sends_nothing", async () => {
      await host.busy();
      await host.idle();
      expect(await turnWaits()).toEqual([]);
      // Nor does the turn that ended before the claim count under it.
      await claim();
      expect(await turnWaits()).toEqual([]);
      await host.idle("ses_other");
      expect(await turnWaits()).toEqual([]);
    });

    it("opencode_turn_end_when_off_or_refused_sends_nothing", async () => {
      await claim();
      env.STRIDE_LIVE_REPORTING = "off";
      await host.idle();
      expect(await turnWaits()).toEqual([]);
      delete env.STRIDE_LIVE_REPORTING;
      answer = refusal(422);
      await host.busy();
      await host.idle();
      expect(await turnWaits()).toEqual([ASKED]);
      await host.busy();
      await host.idle();
      expect(await turnWaits()).toEqual([ASKED]);
    });

    it("opencode_next_prompt_ends_turn_wait", async () => {
      await claim();
      await host.idle();
      expect(await turnWaits()).toEqual([ASKED]);
      await host.busy();
      await host.before("ls");
      expect(await waits()).toEqual([ASKED, ENDED]);
    });

    it("opencode_tool_call_ends_turn_wait", async () => {
      await claim();
      await host.idle();
      expect(await turnWaits()).toEqual([ASKED]);
      await host.before("ls");
      expect(await waits()).toEqual([ASKED, ENDED]);
    });

    it("opencode_turn_wait_and_prompt_are_one_wait", async () => {
      await claim();
      await host.child("ses_sub", MAIN);
      await host.idle();
      await host.ask("permission", "p1", "ses_sub");
      expect(await waits()).toEqual([STARTED]);
      expect(await turnWaits()).toEqual([STARTED, ASKED]);
      await host.answer("permission", "p1", "ses_sub");
      expect(await waits()).toEqual([STARTED, ASKED]);
      await host.busy();
      expect(await waits()).toEqual([STARTED, ASKED, ENDED]);
    });

    it("opencode_malformed_turn_end_input_sends_nothing", async () => {
      const written = spyOn(process.stderr, "write").mockImplementation(() => true);
      try {
        const types =
          version === "V1" ? ["session.idle", "session.status"] : ["session.execution.succeeded", "session.execution.started", "shell.created", "experimental.job.updated"];
        const broken = [undefined, null, {}, { sessionID: "" }, { sessionID: 7 }, { sessionID: MAIN + "x", status: null }, { info: null }];
        await claim(42, { session: "" });
        for (const type of types) for (const fields of broken) await host.raw(type, fields);
        expect(await turnWaits()).toEqual([]);
        await claim(43);
        for (const type of types) for (const fields of broken) await host.raw(type, fields);
        expect(await turnWaits()).toEqual([]);
        expect(written).not.toHaveBeenCalled();
      } finally {
        written.mockRestore();
      }
    });

    it("opencode_claim_end_clears_pending_turn_wait", async () => {
      await claim();
      await host.idle();
      await complete();
      expect(await turnWaits()).toEqual([]);
      // A released claim: the server says so, and that ends the reporting.
      await claim(43);
      answer = refusal(409, "claim_released");
      await host.busy();
      await host.idle();
      expect(await turnWaits()).toEqual([ASKED]);
      await host.busy();
      await host.idle();
      expect(await turnWaits()).toEqual([ASKED]);
    });

    it("opencode_new_claim_drops_the_pending_turn_wait", async () => {
      await claim();
      await host.idle();
      await claim(43);
      expect(await turnWaits()).toEqual([]);
    });

    it("opencode_claim_of_a_subagent_waits_for_the_main_session", async () => {
      await host.child("ses_sub", MAIN);
      await claim(42, { session: "ses_sub" });
      await host.idle("ses_sub");
      expect(await turnWaits()).toEqual([]);
      await host.idle();
      expect(await turnWaits()).toEqual([ASKED]);
    });

    it("opencode_deleted_session_starts_no_turn_wait", async () => {
      await claim();
      await host.idle();
      expect(await turnWaits()).toEqual([ASKED]);
      await host.raw("session.deleted", { sessionID: MAIN, info: {} });
      expect(await turnWaits()).toEqual([ASKED, ENDED]);
    });

    it("opencode_more_work_than_is_kept_in_mind_sends_nothing", async () => {
      await claim();
      for (let i = 0; i < 1025; i++) await host.busy(`ses_${i}`);
      await host.idle();
      expect(await turnWaits()).toEqual([]);
    });
  });

  describe("the server", () => {
    it("a server that never answers does not delay the tool or the prompt", async () => {
      host = await start({ timeoutMs: 200 });
      await claim();
      answer = (init) =>
        new Promise((_, reject) => init.signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true }));
      const before = performance.now();
      await host.ask("permission", "p1");
      await Bun.sleep(5);
      await host.before("ls");
      await host.after("ls", "a.txt");
      await host.answer("permission", "p1");
      expect(performance.now() - before).toBeLessThan(150);
      // The end waits until its start has given up, and then goes out.
      expect(await waits()).toEqual([STARTED]);
      await Bun.sleep(200);
      expect(await waits()).toEqual([STARTED, ENDED]);
    });

    it("a server that cannot be reached leaves the agent's result unchanged", async () => {
      const usual = await shown();
      await claim();
      answer = () => Promise.reject(new Error("connection refused"));
      await host.ask("permission", "p1");
      await waits();
      expect(usual).toContain("a.txt");
      expect(await shown()).toBe(usual);
      await host.answer("permission", "p1");
      expect(await waits()).toEqual([STARTED, ENDED]);
    });

    it("a server error leaves the agent's result unchanged", async () => {
      const usual = await shown();
      await claim();
      answer = refusal(500, "server_error");
      await host.ask("permission", "p1");
      expect(await waits()).toEqual([STARTED]);
      expect(await shown()).toBe(usual);
      expect(await heartbeats()).toBeGreaterThan(0);
    });

    it.each([
      ["no answer", () => Promise.reject(new Error("connection refused"))],
      ["a 429", refusal(429, "rate_limited")],
      ["a 503", refusal(503, "unavailable")],
    ])("an end that got %s is sent again at the next event that ends a prompt, and only then", async (_, lost) => {
      await claim();
      await host.ask("permission", "p1");
      await waits();
      answer = lost;
      await host.answer("permission", "p1");
      expect(await waits()).toEqual([STARTED, ENDED]);
      answer = accepted;
      await host.after("ls", "a.txt");
      expect(await waits()).toEqual([STARTED, ENDED]);
      await host.idle();
      await host.idle();
      expect(await waits()).toEqual([STARTED, ENDED, ENDED]);
    });

    it("a new prompt after a lost end reports its start", async () => {
      await claim();
      await host.ask("permission", "p1");
      await waits();
      answer = refusal(503, "unavailable");
      await host.answer("permission", "p1");
      await waits();
      answer = accepted;
      await host.ask("permission", "p2");
      expect(await waits()).toEqual([STARTED, ENDED, STARTED]);
    });

    it("a refusal by an older server stops the waiting signal for that claim", async () => {
      for (const [i, status] of [404, 422].entries()) {
        await claim(42 + i);
        answer = refusal(status);
        await host.ask("permission", "p1");
        await waits();
        answer = accepted;
        await host.answer("permission", "p1");
        await host.ask("question", "q1");
        await host.idle();
        expect(await waits()).toEqual([STARTED]);
      }
    });

    it("heartbeats go on after an older server refused the waiting signal", async () => {
      for (const [i, status] of [404, 422].entries()) {
        await claim(42 + i);
        answer = refusal(status);
        await host.ask("permission", "p1");
        await waits();
        expect(await heartbeats()).toBe(1);
        expect(existsSync(join(dir, ".stride/.heartbeat-stopped"))).toBe(false);
      }
    });

    it("the claim after a refusal tries the waiting signal again", async () => {
      await claim(42);
      answer = refusal(422);
      await host.ask("permission", "p1");
      await waits();
      answer = accepted;
      await claim(43);
      await host.ask("permission", "p2");
      expect(await waits()).toEqual([STARTED]);
      expect(signals()[0].url).toBe(`${API}/api/tasks/43/activity`);
    });

    it("a claim the server says is gone stops the waiting signal and the heartbeats", async () => {
      await claim();
      answer = refusal(409, "claim_expired");
      await host.ask("permission", "p1");
      await waits();
      await host.answer("permission", "p1");
      expect(await waits()).toEqual([STARTED]);
      expect(await heartbeats()).toBe(0);
    });
  });

  describe("without a claim to report on", () => {
    it("nothing is sent without a claimed task", async () => {
      await host.ask("permission", "p1");
      await waits();
      await host.answer("permission", "p1");
      await host.ask("question", "q1");
      await waits();
      await host.idle();
      expect(await waits()).toEqual([]);
    });

    it("nothing is sent for a claim that has no claim id", async () => {
      await claim(42, { claimId: null });
      await host.ask("permission", "p1");
      expect(await waits()).toEqual([]);
      await host.answer("permission", "p1");
      expect(await waits()).toEqual([]);
    });

    it("completing the task clears the plugin's record of the wait", async () => {
      await claim();
      await host.ask("permission", "p1");
      await waits();
      await complete();
      await host.idle();
      // As if the task were claimed again under the same ids: nothing is left to end.
      rmSync(join(dir, ".stride/.heartbeat-completed"));
      await host.idle();
      expect(await waits()).toEqual([STARTED]);
    });

    it("the next claim starts with no wait open", async () => {
      await claim(42);
      await host.ask("permission", "p1");
      await waits();
      await complete();
      await claim(43);
      await host.answer("permission", "p0");
      expect(await waits()).toEqual([]);
      await host.ask("permission", "p2");
      expect(await waits()).toEqual([STARTED]);
      expect(signals()[0].body).toContain('"claim_id":743');
      // The prompt of the claim before is still open, and does not count.
      await host.answer("permission", "p2");
      expect(await waits()).toEqual([STARTED, ENDED]);
    });

    it("a prompt still in its delay is not reported to the next claim", async () => {
      host = await start({ waitDelayMs: 60 });
      await claim(42);
      await host.ask("permission", "p1");
      await claim(43);
      await Bun.sleep(80);
      expect(await waits()).toEqual([]);
    });

    it("a claim the plugin did not see made in this session ends the reporting", async () => {
      await claim();
      await host.ask("permission", "p1");
      await waits();
      // Another OpenCode in the same folder claimed another task.
      const cache = join(dir, ".stride-env-cache");
      writeFileSync(cache, readFileSync(cache, "utf8").replaceAll("742", "743"));
      await host.answer("permission", "p1");
      expect(await waits()).toEqual([STARTED]);
    });

    it("a claim that was refused leaves the wait of the task in hand", async () => {
      await claim();
      await host.ask("permission", "p1");
      await waits();
      await host.after(CLAIM, JSON.stringify({ error: "No tasks available" }), "ses_other");
      await host.answer("permission", "p1");
      expect(await waits()).toEqual([STARTED, ENDED]);
    });
  });

  describe("live reporting off", () => {
    it("nothing is sent with live reporting off in the environment", async () => {
      env.STRIDE_LIVE_REPORTING = "off";
      await claim();
      await host.ask("permission", "p1");
      expect(await waits()).toEqual([]);
      await host.answer("permission", "p1");
      expect(await waits()).toEqual([]);
    });

    it("nothing is sent with live reporting off in .stride.md", async () => {
      strideMd("live_reporting: off\n\n");
      await claim();
      await host.ask("permission", "p1");
      expect(await waits()).toEqual([]);
      await host.answer("permission", "p1");
      expect(await waits()).toEqual([]);
    });
  });

  describe("what is sent", () => {
    it("the request body holds only the fields the waiting signal page lists", async () => {
      await claim();
      await host.ask("permission", "p1");
      await waits();
      await host.answer("permission", "p1");
      await waits();
      await host.ask("question", "q1");
      await waits();
      const client = { plugin: "stride-opencode", version: "1.0.0" };
      expect(signals().map(({ url, body }) => [url, JSON.parse(body)])).toEqual(
        [
          { step: "user_wait", state: "started", kind: "permission" },
          { step: "user_wait", state: "finished" },
          { step: "user_wait", state: "started", kind: "question" },
        ].map((event) => [`${API}/api/tasks/42/activity`, { claim_id: 742, events: [event], client }]),
      );
      expect(signals()[0].headers.Authorization).toBe("Bearer wait_test_tok");
    });

    it("no prompt text, command or tool name reaches the body, the log or a file", async () => {
      await claim();
      await host.child("ses_private_sub", MAIN);
      answer = refusal(500, "server_error");
      await host.ask("permission", "per_private", "ses_private_sub");
      await host.ask("question", "que_private");
      await waits();
      await host.answer("question", "que_private");
      await host.refuse("permission", "per_private", "ses_private_sub");
      expect((await waits()).length).toBeGreaterThan(1);
      const log = readFileSync(join(dir, ".stride/heartbeat.log"), "utf8");
      expect(log).toContain("task=42 step=user_wait http=500");
      const everything = stored() + requests.map(({ url, body }) => url + body).join("\n");
      for (const word of [V1_PRIVATE, V2_PRIVATE, "bash", "shell", "ses_private_sub", "per_private", "que_private"]) {
        expect(everything).not.toContain(word);
      }
    });
  });

  describe("broken input", () => {
    const TYPES = [
      ...["permission.asked", "permission.replied", "question.asked", "question.replied", "question.rejected"],
      ...["form.created", "form.replied", "form.cancelled"],
    ];
    /** Nothing came of the broken events, and a sound one still works. */
    const stillWorks = async () => {
      expect(await waits()).toEqual([]);
      await host.ask("permission", "p1");
      expect(await waits()).toEqual([STARTED]);
    };

    it("an event without properties is ignored", async () => {
      await claim();
      for (const type of TYPES) for (const fields of [undefined, null, {}]) await host.raw(type, fields);
      await stillWorks();
    });

    it("an event with an empty session or request id is ignored", async () => {
      await claim();
      for (const kind of ["permission", "question"] as const) {
        await host.ask(kind, "");
        await host.ask(kind, "p1", "");
        expect(await waits()).toEqual([]);
        await host.answer(kind, "");
      }
      await stillWorks();
      await host.answer("permission", "");
      expect(await waits()).toEqual([STARTED]);
    });

    it("an event whose fields have the wrong types is ignored", async () => {
      await claim();
      for (const wrong of [7, null, true, {}, [MAIN]]) {
        for (const kind of ["permission", "question"] as const) {
          await host.ask(kind, wrong);
          await host.ask(kind, "p1", wrong);
          expect(await waits()).toEqual([]);
          await host.answer(kind, wrong);
          await host.refuse(kind, wrong);
        }
        for (const type of TYPES) await host.raw(type, { form: wrong });
      }
      await stillWorks();
    });
  });
});

describe("the shared shape", () => {
  it("OpenCode 1 permission and question events become the shared shape", () => {
    const shape = ({ event }: { event: { type: string; properties: Record<string, unknown> } }) => v1Event(event, undefined, "/p");
    for (const prompt of ["permission", "question"] as const) {
      expect(shape(v1Asked(prompt, "r", "s"))).toEqual({ kind: "prompt-opened", sessionId: "s", requestId: "r", prompt });
      expect(shape(v1Answered(prompt, "r", "s"))).toEqual({ kind: "prompt-closed", requestId: "r" });
      expect(shape(v1Refused(prompt, "r", "s"))).toEqual({ kind: "prompt-closed", requestId: "r" });
    }
  });

  it("OpenCode 2 permission and form events become the shared shape", () => {
    for (const prompt of ["permission", "question"] as const) {
      expect(v2Event(v2Asked(prompt, "r", "s"), null)).toEqual({ kind: "prompt-opened", sessionId: "s", requestId: "r", prompt });
      expect(v2Event(v2Answered(prompt, "r", "s"), null)).toEqual({ kind: "prompt-closed", requestId: "r" });
      expect(v2Event(v2Refused(prompt, "r", "s"), null)).toEqual({ kind: "prompt-closed", requestId: "r" });
    }
  });
});

it("OpenCode V1: a deleted session ends its own wait", async () => {
  host = await startV1();
  await claim();
  await host.child("ses_sub", MAIN);
  await host.ask("permission", "p1", "ses_sub");
  await waits();
  await host.raw("session.deleted", { sessionID: "ses_other", info: {} });
  expect(await waits()).toEqual([STARTED]);
  await host.raw("session.deleted", { sessionID: "ses_sub", info: {} });
  expect(await waits()).toEqual([STARTED, ENDED]);
});

it("OpenCode V1: a claim whose result was lost leaves the wait of the task in hand", async () => {
  const v1 = await startV1();
  host = v1;
  await claim();
  await host.ask("permission", "p1");
  await waits();
  await v1.hooks["tool.execute.after"](v1After(CLAIM, "", { sessionID: "ses_other" })[0], undefined);
  await host.answer("permission", "p1");
  expect(await waits()).toEqual([STARTED, ENDED]);
});

describe("OpenCode V2 only", () => {
  let two: Awaited<ReturnType<typeof startV2>>;
  beforeEach(async () => {
    host = two = await startV2();
  });

  it("a stream of events that breaks leaves the tool hooks working", async () => {
    await claim();
    await host.ask("permission", "p1");
    await waits();
    await two.served.breakStream();
    // No event will tell of the answer any more, so the wait is over.
    expect(await waits()).toEqual([STARTED, ENDED]);
    await claim(43);
    expect(existsSync(join(dir, ".stride/.task-W43.json"))).toBe(true);
    expect(await heartbeats()).toBe(1);
  });

  it("opencode_background_command_holds_back_the_turn_wait", async () => {
    host = two = await startV2({ turnDelayMs: TURN });
    // Begun before the claim, so it is known from the start of the plugin.
    await two.served.emit(v2ShellStarted("sh_1", MAIN));
    await claim();
    await two.served.emit(v2ShellStarted("sh_2", "ses_other"));
    await host.idle();
    expect(await turnWaits()).toEqual([]);
    await two.served.emit(v2ShellExited("sh_1"));
    expect(await turnWaits()).toEqual([ASKED]);
    expect(stored() + JSON.stringify(requests)).not.toContain(V2_PRIVATE);
  });

  it("opencode_background_job_holds_back_the_turn_wait", async () => {
    host = two = await startV2({ turnDelayMs: TURN });
    await claim();
    await two.served.emit(v2Job("job_1", MAIN, "running"));
    await two.served.emit(v2Job("job_2", MAIN, "running", "video"));
    await host.idle();
    await two.served.emit(v2Job("job_1", MAIN, "completed"));
    expect(await turnWaits()).toEqual([]);
    await two.served.emit(v2Job("job_2", MAIN, "cancelled", "video"));
    expect(await turnWaits()).toEqual([ASKED]);
    expect(stored() + JSON.stringify(requests)).not.toContain(V2_PRIVATE);
  });

  it("opencode_stopped_or_failed_turn_starts_question_wait", async () => {
    host = two = await startV2({ turnDelayMs: TURN });
    await claim();
    for (const how of ["interrupted", "failed"] as const) {
      requests = [];
      await two.served.emit(v2Ended(MAIN, how));
      expect(await turnWaits()).toEqual([ASKED]);
      await host.busy();
      expect(await waits()).toEqual([ASKED, ENDED]);
    }
    await two.served.emit(v2Ended(MAIN, "interrupted", "shutdown"));
    expect(await turnWaits()).toEqual([ASKED, ENDED]);
  });

  it("opencode_broken_stream_ends_the_turn_wait", async () => {
    host = two = await startV2({ turnDelayMs: TURN });
    await claim();
    await host.idle();
    expect(await turnWaits()).toEqual([ASKED]);
    await two.served.breakStream();
    expect(await turnWaits()).toEqual([ASKED, ENDED]);
  });

  it("a subagent that is started again is known from its call, with no event of its creation", async () => {
    await claim();
    const input = { agent: "task-explorer", prompt: V2_PRIVATE, sessionID: "ses_again" };
    await two.served.before(v2Subagent(input, { sessionID: MAIN }));
    await two.served.after(v2SubagentReturned(input, "ses_again", { sessionID: MAIN }));
    await host.ask("permission", "p1", "ses_again");
    expect(await waits()).toEqual([STARTED]);
  });
});

it("a prompt must be open for a second before it is reported", async () => {
  host = await startV1({ waitDelayMs: undefined });
  await claim();
  await host.ask("permission", "p1");
  await Bun.sleep(850);
  expect(await waits()).toEqual([]);
  await Bun.sleep(250);
  expect(await waits()).toEqual([STARTED]);
});

it("opencode_turn_must_be_over_for_fifteen_seconds", async () => {
  const delays: unknown[] = [];
  const timer = spyOn(globalThis, "setTimeout");
  try {
    host = await startV1();
    await claim();
    timer.mockClear();
    await host.idle();
    delays.push(...timer.mock.calls.map(([, ms]) => ms));
  } finally {
    timer.mockRestore();
  }
  expect(delays).toContain(15_000);
});
