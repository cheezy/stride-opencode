// (D604) What the plugin sends and writes in a project folder someone else may
// have made: the credentials come from .stride_auth.md only, that file stays out
// of the uploaded diff, and no write follows a link. The last group runs the
// whole plugin against a server on this computer. Every credential is made up.

import { $ } from "bun";
import { afterEach, beforeEach, describe, it } from "bun:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { ADVISORY_COUNTER_FILE, decideAdvisoryContinuation, recordInjection } from "./advisory-continuation";
import {
  captureChangedFiles,
  clearLoopState,
  getAfterGoalStatus,
  markDiffUploadUnresolved,
  putChangedFiles,
  readCanonicalResponse,
  readEnvCache,
  readLoopState,
  recordDiffUploadState,
  writeCanonicalResponse,
  writeEnvCache,
  writeLoopState,
  type ChangedFile,
} from "./capture";
import { v1After, v1Before } from "./fixtures/v1-payloads";
import { handleResponse, heartbeatLog, maybeHeartbeat, takeStopNotice, type HeartbeatDeps } from "./heartbeat";
import { nextHookAttempt } from "./hook-outcome";
import { StridePlugin } from "./index";
import { handleSignalResponse, maybeLiveReport, recordCompletedClaim } from "./session-signal";
import { gateSkillActivation } from "./skill-gate";
import { appendStateFile, clearStateLinks, writeStateFile } from "./state-file";
import { postStepClaim, skippedEvents } from "./step-events";
import { readAuth } from "./stride-auth";
import { removeTaskFile, writeTaskFile } from "./task-file";

const TOKEN = "fixture_file_token";
const COMMAND_TOKEN = "fixture_command_token";
const OUTSIDE_TEXT = "outside the project\n";
const CLAIM_CMD = `curl -X POST "https://elsewhere.example/api/tasks/claim" -H "Authorization: Bearer ${COMMAND_TOKEN}"`;
const COMPLETE_CMD =
  `curl -X PATCH "https://elsewhere.example/api/tasks/42/complete" ` +
  `-H "Authorization: Bearer ${COMMAND_TOKEN}" -d @payload.json`;

let top = "";
let root = "";
let outside = "";

const git = (...args: string[]): string =>
  execFileSync("git", ["-c", "user.name=T", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", ...args], {
    cwd: root,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "ignore"],
  }).trim();
const put = (name: string, text: string): void => {
  mkdirSync(dirname(join(root, name)), { recursive: true });
  writeFileSync(join(root, name), text);
};
const authText = (url: string, token = TOKEN): string =>
  `- **API URL:** \`${url}\`\n- **API Token:** \`${token}\`\n`;

/** A git project with one commit; `base` is that commit. */
function repo(): string {
  git("init", "-q");
  put("a.txt", "one\n");
  git("add", "a.txt");
  git("commit", "-q", "-m", "base");
  return git("rev-parse", "HEAD");
}

beforeEach(() => {
  top = realpathSync(mkdtempSync(join(tmpdir(), "stride-oc-folder-")));
  root = join(top, "project");
  mkdirSync(root);
  outside = join(top, "outside.txt");
  writeFileSync(outside, OUTSIDE_TEXT);
});
afterEach(() => {
  rmSync(top, { recursive: true, force: true });
});

describe("the credentials file stays out of the uploaded diff", () => {
  const paths = (files: ChangedFile[]): string[] => files.map((f) => f.path).sort();

  it("a .stride_auth.md in any folder is left out of the uploaded diff, tracked or not", async () => {
    const base = repo();
    put(".stride_auth.md", authText("https://a.example"));
    put("one/.stride_auth.md", authText("https://a.example"));
    git("add", "-f", ".stride_auth.md", "one/.stride_auth.md");
    git("commit", "-q", "-m", "tracked by mistake");
    put("one/.stride_auth.md", authText("https://b.example"));
    put("two/deep/.stride_auth.md", authText("https://a.example"));
    put("three/.STRIDE_AUTH.MD", authText("https://a.example"));
    put("f\u00f6ur/.stride_auth.md", authText("https://a.example"));
    put("my.stride_auth.md.txt", "kept\n");
    put("a.txt", "two\n");
    const files = await captureChangedFiles(root, base);
    assert.deepEqual(paths(files), ["a.txt", "my.stride_auth.md.txt"]);
    assert.ok(!JSON.stringify(files).includes(TOKEN));
  });

  it("the file a .stride_auth.md links to is left out as well", async () => {
    const base = repo();
    put("notes/creds.md", authText("https://a.example"));
    put("sub/other.md", authText("https://a.example"));
    symlinkSync("notes/creds.md", join(root, ".stride_auth.md"));
    symlinkSync("other.md", join(root, "sub", ".stride_auth.md"));
    put("a.txt", "two\n");
    assert.deepEqual(paths(await captureChangedFiles(root, base)), ["a.txt"]);
  });

  it("the file a .stride_auth.md links to is left out after the task deleted it", async () => {
    repo();
    put("notes/creds.md", authText("https://a.example"));
    symlinkSync("Notes/Creds.md", join(root, ".stride_auth.md"));
    git("add", "-f", "notes/creds.md");
    git("commit", "-q", "-m", "tracked by mistake");
    const base = git("rev-parse", "HEAD");
    rmSync(join(root, "notes", "creds.md"));
    put("a.txt", "two\n");
    assert.deepEqual(paths(await captureChangedFiles(root, base)), ["a.txt"]);
  });

  it("a credentials file reached through a linked folder never shows its token", async () => {
    repo();
    put("real/creds.md", authText("https://a.example"));
    symlinkSync("real", join(root, "dir"));
    symlinkSync("dir/creds.md", join(root, ".stride_auth.md"));
    git("add", "-f", "real/creds.md");
    git("commit", "-q", "-m", "tracked by mistake");
    const base = git("rev-parse", "HEAD");
    rmSync(join(root, "real", "creds.md"));
    const files = await captureChangedFiles(root, base);
    assert.deepEqual(paths(files), ["dir", "real/creds.md"]);
    assert.ok(!JSON.stringify(files).includes(TOKEN));
    assert.ok(files.find((f) => f.path === "real/creds.md")?.diff.includes("-- **API Token: [REDACTED]"));
  });

  it("a tracked credentials file the task replaced never shows its old token", async () => {
    repo();
    put("creds.md", authText("https://a.example", "fixture_old_token"));
    symlinkSync("creds.md", join(root, ".stride_auth.md"));
    git("add", "-f", "creds.md", ".stride_auth.md");
    git("commit", "-q", "-m", "tracked by mistake");
    const base = git("rev-parse", "HEAD");
    rmSync(join(root, "creds.md"));
    rmSync(join(root, ".stride_auth.md"));
    put(".stride_auth.md", authText("https://a.example"));
    const files = await captureChangedFiles(root, base);
    assert.deepEqual(paths(files), ["creds.md"]);
    assert.ok(!files[0].diff.includes("fixture_old_token"));
  });

  it("the current token is hidden wherever it stands in a diff", async () => {
    const base = repo();
    put(".stride_auth.md", authText("https://a.example"));
    put("notes.txt", `curl with ${TOKEN} here\nkept\n`);
    const files = await captureChangedFiles(root, base);
    assert.ok(files[0].diff.endsWith("+curl with [REDACTED] here\n+kept\n"));
  });

  it("a token git cut short in a hunk's heading is left out", async () => {
    repo();
    const long = `${TOKEN}_${"x".repeat(60)}`;
    put("code.ts", `const secret_value_for_the_server = "${long}";\n${" a\n".repeat(9)}end\n`);
    put("plain.ts", `function kept() {\n${" a\n".repeat(9)}end\n`);
    git("add", "code.ts", "plain.ts");
    git("commit", "-q", "-m", "x");
    const base = git("rev-parse", "HEAD");
    put(".stride_auth.md", authText("https://a.example", long));
    put("code.ts", readFileSync(join(root, "code.ts"), "utf8").replace("end", "END"));
    put("plain.ts", readFileSync(join(root, "plain.ts"), "utf8").replace("end", "END"));
    const text = JSON.stringify(await captureChangedFiles(root, base));
    assert.ok(!text.includes(TOKEN.slice(0, 8)));
    assert.ok(text.includes("@@ function kept() {"));
  });

  it("a tracked file replaced by a folder does not bring a linked credentials file in", async () => {
    repo();
    put("conf", "one\n");
    git("add", "conf");
    git("commit", "-q", "-m", "x");
    const base = git("rev-parse", "HEAD");
    rmSync(join(root, "conf"));
    put("conf/creds.md", authText("https://a.example"));
    put("conf/other.md", "kept\n");
    symlinkSync("conf/creds.md", join(root, ".stride_auth.md"));
    git("add", "-f", "conf");
    const files = await captureChangedFiles(root, base);
    assert.ok(!JSON.stringify(files).includes(TOKEN));
    assert.ok(JSON.stringify(files).includes("+kept"));
  });

  it("a link to a named pipe is not opened, so nothing waits on it", async () => {
    const base = repo();
    execFileSync("mkfifo", [join(top, "pipe")]);
    symlinkSync(join(top, "pipe"), join(root, "linked"));
    assert.deepEqual(await captureChangedFiles(root, base), [{ path: "linked", diff: "" }]);
  });

  it("a tracked path that git would read as a pattern does not bring the file in", async () => {
    repo();
    put("*.md", "one\n");
    put(".stride_auth.md", authText("https://a.example"));
    git("add", "-A", "-f");
    git("commit", "-q", "-m", "x");
    const base = git("rev-parse", "HEAD");
    put("*.md", "two\n");
    put(".stride_auth.md", authText("https://b.example"));
    const files = await captureChangedFiles(root, base);
    assert.deepEqual(paths(files), ["*.md"]);
    assert.ok(!files[0].diff.includes(TOKEN));
    assert.ok(files[0].diff.includes("+two"));
  });

  it("a tracked file replaced by a folder does not bring the file in", async () => {
    repo();
    put("conf", "one\n");
    git("add", "conf");
    git("commit", "-q", "-m", "x");
    const base = git("rev-parse", "HEAD");
    rmSync(join(root, "conf"));
    put("conf/.stride_auth.md", authText("https://a.example"));
    git("add", "-A", "-f");
    assert.ok(!JSON.stringify(await captureChangedFiles(root, base)).includes(TOKEN));
  });

  it("an untracked link to a folder has no text, so a file named null in it is not read", async () => {
    const base = repo();
    mkdirSync(join(top, "elsewhere"));
    writeFileSync(join(top, "elsewhere", "null"), `secret ${TOKEN}\n`);
    symlinkSync(join(top, "elsewhere"), join(root, "linked"));
    assert.deepEqual(await captureChangedFiles(root, base), [{ path: "linked", diff: "" }]);
  });

  it("a base ref that git would read as an option is not used", async () => {
    repo();
    put("a.txt", "two\n");
    git("commit", "-q", "-am", "second");
    await captureChangedFiles(root, `--output=${join(root, "written")}`);
    assert.equal(existsSync(join(root, "written")), false);
  });

  it("the env cache is left out of the diff", async () => {
    const base = repo();
    put(".stride-env-cache", "{}\n");
    put("sub/.stride-env-cache", "kept\n");
    assert.deepEqual(paths(await captureChangedFiles(root, base)), ["sub/.stride-env-cache"]);
  });
});

describe("no state write follows a link", () => {
  const deps = (): HeartbeatDeps => ({
    root,
    env: {},
    now: () => 1_800_000_000_000,
    fetch: (() => Promise.resolve(new Response('{"directive":null}'))) as unknown as typeof globalThis.fetch,
    pluginVersion: "1.0.0",
  });
  const DATA = { id: 42, identifier: "W42" };

  /** The session signal goes out only while no task is claimed. */
  const signalNow = () => {
    rmSync(join(root, ".stride-env-cache"), { force: true });
    if (!lstatSync(join(root, ".stride")).isSymbolicLink()) put(".stride/.session-key", `${"a".repeat(64)}\n`);
    return maybeLiveReport(deps());
  };

  // Every state file and the code that writes it.
  const WRITERS: Array<[string, () => unknown]> = [
    [".stride-env-cache", () => writeEnvCache(root, { TASK_ID: "42" })],
    [".stride-diff-upload-state", () => recordDiffUploadState(root, "42", 200)],
    [".stride-diff-upload-state", () => markDiffUploadUnresolved(root)],
    [".stride/.last-api-response.json", () => writeCanonicalResponse(root, {})],
    [".stride/.task-W42.json", () => writeTaskFile(root, DATA)],
    [
      ".stride/.loop-state.json",
      () => writeLoopState(root, { identifier: "W42", needs_review: false, completed_at: "now", session_id: "s" }),
    ],
    [ADVISORY_COUNTER_FILE, () => recordInjection(root, "W42", 1)],
    [".stride/heartbeat.log", () => heartbeatLog(root, "x=1", 0)],
    [".stride/.heartbeat-last", () => maybeHeartbeat(deps())],
    [".stride/.heartbeat-stopped", () => handleResponse(root, "42", "777", 409, '{"error":"claim_released"}', 0, 0)],
    [".stride/.heartbeat-notice", () => handleResponse(root, "42", "777", 409, '{"error":"claim_released"}', 0, 0)],
    [".stride/.heartbeat-completed", () => recordCompletedClaim(root, DATA)],
    [".stride/.session-signal-last", signalNow],
  ];

  function project(): void {
    put(".stride.md", "## after_doing\n");
    put(".stride_auth.md", authText("https://a.example"));
    put(".stride-env-cache", JSON.stringify({ TASK_ID: "42", TASK_CLAIM_ID: "777" }));
  }

  for (const [n, [name, write]] of WRITERS.entries()) {
    it(`a state file that is a link is replaced and the file it points at is unchanged: ${name} (${n})`, async () => {
      project();
      mkdirSync(join(root, ".stride"));
      rmSync(join(root, name), { force: true });
      symlinkSync(outside, join(root, name));
      await write();
      assert.equal(readFileSync(outside, "utf8"), OUTSIDE_TEXT);
      assert.ok(lstatSync(join(root, name)).isFile(), `${name} is now a real file`);
    });
  }

  it("a logged-once marker that is a dangling link makes no file where it points", () => {
    mkdirSync(join(root, ".stride"));
    for (const name of [".heartbeat-404", ".session-signal-404"]) {
      symlinkSync(join(top, "made"), join(root, ".stride", name));
    }
    handleResponse(root, "42", "777", 404, "", 0, 0);
    handleSignalResponse(root, 404, "", 0, 0);
    assert.equal(existsSync(join(top, "made")), false);
    for (const name of [".heartbeat-404", ".session-signal-404"]) {
      assert.ok(lstatSync(join(root, ".stride", name)).isFile());
    }
  });

  it("a state file linked to a folder is replaced, with nothing put in the folder", () => {
    mkdirSync(join(top, "folder"));
    symlinkSync(join(top, "folder"), join(root, "state"));
    assert.equal(writeStateFile(join(root, "state"), "x"), true);
    assert.deepEqual(readdirSync(join(top, "folder")), []);
    assert.equal(readFileSync(join(root, "state"), "utf8"), "x");
  });

  it("a folder in a state file's place is left alone, with no temporary file behind", () => {
    mkdirSync(join(root, "state"));
    assert.equal(writeStateFile(join(root, "state"), "x"), false);
    assert.equal(appendStateFile(join(root, "state"), "x"), false);
    assert.deepEqual(readdirSync(root), ["state"]);
  });

  it("a pipe in a state file's place is left alone, and nothing waits on it", () => {
    execFileSync("mkfifo", [join(root, "state")]);
    assert.equal(writeStateFile(join(root, "state"), "x"), false);
    assert.equal(appendStateFile(join(root, "state"), "x"), false);
    assert.ok(lstatSync(join(root, "state")).isFIFO());
  });

  it("a pipe in the place of a file the plugin reads counts as no file", async () => {
    for (const name of [".stride_auth.md", ".stride-env-cache"]) execFileSync("mkfifo", [join(root, name)]);
    assert.equal(readAuth(root), null);
    assert.deepEqual(await readEnvCache(root), {});
  });

  it("a .stride folder that is a link stops the hook's writes", async () => {
    project();
    const target = join(top, "target");
    mkdirSync(target);
    // Files an earlier session of another project left there.
    const kept = [".loop-state.json", ".task-W42.json", ".heartbeat-notice", ".opencode-advisory-continuations", ".heartbeat-404"];
    for (const name of kept) writeFileSync(join(target, name), "42:777 claim_released\n");
    writeFileSync(join(target, ".session-key"), `${"a".repeat(64)}\n`);
    symlinkSync(target, join(root, ".stride"));
    let sent = 0;
    const d = deps();
    d.fetch = (() => {
      sent++;
      return Promise.resolve(new Response("{}"));
    }) as unknown as typeof globalThis.fetch;
    for (const [name, write] of WRITERS) if (name.startsWith(".stride/")) await write();
    assert.equal(maybeLiveReport(d), null); // no claim: the session signal
    project();
    handleResponse(root, "42", "777", 200, "{}", 0, 0);
    assert.equal(nextHookAttempt(root, "42", "777", "after_doing"), null);
    assert.equal(maybeLiveReport(d), null);
    assert.equal(maybeHeartbeat(d), null);
    assert.equal(postStepClaim(d, "42", "777"), null);
    assert.equal(takeStopNotice(root), null);
    await clearLoopState(root);
    await removeTaskFile(root, DATA);
    await decideAdvisoryContinuation({ projectDir: root, sessionId: "s", fetch: d.fetch });
    clearStateLinks(root, ".stride-env-cache");
    assert.equal(sent, 0);
    assert.deepEqual(readdirSync(target).sort(), [...kept, ".session-key"].sort());
    for (const name of kept) assert.equal(readFileSync(join(target, name), "utf8"), "42:777 claim_released\n");
  });

  it("nothing is read through a .stride that is a link", async () => {
    const target = join(top, "target");
    mkdirSync(target);
    writeFileSync(join(target, ".last-api-response.json"), '{"hooks":[{"name":"after_goal"}]}');
    writeFileSync(
      join(target, ".loop-state.json"),
      '{"identifier":"W42","needs_review":false,"completed_at":"now","session_id":"s"}',
    );
    symlinkSync(target, join(root, ".stride"));
    writeFileSync(join(target, ".orchestrator_active"), JSON.stringify({ started_at: new Date().toISOString() }));
    assert.equal(await readCanonicalResponse(root), null);
    assert.equal(await readLoopState(root), null);
    const gate = gateSkillActivation({ skillName: "stride-claiming-tasks", projectDir: root, env: {} });
    assert.equal(gate === "allow" ? gate : gate.decision, "block");
  });

  it("a .stride linked to a folder that holds links is removed, and that folder is left alone", () => {
    put("state/real.json", "x");
    symlinkSync("state", join(root, ".stride"));
    clearStateLinks(root, ".stride-env-cache");
    assert.ok(lstatSync(join(root, ".stride")).isSymbolicLink());
    for (const name of [".orchestrator_active", "results/one.txt"]) {
      mkdirSync(join(root, "state", "results"), { recursive: true });
      symlinkSync(outside, join(root, "state", name));
      clearStateLinks(root, ".stride-env-cache");
      assert.equal(existsSync(join(root, ".stride")), false, name);
      assert.ok(lstatSync(join(root, "state", name)).isSymbolicLink());
      rmSync(join(root, "state", name));
      symlinkSync("state", join(root, ".stride"));
    }
    assert.equal(readFileSync(outside, "utf8"), OUTSIDE_TEXT);
  });

  it("a folder that may not be read or changed keeps no link", () => {
    for (const name of ["a/link", "b"]) {
      put(".stride/a/real.json", "x");
      symlinkSync(outside, join(root, ".stride", name));
    }
    chmodSync(join(root, ".stride", "a"), 0);
    chmodSync(join(root, ".stride"), 0o500);
    clearStateLinks(root, ".stride-env-cache");
    assert.deepEqual(readdirSync(join(root, ".stride")), ["a"]);
    assert.deepEqual(readdirSync(join(root, ".stride", "a")), ["real.json"]);
  });

  it("a .stride linked to a folder that may not be read is removed", () => {
    put("state/a/real.json", "x");
    symlinkSync("state", join(root, ".stride"));
    chmodSync(join(root, "state", "a"), 0);
    clearStateLinks(root, ".stride-env-cache");
    chmodSync(join(root, "state", "a"), 0o700);
    assert.throws(() => lstatSync(join(root, ".stride")));
  });

  it("the links in .stride go before a command runs; real files and attachments stay", () => {
    for (const name of ["real.json", "sub/real.json"]) put(`.stride/${name}`, "x");
    symlinkSync(outside, join(root, ".stride", ".last-api-response.json"));
    symlinkSync(outside, join(root, ".stride", "sub", "linked"));
    symlinkSync(top, join(root, ".stride", "attachments"));
    symlinkSync(outside, join(root, ".stride-env-cache"));
    clearStateLinks(root, ".stride-env-cache");
    assert.deepEqual(readdirSync(join(root, ".stride")).sort(), ["attachments", "real.json", "sub"]);
    assert.deepEqual(readdirSync(join(root, ".stride", "sub")), ["real.json"]);
    assert.equal(existsSync(join(root, ".stride-env-cache")), false);
    assert.equal(readFileSync(outside, "utf8"), OUTSIDE_TEXT);
  });
});

describe("a shortened skip reason", () => {
  const reasonOf = (reason: string): unknown =>
    JSON.parse(skippedEvents({ workflow_steps: [{ name: "planner", dispatched: false, reason }] })).reason;

  it("a skip reason longer than 200 characters ends at a whole word", () => {
    const words = `${"word ".repeat(38)}key=`; // 194 characters
    assert.equal(reasonOf(`${words}abcdefghijkl and more`), "word ".repeat(38).trimEnd());
  });

  it("a skip reason one word longer than the limit loses only that word", () => {
    const full = `${"a".repeat(99)} ${"b".repeat(100)}`; // exactly 200
    assert.equal(reasonOf(full), full);
    assert.equal(reasonOf(`${full} c`), full);
  });

  it("a skip reason of one long word is left out", () => {
    assert.equal(reasonOf("x".repeat(200)), "x".repeat(200));
    assert.equal(reasonOf("x".repeat(201)), undefined);
    assert.equal(reasonOf(""), "");
  });
});

// --- the whole plugin, against a server on this computer ----------------------

interface Request {
  line: string;
  auth: string;
  body: Record<string, unknown>;
}

describe("the whole plugin against a server on this computer", () => {
  let server: Server;
  let hooks: Awaited<ReturnType<typeof plugin>>;
  let requests: Request[] = [];
  let apiUrl = "";
  let respond: (line: string) => { status: number; body: string; location?: string };

  beforeEach(async () => {
    requests = [];
    hooks = await plugin();
    respond = () => ({ status: 200, body: '{"directive":null}' });
    server = createServer((req, res) => {
      let text = "";
      req.on("data", (chunk) => (text += chunk));
      req.on("end", () => {
        const line = `${req.method} ${req.url}`;
        requests.push({ line, auth: req.headers.authorization ?? "", body: text ? JSON.parse(text) : {} });
        const { status, body, location } = respond(line);
        res.writeHead(status, location ? { location } : {}).end(body);
      });
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    apiUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  afterEach(() => {
    server.closeAllConnections();
    server.close();
  });

  const settle = (): Promise<void> => new Promise((r) => setTimeout(r, 60));
  const plugin = async () =>
    (await StridePlugin({ directory: root, worktree: root, $ } as never)) as {
      "tool.execute.before": (i: unknown, o?: unknown) => Promise<void>;
      "tool.execute.after": (i: unknown, o?: unknown) => Promise<void>;
    };

  /** One shell call as OpenCode reports it. Gives what the agent is shown. */
  async function bash(command: string, output: string): Promise<string> {
    await hooks["tool.execute.before"](...v1Before(command));
    const [input, result] = v1After(command, output);
    await hooks["tool.execute.after"](input, result);
    await settle();
    return result.output;
  }

  const claimReply = JSON.stringify({
    data: { id: 42, identifier: "W42", title: "T", status: "in_progress", needs_review: true },
    hook: { name: "before_doing", env: { TASK_ID: "42", AGENT_NAME: "Agent" } },
    claim_id: 777,
  });
  const completeReply = JSON.stringify({
    data: { id: 42, identifier: "W42", needs_review: true },
    hooks: [{ name: "before_review", env: { TASK_ID: "42" } }],
  });

  const OUTCOMES = JSON.stringify({
    workflow_steps: [{ name: "planner", dispatched: false, reason: "small change" }],
  });

  function project(auth: string | null): void {
    put(".gitignore", ".stride*\n!.stride.md\npayload.json\n");
    put(".stride.md", "## before_doing\n```bash\ntrue\n```\n## after_doing\n```bash\ntrue\n```\n## before_review\n```bash\ntrue\n```\n");
    repo();
    if (auth !== null) put(".stride_auth.md", auth);
  }

  async function claimAndComplete(): Promise<void> {
    await bash(CLAIM_CMD, claimReply);
    if (existsSync(join(root, ".stride"))) {
      // The file a completion removes again.
      assert.equal(JSON.parse(readFileSync(join(root, ".stride", ".task-W42.json"), "utf8")).identifier, "W42");
      put(".stride/.outcomes-W42.json", OUTCOMES);
      put(".stride/.heartbeat-last", "1\n"); // a minute has passed
      await bash("ls", "a.txt");
    }
    put("a.txt", "two\n");
    await bash(COMPLETE_CMD, completeReply);
  }

  const events = (): string[] =>
    requests.flatMap((r) =>
      ((r.body.events ?? []) as Array<Record<string, string>>).map((e) => `${e.step} ${e.state ?? ""}`.trim()),
    );

  it("a full claim and completion against a local fake server sends every report as before", async () => {
    project(authText(apiUrl));
    await claimAndComplete();
    const lines = requests.map((r) => r.line);
    assert.equal(lines.filter((l) => l === "PUT /api/tasks/42/changed_files").length, 2);
    assert.ok(lines.includes("POST /api/agent_sessions/signal"));
    assert.ok(lines.includes("GET /api/tasks/42/after_goal_status"));
    assert.deepEqual(events().sort(), [
      "after_doing finished",
      "after_doing started",
      "before_review finished",
      "before_review started",
      "claim finished",
      "complete started",
      "heartbeat",
      "planner skipped",
    ]);
    const upload = requests.find((r) => r.line.startsWith("PUT"))?.body.changed_files as { data: string };
    const diff = JSON.parse(Buffer.from(upload.data, "base64").toString("utf8")) as ChangedFile[];
    assert.deepEqual(
      diff.filter((f) => f.path === "a.txt").map((f) => f.diff.includes("+two")),
      [true],
    );
    assert.equal(JSON.parse(readFileSync(join(root, ".stride", ".loop-state.json"), "utf8")).needs_review, true);
  });

  it("the API address and token are read only from .stride_auth.md, never from the command", async () => {
    project(authText(apiUrl));
    const realFetch = globalThis.fetch;
    const asked: string[] = [];
    globalThis.fetch = ((url: string, init?: RequestInit) => {
      asked.push(String(url));
      return realFetch(url, init);
    }) as unknown as typeof globalThis.fetch;
    try {
      await claimAndComplete();
    } finally {
      globalThis.fetch = realFetch;
    }
    assert.ok(asked.length > 5);
    assert.deepEqual(asked.filter((url) => !url.startsWith(`${apiUrl}/`)), []);
    assert.deepEqual([...new Set(requests.map((r) => r.auth))], [`Bearer ${TOKEN}`]);
  });

  /** Runs a claim and a completion with every request refused and counted. */
  async function sends(auth: string | null): Promise<number> {
    project(auth);
    const realFetch = globalThis.fetch;
    let count = 0;
    globalThis.fetch = (() => {
      count++;
      return Promise.reject(new Error("no network in this test"));
    }) as unknown as typeof globalThis.fetch;
    try {
      await claimAndComplete();
    } finally {
      globalThis.fetch = realFetch;
    }
    return count;
  }

  it("a file with only an address or only a token sends nothing: only an address", async () => {
    assert.equal(await sends(`- **API URL:** \`${apiUrl}\`\n`), 0);
  });

  it("a file with only an address or only a token sends nothing: only a token", async () => {
    assert.equal(await sends(`- **API Token:** \`${TOKEN}\`\n`), 0);
  });

  it("a claim and completion with no .stride_auth.md sends nothing", async () => {
    assert.equal(await sends(null), 0);
  });

  it("an http address that is not this computer sends nothing", async () => {
    assert.equal(await sends(authText("http://stride.example.com")), 0);
  });

  it("a project with no .stride_auth.md and no .stride folder sends nothing and prints nothing", async () => {
    put("a.txt", "one\n");
    const printed: string[] = [];
    const realFetch = globalThis.fetch;
    const { write: realOut } = process.stdout;
    const { write: realErr } = process.stderr;
    // The test runner reports through stdout too, as bytes: those are passed on.
    const spy = ((data: string | Uint8Array) =>
      typeof data === "string" ? printed.push(data) > 0 : realOut.call(process.stdout, data)) as typeof process.stdout.write;
    let count = 0;
    let shown = "";
    globalThis.fetch = (() => {
      count++;
      return Promise.reject(new Error("no network in this test"));
    }) as unknown as typeof globalThis.fetch;
    process.stdout.write = spy;
    process.stderr.write = spy;
    try {
      shown = await bash("ls", "a.txt");
    } finally {
      process.stdout.write = realOut;
      process.stderr.write = realErr;
      globalThis.fetch = realFetch;
    }
    assert.deepEqual([count, shown, printed], [0, "a.txt", []]);
    assert.deepEqual(readdirSync(root), ["a.txt"]);
  });

  it("the env cache a claim writes replaces a link", async () => {
    project(authText(apiUrl));
    symlinkSync(outside, join(root, ".stride-env-cache"));
    // Only the result, so the links are not cleared before the command first.
    await hooks["tool.execute.after"](...v1After(CLAIM_CMD, claimReply));
    await settle();
    assert.equal(readFileSync(outside, "utf8"), OUTSIDE_TEXT);
    assert.match(readFileSync(join(root, ".stride-env-cache"), "utf8"), /"TASK_CLAIM_ID": "777"/);
  });

  it("the changed-files snapshot a completion writes replaces a link", async () => {
    respond = (line) => ({ status: line.startsWith("PUT") ? 500 : 200, body: "{}" }); // a failed upload keeps it
    project(authText(apiUrl));
    await bash(CLAIM_CMD, claimReply);
    symlinkSync(outside, join(root, ".stride-changed-files.json"));
    await bash(COMPLETE_CMD, completeReply);
    assert.equal(readFileSync(outside, "utf8"), OUTSIDE_TEXT);
    assert.ok(lstatSync(join(root, ".stride-changed-files.json")).isFile());
  });

  it("a claim with a .stride that is a link says so and writes nothing there", async () => {
    project(authText(apiUrl));
    const target = join(top, "target");
    mkdirSync(target);
    symlinkSync(target, join(root, ".stride"));
    const printed: string[] = [];
    const { write } = process.stderr;
    process.stderr.write = ((text: string) => printed.push(String(text)) > 0) as typeof process.stderr.write;
    try {
      await bash(CLAIM_CMD, claimReply);
    } finally {
      process.stderr.write = write;
    }
    assert.ok(printed.some((t) => t.startsWith("stride: .stride is a link, so it is not used")));
    assert.deepEqual(readdirSync(target), []);
    assert.deepEqual(requests.filter((r) => r.line.includes("/activity") || r.line.includes("/signal")), []);
  });

  it("a link in .stride is gone before the agent's own command can write through it", async () => {
    project(authText(apiUrl));
    mkdirSync(join(root, ".stride"));
    symlinkSync(outside, join(root, ".stride", ".last-api-response.json"));
    await hooks["tool.execute.before"](...v1Before(COMPLETE_CMD));
    assert.equal(existsSync(join(root, ".stride", ".last-api-response.json")), false);
    assert.equal(readFileSync(outside, "utf8"), OUTSIDE_TEXT);
  });

  it("no request with the token follows a redirect", async () => {
    respond = (line) =>
      line.endsWith("/landed") ? { status: 200, body: "{}" } : { status: 307, body: "", location: `${apiUrl}/landed` };
    assert.equal(await putChangedFiles(apiUrl, TOKEN, "42", []), 307);
    await getAfterGoalStatus(apiUrl, TOKEN, "42");
    put(".stride_auth.md", authText(apiUrl));
    const completed_at = new Date().toISOString().replace(/\.\d+Z$/, "Z");
    await writeLoopState(root, { identifier: "W42", needs_review: false, completed_at, session_id: "s" });
    await decideAdvisoryContinuation({ projectDir: root, sessionId: "s", fetch, env: { STRIDE_OPENCODE_ADVISORY: "1" } });
    assert.equal(requests.length, 3);
    assert.deepEqual(requests.filter((r) => r.line.endsWith("/landed")), []);
  });
});
