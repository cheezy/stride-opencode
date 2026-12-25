// (W3265) The session signal between tasks wired through the plugin's tool
// events, its event hook and its hook-section runner — the port of stride
// W3261. The fetch, clock and environment are injected; nothing here reaches a
// network. src/session-signal.test.ts covers the module's rules in detail.
// The it() titles of the seven integration tests are the task's
// behaviour_test_matrix test names, verbatim.

import { describe, expect, it, beforeEach, afterEach } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { $ } from "bun";
import { v1After, v1AfterArgs, v1BeforeArgs, type V1Ids } from "./fixtures/v1-payloads";
import { StridePlugin } from "./index";
import { HEARTBEAT_UA, STOP_NOTICE } from "./heartbeat";

// No stale-install lookup from these instances (see index.test.ts).
process.env.STRIDE_OPENCODE_VERSION_CHECK = "0";

const TOKEN = "stride_test_tok";
const NOW_MS = 1_800_000_000_000;
const SID = "ses_parent01";
const KEY = createHash("sha256").update(SID).digest("hex");
const API = "http://localhost/api/tasks";
const CLAIM_CMD = `curl -X POST ${API}/claim`;
const COMPLETE_CMD = `curl -X PATCH ${API}/42/complete`;
const MARK_REVIEWED_CMD = `curl -X PATCH ${API}/42/mark_reviewed`;
const SIGNAL_URL = "https://stride.example.com/api/agent_sessions/signal";
const ACTIVITY_URL = "https://stride.example.com/api/tasks/42/activity";

type Hooks = {
  event: (e: { event: { type?: string; properties?: Record<string, unknown> } }) => Promise<void>;
  "tool.execute.before": (i: unknown, o?: unknown) => Promise<void>;
  "tool.execute.after": (i: unknown, o?: unknown) => Promise<void>;
};

interface Post {
  url: string;
  body: string;
  headers: Record<string, string>;
}

let dir = "";
let posts: Post[] = [];
let activityReply: () => Response = () => new Response('{"accepted":1,"directive":null}');
let signalReply: () => Response = () => new Response('{"directive":null}', { status: 202 });
let hold: Promise<void> | null = null;
let clock = NOW_MS;

async function fakeFetch(url: string | URL | Request, init?: RequestInit): Promise<Response> {
  posts.push({
    url: String(url),
    body: String(init?.body ?? ""),
    headers: { ...(init?.headers as Record<string, string>) },
  });
  if (hold) await hold;
  return String(url).endsWith("/api/agent_sessions/signal") ? signalReply() : activityReply();
}

async function instantiate(
  env: Record<string, string> = {},
  over: Record<string, unknown> = {},
): Promise<Hooks> {
  return (await StridePlugin({
    directory: dir,
    worktree: dir,
    $,
    heartbeat: {
      fetch: fakeFetch as typeof globalThis.fetch,
      now: () => clock,
      env,
      pluginVersion: "1.47.0",
      ...over,
    },
  } as never)) as Hooks;
}

function writeStrideMd(sections: Record<string, string[]> = {}): void {
  let text = "";
  for (const name of ["before_doing", "after_doing", "before_review", "after_review", "after_goal"]) {
    const cmds = sections[name] ?? [];
    text += `## ${name}\n\n${cmds.length ? `\`\`\`bash\n${cmds.join("\n")}\n\`\`\`\n` : ""}\n`;
  }
  writeFileSync(join(dir, ".stride.md"), text);
}

function signals(): Post[] {
  return posts.filter((p) => p.url === SIGNAL_URL);
}

function activities(): Post[] {
  return posts.filter((p) => p.url === ACTIVITY_URL);
}

/** Let fire-and-forget posts settle. */
async function settle(): Promise<void> {
  for (let i = 0; i < 5; i++) await new Promise((r) => setTimeout(r, 5));
}

/** A plain (non-Stride) tool call in this session, before and after. */
async function toolCall(
  hooks: Hooks,
  ids: V1Ids = {},
  args: unknown = { filePath: "a.txt" },
): Promise<{ output: string }> {
  const all = { tool: "read", sessionID: SID, ...ids };
  const [input, out] = v1AfterArgs(args, "file contents", all);
  await hooks["tool.execute.before"](...v1BeforeArgs(args, all));
  await hooks["tool.execute.after"](input, out);
  await settle();
  return out;
}

async function claim(hooks: Hooks): Promise<void> {
  await hooks["tool.execute.after"](...v1After(CLAIM_CMD, JSON.stringify({ data: { id: 42, identifier: "W42", title: "T", status: "in_progress" }, claim_id: 777 })));
  await settle();
}

function stateText(name: string): string {
  try {
    return readFileSync(join(dir, ".stride", name), "utf8");
  } catch {
    return "";
  }
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "stride-oc-sigplugin-"));
  writeStrideMd();
  writeFileSync(
    join(dir, ".stride_auth.md"),
    `- **API URL:** \`https://stride.example.com\`\n- **API Token:** \`${TOKEN}\`\n`,
  );
  posts = [];
  activityReply = () => new Response('{"accepted":1,"directive":null}');
  signalReply = () => new Response('{"directive":null}', { status: 202 });
  hold = null;
  clock = NOW_MS;
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe("the session signal through the plugin", () => {
  it("stride-opencode: a session signal goes out once a minute while no task is claimed, with the porting guide's body", async () => {
    const hooks = await instantiate();
    await toolCall(hooks);
    expect(posts.length).toBe(1);
    expect(posts[0].url).toBe(SIGNAL_URL);
    expect(posts[0].body).toBe(
      `{"session_key":"${KEY}","client":{"plugin":"stride-opencode","version":"1.47.0"}}`,
    );
    expect(posts[0].headers).toEqual({
      "Content-Type": "application/json",
      "User-Agent": HEARTBEAT_UA,
      Authorization: `Bearer ${TOKEN}`,
    });
    clock += 30_000;
    await toolCall(hooks);
    clock += 30_000; // exactly 60 seconds: not due
    await toolCall(hooks);
    expect(posts.length).toBe(1);
    clock += 1_000;
    await toolCall(hooks);
    expect(signals().length).toBe(2);
  });

  it("stride-opencode: no session signal while a task is claimed", async () => {
    const hooks = await instantiate();
    await claim(hooks);
    posts = [];
    // (W3334) The claim's accepted step event refreshed the heartbeat stamp;
    // start the heartbeat count from no stamp.
    rmSync(join(dir, ".stride", ".heartbeat-last"), { force: true });
    await toolCall(hooks);
    expect(activities().length).toBe(1);
    expect(signals().length).toBe(0);
    clock += 61_000;
    await toolCall(hooks);
    expect(activities().length).toBe(2);
    expect(signals().length).toBe(0);
  });

  it("stride-opencode: a hanging or 404 server never slows or fails the tool call", async () => {
    let release: () => void = () => {};
    hold = new Promise((r) => {
      release = r;
    });
    const hooks = await instantiate();
    const started = Date.now();
    await toolCall(hooks);
    expect(Date.now() - started).toBeLessThan(1000);
    expect(signals().length).toBe(1);
    release();
    hold = null;

    const timed = await instantiate(
      {},
      {
        fetch: ((_u: unknown, init?: RequestInit) =>
          new Promise((_r, reject) => {
            init?.signal?.addEventListener("abort", () => reject(new Error("aborted")));
          })) as typeof globalThis.fetch,
        timeoutMs: 50,
      },
    );
    clock += 61_000;
    await toolCall(timed);
    await new Promise((r) => setTimeout(r, 120));
    expect(stateText("heartbeat.log")).toContain("signal http=000 curl_exit=28");

    signalReply = () => new Response('{"error":"not_found"}', { status: 404 });
    for (let i = 0; i < 2; i++) {
      clock += 61_000;
      const out = await toolCall(hooks);
      expect(out.output).toBe("file contents");
    }
    expect(stateText("heartbeat.log").match(/signal http=404 .*\(logged once\)/g)?.length).toBe(1);
  });

  it("stride-opencode: each opt-out sends no session signal", async () => {
    for (const v of ["0", "false", "off", "no"]) {
      await toolCall(await instantiate({ STRIDE_LIVE_REPORTING: v }));
    }
    writeFileSync(join(dir, ".stride.md"), "live_reporting: off\n\n## before_doing\n");
    await toolCall(await instantiate());
    writeStrideMd();
    rmSync(join(dir, ".stride_auth.md"));
    await toolCall(await instantiate());
    writeFileSync(
      join(dir, ".stride_auth.md"),
      `- **API URL:** \`http://example.com\`\n- **API Token:** \`${TOKEN}\`\n`,
    );
    await toolCall(await instantiate());
    expect(posts.length).toBe(0);
    expect(existsSync(join(dir, ".stride", ".session-signal-last"))).toBe(false);
  });

  it("stride-opencode: a completed task kept for after_goal sends a session signal and no stop message", async () => {
    writeStrideMd({ after_goal: ["true", "true"] });
    const hooks = await instantiate({}, {});
    await claim(hooks);
    // The claim call sent a signal, before there was a claim to heartbeat for.
    clock += 61_000;
    posts = [];
    await toolCall(hooks); // the claimed task's heartbeat
    expect(activities().length).toBe(1);
    // From here the server has released the claim: any heartbeat would get a
    // 409 claim_released and hand the agent the stop message.
    activityReply = () => new Response('{"error":"claim_released"}', { status: 409 });
    posts = [];
    clock += 30_000;
    await hooks["tool.execute.after"](...v1After(COMPLETE_CMD, JSON.stringify({
      data: { id: 42, identifier: "W42", needs_review: false },
      hooks: [{ name: "after_goal" }],
    }), { sessionID: SID }));
    await settle();
    expect(stateText(".heartbeat-completed")).toBe("42:777\n");
    // The after_goal section ran with the cache kept: a signal naming the
    // activity went out between its commands, and no heartbeat.
    expect(activities().length).toBe(0);
    expect(signals().map((p) => p.body)).toEqual([
      `{"session_key":"${KEY}","activity":"after_goal","client":{"plugin":"stride-opencode","version":"1.47.0"}}`,
    ]);
    clock += 61_000;
    const out = await toolCall(hooks);
    expect(out.output).toBe("file contents");
    expect(activities().length).toBe(0);
    expect(signals().length).toBe(2);
    expect(existsSync(join(dir, ".stride", ".heartbeat-notice"))).toBe(false);
  });

  it("stride-opencode: the session key is the SHA-256 of the session id and the raw id is never sent", async () => {
    const hooks = await instantiate();
    await toolCall(hooks);
    expect(stateText(".session-key")).toBe(`${KEY}\n`);
    expect(posts[0].body).toContain(`"session_key":"${KEY}"`);
    for (const p of posts) expect(JSON.stringify(p).includes(SID)).toBe(false);
    for (const name of readdirSync(join(dir, ".stride"))) {
      expect(stateText(name).includes(SID)).toBe(false);
    }
  });

  it("stride-opencode: the request bytes match the stride reference", async () => {
    // stride_session_signal_body's bytes with only the plugin and version
    // swapped: session_key, agent_name, activity, client, in that order.
    writeStrideMd({ after_review: ["true", "true"] });
    writeFileSync(
      join(dir, ".stride-env-cache"),
      JSON.stringify({ AGENT_NAME: "Claude Opus 5.5" }),
    );
    const hooks = await instantiate();
    await toolCall(hooks);
    expect(posts[0].body).toBe(
      `{"session_key":"${KEY}","agent_name":"Claude Opus 5.5",` +
        `"client":{"plugin":"stride-opencode","version":"1.47.0"}}`,
    );
    const ref = fileURLToPath(new URL("../../stride/hooks/stride-hook.sh", import.meta.url));
    if (!existsSync(ref)) return; // the reference checkout is optional
    const sh = readFileSync(ref, "utf8");
    expect(sh.includes('"$_url/api/agent_sessions/signal"')).toBe(true);
    expect(sh.includes(`STRIDE_HEARTBEAT_UA='${HEARTBEAT_UA}'`)).toBe(true);
    expect(sh.includes('_body="{\\"session_key\\":\\"$_key\\""')).toBe(true);
  });
});

describe("the session signal: the guide's other cases", () => {
  it("an after_review section names after_review; a tool call never names an activity", async () => {
    // The clock runs at 1000x real time, so the section's first command (a
    // 0.2 s sleep) makes the signal due again only once the section is running:
    // the mark_reviewed call's own tool-event signal is then not due.
    writeStrideMd({ after_review: ["sleep 0.2", "true"] });
    const base = Date.now();
    const hooks = await instantiate(
      { HOOK_NAME: "after_goal" },
      { now: () => NOW_MS + (Date.now() - base) * 1000 },
    );
    await toolCall(hooks);
    expect(posts[0].body.includes("activity")).toBe(false);
    await hooks["tool.execute.after"](...v1After(MARK_REVIEWED_CMD, JSON.stringify({ data: { id: 42, identifier: "W42" }, hooks: [] }), { sessionID: SID }));
    await settle();
    expect(signals().map((p) => p.body)).toContain(
      `{"session_key":"${KEY}","activity":"after_review","client":{"plugin":"stride-opencode","version":"1.47.0"}}`,
    );
  });

  it("a session id offered only in the tool arguments is never read", async () => {
    const hooks = await instantiate();
    await toolCall(hooks, { tool: "bash", sessionID: undefined, input: { sessionID: SID } }, { sessionID: SID });
    expect(existsSync(join(dir, ".stride", ".session-key"))).toBe(false);
    expect(posts.length).toBe(0);
  });

  it("a subagent's child session keeps its parent's key", async () => {
    const hooks = await instantiate();
    await toolCall(hooks);
    await hooks.event({
      event: { type: "session.created", properties: { info: { id: "ses_child01", parentID: SID } } },
    });
    await toolCall(hooks, { sessionID: "ses_child01" });
    expect(stateText(".session-key")).toBe(`${KEY}\n`);
    await toolCall(hooks, { sessionID: "ses_other02" });
    expect(stateText(".session-key")).not.toBe(`${KEY}\n`);
  });

  it("a new claim after a completion heartbeats its own task again", async () => {
    const hooks = await instantiate();
    await claim(hooks);
    await hooks["tool.execute.after"](...v1After(COMPLETE_CMD, JSON.stringify({ data: { id: 42, identifier: "W42", needs_review: false }, hooks: [] }), { sessionID: SID }));
    expect(stateText(".heartbeat-completed")).toBe("42:777\n");
    await hooks["tool.execute.after"](...v1After(CLAIM_CMD, JSON.stringify({ data: { id: 42, identifier: "W42" }, claim_id: 778 })));
    posts = [];
    clock += 61_000;
    await toolCall(hooks);
    expect(activities().length).toBe(1);
    expect(signals().length).toBe(0);
  });

  it("a completion that did not succeed records nothing", async () => {
    const hooks = await instantiate();
    await claim(hooks);
    for (const body of [
      JSON.stringify({ error: "invalid", errors: { x: ["y"] } }),
      JSON.stringify({ data: { id: 41, identifier: "W41", needs_review: false }, hooks: [] }),
      "{not json",
    ]) {
      await hooks["tool.execute.after"](...v1After(COMPLETE_CMD, body, { sessionID: SID }));
    }
    expect(existsSync(join(dir, ".stride", ".heartbeat-completed"))).toBe(false);
  });
});
