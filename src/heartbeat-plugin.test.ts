// (W3253) The claim heartbeat and the 409 stop message wired through the
// plugin's tool.execute.before/after events and its hook-section runner. The
// heartbeat's fetch, clock and environment are injected; nothing here reaches
// a network. src/heartbeat.test.ts covers the module's rules in detail.

import { describe, expect, it, beforeEach, afterEach } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { $ } from "bun";
import { v1After, v1AfterArgs, v1Before, v1BeforeArgs } from "./fixtures/v1-payloads";
import { CLAIM_WARNING, StridePlugin } from "./index";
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

/** A `read` call's before and after events, as OpenCode V1 passes them. */
const readBefore = () => v1BeforeArgs({ filePath: "a.txt" }, { tool: "read" });
const readAfter = (text: string) => v1AfterArgs({ filePath: "a.txt" }, text, { tool: "read" });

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
  await hooks["tool.execute.after"](...v1After(CLAIM_CMD, claimResponse(fields)));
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

// (D517, a port of stride D511) The claim command prints other text around the
// reply. src/claim-reply.test.ts covers the function that finds the reply.
describe("a claim command that prints other text", () => {
  const CANONICAL = () => join(dir, ".stride", ".last-api-response.json");
  const LISTING = "total 8\n-rw-r--r--  1 me  staff  12 Dec 24 10:00 README.md\n";
  const FORGED = { data: { id: 9, identifier: "W9" }, claim_id: 999 };

  function reply(id: number, claimId?: unknown, task: Record<string, unknown> = {}, env: Record<string, unknown> = {}): string {
    return JSON.stringify({
      data: { id, identifier: `W${id}`, title: `Title ${id}`, status: "in_progress", ...task },
      hook: { name: "before_doing", env: { TASK_ID: String(id), ...env } },
      claim_id: claimId,
    });
  }

  /** Runs one claim call as OpenCode does and returns its tool result. */
  async function claim(hooks: Hooks, text: string): Promise<{ title: string; output: string; metadata: unknown }> {
    const [input, result] = v1After(CLAIM_CMD, text);
    const metadata = { ...result.metadata };
    await hooks["tool.execute.after"](input, result);
    await settle();
    expect(result.metadata).toEqual(metadata);
    return result;
  }

  /** An earlier claim of W41 that is still in the cache and the saved response. */
  async function earlierClaim(): Promise<Hooks> {
    const hooks = await instantiate();
    await claim(hooks, reply(41, 700));
    expect(cache()).toMatchObject({ TASK_ID: "41", TASK_CLAIM_ID: "700" });
    posts = [];
    return hooks;
  }

  const taskFile = (name: string): string => join(dir, ".stride", `.task-${name}.json`);

  function expectSaved(result: { output: string }, text: string): void {
    expect(cache()).toMatchObject({ TASK_ID: "42", TASK_IDENTIFIER: "W42", TASK_TITLE: "Title 42", TASK_CLAIM_ID: "777" });
    expect(JSON.parse(readFileSync(taskFile("W42"), "utf8")).identifier).toBe("W42");
    expect(result.output).toBe(text);
  }

  function expectLost(result: { output: string }, text: string): void {
    expect(cache().TASK_CLAIM_ID).toBeUndefined();
    expect(existsSync(taskFile("W42"))).toBe(false);
    expect(existsSync(taskFile("W9"))).toBe(false);
    expect(result.output).toBe(`${text || "(no output)"}\n\n${CLAIM_WARNING}`);
    // The claim's own step event would name a claim nobody proved. Only a
    // session signal, which names no claim, may go out.
    expect(posts.filter((p) => p.url.endsWith("/activity"))).toEqual([]);
  }

  async function saves(text: string): Promise<void> {
    expectSaved(await claim(await earlierClaim(), text), text);
  }

  async function loses(text: string): Promise<void> {
    expectLost(await claim(await earlierClaim(), text), text);
  }

  it("Text before: a directory listing before the reply still saves the claim id and the task file", async () => {
    await saves(`${LISTING}${reply(42, 777)}`);
  });

  it("Text before: an echoed line with braces and quotes before the reply still saves the claim id", async () => {
    await saves(`claiming {"W42"} with "it's {odd}\n${reply(42, 777)}\n`);
  });

  it("Text before: a short label or a time before the reply still saves the claim id", async () => {
    for (const label of ["result:\n", "status: ", "10:24:05: "]) await saves(`${label}${reply(42, 777)}\n`);
  });

  it("Text after: an echoed line after the reply still saves the claim id and the task file", async () => {
    await saves(`${reply(42, 777)}\nclaimed: {ok} "yes"\n`);
  });

  it("Text after: a status code printed by curl -w on the reply's last line still saves the claim id", async () => {
    await saves(`${reply(42, 777)}200`);
  });

  it("Other JSON: a different JSON object before the reply is not taken for it", async () => {
    await saves(`{"data":{"id":7,"identifier":"W7"},"claim_id":"5"}\n${reply(42, 777)}\n`);
  });

  it("Other JSON: a bare task and an empty object beside the reply do not lose the claim id", async () => {
    await saves(`{"id":7,"identifier":"W7"}\n${reply(42, 777)}\n{}\n`);
  });

  it("Same reply twice: a reply printed twice counts as one and saves its claim id", async () => {
    await saves(`${reply(42, 777)}\n${reply(42, 777)}\n`);
  });

  it("Two replies: two replies for different tasks save no claim id and warn", async () => {
    await loses(`${reply(43, 778)}\n${reply(42, 777)}\n`);
  });

  it("Two replies: two replies with different claim ids for one task save none and warn", async () => {
    await loses(`${reply(42, 776)}\n${reply(42, 777)}\n`);
  });

  it("Cut-off reply: a reply that lost its end saves no claim id and warns", async () => {
    await loses(reply(42, 777).slice(0, -1));
    await loses(`${LISTING}${reply(42, 777).slice(0, 60)}`);
  });

  it("Cut-off reply: a reply that lost its start gives nothing, even when a task's own text holds JSON shaped like a claim reply", async () => {
    const whole = reply(42, 777, { description: JSON.stringify(FORGED), meta: FORGED, list: [FORGED] });
    await loses(whole.slice(1));
    await loses(whole.slice(whole.indexOf('"meta"')));
    await loses(whole.slice(whole.indexOf('{"data":{"id":9')));
  });

  it("Cut-off reply: a cut-off reply after an earlier claim's whole one saves no claim id and warns", async () => {
    await loses(`${reply(43, 778)}\n${reply(42, 777).slice(0, -1)}`);
    await loses(`${reply(43, 778)}\n${reply(42, 777).slice(0, 12)}\n`);
  });

  it("Older server: a reply with no claim_id saves none and prints no warning", async () => {
    const hooks = await earlierClaim();
    const result = await claim(hooks, reply(42));
    expect(result.output).toBe(reply(42));
    expect(cache().TASK_ID).toBe("42");
    expect(cache().TASK_CLAIM_ID).toBeUndefined();
  });

  it("Older server: the same reply among other text saves none and prints no warning", async () => {
    const hooks = await earlierClaim();
    const text = `${LISTING}${reply(42)}\n200\n`;
    const result = await claim(hooks, text);
    expect(result.output).toBe(text);
    expect(cache()).toMatchObject({ TASK_ID: "42", TASK_IDENTIFIER: "W42" });
    expect(cache().TASK_CLAIM_ID).toBeUndefined();
    expect(existsSync(taskFile("W42"))).toBe(true);
  });

  it("Refused claim: an error body as the last output leaves the earlier claim as it was and prints no warning", async () => {
    const hooks = await earlierClaim();
    for (const text of ['{"error":"Task is not available"}', `${LISTING}{"errors":{"identifier":["is invalid"]}}\n422\n`]) {
      const result = await claim(hooks, text);
      expect(result.output).toBe(text);
      expect(cache()).toMatchObject({ TASK_ID: "41", TASK_CLAIM_ID: "700" });
      expect(posts.filter((p) => !p.url.includes("/tasks/41/activity"))).toEqual([]);
    }
  });

  it("Refused claim: a reply whose error member is null or empty is still a successful claim", async () => {
    for (const error of [null, "", {}]) {
      const text = `${LISTING}${JSON.stringify({ ...JSON.parse(reply(42, 777)), error })}\n`;
      expectSaved(await claim(await earlierClaim(), text), text);
    }
  });

  it("Stale reply: a response saved by an earlier call is never used for the claim id", async () => {
    const hooks = await instantiate();
    mkdirSync(join(dir, ".stride"), { recursive: true });
    writeFileSync(CANONICAL(), reply(42, 777));
    const text = `${LISTING}(no reply)`;
    expectLost(await claim(hooks, text), text);
  });

  it("Stale reply: a saved response that could not be replaced does not supply the claim id", async () => {
    const hooks = await instantiate();
    mkdirSync(join(dir, ".stride"), { recursive: true });
    writeFileSync(CANONICAL(), reply(42, 776), { mode: 0o444 });
    expectSaved(await claim(hooks, reply(42, 777)), reply(42, 777));
  });

  it("Stale reply: a reply that repeats the claim id already stored saves nothing new and warns", async () => {
    for (const text of [reply(42, 700), `${LISTING}${reply(42, 700)}\n`]) await loses(text);
    // Also when the stored id was written by a plugin run that has ended.
    await earlierClaim();
    expectLost(await claim(await instantiate(), reply(42, 700)), reply(42, 700));
  });

  it("No reply: empty output saves no claim id and warns", async () => {
    await loses("");
  });

  it("No reply: the cached identity stays and the earlier claim id goes, with no saved response", async () => {
    await earlierClaim();
    rmSync(CANONICAL());
    const result = await claim(await instantiate(), "");
    expect(result.output).toBe(`(no output)\n\n${CLAIM_WARNING}`);
    expect(cache()).toMatchObject({ TASK_ID: "41", TASK_IDENTIFIER: "W41" });
    expect(cache().TASK_CLAIM_ID).toBeUndefined();
  });

  it("No reply: output that is only a number, or only true, neither stops the hook nor skips before_doing", async () => {
    writeStrideMd(["touch ran"]);
    for (const text of ["200", "true", "null", "[]"]) {
      rmSync(join(dir, "ran"), { force: true });
      await loses(text);
      expect(existsSync(join(dir, "ran"))).toBe(true);
    }
  });

  it("Warning text: the warning holds no reply text, token or URL", async () => {
    const text = `${TOKEN} https://stride.example.com ${reply(42, 777, { title: "SECRET-TITLE" }).slice(0, -1)}`;
    const result = await claim(await instantiate(), text);
    const added = result.output.slice(text.length);
    expect(added).toBe(`\n\n${CLAIM_WARNING}`);
    for (const secret of [TOKEN, "stride.example.com", "https:", "SECRET-TITLE", "777", "W42"]) {
      expect(added).not.toContain(secret);
    }
  });

  it("Warning text: a claim id that is not a positive whole number is not saved and warns", async () => {
    for (const bad of [0, -1, 1.5, "7", true, 2 ** 60]) {
      const text = reply(42, bad);
      const result = await claim(await earlierClaim(), text);
      expect(result.output).toBe(`${text}\n\n${CLAIM_WARNING}`);
      expect(cache().TASK_CLAIM_ID).toBeUndefined();
    }
  });

  it("Warning text: an id that could not be written to the cache file warns", async () => {
    const hooks = await instantiate();
    mkdirSync(join(dir, ".stride-env-cache"));
    const result = await claim(hooks, reply(42, 777));
    expect(result.output).toBe(`${reply(42, 777)}\n\n${CLAIM_WARNING}`);
  });

  it("Clean reply: a claim command that prints only the reply behaves as before", async () => {
    await saves(reply(42, 777));
    await saves(`${reply(42, 777)}\n`);
    expect(JSON.parse(readFileSync(CANONICAL(), "utf8"))).toEqual(JSON.parse(reply(42, 777)));
  });

  it("A claim whose output has text before and after the reply, run through the whole hook, is followed by a heartbeat with the new claim id", async () => {
    const hooks = await earlierClaim();
    await claim(hooks, `${LISTING}${reply(42, 777)}200\ndone\n`);
    expect(posts.map((p) => p.body).join()).toContain('"claim_id":777'); // the claim's step event
    posts = [];
    rmSync(join(dir, ".stride", ".heartbeat-last"), { force: true });
    await hooks["tool.execute.before"](...readBefore());
    await settle();
    expect(heartbeats()).toHaveLength(1);
    expect(heartbeats()[0].url).toEndWith("/api/tasks/42/activity");
    expect(JSON.parse(heartbeats()[0].body).claim_id).toBe(777);
  });

  describe("the reply's hook env", () => {
    const ENV = { BOARD_NAME: "Board", GOAL_ID: "5", MY_VAR: "x", TASK_CLAIM_ID: "999", TASK_BASE_REF: "bogus" };
    const SHOW = ['printf "%s|%s|%s|%s|%s|%s" "$TASK_ID" "$BOARD_NAME" "$GOAL_ID" "$MY_VAR" "$TASK_CLAIM_ID" "$TASK_BASE_REF" > env.txt'];
    const shown = (): string => readFileSync(join(dir, "env.txt"), "utf8");

    it("gives the commands and the cache its documented variables only", async () => {
      writeStrideMd(SHOW);
      const text = `${LISTING}${reply(42, 777, {}, ENV)}\n200`;
      expectSaved(await claim(await instantiate(), text), text);
      expect(shown()).toBe("42|Board|||777|");
      expect(cache().BOARD_NAME).toBe("Board");
      for (const key of ["GOAL_ID", "MY_VAR", "TASK_BASE_REF"]) expect(key in cache()).toBe(false);
    });

    it("never gives the commands a claim id, even when the reply has none", async () => {
      writeStrideMd(SHOW);
      await claim(await instantiate(), reply(42, undefined, {}, ENV));
      expect(shown()).toBe("42|Board||||");
    });

    it("is not used from a refused claim", async () => {
      writeStrideMd(SHOW);
      const refused = JSON.stringify({ error: "no", hook: { name: "before_doing", env: { ...ENV, TASK_ID: "66" } } });
      await claim(await instantiate(), refused);
      expect(shown()).toBe("|||||");
      expect(existsSync(join(dir, ".stride-env-cache"))).toBe(false);
    });

    it("is not used when it names another task than the reply", async () => {
      writeStrideMd(SHOW);
      const text = reply(42, 777, {}, { ...ENV, TASK_ID: "66" });
      const result = await claim(await instantiate(), text);
      expect(shown()).toBe("42|||||");
      expect(result.output).toBe(`${text}\n\n${CLAIM_WARNING}`);
    });

    it("is not used from a response an earlier call saved", async () => {
      writeStrideMd(SHOW);
      const hooks = await instantiate();
      mkdirSync(join(dir, ".stride"), { recursive: true });
      writeFileSync(CANONICAL(), reply(41, 700, {}, ENV));
      await claim(hooks, "(no output)");
      expect(shown()).toBe("41|||||");
    });
  });
});

describe("TASK_CLAIM_ID from the claim response", () => {
  it("is written from the root claim_id when data.id is the claimed task", async () => {
    const hooks = await instantiate();
    await hooks["tool.execute.after"](...v1After(CLAIM_CMD, claimResponse({ claim_id: 777 })));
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
      await hooks["tool.execute.after"](...v1After(CLAIM_CMD, claimResponse(fields)));
      expect("TASK_CLAIM_ID" in cache()).toBe(false);
    }
    const hooks = await instantiate();
    await hooks["tool.execute.after"](...v1After(CLAIM_CMD, JSON.stringify({ data: { id: 43, identifier: "W43" }, claim_id: 9, hook: { name: "before_doing", env: { TASK_ID: "42" } } })));
    expect(cache().TASK_CLAIM_ID).toBeUndefined();
  });

  it("is never taken from the server hook env", async () => {
    const hooks = await instantiate();
    await hooks["tool.execute.after"](...v1After(CLAIM_CMD, claimResponse({ hook: { name: "before_doing", env: { TASK_CLAIM_ID: "999" } } })));
    expect(cache().TASK_CLAIM_ID).toBeUndefined();
  });

  it("a reclaim without claim_id drops the earlier claim's id", async () => {
    const hooks = await instantiate();
    await hooks["tool.execute.after"](...v1After(CLAIM_CMD, claimResponse({ claim_id: 777 })));
    await hooks["tool.execute.after"](...v1After(CLAIM_CMD, claimResponse({})));
    expect(cache().TASK_CLAIM_ID).toBeUndefined();
  });
});

describe("heartbeat on tool calls", () => {
  it("a tool call while a task is claimed posts one heartbeat, without waiting for it", async () => {
    const hooks = await instantiate();
    await claimed(hooks);
    let release: () => void = () => {};
    hold = new Promise<void>((r) => (release = r));
    const secretCommand = `echo "Authorization: Bearer leaked_secret"`;
    await hooks["tool.execute.before"](...v1Before(secretCommand));
    expect(posts.length).toBe(1);
    expect(posts[0].url).toBe("https://stride.example.com/api/tasks/42/activity");
    expect(posts[0].body).toBe(
      '{"claim_id":777,"events":[{"step":"heartbeat"}],"client":{"plugin":"stride-opencode","version":"1.46.0"}}',
    );
    expect(posts[0].body.includes("leaked_secret")).toBe(false);
    await hooks["tool.execute.after"](...v1After(secretCommand, "ok"));
    expect(posts.length).toBe(1); // within 60 seconds of the first
    release();
    await settle();
  });

  it("posts again once 60 seconds have passed", async () => {
    const hooks = await instantiate();
    await claimed(hooks);
    await hooks["tool.execute.before"](...readBefore());
    clock += 60_000;
    await hooks["tool.execute.before"](...readBefore());
    clock += 1_000;
    await hooks["tool.execute.before"](...readBefore());
    await settle();
    expect(posts.filter((p) => p.url.endsWith("/activity")).length).toBe(2);
  });

  it("the opt-out sends nothing", async () => {
    const hooks = await instantiate({ STRIDE_LIVE_REPORTING: "off" });
    await hooks["tool.execute.after"](...v1After(CLAIM_CMD, claimResponse({ claim_id: 777 })));
    await hooks["tool.execute.before"](...readBefore());
    await settle();
    expect(posts.length).toBe(0);
  });

  it("an older server (no claim_id) gets no heartbeat", async () => {
    const hooks = await instantiate();
    await hooks["tool.execute.after"](...v1After(CLAIM_CMD, claimResponse({})));
    await hooks["tool.execute.before"](...readBefore());
    await settle();
    expect(posts.filter((p) => p.url.endsWith("/activity"))).toEqual([]);
  });
});

describe("the stop message", () => {
  for (const code of ["claim_released", "claim_expired", "not_claim_holder"]) {
    it(`a 409 ${code} appends the fixed text to the next tool result, once`, async () => {
      const hooks = await instantiate();
      await claimed(hooks);
      status = 409;
      errorCode = code;
      await hooks["tool.execute.before"](...readBefore());
      await settle();
      // The before event never delivers it.
      const [input, before] = readBefore();
      clock += 61_000;
      await hooks["tool.execute.before"](input, before);
      expect(before).toEqual({ args: { filePath: "a.txt" } });
      // A Stride API call is not a carrier; the notice waits.
      const [apiInput, api] = v1After("curl https://stride.example.com/api/tasks/next", '{"data":{}}');
      await hooks["tool.execute.after"](apiInput, api);
      expect(api.output).toBe('{"data":{}}');
      const [firstInput, first] = readAfter("file contents");
      await hooks["tool.execute.after"](firstInput, first);
      expect(first.output).toBe(`file contents\n\n${STOP_NOTICE}`);
      const [secondInput, second] = readAfter("more");
      await hooks["tool.execute.after"](secondInput, second);
      expect(second.output).toBe("more");
    });
  }

  it("another 409 code gives no message", async () => {
    const hooks = await instantiate();
    await claimed(hooks);
    status = 409;
    errorCode = "task_not_in_progress";
    await hooks["tool.execute.before"](...readBefore());
    await settle();
    const [input, out] = readAfter("x");
    await hooks["tool.execute.after"](input, out);
    expect(out.output).toBe("x");
  });

  it("a notice from an older claim is dropped after a reclaim", async () => {
    const hooks = await instantiate();
    await claimed(hooks);
    status = 409;
    errorCode = "claim_released";
    await hooks["tool.execute.before"](...readBefore());
    await settle();
    status = 200;
    errorCode = "";
    await hooks["tool.execute.after"](...v1After(CLAIM_CMD, claimResponse({ claim_id: 778 })));
    const [input, out] = readAfter("x");
    await hooks["tool.execute.after"](input, out);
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
    await hooks["tool.execute.after"](...v1After(CLAIM_CMD, claimResponse({ claim_id: 777 })));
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
    await hooks["tool.execute.after"](...v1After(CLAIM_CMD, claimResponse({ claim_id: 777 })));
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
    await hooks["tool.execute.after"](...v1After(CLAIM_CMD, claimResponse({ claim_id: 777 })));
    release();
    await settle();
    expect(heartbeats().length).toBe(1);
    const [input, out] = readAfter("x");
    await hooks["tool.execute.after"](input, out);
    expect(out.output).toBe(`x\n\n${STOP_NOTICE}`);
  });

  it("never sends before the stamp is 60 seconds old", async () => {
    writeStrideMd(["true", "true"]);
    mkdirSync(join(dir, ".stride"), { recursive: true });
    writeFileSync(join(dir, ".stride", ".heartbeat-last"), `${Math.floor(NOW_MS / 1000) - 30}\n`);
    const hooks = await instantiate();
    await hooks["tool.execute.after"](...v1After(CLAIM_CMD, claimResponse({ claim_id: 777 })));
    await settle();
    expect(heartbeats().length).toBe(0);
  });
});
