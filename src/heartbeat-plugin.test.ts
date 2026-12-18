// (W3253) The claim heartbeat and the 409 stop message wired through the
// plugin's tool.execute.before/after events and its hook-section runner. The
// heartbeat's fetch, clock and environment are injected; nothing here reaches
// a network. src/heartbeat.test.ts covers the module's rules in detail.

import { describe, expect, it, beforeEach, afterEach } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { $ } from "bun";
import { StridePlugin } from "./index";
import { STOP_NOTICE } from "./heartbeat";

// No stale-install lookup from these instances (see index.test.ts).
process.env.STRIDE_OPENCODE_VERSION_CHECK = "0";

const TOKEN = "stride_test_tok";
const NOW_MS = 1_800_000_000_000;
const CLAIM_CMD = "curl -X POST http://localhost/api/tasks/claim";

type Hooks = {
  "tool.execute.before": (i: unknown, o?: unknown) => Promise<void>;
  "tool.execute.after": (i: unknown, o?: unknown) => Promise<void>;
};

let dir = "";
let posts: { url: string; body: string }[] = [];
let status = 200;
let errorCode = "";
let hold: Promise<void> | null = null;
let clock = NOW_MS;

async function fakeFetch(url: string | URL | Request, init?: RequestInit): Promise<Response> {
  posts.push({ url: String(url), body: String(init?.body ?? "") });
  if (hold) await hold;
  const body = errorCode ? `{"error":"${errorCode}"}` : '{"accepted":1,"directive":null}';
  return new Response(body, { status });
}

async function instantiate(env: Record<string, string> = {}): Promise<Hooks> {
  return (await StridePlugin({
    directory: dir,
    worktree: dir,
    $,
    heartbeat: {
      fetch: fakeFetch as typeof globalThis.fetch,
      now: () => clock,
      env,
      pluginVersion: "1.46.0",
    },
  } as never)) as Hooks;
}

function claimResponse(fields: Record<string, unknown>): string {
  return JSON.stringify({ data: { id: 42, identifier: "W42", title: "T", status: "in_progress" }, ...fields });
}

function cache(): Record<string, string> {
  return JSON.parse(readFileSync(join(dir, ".stride-env-cache"), "utf8")) as Record<string, string>;
}

function writeStrideMd(beforeDoing: string[] = []): void {
  const body = beforeDoing.length ? `\`\`\`bash\n${beforeDoing.join("\n")}\n\`\`\`\n` : "";
  writeFileSync(join(dir, ".stride.md"), `## before_doing\n\n${body}\n## after_doing\n\n## before_review\n`);
}

/** Let fire-and-forget posts settle. */
async function settle(): Promise<void> {
  for (let i = 0; i < 5; i++) await new Promise((r) => setTimeout(r, 5));
}

/** The heartbeat posts only, without the step events (W3334). */
function heartbeats(): { url: string; body: string }[] {
  return posts.filter((p) => p.body.includes('"step":"heartbeat"'));
}

/**
 * (W3334) Claims, then lets the claim's own step event settle and clears it:
 * an accepted step post refreshes the heartbeat stamp, so the stamp is removed
 * to start each heartbeat case from no stamp, as before the step events.
 */
async function claimed(hooks: Hooks, fields: Record<string, unknown> = { claim_id: 777 }): Promise<void> {
  await hooks["tool.execute.after"]({ input: { command: CLAIM_CMD } }, claimResponse(fields));
  await settle();
  posts = [];
  rmSync(join(dir, ".stride", ".heartbeat-last"), { force: true });
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "stride-oc-hbplugin-"));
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

describe("TASK_CLAIM_ID from the claim response", () => {
  it("is written from the root claim_id when data.id is the claimed task", async () => {
    const hooks = await instantiate();
    await hooks["tool.execute.after"]({ input: { command: CLAIM_CMD } }, claimResponse({ claim_id: 777 }));
    expect(cache().TASK_ID).toBe("42");
    expect(cache().TASK_CLAIM_ID).toBe("777");
  });

  it("is not written for an older server, a bad value or a mismatched data.id", async () => {
    for (const fields of [
      {},
      { claim_id: 0 },
      { claim_id: -1 },
      { claim_id: 1.5 },
      { claim_id: "7" },
      { claim_id: null },
    ]) {
      const hooks = await instantiate();
      await hooks["tool.execute.after"]({ input: { command: CLAIM_CMD } }, claimResponse(fields));
      expect("TASK_CLAIM_ID" in cache()).toBe(false);
    }
    const hooks = await instantiate();
    await hooks["tool.execute.after"](
      { input: { command: CLAIM_CMD } },
      JSON.stringify({ data: { id: 43, identifier: "W43" }, claim_id: 9, hook: { name: "before_doing", env: { TASK_ID: "42" } } }),
    );
    expect(cache().TASK_CLAIM_ID).toBeUndefined();
  });

  it("is never taken from the server hook env", async () => {
    const hooks = await instantiate();
    await hooks["tool.execute.after"](
      { input: { command: CLAIM_CMD } },
      claimResponse({ hook: { name: "before_doing", env: { TASK_CLAIM_ID: "999" } } }),
    );
    expect(cache().TASK_CLAIM_ID).toBeUndefined();
  });

  it("a reclaim without claim_id drops the earlier claim's id", async () => {
    const hooks = await instantiate();
    await hooks["tool.execute.after"]({ input: { command: CLAIM_CMD } }, claimResponse({ claim_id: 777 }));
    await hooks["tool.execute.after"]({ input: { command: CLAIM_CMD } }, claimResponse({}));
    expect(cache().TASK_CLAIM_ID).toBeUndefined();
  });
});

describe("heartbeat on tool calls", () => {
  it("a tool call while a task is claimed posts one heartbeat, without waiting for it", async () => {
    const hooks = await instantiate();
    await claimed(hooks);
    let release: () => void = () => {};
    hold = new Promise<void>((r) => (release = r));
    const toolInput = { tool: "bash", input: { command: `echo "Authorization: Bearer leaked_secret"` } };
    await hooks["tool.execute.before"](toolInput, { args: { command: "echo" } });
    expect(posts.length).toBe(1);
    expect(posts[0].url).toBe("https://stride.example.com/api/tasks/42/activity");
    expect(posts[0].body).toBe(
      '{"claim_id":777,"events":[{"step":"heartbeat"}],"client":{"plugin":"stride-opencode","version":"1.46.0"}}',
    );
    expect(posts[0].body.includes("leaked_secret")).toBe(false);
    await hooks["tool.execute.after"](toolInput, { output: "ok" });
    expect(posts.length).toBe(1); // within 60 seconds of the first
    release();
    await settle();
  });

  it("posts again once 60 seconds have passed", async () => {
    const hooks = await instantiate();
    await claimed(hooks);
    await hooks["tool.execute.before"]({ tool: "read" }, {});
    clock += 60_000;
    await hooks["tool.execute.before"]({ tool: "read" }, {});
    clock += 1_000;
    await hooks["tool.execute.before"]({ tool: "read" }, {});
    await settle();
    expect(posts.filter((p) => p.url.endsWith("/activity")).length).toBe(2);
  });

  it("the opt-out sends nothing", async () => {
    const hooks = await instantiate({ STRIDE_LIVE_REPORTING: "off" });
    await hooks["tool.execute.after"]({ input: { command: CLAIM_CMD } }, claimResponse({ claim_id: 777 }));
    await hooks["tool.execute.before"]({ tool: "read" }, {});
    await settle();
    expect(posts.length).toBe(0);
  });

  it("an older server (no claim_id) gets no heartbeat", async () => {
    const hooks = await instantiate();
    await hooks["tool.execute.after"]({ input: { command: CLAIM_CMD } }, claimResponse({}));
    await hooks["tool.execute.before"]({ tool: "read" }, {});
    await settle();
    expect(posts.length).toBe(0);
  });
});

describe("the stop message", () => {
  for (const code of ["claim_released", "claim_expired", "not_claim_holder"]) {
    it(`a 409 ${code} appends the fixed text to the next tool result, once`, async () => {
      const hooks = await instantiate();
      await claimed(hooks);
      status = 409;
      errorCode = code;
      await hooks["tool.execute.before"]({ tool: "read" }, {});
      await settle();
      // The before event never delivers it.
      const before = { output: "untouched" };
      clock += 61_000;
      await hooks["tool.execute.before"]({ tool: "read" }, before);
      expect(before.output).toBe("untouched");
      // A Stride API call is not a carrier; the notice waits.
      const api = { output: '{"data":{}}' };
      await hooks["tool.execute.after"](
        { tool: "bash", args: { command: "curl https://stride.example.com/api/tasks/next" } },
        api,
      );
      expect(api.output).toBe('{"data":{}}');
      const first = { output: "file contents" };
      await hooks["tool.execute.after"]({ tool: "read" }, first);
      expect(first.output).toBe(`file contents\n\n${STOP_NOTICE}`);
      const second = { output: "more" };
      await hooks["tool.execute.after"]({ tool: "read" }, second);
      expect(second.output).toBe("more");
    });
  }

  it("another 409 code gives no message", async () => {
    const hooks = await instantiate();
    await claimed(hooks);
    status = 409;
    errorCode = "task_not_in_progress";
    await hooks["tool.execute.before"]({ tool: "read" }, {});
    await settle();
    const out = { output: "x" };
    await hooks["tool.execute.after"]({ tool: "read" }, out);
    expect(out.output).toBe("x");
  });

  it("a notice from an older claim is dropped after a reclaim", async () => {
    const hooks = await instantiate();
    await claimed(hooks);
    status = 409;
    errorCode = "claim_released";
    await hooks["tool.execute.before"]({ tool: "read" }, {});
    await settle();
    status = 200;
    errorCode = "";
    await hooks["tool.execute.after"]({ input: { command: CLAIM_CMD } }, claimResponse({ claim_id: 778 }));
    const out = { output: "x" };
    await hooks["tool.execute.after"]({ tool: "read" }, out);
    expect(out.output).toBe("x");
    expect(existsSync(join(dir, ".stride", ".heartbeat-notice"))).toBe(false);
  });
});

describe("between hook commands", () => {
  it("a section heartbeats between its commands, never before the first", async () => {
    writeStrideMd(["true", "true"]);
    const hooks = await instantiate();
    // (W3334) Hold the claim's step event, so its 2xx does not refresh the
    // heartbeat stamp before the section runs.
    let release: () => void = () => {};
    hold = new Promise<void>((r) => (release = r));
    await hooks["tool.execute.after"]({ input: { command: CLAIM_CMD } }, claimResponse({ claim_id: 777 }));
    release();
    await settle();
    // The post-tool heartbeat ran before the claim wrote the cache, so the
    // only heartbeat is the one between the section's two commands.
    expect(heartbeats().length).toBe(1);
    expect(heartbeats()[0].body).toContain('"claim_id":777');
  });

  it("a one-command section sends nothing", async () => {
    writeStrideMd(["true"]);
    const hooks = await instantiate();
    // (W3334) Hold the claim's step event, so its 2xx does not refresh the
    // heartbeat stamp: a heartbeat before the first command would then be due.
    let release: () => void = () => {};
    hold = new Promise<void>((r) => (release = r));
    await hooks["tool.execute.after"]({ input: { command: CLAIM_CMD } }, claimResponse({ claim_id: 777 }));
    release();
    await settle();
    expect(heartbeats().length).toBe(0);
  });

  it("a 409 during a section never fails it and is delivered on the next tool call", async () => {
    writeStrideMd(["true", "echo done"]);
    status = 409;
    errorCode = "claim_expired";
    const hooks = await instantiate();
    // (W3334) Hold the claim's step event so its 409 lands after the section.
    let release: () => void = () => {};
    hold = new Promise<void>((r) => (release = r));
    await hooks["tool.execute.after"]({ input: { command: CLAIM_CMD } }, claimResponse({ claim_id: 777 }));
    release();
    await settle();
    expect(heartbeats().length).toBe(1);
    const out = { output: "x" };
    await hooks["tool.execute.after"]({ tool: "read" }, out);
    expect(out.output).toBe(`x\n\n${STOP_NOTICE}`);
  });

  it("never sends before the stamp is 60 seconds old", async () => {
    writeStrideMd(["true", "true"]);
    mkdirSync(join(dir, ".stride"), { recursive: true });
    writeFileSync(join(dir, ".stride", ".heartbeat-last"), `${Math.floor(NOW_MS / 1000) - 30}\n`);
    const hooks = await instantiate();
    await hooks["tool.execute.after"]({ input: { command: CLAIM_CMD } }, claimResponse({ claim_id: 777 }));
    await settle();
    expect(heartbeats().length).toBe(0);
  });
});
