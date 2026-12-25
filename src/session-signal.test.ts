// (W3265) Unit tests for the session signal between tasks, the port of stride
// W3261. Every request goes to a recording fake fetch; nothing here reaches a
// network. The expected bytes are stride's own (the session-signal part of
// stride/docs/porting-live-reporting.md and stride_session_signal_body in
// stride-hook.sh), with only the plugin name and version swapped.

import { describe, expect, it, beforeEach, afterEach } from "bun:test";
import { createHash } from "node:crypto";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { HEARTBEAT_PLUGIN, HEARTBEAT_UA, type HeartbeatDeps } from "./heartbeat";
import {
  SESSION_KEY,
  SIGNAL_404,
  SIGNAL_STAMP,
  buildSignalBody,
  maybeLiveReport,
  readSessionKey,
  recordCompletedClaim,
  sessionIdOk,
  sessionKeyFor,
  writeSessionKey,
  type SignalActivity,
} from "./session-signal";
import { topLevelSessionId } from "./v1";

const TOKEN = "stride_test_tok.ABC~+/=-";
const NOW_SEC = 1_800_000_000;
const SID = "ses_abc123";
const KEY = createHash("sha256").update(SID).digest("hex");

interface Recorded {
  url: string;
  init: RequestInit;
}

let root = "";
let calls: Recorded[] = [];
let reply: () => Response | Promise<Response> = () =>
  new Response('{"directive":null}', { status: 202 });

function fakeFetch(url: string | URL | Request, init?: RequestInit): Promise<Response> {
  calls.push({ url: String(url), init: init ?? {} });
  return Promise.resolve(reply());
}

function deps(over: Partial<HeartbeatDeps> = {}): HeartbeatDeps {
  return {
    root,
    env: {},
    now: () => NOW_SEC * 1000,
    fetch: fakeFetch as typeof globalThis.fetch,
    pluginVersion: "1.47.0",
    ...over,
  };
}

function writeCache(fields: Record<string, string>): void {
  writeFileSync(join(root, ".stride-env-cache"), JSON.stringify(fields, null, 2) + "\n");
}

function writeAuth(url = "https://stride.example.com", token = TOKEN): void {
  writeFileSync(
    join(root, ".stride_auth.md"),
    `# Stride\n\n- **API URL:** \`${url}\`\n- **API Token:** \`${token}\`\n`,
  );
}

function stateFile(name: string): string {
  return join(root, ".stride", name);
}

function signalStampAgo(seconds: number): void {
  mkdirSync(join(root, ".stride"), { recursive: true });
  writeFileSync(stateFile(SIGNAL_STAMP), `${NOW_SEC - seconds}\n`);
}

function logText(): string {
  try {
    return readFileSync(stateFile("heartbeat.log"), "utf8");
  } catch {
    return "";
  }
}

async function report(
  over: Partial<HeartbeatDeps> = {},
  activity?: SignalActivity,
): Promise<boolean> {
  const p = maybeLiveReport(deps(over), activity);
  if (p) await p;
  return p !== null;
}

function signalCalls(): Recorded[] {
  return calls.filter((c) => c.url.endsWith("/api/agent_sessions/signal"));
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "stride-oc-signal-"));
  writeFileSync(join(root, ".stride.md"), "## before_doing\n\n```bash\necho hi\n```\n");
  writeAuth();
  writeSessionKey(root, SID);
  calls = [];
  reply = () => new Response('{"directive":null}', { status: 202 });
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

describe("the session key", () => {
  it("is the lowercase SHA-256 hex of the session id", () => {
    expect(sessionKeyFor("abc")).toBe(
      "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
    );
    expect(readFileSync(stateFile(SESSION_KEY), "utf8")).toBe(`${KEY}\n`);
    expect(readSessionKey(root)).toBe(KEY);
  });

  it("an unsafe id gives no key and writes nothing", () => {
    for (const bad of ["", "a b", "ses/x", "x".repeat(65), "é", 42, null, undefined]) {
      expect(sessionIdOk(bad)).toBe(false);
      expect(sessionKeyFor(bad)).toBeNull();
    }
    expect(sessionIdOk("A-z_0.9:x")).toBe(true);
    expect(sessionIdOk("x".repeat(64))).toBe(true);
    rmSync(join(root, ".stride"), { recursive: true, force: true });
    writeSessionKey(root, "a b");
    expect(existsSync(join(root, ".stride"))).toBe(false);
  });

  it("a stored key is accepted only as 64 lowercase hex", () => {
    for (const bad of [KEY.toUpperCase(), KEY.slice(1), `${KEY}0`, "junk", ""]) {
      writeFileSync(stateFile(SESSION_KEY), `${bad}\n`);
      expect(readSessionKey(root)).toBeNull();
    }
    writeFileSync(stateFile(SESSION_KEY), `${KEY}\r\n`);
    expect(readSessionKey(root)).toBe(KEY);
  });

  it("is written only in a project that has .stride.md", () => {
    const bare = mkdtempSync(join(tmpdir(), "stride-oc-signal-bare-"));
    try {
      writeSessionKey(bare, SID);
      expect(existsSync(join(bare, ".stride"))).toBe(false);
    } finally {
      rmSync(bare, { recursive: true, force: true });
    }
  });

  it("is never written through a symlinked .stride/ or key file", () => {
    const elsewhere = mkdtempSync(join(tmpdir(), "stride-oc-signal-else-"));
    try {
      rmSync(stateFile(SESSION_KEY));
      symlinkSync(join(elsewhere, "target"), stateFile(SESSION_KEY));
      writeSessionKey(root, SID);
      expect(lstatSync(stateFile(SESSION_KEY)).isSymbolicLink()).toBe(true);
      expect(existsSync(join(elsewhere, "target"))).toBe(false);

      rmSync(join(root, ".stride"), { recursive: true, force: true });
      symlinkSync(elsewhere, join(root, ".stride"));
      writeSessionKey(root, SID);
      expect(readdirSync(elsewhere)).toEqual([]);
    } finally {
      rmSync(elsewhere, { recursive: true, force: true });
    }
  });

  it("an unchanged key is not rewritten", () => {
    const before = statSync(stateFile(SESSION_KEY)).ino;
    writeSessionKey(root, SID);
    expect(statSync(stateFile(SESSION_KEY)).ino).toBe(before);
    writeSessionKey(root, "ses_other");
    expect(readSessionKey(root)).toBe(sessionKeyFor("ses_other"));
  });

  it("the session id is read from the top-level sessionID only, never the tool arguments", () => {
    expect(topLevelSessionId({ sessionID: SID })).toBe(SID);
    expect(topLevelSessionId({ input: { sessionID: SID } })).toBeNull();
    expect(topLevelSessionId({ args: { sessionID: SID } })).toBeNull();
    expect(topLevelSessionId({ sessionID: 7 })).toBeNull();
    expect(topLevelSessionId(null)).toBeNull();
  });
});

describe("the signal body", () => {
  it("is stride's bytes in stride's key order, with this port's plugin and version", () => {
    expect(buildSignalBody(KEY, "", undefined, null)).toBe(`{"session_key":"${KEY}"}`);
    expect(buildSignalBody(KEY, "Claude Opus 5.5", "after_goal", "1.47.0")).toBe(
      `{"session_key":"${KEY}","agent_name":"Claude Opus 5.5","activity":"after_goal",` +
        `"client":{"plugin":"stride-opencode","version":"1.47.0"}}`,
    );
    expect(buildSignalBody(KEY, "", "after_review", null)).toBe(
      `{"session_key":"${KEY}","activity":"after_review"}`,
    );
    expect(HEARTBEAT_PLUGIN).toBe("stride-opencode");
  });

  it("names no activity other than after_review or after_goal", () => {
    for (const a of ["before_review", "after_doing", "heartbeat", "", "AFTER_GOAL"]) {
      expect(buildSignalBody(KEY, "", a, null)).toBe(`{"session_key":"${KEY}"}`);
    }
  });

  it("leaves agent_name and client out, never escaped, outside their charsets", () => {
    for (const agent of ['a"b', "a\\b", "x\ny", "x".repeat(256), "é"]) {
      expect(buildSignalBody(KEY, agent, undefined, null)).toBe(`{"session_key":"${KEY}"}`);
    }
    for (const v of ["", "1.0 beta", '1"0', "1".repeat(41)]) {
      expect(buildSignalBody(KEY, "", undefined, v)).toBe(`{"session_key":"${KEY}"}`);
    }
  });

  it("matches stride_session_signal_body when the stride checkout is beside this one", () => {
    const ref = fileURLToPath(new URL("../../stride/hooks/stride-hook.sh", import.meta.url));
    if (!existsSync(ref)) return; // the reference checkout is optional
    const sh = readFileSync(ref, "utf8");
    for (const fragment of [
      '_body="{\\"session_key\\":\\"$_key\\""',
      '_body="$_body,\\"agent_name\\":\\"$_agent\\""',
      '_body="$_body,\\"activity\\":\\"$_activity\\""',
      '_body="$_body,\\"client\\":{\\"plugin\\":\\"stride\\",\\"version\\":\\"$_ver\\"}"',
      '"$_url/api/agent_sessions/signal"',
    ]) {
      expect(sh.includes(fragment)).toBe(true);
    }
  });
});

describe("maybeLiveReport with no claim", () => {
  it("posts one signal with the exact request, then none within 60 seconds", async () => {
    expect(await report()).toBe(true);
    expect(calls.length).toBe(1);
    const { url, init } = calls[0];
    expect(url).toBe("https://stride.example.com/api/agent_sessions/signal");
    expect(init.method).toBe("POST");
    expect(init.redirect).toBe("manual");
    expect(init.headers).toEqual({
      "Content-Type": "application/json",
      "User-Agent": HEARTBEAT_UA,
      Authorization: `Bearer ${TOKEN}`,
    });
    expect(init.body).toBe(
      `{"session_key":"${KEY}","client":{"plugin":"stride-opencode","version":"1.47.0"}}`,
    );
    expect(readFileSync(stateFile(SIGNAL_STAMP), "utf8")).toBe(`${NOW_SEC}\n`);
    expect(await report()).toBe(false);
    signalStampAgo(60);
    expect(await report()).toBe(false);
    signalStampAgo(61);
    expect(await report()).toBe(true);
    expect(calls.length).toBe(2);
  });

  it("a junk or future stamp is due", async () => {
    for (const stamp of ["junk", `${NOW_SEC + 100}`]) {
      writeFileSync(stateFile(SIGNAL_STAMP), `${stamp}\n`);
      expect(await report()).toBe(true);
    }
  });

  it("sends the cache's agent name with no claim, and the activity it is given", async () => {
    writeCache({ AGENT_NAME: "Claude Opus 5.5" });
    expect(await report({}, "after_goal")).toBe(true);
    expect(calls[0].init.body).toBe(
      `{"session_key":"${KEY}","agent_name":"Claude Opus 5.5","activity":"after_goal",` +
        `"client":{"plugin":"stride-opencode","version":"1.47.0"}}`,
    );
  });

  it("the raw session id is never sent or stored", async () => {
    writeCache({ AGENT_NAME: "Claude Opus 5.5" });
    reply = () => new Response('{"error":"rate_limited"}', { status: 429 });
    expect(await report()).toBe(true);
    const sent = JSON.stringify(calls);
    expect(sent.includes(SID)).toBe(false);
    for (const name of readdirSync(join(root, ".stride"))) {
      expect(readFileSync(stateFile(name), "utf8").includes(SID)).toBe(false);
    }
  });

  it("sends nothing with no key", async () => {
    rmSync(stateFile(SESSION_KEY));
    expect(await report()).toBe(false);
    expect(existsSync(stateFile(SIGNAL_STAMP))).toBe(false);
  });

  it("sends nothing and stamps nothing when the stamp cannot be written", async () => {
    mkdirSync(stateFile(SIGNAL_STAMP));
    expect(await report()).toBe(false);
    expect(calls.length).toBe(0);
  });
});

describe("maybeLiveReport with a claim", () => {
  it("sends only the heartbeat while a task is claimed", async () => {
    writeCache({ TASK_ID: "42", TASK_CLAIM_ID: "777" });
    expect(await report()).toBe(true);
    expect(calls.length).toBe(1);
    expect(calls[0].url).toBe("https://stride.example.com/api/tasks/42/activity");
    expect(signalCalls().length).toBe(0);
    expect(existsSync(stateFile(SIGNAL_STAMP))).toBe(false);
  });

  it("a stopped or completed pair is no claim, so the signal goes out instead", async () => {
    for (const marker of [".heartbeat-stopped", ".heartbeat-completed"]) {
      rmSync(join(root, ".stride", SIGNAL_STAMP), { force: true });
      rmSync(join(root, ".stride", ".heartbeat-stopped"), { force: true });
      rmSync(join(root, ".stride", ".heartbeat-completed"), { force: true });
      calls = [];
      writeCache({ TASK_ID: "42", TASK_CLAIM_ID: "777" });
      writeFileSync(stateFile(marker), "42:777\n");
      expect(await report()).toBe(true);
      expect(calls.map((c) => c.url)).toEqual([
        "https://stride.example.com/api/agent_sessions/signal",
      ]);
    }
  });

  it("a marker for another pair leaves the claim in place", async () => {
    writeCache({ TASK_ID: "43", TASK_CLAIM_ID: "888" });
    writeFileSync(stateFile(".heartbeat-completed"), "42:777\n");
    expect(await report()).toBe(true);
    expect(calls[0].url).toBe("https://stride.example.com/api/tasks/43/activity");
  });
});

describe("recordCompletedClaim", () => {
  it("records the cache pair only when data.id names the cache's task", () => {
    writeCache({ TASK_ID: "42", TASK_CLAIM_ID: "777" });
    recordCompletedClaim(root, { id: 41 });
    recordCompletedClaim(root, { id: "x42" });
    recordCompletedClaim(root, null);
    expect(existsSync(stateFile(".heartbeat-completed"))).toBe(false);
    recordCompletedClaim(root, { id: 42, identifier: "W42" });
    expect(readFileSync(stateFile(".heartbeat-completed"), "utf8")).toBe("42:777\n");
  });

  it("records nothing with no claim id in the cache", () => {
    writeCache({ TASK_ID: "42" });
    recordCompletedClaim(root, { id: 42 });
    expect(existsSync(stateFile(".heartbeat-completed"))).toBe(false);
  });
});

describe("opt-outs", () => {
  it("STRIDE_LIVE_REPORTING=0, false, off or no sends and stamps nothing", async () => {
    for (const v of ["0", "false", "off", "no", "OFF"]) {
      expect(await report({ env: { STRIDE_LIVE_REPORTING: v } })).toBe(false);
    }
    expect(calls.length).toBe(0);
    expect(existsSync(stateFile(SIGNAL_STAMP))).toBe(false);
  });

  it("live_reporting: off in .stride.md sends nothing, but not inside a fence", async () => {
    writeFileSync(join(root, ".stride.md"), "live_reporting: off\n## before_doing\n");
    expect(await report()).toBe(false);
    expect(existsSync(stateFile(SIGNAL_STAMP))).toBe(false);
    writeFileSync(join(root, ".stride.md"), "## before_doing\n\n```bash\nlive_reporting: off\n```\n");
    expect(await report()).toBe(true);
  });

  it("no .stride_auth.md, a non-loopback http URL or no .stride.md sends nothing", async () => {
    rmSync(join(root, ".stride_auth.md"));
    expect(await report()).toBe(false);
    writeAuth("http://example.com");
    expect(await report()).toBe(false);
    writeAuth("http://127.0.0.1:4000");
    rmSync(join(root, ".stride.md"));
    expect(await report()).toBe(false);
    expect(calls.length).toBe(0);
    expect(existsSync(stateFile(SIGNAL_STAMP))).toBe(false);
  });
});

describe("failures", () => {
  it("a hanging server is cut off at the limit and logged as a timeout", async () => {
    const hanging = ((_u: unknown, init?: RequestInit) =>
      new Promise((_r, reject) => {
        init?.signal?.addEventListener("abort", () => reject(new Error("aborted")));
      })) as typeof globalThis.fetch;
    const started = Date.now();
    expect(await report({ fetch: hanging, timeoutMs: 50 })).toBe(true);
    expect(Date.now() - started).toBeLessThan(1000);
    expect(logText()).toContain("signal http=000 curl_exit=28");
  });

  it("a 404 is logged once, and a 2xx clears that", async () => {
    reply = () => new Response('{"error":"not_found"}', { status: 404 });
    await report();
    signalStampAgo(61);
    await report();
    expect(logText().match(/signal http=404 error=not_found \(logged once\)/g)?.length).toBe(1);
    reply = () => new Response('{"directive":null}', { status: 202 });
    signalStampAgo(61);
    await report();
    expect(existsSync(stateFile(SIGNAL_404))).toBe(false);
  });

  it("429, 401, 403, 422 and 409 are logged every time and never stop anything", async () => {
    for (const [status, err] of [
      [429, "too_many_sessions"],
      [401, "unauthorized"],
      [403, "forbidden"],
      [422, "invalid"],
      [409, "claim_released"],
    ] as const) {
      reply = () => new Response(`{"error":"${err}"}`, { status });
      signalStampAgo(61);
      await report();
      expect(logText()).toContain(`signal http=${status} curl_exit=0 error=${err}`);
    }
    expect(existsSync(stateFile(".heartbeat-stopped"))).toBe(false);
    expect(existsSync(stateFile(".heartbeat-notice"))).toBe(false);
  });

  it("a non-null directive is logged as ignored; a null one logs nothing", async () => {
    await report();
    expect(logText()).toBe("");
    reply = () => new Response('{"directive":{"x":1}}', { status: 202 });
    signalStampAgo(61);
    await report();
    expect(logText()).toContain("signal http=202 directive_ignored");
  });

  it("a fetch that throws at once never throws out", async () => {
    const throwing = (() => {
      throw new Error("boom");
    }) as unknown as typeof globalThis.fetch;
    expect(await report({ fetch: throwing })).toBe(true);
    expect(logText()).toContain("signal http=000 curl_exit=7");
  });
});

describe("the docs match the porting guide", () => {
  const read = (rel: string): string =>
    readFileSync(fileURLToPath(new URL(rel, import.meta.url)), "utf8");

  it("README, SECURITY and CHANGELOG describe the session signal as the guide does", () => {
    const readme = read("../README.md");
    const section = readme.slice(readme.indexOf("### The session signal between tasks"));
    expect(readme.includes("### The session signal between tasks")).toBe(true);
    for (const fact of [
      "POST /api/agent_sessions/signal",
      '{"session_key":"<64 hex>","agent_name":"<agent>","activity":"after_goal","client":{"plugin":"stride-opencode","version":"<v>"}}',
      "SHA-256",
      "raw id is never sent or stored",
      "`STRIDE_LIVE_REPORTING`",
      "`live_reporting: off`",
      ".stride/.heartbeat-completed",
      "at most once a minute",
      "2-second limit",
    ]) {
      expect(section.includes(fact)).toBe(true);
    }
    const security = read("../SECURITY.md");
    expect(security.includes("## The session signal")).toBe(true);
    expect(security.includes("Only the SHA-256 of the session id leaves the machine")).toBe(true);
    const changelog = read("../CHANGELOG.md");
    expect(changelog.includes("the session signal between tasks (W3265, a port of stride W3261)")).toBe(true);
  });

  it("the guide names the same route, key field and hash when the stride checkout is beside this one", () => {
    const guide = fileURLToPath(
      new URL("../../stride/docs/porting-live-reporting.md", import.meta.url),
    );
    if (!existsSync(guide)) return; // the reference checkout is optional
    const text = readFileSync(guide, "utf8");
    expect(text.includes("/api/agent_sessions/signal")).toBe(true);
    expect(text.includes("session_key")).toBe(true);
    expect(text.includes("SHA-256")).toBe(true);
  });
});
