// One claim, completion and review run through the plugin as OpenCode V1 calls
// it, written down step by step: every request, the text a step threw, the tool
// result, stdout and stderr, the prompts, and every file that changed. (W3381)
// v1-lifecycle.json is what version 398f7ab gave, the last one before the hook
// logic was separated from V1's payload shapes. Any difference is a change of
// behaviour.
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { v1After, v1AfterArgs, v1Before, v1BeforeArgs, v1PluginInput } from "./v1-payloads";

type Hook = (input: unknown, output?: unknown) => Promise<void>;
type Hooks = Record<"tool.execute.before" | "tool.execute.after" | "event", Hook>;
export type Server = (input: unknown) => Promise<Hooks>;

interface Request {
  method: string;
  url: string;
  headers: unknown;
  body: unknown;
}

export interface Step {
  name: string;
  requests: Request[];
  thrown: string | null;
  result: unknown;
  stdout: string;
  stderr: string;
  prompts: unknown[];
  files: Record<string, string | null>;
}

const API = "https://stride.test";
const ENV: Record<string, string | undefined> = {
  STRIDE_OPENCODE_VERSION_CHECK: undefined,
  STRIDE_OPENCODE_ADVISORY: "1",
  STRIDE_OPENCODE_ADVISORY_MAX: undefined,
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_AUTHOR_DATE: "2026-01-01T00:00:00Z",
  GIT_COMMITTER_DATE: "2026-01-01T00:00:00Z",
};

/** A section line that logs which hook ran and what it was given. */
const LOG = `echo "$HOOK_NAME task=$TASK_IDENTIFIER goal=$GOAL_ID title=$TASK_TITLE column=$COLUMN_NAME" >> log.txt`;
const section = (name: string, ...lines: string[]) => `## ${name}\n\n\`\`\`bash\n${lines.join("\n")}\n\`\`\`\n`;
const STRIDE_MD = [
  section("before_doing", LOG),
  section("after_doing", LOG, "test -f ready.txt || { echo checked; echo 'not ready' >&2; exit 3; }"),
  section("before_review", LOG, "test ! -f broken.txt || exit 4"),
  section("after_review", LOG),
  section("after_goal", LOG),
].join("\n");

const CLAIM = `curl -sS -X POST ${API}/api/tasks/claim -d '{}'`;
const COMPLETE = (id: number) => `curl -sS -X PATCH ${API}/api/tasks/${id}/complete -d @p.json`;
const REVIEWED = (id: number) => `curl -sS -X PATCH ${API}/api/tasks/${id}/mark_reviewed -d '{}'`;

const task = (id: number, more: object = {}) => ({
  id,
  identifier: `W${id}`,
  title: `Title ${id}; echo $HOME`,
  status: "in_progress",
  complexity: "small",
  needs_review: true,
  ...more,
});
const ATTACHMENT = {
  id: 5,
  filename: "notes.txt",
  content_type: "text/plain",
  byte_size: 5,
  sha256: "ab5aa97074c454a0632057e704220d9a6678fbf773a0a5806fc09b8173b07309", // of "notes"
  download_url: "/api/tasks/41/attachments/5",
};
const claimReply = (id: number, more: object = {}) =>
  JSON.stringify({
    data: task(id, more),
    hook: { name: "before_doing", env: { TASK_ID: `${id}`, COLUMN_NAME: "Doing", HOOK_NAME: "before_doing" } },
    claim_id: id + 700,
  });
const doneReply = (id: number, needsReview: boolean, ...hooks: object[]) =>
  JSON.stringify({ data: task(id, { status: "completed", needs_review: needsReview }), hooks });

/** Files under `root` outside .git, by relative path. */
function readTree(root: string, dir = root, files: Record<string, string> = {}): Record<string, string> {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === ".git") continue;
    const path = join(dir, entry.name);
    if (entry.isDirectory()) readTree(root, path, files);
    else files[relative(root, path)] = readFileSync(path, "utf8");
  }
  return files;
}

function changes(before: Record<string, string>, after: Record<string, string>) {
  const names = [...new Set([...Object.keys(before), ...Object.keys(after)])].sort();
  return Object.fromEntries(names.filter((n) => before[n] !== after[n]).map((n) => [n, after[n] ?? null]));
}

/** The changed_files upload's body is base64; everything else is JSON or empty. */
function readBody(body: unknown): unknown {
  if (typeof body !== "string" || !body) return body ?? null;
  const parsed = JSON.parse(body) as { changed_files?: { data?: string } };
  const data = parsed.changed_files?.data;
  return data ? { changed_files: JSON.parse(Buffer.from(data, "base64").toString("utf8")) } : parsed;
}

/**
 * Runs the whole life of three tasks and returns what each step did. With
 * `hostEvents` false it leaves out the subagent steps and the session events,
 * for a host whose adapter does not report them.
 */
export async function runLifecycle(server: Server, { hostEvents = true } = {}): Promise<Step[]> {
  const root = mkdtempSync(join(tmpdir(), "stride-oc-life-"));
  const savedEnv = Object.fromEntries(Object.keys(ENV).map((k) => [k, process.env[k]]));
  const setEnv = (env: typeof ENV) => {
    for (const [k, v] of Object.entries(env)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  };
  const saved = {
    fetch: globalThis.fetch,
    stdout: process.stdout.write,
    stderr: process.stderr.write,
    error: console.error,
  };
  const steps: Step[] = [];
  let step: Step = { name: "", requests: [], thrown: null, result: null, stdout: "", stderr: "", prompts: [], files: {} };
  let clock = 1_800_000_000_000;
  let activity = 200;
  let upload = 200;

  const answer = (url: string): Response => {
    if (url.includes("api.github.com")) return Response.json({ tag_name: "v99.0.0" });
    if (url.endsWith("/changed_files")) return Response.json({}, { status: upload });
    if (url.endsWith("/after_goal_status")) {
      return Response.json({ after_goal_armed: true, goal_id: 9, env: { GOAL_TITLE: "G" } });
    }
    if (url.includes("/tasks/next")) return Response.json({ data: { identifier: "W77" } });
    if (url.includes("/attachments/")) return new Response("notes");
    if (activity === 409) return Response.json({ error: "claim_expired" }, { status: 409 });
    return Response.json({ accepted: 1, directive: null });
  };
  const fakeFetch = (async (url: string | URL | Request, init: RequestInit = {}) => {
    const method = init.method ?? "GET";
    step.requests.push({ method, url: String(url), headers: init.headers ?? null, body: readBody(init.body) });
    return answer(String(url));
  }) as typeof globalThis.fetch;
  const text = (chunk: unknown) => (typeof chunk === "string" ? chunk : Buffer.from(chunk as Uint8Array).toString("utf8"));

  const git = (...args: string[]) => {
    const run = Bun.spawnSync(["git", "-c", "user.name=t", "-c", "user.email=t@example.com", ...args], {
      cwd: root,
      env: process.env, // Bun gives a child the environment it started with, not this one
    });
    if (run.exitCode !== 0) throw new Error(run.stderr.toString());
  };

  try {
    setEnv(ENV);
    writeFileSync(join(root, ".stride.md"), STRIDE_MD);
    writeFileSync(join(root, ".stride_auth.md"), `- **API URL:** \`${API}\`\n- **API Token:** \`life_test_tok\`\n`);
    writeFileSync(join(root, "a.txt"), "one\n");
    git("init", "-q", "-b", "main");
    git("add", "a.txt", ".stride.md", ".stride_auth.md");
    git("commit", "-q", "-m", "start");
    mkdirSync(join(root, "sub"));

    globalThis.fetch = fakeFetch;
    process.stdout.write = ((c: unknown) => ((step.stdout += text(c)), true)) as typeof process.stdout.write;
    process.stderr.write = ((c: unknown) => ((step.stderr += text(c)), true)) as typeof process.stderr.write;
    console.error = (...args: unknown[]) => void (step.stderr += `${args.join(" ")}\n`);

    const promptAsync = async (o: unknown) => void step.prompts.push(o);
    let tree = readTree(root);
    let hooks = {} as Hooks;

    /** One step. `run` returns the tool result, which hooks change in place. */
    const record = async (name: string, run: () => Promise<unknown>) => {
      step = { name, requests: [], thrown: null, result: null, stdout: "", stderr: "", prompts: [], files: {} };
      clock += 61_000;
      try {
        step.result = structuredClone((await run()) ?? null);
      } catch (err) {
        step.thrown = (err as Error).message;
      }
      // The posts nobody waits for.
      for (let i = 0; i < 6; i++) await new Promise((r) => setTimeout(r, 5));
      const now = readTree(root);
      step.files = changes(tree, now);
      tree = now;
      steps.push(step);
    };
    const before = (name: string, pair: [unknown, unknown]) =>
      record(name, () => hooks["tool.execute.before"](...pair));
    const after = (name: string, pair: [unknown, unknown]) =>
      record(name, async () => (await hooks["tool.execute.after"](...pair), pair[1]));
    const event = async (name: string, type: string, properties: object) => {
      if (hostEvents) await record(name, () => hooks.event({ event: { type, properties } }));
    };

    const read = { tool: "read" };
    const agent = { tool: "task", callID: "call_agent" };
    const agentArgs = { subagent_type: "task-explorer", prompt: "secret prompt", description: "secret words" };

    await record("start", async () => {
      hooks = await server({
        ...v1PluginInput(root),
        client: { session: { promptAsync } },
        heartbeat: { fetch: fakeFetch, now: () => clock, env: {}, pluginVersion: "1.0.0" },
        // A fixed version, so that a release does not change the recording.
        versionCheck: {
          fetch: fakeFetch,
          readPackageJson: () => JSON.stringify({ name: "opencode-stride", version: "1.52.1" }),
        },
      });
    });
    await after("a read call carries the version notice", v1AfterArgs({ filePath: "a.txt" }, "one", read));
    await before("the gate refuses a protected skill", v1BeforeArgs({ name: "stride-claiming-tasks" }, { tool: "skill" }));
    await before("before the claim", v1Before(CLAIM));
    await after(
      "the claim, with other text around its reply",
      v1After(CLAIM, `listing\n${claimReply(41, { attachments: [ATTACHMENT] })}\ndone\n`),
    );
    if (hostEvents) {
      await before("a subagent starts", v1BeforeArgs(agentArgs, agent));
      await after("a subagent returns", v1AfterArgs(agentArgs, "found it", agent));
      await event("a child session", "session.created", { info: { id: "ses_child", parentID: "ses_v1fixture" } });
      await before("a call in the child session", v1BeforeArgs({ filePath: "a.txt" }, { ...read, sessionID: "ses_child" }));
    }
    writeFileSync(join(root, "a.txt"), "two\n");
    writeFileSync(join(root, "sub/new.txt"), "new\n");
    await before("a completion after_doing refuses", v1Before(COMPLETE(41)));
    writeFileSync(join(root, "ready.txt"), "");
    upload = 500;
    await before("a completion after_doing passes, its upload fails", v1Before(COMPLETE(41)));
    writeFileSync(join(root, "broken.txt"), "");
    await after(
      "the completion, held for review, with a failing before_review",
      v1After(COMPLETE(41), doneReply(41, true, { name: "before_review", env: { COLUMN_NAME: "Review" } })),
    );
    await event("idle while a review is owed", "session.idle", { sessionID: "ses_v1fixture" });
    await after(
      "the review, with after_goal in its reply",
      v1After(REVIEWED(41), doneReply(41, true, { name: "after_review", env: {} }, { name: "after_goal", env: { GOAL_ID: "9" } })),
    );
    rmSync(join(root, "broken.txt"));
    upload = 200;
    await after("a claim nobody can read", v1After(CLAIM, `{"data":{"id":42,"identifier":"W4`));
    await after("a refused claim", v1After(CLAIM, `{"error":"Task not available"}`));
    await after("a claim of a task without review", v1After(CLAIM, claimReply(43, { needs_review: false })));
    activity = 409;
    await before("the server says the claim is gone", v1BeforeArgs({ filePath: "a.txt" }, read));
    await after("the next result carries the stop notice", v1AfterArgs({ filePath: "a.txt" }, "two", read));
    activity = 200;
    await before("completing the task without review", v1Before(COMPLETE(43)));
    await after("a completion the server refused", v1After(COMPLETE(43), `{"error":"invalid"}`));
    await after("a completion whose reply was cut", v1After(COMPLETE(43), `{"data":{"id":43,`));
    await after("the completion; after_goal comes from the status request", v1After(COMPLETE(43), doneReply(43, false)));
    await event("idle with work waiting", "session.idle", { sessionID: "ses_v1fixture" });
    await event("idle again, the budget is spent", "session.idle", { sessionID: "ses_v1fixture" });
  } finally {
    globalThis.fetch = saved.fetch;
    process.stdout.write = saved.stdout;
    process.stderr.write = saved.stderr;
    console.error = saved.error;
    setEnv(savedEnv);
    rmSync(root, { recursive: true, force: true });
  }

  // What differs between two runs of the same code: the folder and the time.
  const masked = JSON.stringify(steps)
    .replaceAll(`/private${root}`, "<root>")
    .replaceAll(root, "<root>")
    .replace(/(duration_ms\\*":)\d+/g, "$10")
    .replace(/\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d+)?Z/g, "<time>");
  return JSON.parse(masked) as Step[];
}
