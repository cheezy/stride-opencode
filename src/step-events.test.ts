// (W3334) The step events — the port of stride 1.97.0 (W3273, W3274), sections
// 21 to 26 of stride/docs/porting-live-reporting.md. The unit cases cover
// src/step-events.ts; the plugin cases drive tool.execute.before/after with an
// injected fetch, clock and environment, as heartbeat-plugin.test.ts does.
// (W3285) The hook outcomes of section 24 (the port of stride W3280) are the
// last block; its section commands are real shell commands run in a temp dir.
// Nothing here reaches a network.

import { describe, expect, it, beforeEach, afterEach } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { $ } from "bun";
import { v1After, v1AfterArgs, v1Before, v1BeforeArgs, type V1Ids } from "./fixtures/v1-payloads";
import { StridePlugin } from "./index";
import {
  MAX_SKIPPED,
  agentStepEvent,
  agentStepName,
  clampDuration,
  completeTarget,
  cutCodePoints,
  jqString,
  readDispatchType,
  skippedEvents,
  takeStamp,
} from "./step-events";
import { readCallId } from "./v1";
import { cutCommand, hookOutcomeEvent, nextHookAttempt } from "./hook-outcome";

// No stale-install lookup from these instances (see index.test.ts).
process.env.STRIDE_OPENCODE_VERSION_CHECK = "0";

const TOKEN = "stride_test_tok";
const NOW_MS = 1_800_000_000_000;
const CLAIM_CMD = "curl -X POST http://localhost/api/tasks/claim";
const COMPLETE_CMD =
  'curl -X PATCH "$STRIDE_API_URL/api/tasks/$TASK_ID/complete" -d @payload.json | tee .stride/.last-api-response.json';
const ACTIVITY_URL = "https://stride.example.com/api/tasks/42/activity";
const CLIENT = '"client":{"plugin":"stride-opencode","version":"1.49.0"}';
const STRIDE_HOOK = join(import.meta.dirname, "..", "..", "stride", "hooks", "stride-hook.sh");

type Hooks = {
  "tool.execute.before": (i: unknown, o?: unknown) => Promise<void>;
  "tool.execute.after": (i: unknown, o?: unknown) => Promise<void>;
};

let dir = "";
let posts: { url: string; body: string; ua: string; auth: string }[] = [];
let status = 200;
let errorCode = "";
let hold: Promise<void> | null = null;
let clock = NOW_MS;

async function fakeFetch(url: string | URL | Request, init?: RequestInit): Promise<Response> {
  const headers = (init?.headers ?? {}) as Record<string, string>;
  posts.push({
    url: String(url),
    body: String(init?.body ?? ""),
    ua: headers["User-Agent"] ?? "",
    auth: headers.Authorization ?? "",
  });
  if (hold) {
    // A hanging server: answers only when released, or never; the abort
    // signal still ends the request, as a real fetch does.
    await Promise.race([
      hold,
      new Promise<void>((_, reject) => init?.signal?.addEventListener("abort", () => reject(new Error("aborted")))),
    ]);
  }
  const body = errorCode ? `{"error":"${errorCode}"}` : '{"accepted":1,"directive":null}';
  return new Response(body, { status });
}

async function instantiate(
  env: Record<string, string> = {},
  timeoutMs?: number,
  extra: Record<string, unknown> = {},
): Promise<Hooks> {
  return (await StridePlugin({
    ...extra,
    directory: dir,
    worktree: dir,
    $,
    heartbeat: {
      fetch: fakeFetch as typeof globalThis.fetch,
      now: () => clock,
      env,
      timeoutMs,
      pluginVersion: "1.49.0",
    },
  } as never)) as Hooks;
}

function claimResponse(claimId: number | null = 777): string {
  return JSON.stringify({
    data: { id: 42, identifier: "W42", title: "T", status: "in_progress" },
    hook: { name: "before_doing", env: { TASK_NEEDS_REVIEW: "false" } },
    ...(claimId === null ? {} : { claim_id: claimId }),
  });
}

function writeStrideMd(extra = ""): void {
  writeFileSync(join(dir, ".stride.md"), `${extra}## before_doing\n\n## after_doing\n\n## before_review\n`);
}

/** Let fire-and-forget posts settle. */
async function settle(): Promise<void> {
  for (let i = 0; i < 5; i++) await new Promise((r) => setTimeout(r, 5));
}

/** The step-event posts only, without the heartbeats and session signals. */
function steps(): { url: string; body: string; ua: string; auth: string }[] {
  return posts.filter((p) => p.url.endsWith("/activity") && !p.body.includes('"step":"heartbeat"'));
}

async function claim(hooks: Hooks, claimId: number | null = 777): Promise<void> {
  await hooks["tool.execute.after"](...v1After(CLAIM_CMD, claimResponse(claimId)));
  await settle();
}

async function complete(hooks: Hooks, command = COMPLETE_CMD): Promise<void> {
  await hooks["tool.execute.before"](...v1Before(command));
}

function writeOutcomes(stem: string, workflowSteps: unknown[]): void {
  mkdirSync(join(dir, ".stride"), { recursive: true });
  writeFileSync(join(dir, ".stride", `.outcomes-${stem}.json`), JSON.stringify({ workflow_steps: workflowSteps }));
}

const SECRET_PROMPT = "Authorization: Bearer leaked_secret_in_prompt";

/** A `task` tool call's before and after events, as OpenCode passes them. */
async function dispatch(
  hooks: Hooks,
  type: string | undefined,
  callID: string | undefined = "call_1",
  advanceMs = 1_500,
  after: "with args" | "no args" = "with args",
): Promise<void> {
  const args: Record<string, unknown> = { description: "explore", prompt: SECRET_PROMPT };
  if (type !== undefined) args.subagent_type = type;
  const ids: V1Ids = { tool: "task", sessionID: "ses_1", callID };
  await hooks["tool.execute.before"](...v1BeforeArgs(args, ids));
  clock += advanceMs;
  await hooks["tool.execute.after"](...v1AfterArgs(after === "no args" ? undefined : args, SECRET_PROMPT, ids));
  await settle();
}

/** Forget every claim: the state directory and the env cache. */
function reset(): void {
  rmSync(join(dir, ".stride"), { recursive: true, force: true });
  rmSync(join(dir, ".stride-env-cache"), { force: true });
}

function strideFiles(): string[] {
  try {
    return readdirSync(join(dir, ".stride"));
  } catch {
    return [];
  }
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "stride-oc-steps-"));
  writeStrideMd();
  writeFileSync(
    join(dir, ".stride_auth.md"),
    `- **API URL:** \`https://stride.example.com\`\n- **API Token:** \`${TOKEN}\`\n`,
  );
  posts = [];
  status = 200;
  errorCode = "";
  hold = null;
  clock = NOW_MS;
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe("step-events units", () => {
  it("maps exactly the explorer, planner and reviewer subagent types", () => {
    expect(agentStepName("stride:task-explorer")).toBe("explorer");
    expect(agentStepName("task-explorer")).toBe("explorer");
    expect(agentStepName("Plan")).toBe("planner");
    expect(agentStepName("stride:task-reviewer")).toBe("reviewer");
    expect(agentStepName("task-reviewer")).toBe("reviewer");
    for (const other of ["general", "explore", "plan", "PLAN", "Task-Explorer", "task-decomposer", ""]) {
      expect(agentStepName(other)).toBeNull();
    }
  });

  it("reads only subagent_type and callID, each in its charset", () => {
    expect(readDispatchType({ subagent_type: "task-explorer" })).toBe("task-explorer");
    expect(readDispatchType({ subagent_type: "bad type" })).toBe("");
    expect(readDispatchType({ subagent_type: "x".repeat(65) })).toBe("");
    expect(readDispatchType({ subagent_type: 7 })).toBe("");
    expect(readDispatchType(null)).toBe("");
    expect(readCallId({ callID: "call_AB-9" })).toBe("call_AB-9");
    expect(readCallId({ callID: "call.1" })).toBe("");
    expect(readCallId({ callID: "a/b" })).toBe("");
    expect(readCallId({})).toBe("");
  });

  it("names the completion's task only from $TASK_ID or a literal numeric id", () => {
    expect(completeTarget(COMPLETE_CMD)).toBe("cache");
    expect(completeTarget("curl -X PATCH https://h/api/tasks/${TASK_ID}/complete")).toBe("cache");
    expect(completeTarget('curl -X PATCH "https://h/api/tasks/"$TASK_ID"/complete"')).toBe("cache");
    expect(completeTarget("curl -X PATCH https://h/api/tasks/42/complete?response_view=slim")).toBe("42");
    expect(completeTarget("curl -X PATCH https://h/api/tasks/W42/complete")).toBeNull();
    expect(completeTarget("curl -X PATCH https://h/api/tasks/$OTHER/complete")).toBeNull();
    expect(completeTarget("curl -X PATCH https://h/api/tasks/42/mark_reviewed")).toBeNull();
  });

  it("builds agent events in the fixed key order and clamps durations", () => {
    expect(agentStepEvent("planner", "started")).toBe('{"step":"planner","state":"started"}');
    expect(agentStepEvent("planner", "finished", 12)).toBe('{"step":"planner","state":"finished","duration_ms":12}');
    expect(clampDuration(-5)).toBe(0);
    expect(clampDuration(3_000_000_000)).toBe(2_147_483_647);
    expect(clampDuration(2_147_483_647)).toBe(2_147_483_647);
    expect(clampDuration(2_147_483_648)).toBe(2_147_483_647);
    expect(clampDuration(Number.NaN)).toBe(0);
  });

  it("escapes as jq does and cuts by code point", () => {
    expect(jqString('q"b\\n\nt\tc\u0001d\u007f/\u2028\u00e9')).toBe(
      '"q\\"b\\\\n\\nt\\tc\\u0001d\\u007f/\u2028\u00e9"',
    );
    expect(jqString("a\uD800b")).toBe('"a\uFFFDb"');
    expect(cutCodePoints("\u00e9\u{1F600}".repeat(125), 200)).toBe("\u00e9\u{1F600}".repeat(100));
    expect(cutCodePoints("abc", 200)).toBe("abc");
  });

  it("takes a stamp once, and refuses a symlinked or malformed one", () => {
    mkdirSync(join(dir, ".stride"), { recursive: true });
    const p = join(dir, ".stride", ".agent-step.42.777.explorer.k");
    writeFileSync(p, "1799999999000\n");
    expect(takeStamp(p)).toBe(1_799_999_999_000);
    expect(takeStamp(p)).toBeNull();
    writeFileSync(p, "12a\n");
    expect(takeStamp(p)).toBeNull();
    writeFileSync(p, "1".repeat(16));
    expect(takeStamp(p)).toBeNull();
    writeFileSync(join(dir, "real"), "1799999999000\n");
    symlinkSync(join(dir, "real"), p);
    expect(takeStamp(p)).toBeNull();
    expect(existsSync(join(dir, "real"))).toBe(true);
  });
});

describe("step events through the plugin", () => {
  it("stride-opencode: a successful claim posts claim finished once, in the background", async () => {
    // Markers and stamps of another pair are removed by the claim.
    mkdirSync(join(dir, ".stride"), { recursive: true });
    writeFileSync(join(dir, ".stride", ".step-sent.41.700.claim"), "");
    writeFileSync(join(dir, ".stride", ".agent-step.41.700.explorer._"), "1");
    let release: () => void = () => {};
    hold = new Promise<void>((r) => (release = r));
    const hooks = await instantiate();
    const started = Date.now();
    await claim(hooks);
    expect(Date.now() - started).toBeLessThan(1_000);
    expect(steps().length).toBe(1);
    expect(steps()[0].url).toBe(ACTIVITY_URL);
    expect(steps()[0].body).toBe(`{"claim_id":777,"events":[{"step":"claim","state":"finished"}],${CLIENT}}`);
    expect(steps()[0].ua).toBe("curl/8.0 (stride-heartbeat)");
    expect(steps()[0].auth).toBe(`Bearer ${TOKEN}`);
    release();
    hold = null;
    await settle();
    expect(strideFiles()).toContain(".step-sent.42.777.claim");
    expect(strideFiles()).not.toContain(".step-sent.41.700.claim");
    expect(strideFiles()).not.toContain(".agent-step.41.700.explorer._");
    // The same claim again sends nothing more.
    await claim(hooks);
    expect(steps().length).toBe(1);
    // A claim with no claim_id (an older server) sends nothing.
    posts = [];
    const fresh = await instantiate();
    reset();
    await claim(fresh, null);
    expect(steps().length).toBe(0);
  });

  it("stride-opencode: a completion posts complete started and one skipped event per undispatched explorer, planner, implementation or reviewer step, before the completion request", async () => {
    const hooks = await instantiate();
    await claim(hooks);
    posts = [];
    writeOutcomes("W42", [
      { name: "explorer", dispatched: false, reason_code: "ran_inline", reason: "r" },
      { name: "planner", dispatched: false, reason: "no code given" },
      { name: "implementation", dispatched: true, duration_ms: 5 },
      { name: "reviewer", dispatched: false, reason_code: "made_up", reason: "x" },
      { name: "after_doing", dispatched: false, reason: "hook" },
      { name: "before_review", dispatched: false, reason: "hook" },
    ]);
    let delivered = false;
    const pending = complete(hooks).then(() => (delivered = true));
    // The post is made before the before-hook resolves, so it precedes the request.
    await pending;
    expect(delivered).toBe(true);
    expect(steps().length).toBe(1);
    expect(steps()[0].body).toBe(
      '{"claim_id":777,"events":[{"step":"complete","state":"started"},' +
        '{"step":"explorer","state":"skipped","reason_code":"ran_inline","reason":"r"},' +
        '{"step":"planner","state":"skipped","reason":"no code given"},' +
        `{"step":"reviewer","state":"skipped","reason":"x"}],${CLIENT}}`,
    );
    // Once per claim.
    await complete(hooks);
    expect(steps().length).toBe(1);
  });

  it("a symlinked outcomes file sends complete started alone, and the numeric id is the fallback stem", async () => {
    const hooks = await instantiate();
    await claim(hooks);
    posts = [];
    const real = join(dir, "real.json");
    writeFileSync(real, JSON.stringify({ workflow_steps: [{ name: "planner", dispatched: false }] }));
    symlinkSync(real, join(dir, ".stride", ".outcomes-W42.json"));
    await complete(hooks);
    expect(steps()[0].body).toBe(`{"claim_id":777,"events":[{"step":"complete","state":"started"}],${CLIENT}}`);
    // The numeric id is the fallback stem.
    rmSync(join(dir, ".stride", ".step-sent.42.777.complete"));
    rmSync(join(dir, ".stride", ".outcomes-W42.json"));
    writeOutcomes("42", [{ name: "planner", dispatched: false }]);
    posts = [];
    await complete(hooks);
    expect(steps()[0].body).toContain('{"step":"planner","state":"skipped"}');
  });

  it("sends no complete started for a failed after_doing, an identifier, a mismatched id or mark_reviewed", async () => {
    const hooks = await instantiate();
    await claim(hooks);
    posts = [];
    await complete(hooks, "curl -X PATCH https://stride.example.com/api/tasks/W42/complete");
    await complete(hooks, "curl -X PATCH https://stride.example.com/api/tasks/43/complete");
    await complete(hooks, "curl -X PATCH https://stride.example.com/api/tasks/42/mark_reviewed");
    expect(steps().length).toBe(0);
    writeFileSync(join(dir, ".stride.md"), "## after_doing\n\n```bash\nexit 3\n```\n");
    let threw = false;
    try {
      await complete(hooks);
    } catch {
      threw = true;
    }
    expect(threw).toBe(true);
    // Only after_doing's own outcome goes out for the failed run.
    expect(steps().length).toBe(2);
    expect(steps().some((p) => p.body.includes('"step":"complete"'))).toBe(false);
    posts = [];
    // A literal id that matches the cache sends, once after_doing passes.
    writeStrideMd();
    await complete(hooks, "curl -X PATCH https://stride.example.com/api/tasks/42/complete");
    expect(steps().length).toBe(1);
  });

  it("stride-opencode: no hook step is ever sent as skipped, and reason_code and reason are checked and cut to 200 code points", async () => {
    const long = "\u00e9\u{1F600}".repeat(125);
    const many = Array.from({ length: 30 }, (_, i) => ({
      name: ["explorer", "planner", "implementation", "reviewer"][i % 4],
      dispatched: false,
    }));
    expect(skippedEvents({ workflow_steps: many }).split("},{").length).toBe(MAX_SKIPPED);
    expect(
      skippedEvents({
        workflow_steps: [
          { name: "before_doing", dispatched: false },
          { name: "after_doing", dispatched: false },
          { name: "before_review", dispatched: false },
          { name: "after_review", dispatched: false },
          { name: "planner", dispatched: "false" },
          { name: "planner", dispatched: null },
          { name: 7, dispatched: false },
          "junk",
          { name: "planner", dispatched: false, reason: 5, reason_code: 5 },
          { name: "reviewer", dispatched: false, reason: long },
          { name: "explorer", dispatched: false, reason: "a".repeat(201) },
        ],
      }),
    ).toBe(
      '{"step":"planner","state":"skipped"},' +
        `{"step":"reviewer","state":"skipped","reason":"${"\u00e9\u{1F600}".repeat(100)}"},` +
        `{"step":"explorer","state":"skipped","reason":"${"a".repeat(200)}"}`,
    );
    expect(skippedEvents(null)).toBe("");
    expect(skippedEvents({ workflow_steps: "x" })).toBe("");
    for (const code of [
      "decision_matrix_skip",
      "ran_inline",
      "hook_body_empty",
      "subsumed_by_task_spec",
      "folded_into_prior_step",
      "matrix_deviation",
    ]) {
      expect(skippedEvents({ workflow_steps: [{ name: "planner", dispatched: false, reason_code: code }] })).toBe(
        `{"step":"planner","state":"skipped","reason_code":"${code}"}`,
      );
    }
    // Through the plugin, the hook steps never reach a request.
    const hooks = await instantiate();
    await claim(hooks);
    posts = [];
    writeOutcomes("W42", [
      { name: "after_doing", dispatched: false },
      { name: "before_review", dispatched: false },
    ]);
    await complete(hooks);
    expect(steps()[0].body).toBe(`{"claim_id":777,"events":[{"step":"complete","state":"started"}],${CLIENT}}`);
    for (const hookStep of ["before_doing", "after_doing", "before_review", "after_review"]) {
      expect(posts.some((p) => p.body.includes(`"step":"${hookStep}"`))).toBe(false);
    }
  });

  it("stride-opencode: each mapped dispatch sends started then finished with a duration_ms, and other types, no type and no claim send nothing", async () => {
    // No claim: nothing, and no stamp.
    let hooks = await instantiate();
    await dispatch(hooks, "task-explorer");
    expect(steps().length).toBe(0);
    expect(strideFiles().some((f) => f.startsWith(".agent-step."))).toBe(false);

    hooks = await instantiate();
    await claim(hooks);
    const cases: [string, string][] = [
      ["stride:task-explorer", "explorer"],
      ["task-explorer", "explorer"],
      ["Plan", "planner"],
      ["stride:task-reviewer", "reviewer"],
      ["task-reviewer", "reviewer"],
    ];
    let n = 0;
    for (const [type, step] of cases) {
      posts = [];
      await dispatch(hooks, type, `call_${n++}`, 1_500);
      expect(steps().map((p) => p.body)).toEqual([
        `{"claim_id":777,"events":[{"step":"${step}","state":"started"}],${CLIENT}}`,
        `{"claim_id":777,"events":[{"step":"${step}","state":"finished","duration_ms":1500}],${CLIENT}}`,
      ]);
    }
    posts = [];
    for (const type of ["general", "explore", "plan", "TASK-EXPLORER", "bad type", undefined]) {
      await dispatch(hooks, type, `call_${n++}`);
    }
    expect(steps().length).toBe(0);
    // A dispatch with no call id uses the key `_` and makes no sent marker.
    await dispatch(hooks, "task-reviewer", undefined, 20);
    expect(steps().map((p) => p.body)).toEqual([
      `{"claim_id":777,"events":[{"step":"reviewer","state":"started"}],${CLIENT}}`,
      `{"claim_id":777,"events":[{"step":"reviewer","state":"finished","duration_ms":20}],${CLIENT}}`,
    ]);
    expect(strideFiles().some((f) => f.includes("-s-_") || f.includes("-f-_"))).toBe(false);
  });

  it("finds the step from the stamp when the after event has no arguments, and sends finished without a duration after a lost before event", async () => {
    const hooks = await instantiate();
    await claim(hooks);
    posts = [];
    // The type is read from the before event's args only; the after event has none.
    await dispatch(hooks, "task-explorer", "call_x", 250, "no args");
    expect(steps()[1].body).toBe(
      `{"claim_id":777,"events":[{"step":"explorer","state":"finished","duration_ms":250}],${CLIENT}}`,
    );
    // A lost before event: the after event carries the type, and there is no stamp.
    posts = [];
    await hooks["tool.execute.after"](...v1AfterArgs({ subagent_type: "Plan" }, "", { tool: "task", callID: "call_y" }));
    await settle();
    expect(steps()[0].body).toBe(`{"claim_id":777,"events":[{"step":"planner","state":"finished"}],${CLIENT}}`);
    // A clock that stepped back reads 0.
    posts = [];
    await dispatch(hooks, "task-reviewer", "call_z", -10_000);
    expect(steps()[1].body).toContain('"duration_ms":0}');
  });

  it("a symlinked .stride/ sends no step event and no stamp or marker is written or read through it", async () => {
    const hooks = await instantiate();
    await claim(hooks);
    posts = [];
    const elsewhere = join(dir, "elsewhere");
    mkdirSync(elsewhere);
    writeFileSync(join(elsewhere, ".agent-step.42.777.explorer.call_l"), "1799999999000\n");
    rmSync(join(dir, ".stride"), { recursive: true, force: true });
    symlinkSync(elsewhere, join(dir, ".stride"));
    const explorer = { subagent_type: "task-explorer" };
    const reviewer = { subagent_type: "task-reviewer" };
    await hooks["tool.execute.before"](...v1BeforeArgs(explorer, { tool: "task", callID: "call_n" }));
    // No type in the arguments, so only the planted stamp could name the step.
    await hooks["tool.execute.after"](...v1AfterArgs({}, "", { tool: "task", callID: "call_l" }));
    // No call id: no sent marker, so only the directory check stops it.
    await hooks["tool.execute.before"](...v1BeforeArgs(reviewer, { tool: "task", callID: undefined }));
    await hooks["tool.execute.after"](...v1AfterArgs(reviewer, "", { tool: "task", callID: undefined }));
    await settle();
    await complete(hooks);
    expect(steps().length).toBe(0);
    // The heartbeat's own stamp is its business; no step file is made or taken.
    expect(readdirSync(elsewhere).filter((f) => f.startsWith(".agent-step.") || f.startsWith(".step-sent.")).sort()).toEqual([
      ".agent-step.42.777.explorer.call_l",
    ]);
  });

  it("stride-opencode: a dispatch prompt holding a token is never read, stored or sent", async () => {
    const hooks = await instantiate();
    await claim(hooks);
    posts = [];
    const read: string[] = [];
    const args = new Proxy(
      { subagent_type: "task-explorer", description: "d", prompt: SECRET_PROMPT },
      {
        get(target, key, receiver) {
          read.push(String(key));
          return Reflect.get(target, key, receiver);
        },
      },
    );
    const ids = { tool: "task", sessionID: "ses_1", callID: "call_p" };
    await hooks["tool.execute.before"](...v1BeforeArgs(args, ids));
    await hooks["tool.execute.after"](...v1AfterArgs(args, SECRET_PROMPT, ids));
    await settle();
    expect(read.includes("prompt")).toBe(false);
    expect(read.includes("description")).toBe(false);
    expect(steps().length).toBe(2);
    for (const p of posts) {
      expect(p.body.includes("leaked_secret_in_prompt")).toBe(false);
      expect(p.body.includes("call_p")).toBe(false);
    }
    for (const f of strideFiles()) {
      const path = join(dir, ".stride", f);
      try {
        expect(readFileSync(path, "utf8").includes("leaked_secret_in_prompt")).toBe(false);
      } catch {
        // a directory
      }
    }
  });

  it("stride-opencode: parallel dispatches and a second review round each report once", async () => {
    const hooks = await instantiate();
    await claim(hooks);
    posts = [];
    const a = { tool: "task", callID: "call_a" };
    const b = { tool: "task", callID: "call_b" };
    const args = { subagent_type: "task-explorer", prompt: "p" };
    await Promise.all([a, b].map((ids) => hooks["tool.execute.before"](...v1BeforeArgs(args, ids))));
    clock += 100;
    await hooks["tool.execute.after"](...v1AfterArgs(args, "", b));
    clock += 100;
    await hooks["tool.execute.after"](...v1AfterArgs(args, "", a));
    // A repeated after event for the same call sends nothing more, even though
    // it carries the type (its stamp is gone, so only the sent marker stops it).
    await hooks["tool.execute.after"](...v1AfterArgs(args, "", a));
    await settle();
    const bodies = steps().map((p) => p.body);
    expect(bodies.filter((x) => x.includes('"started"')).length).toBe(2);
    expect(bodies.filter((x) => x.includes('"finished"')).length).toBe(2);
    expect(bodies).toContain(
      `{"claim_id":777,"events":[{"step":"explorer","state":"finished","duration_ms":100}],${CLIENT}}`,
    );
    expect(bodies).toContain(
      `{"claim_id":777,"events":[{"step":"explorer","state":"finished","duration_ms":200}],${CLIENT}}`,
    );
    // A second review round (a new call id) reports again.
    posts = [];
    await dispatch(hooks, "task-reviewer", "round_1");
    await dispatch(hooks, "task-reviewer", "round_2");
    expect(steps().length).toBe(4);
  });

  it("stride-opencode: each opt-out sends no step event, and a hanging or 409 server never slows or fails a tool call", async () => {
    for (const v of ["0", "false", "off", "no", "OFF"]) {
      posts = [];
      reset();
      const hooks = await instantiate({ STRIDE_LIVE_REPORTING: v });
      await claim(hooks);
      await dispatch(hooks, "task-explorer");
      await complete(hooks);
      expect(posts.length).toBe(0);
    }
    posts = [];
    reset();
    writeStrideMd("live_reporting: off\n\n");
    let hooks = await instantiate();
    await claim(hooks);
    await dispatch(hooks, "task-explorer");
    await complete(hooks);
    expect(posts.length).toBe(0);

    // A server that never answers: the claim, the dispatch and the completion
    // return at once or within the bounded limit.
    writeStrideMd();
    reset();
    hold = new Promise<void>(() => {});
    hooks = await instantiate({}, 50);
    const t0 = Date.now();
    await claim(hooks);
    await dispatch(hooks, "task-explorer", "call_h");
    await complete(hooks);
    expect(Date.now() - t0).toBeLessThan(1_000);
    await settle();
    expect(readFileSync(join(dir, ".stride", "heartbeat.log"), "utf8")).toContain("step=complete http=000 curl_exit=28");
    hold = null;

    // A 409 stops the pair: nothing more goes out for it.
    reset();
    status = 409;
    errorCode = "claim_released";
    hooks = await instantiate();
    await claim(hooks);
    expect(steps().length).toBeGreaterThan(0);
    posts = [];
    await dispatch(hooks, "task-explorer", "call_s");
    await complete(hooks);
    expect(steps().length).toBe(0);
    expect(readFileSync(join(dir, ".stride", "heartbeat.log"), "utf8")).toContain(
      "task=42 step=claim http=409 error=claim_released stopped",
    );

    // An older server (404) is logged once; an accepted step post refreshes the heartbeat stamp.
    reset();
    status = 404;
    errorCode = "";
    hooks = await instantiate();
    await claim(hooks);
    await dispatch(hooks, "task-explorer", "call_o");
    const log = readFileSync(join(dir, ".stride", "heartbeat.log"), "utf8");
    // The claim call's session signal logs its own 404 on its own line.
    expect(log.split("\n").filter((l) => l.includes("(logged once)") && l.includes("task=42 ")).length).toBe(1);
    reset();
    status = 200;
    hooks = await instantiate();
    await claim(hooks);
    expect(readFileSync(join(dir, ".stride", ".heartbeat-last"), "utf8")).toBe(`${Math.floor(clock / 1000)}\n`);
  });

  it("stride-opencode: the request bytes match the stride 1.97.0 reference", async () => {
    const canon = {
      workflow_steps: [
        { name: "planner", dispatched: false, reason: 'q"b\\n\nt\tc\u0001d\u007f/\u2028\u00e9' },
        { name: "explorer", dispatched: false, reason: "2026-12-17T10:00:00Z" },
      ],
    };
    const expected =
      '{"step":"planner","state":"skipped","reason":"q\\"b\\\\n\\nt\\tc\\u0001d\\u007f/\u2028\u00e9"},' +
      '{"step":"explorer","state":"skipped","reason":"2026-12-17T10:00:00Z"}';
    expect(skippedEvents(canon)).toBe(expected);
    const long = {
      workflow_steps: [
        { name: "planner", dispatched: false, reason: "\u00e9\u{1F600}".repeat(125) },
        { name: "explorer", dispatched: false, reason: "a".repeat(200) },
        { name: "reviewer", dispatched: false, reason: "b".repeat(201) },
      ],
    };
    // When stride's own hook and jq are present, its functions are the oracle.
    const jq = spawnSync("jq", ["--version"]);
    if (existsSync(STRIDE_HOOK) && jq.status === 0) {
      const oracle = (fn: string, ...args: string[]): string =>
        spawnSync("bash", ["-c", `. "$0" </dev/null 2>/dev/null; "$@"`, STRIDE_HOOK, fn, ...args], {
          encoding: "utf8",
        }).stdout;
      for (const fixture of [canon, long]) {
        const f = join(dir, "fixture.json");
        writeFileSync(f, JSON.stringify(fixture));
        expect(skippedEvents(fixture)).toBe(oracle("stride_step_skipped_events", f).replace(/\n$/, ""));
      }
      const swap = (s: string) => s.replace('"plugin":"stride"', '"plugin":"stride-opencode"');
      expect(swap(oracle("stride_heartbeat_body", "777", "", "1.49.0", '{"step":"claim","state":"finished"}'))).toBe(
        `{"claim_id":777,"events":[{"step":"claim","state":"finished"}],${CLIENT}}`,
      );
      expect(swap(oracle("stride_agent_step_events", "reviewer", "finished", "9"))).toBe(
        agentStepEvent("reviewer", "finished", 9),
      );
    }
    // Through the plugin, the canon fixture's bytes reach the request unchanged.
    const hooks = await instantiate();
    await claim(hooks);
    posts = [];
    writeOutcomes("W42", canon.workflow_steps);
    await complete(hooks);
    expect(steps()[0].body).toBe(
      `{"claim_id":777,"events":[{"step":"complete","state":"started"},${expected}],${CLIENT}}`,
    );
    expect(steps()[0].body.includes("agent_name")).toBe(false);
  });
});

// --- (W3285) Hook outcomes, section 24 of the contract -----------------------

/** A .stride.md with these after_doing and before_review bodies. */
function writeSections(afterDoing: string, beforeReview = ""): void {
  const fence = (body: string) => (body ? `\n\`\`\`bash\n${body}\n\`\`\`\n` : "\n");
  writeFileSync(
    join(dir, ".stride.md"),
    `## before_doing\n\n## after_doing\n${fence(afterDoing)}\n## before_review\n${fence(beforeReview)}`,
  );
}

/** The single event of each outcome post for `hook`, durations zeroed. */
function outcomes(hook = "after_doing"): string[] {
  return steps()
    .map((p) => p.body.match(/"events":\[(.*)\],"client"/)?.[1] ?? "")
    .filter((ev) => ev.startsWith(`{"step":"${hook}"`))
    .map((ev) => ev.replace(/"duration_ms":\d+/, '"duration_ms":0'));
}

async function failingComplete(hooks: Hooks): Promise<Record<string, unknown>> {
  try {
    await complete(hooks);
  } catch (err) {
    return JSON.parse((err as Error).message) as Record<string, unknown>;
  }
  throw new Error("after_doing did not fail");
}

function completionBody(needsReview: boolean): string {
  return JSON.stringify({
    data: { id: 42, identifier: "W42", status: "in_progress", needs_review: needsReview },
    hooks: [],
  });
}

async function afterComplete(hooks: Hooks, body: string): Promise<void> {
  await hooks["tool.execute.after"](...v1After(COMPLETE_CMD, body));
  await settle();
}

async function claimed(env: Record<string, string> = {}, timeoutMs?: number, extra = {}): Promise<Hooks> {
  const hooks = await instantiate(env, timeoutMs, extra);
  await claim(hooks);
  posts = [];
  return hooks;
}

const started = (hook: string, attempt = 1) => `{"step":"${hook}","state":"started","attempt":${attempt}}`;
const finished = (hook: string, attempt = 1) =>
  `{"step":"${hook}","state":"finished","attempt":${attempt},"duration_ms":0}`;

describe("hook outcome units", () => {
  it("builds events in the fixed key order", () => {
    expect(hookOutcomeEvent("after_doing", "started", 1)).toBe(started("after_doing"));
    expect(hookOutcomeEvent("before_review", "finished", 2, 1234)).toBe(
      '{"step":"before_review","state":"finished","attempt":2,"duration_ms":1234}',
    );
    expect(hookOutcomeEvent("after_doing", "failed", 1, 1234, { timedOut: true, command: "mix test" })).toBe(
      '{"step":"after_doing","state":"failed","attempt":1,"duration_ms":1234,"reason_code":"timed_out","failed_command":"mix test"}',
    );
  });

  it("cuts a command at a word boundary within 200 code points", () => {
    const a = (n: number) => "a".repeat(n);
    expect(cutCommand(a(200))).toBe(a(200));
    expect(cutCommand(a(201))).toBe("");
    expect(cutCommand(`${a(200)} tail`)).toBe(a(200));
    expect(cutCommand(`${a(190)} ${"s".repeat(40)}`)).toBe(a(190));
    expect(cutCommand("\u{1F600}".repeat(200))).toBe("\u{1F600}".repeat(200));
    expect(Array.from(cutCommand(`${"\u{1F600} ".repeat(150)}`)).length).toBeLessThan(201);
    expect(hookOutcomeEvent("after_doing", "failed", 1, 0, { timedOut: false, command: a(201) })).toBe(
      '{"step":"after_doing","state":"failed","attempt":1,"duration_ms":0}',
    );
  });

  it("numbers attempts by exclusive create, skipping any existing name", () => {
    expect(nextHookAttempt(dir, "42", "777", "after_doing")).toBe(1);
    symlinkSync(join(dir, "nowhere"), join(dir, ".stride", ".hook-attempt.42.777.after_doing.2"));
    expect(nextHookAttempt(dir, "42", "777", "after_doing")).toBe(3);
    expect(nextHookAttempt(dir, "42", "777", "before_review")).toBe(1);
    expect(existsSync(join(dir, "nowhere"))).toBe(false);
  });
});

describe("hook outcomes through the plugin", () => {
  it("OpenCode: after_doing posts started, then finished or failed with failed_command and no output", async () => {
    writeSections("echo SECRET_$((40+2))");
    const hooks = await claimed();
    await complete(hooks);
    expect(outcomes()).toEqual([started("after_doing"), finished("after_doing")]);
    // Both go out before complete started.
    expect(steps().length).toBe(3);
    expect(steps()[2].body).toContain('{"step":"complete","state":"started"}');

    posts = [];
    writeSections("echo SECRET_$((40+2)); exit 3");
    const failure = await failingComplete(hooks);
    expect(failure.exit_code).toBe(3);
    expect(String(failure.stdout)).toContain("SECRET_42");
    expect(outcomes()).toEqual([
      started("after_doing", 2),
      '{"step":"after_doing","state":"failed","attempt":2,"duration_ms":0,"failed_command":"echo SECRET_$((40+2)); exit 3"}',
    ]);
    for (const p of steps()) expect(p.body.includes("SECRET_42")).toBe(false);
  });

  it("OpenCode: before_review reports only for a task held for review, and a new claim counts from 1", async () => {
    writeSections("true", "true");
    const hooks = await claimed();
    await afterComplete(hooks, completionBody(false));
    expect(outcomes("before_review")).toEqual([]);
    reset();
    await claim(hooks);
    posts = [];
    await afterComplete(hooks, '{"errors":{"base":["no"]}}');
    expect(outcomes("before_review")).toEqual([]);
    await afterComplete(hooks, completionBody(true));
    expect(outcomes("before_review")).toEqual([started("before_review"), finished("before_review")]);

    // A newer claim removes the older pair's attempt files.
    await claim(hooks, 778);
    expect(strideFiles().filter((n) => n.startsWith(".hook-attempt."))).toEqual([]);
  });

  it("OpenCode: an empty section, or no claim id, reports nothing", async () => {
    const hooks = await claimed();
    await complete(hooks);
    await afterComplete(hooks, completionBody(true));
    expect(outcomes()).toEqual([]);
    expect(outcomes("before_review")).toEqual([]);
    reset();
    writeSections("true");
    const old = await instantiate();
    await claim(old, null);
    posts = [];
    await complete(old);
    expect(steps().length).toBe(0);
  });

  it("OpenCode: a timed-out command posts failed with reason_code timed_out", async () => {
    writeSections("sleep 5");
    const hooks = await claimed({}, undefined, { hookTimeoutsMs: { after_doing: 200 }, killGraceMs: 100 });
    const failure = await failingComplete(hooks);
    expect(failure.timed_out).toBe(true);
    expect(outcomes()[1]).toBe(
      '{"step":"after_doing","state":"failed","attempt":1,"duration_ms":0,"reason_code":"timed_out","failed_command":"sleep 5"}',
    );
  });

  it("OpenCode: a hanging server never slows a hook beyond 2 seconds", async () => {
    writeSections("true", "true");
    const hooks = await claimed();
    hold = new Promise<void>(() => {});
    const before = Date.now();
    await complete(hooks);
    expect(Date.now() - before).toBeLessThan(2_900);
    // One post: no finished and no complete started after no answer.
    expect(steps().length).toBe(1);
    expect(strideFiles()).not.toContain(".step-sent.42.777.complete");
  });

  it("OpenCode: a slow or 404 server shares one budget and never fails a hook", async () => {
    writeSections("true");
    const hooks = await claimed();
    let release: () => void = () => {};
    hold = new Promise<void>((r) => (release = r));
    setTimeout(release, 1_100);
    await complete(hooks);
    expect(steps().length).toBe(1);
    hold = null;
    posts = [];
    status = 404;
    await complete(hooks);
    expect(steps().length).toBe(3);
  });

  it("OpenCode: STRIDE_LIVE_REPORTING=0 sends nothing", async () => {
    writeSections("true", "true");
    const hooks = await claimed({ STRIDE_LIVE_REPORTING: "0" });
    await complete(hooks);
    await afterComplete(hooks, completionBody(true));
    expect(steps().length).toBe(0);
    expect(strideFiles().filter((n) => n.startsWith(".hook-attempt."))).toEqual([]);
  });

  it("OpenCode: two outcome posts at once keep their attempts apart", async () => {
    writeSections("sleep 0.2");
    const hooks = await claimed();
    await Promise.all([complete(hooks), complete(hooks)]);
    const sent = outcomes().sort();
    expect(sent).toEqual(
      [started("after_doing"), finished("after_doing"), started("after_doing", 2), finished("after_doing", 2)].sort(),
    );
  });

  it("OpenCode: a 409 on any post gives the stop message once", async () => {
    writeSections("true");
    const hooks = await claimed();
    status = 409;
    errorCode = "claim_released";
    await complete(hooks);
    expect(steps().length).toBe(1);
    const results: { output: string }[] = [];
    for (let i = 0; i < 2; i++) {
      const [input, out] = v1AfterArgs({ filePath: "a.txt" }, "ok", { tool: "read" });
      await hooks["tool.execute.after"](input, out);
      results.push(out);
    }
    expect(results[0].output === "ok").toBe(false);
    expect(results[1].output).toBe("ok");
  });

  it("a 409 on a before_review outcome stops the pair with no stop message", async () => {
    writeSections("", "true");
    const hooks = await claimed();
    status = 409;
    errorCode = "claim_released";
    await afterComplete(hooks, completionBody(true));
    expect(steps().length).toBe(1);
    expect(strideFiles()).toContain(".heartbeat-stopped");
    expect(strideFiles()).not.toContain(".heartbeat-notice");
  });

  it("OpenCode: requests match the stride reference bytes", async () => {
    const cases: [string, number, number, boolean, string][] = [
      ["started", 1, 0, false, ""],
      ["finished", 2, 1234, false, ""],
      ["failed", 3, 9, true, "mix test"],
      ["failed", 1, 9, false, `${"a".repeat(190)} ${"s".repeat(40)}`],
      ["failed", 1, 9, false, 'echo "q\\n"\t\u00e9\u007f'],
      ["failed", 1, 9, false, "x".repeat(201)],
    ];
    const jq = spawnSync("jq", ["--version"]);
    if (existsSync(STRIDE_HOOK) && jq.status === 0) {
      for (const [state, attempt, ms, timedOut, command] of cases) {
        const theirs = spawnSync(
          "bash",
          [
            "-c",
            `. "$0" </dev/null 2>/dev/null; "$@"`,
            STRIDE_HOOK,
            "stride_hook_outcome_event",
            "after_doing",
            state,
            String(attempt),
            String(ms),
            String(timedOut),
            command,
          ],
          { encoding: "utf8" },
        ).stdout;
        expect(
          hookOutcomeEvent("after_doing", state as "failed", attempt, ms, { timedOut, command }),
        ).toBe(theirs);
      }
    }
    writeSections("true");
    const hooks = await claimed();
    await complete(hooks);
    expect(steps()[0].url).toBe(ACTIVITY_URL);
    expect(steps()[0].body).toBe(`{"claim_id":777,"events":[${started("after_doing")}],${CLIENT}}`);
    expect(steps()[0].auth).toBe(`Bearer ${TOKEN}`);
  });
});
