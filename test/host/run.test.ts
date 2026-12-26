// Tests of the host test's own runner (W3385): that it fails when it should,
// and leaves nothing behind. They download nothing and start no OpenCode; a
// small shell script stands in for it. The real run is `bun run test:host`.
import { afterEach, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startModelServer } from "./model-server";
import { launch, ProcessTracker } from "./processes";
import { allPassed, CHECKS, checkRuns, loadErrors, main, PASSING_FLOW, REFUSED_FLOW, WAITS, type HostRun, type Options } from "./run";
import { childEnv, GATE_TEXT, hostConfig, makeFolders, pinnedRelease, RELEASES, startOutsideRecorder, type Host, type Release } from "./setup";
import { startStrideServer, TOKEN } from "./stride-server";

setDefaultTimeout(30_000);

/** What the tests write, outside the runner's folder. */
let files: string;
/** The temporary folder the runner works in. It must be empty again after each run. */
let work: string;
let savedTmp: string | undefined;

beforeEach(() => {
  files = mkdtempSync(join(tmpdir(), "host-runner-test-"));
  work = join(files, "work");
  mkdirSync(work);
  savedTmp = process.env.TMPDIR;
  process.env.TMPDIR = work;
});

afterEach(() => {
  if (savedTmp === undefined) delete process.env.TMPDIR;
  else process.env.TMPDIR = savedTmp;
  for (const pid of pids()) if (alive(pid)) process.kill(pid, "SIGKILL");
  rmSync(files, { recursive: true, force: true });
});

const pidFile = () => join(files, "pids");
const pids = () => (existsSync(pidFile()) ? readFileSync(pidFile(), "utf8").trim().split("\n").map(Number) : []);
/** False also for a process that has ended and waits for its parent to notice. */
const alive = (pid: number) => /^[^Z]/.test(spawnSync("ps", ["-o", "stat=", "-p", String(pid)], { encoding: "utf8" }).stdout.trim());

const sha256 = (file: string) => createHash("sha256").update(readFileSync(file)).digest("hex");

/** An archive that holds `content` as the file `name`, as a release of `version`. */
function archive(host: Host, content: string, name = "opencode", version = RELEASES[host].version): Release {
  const dir = mkdtempSync(join(files, "release-"));
  writeFileSync(join(dir, name), content);
  chmodSync(join(dir, name), 0o755);
  const file = join(dir, "release.tar.gz");
  spawnSync("tar", ["-czf", file, "-C", dir, name]);
  return { version, url: `file://${file}`, sha256: sha256(file) };
}

/** A program that answers --version like OpenCode and does `body` for anything else. */
const stub = (host: Host, body: string, version = RELEASES[host].version) =>
  `#!/bin/sh\nif [ "$1" = --version ]; then echo ${version}; exit 0; fi\n${body}\n`;

const stubs = (body: string) => (host: Host) => archive(host, stub(host, body));

async function run(options: Options) {
  const lines: string[] = [];
  const passed = await main({ limits: { script: 10_000, grace: 200 }, print: (line) => lines.push(line), ...options });
  return { passed, output: lines.join("\n") };
}

/** Serves `answer` on 127.0.0.1 while `use` runs. */
async function serving<T>(answer: () => Response | Promise<Response>, use: (url: string) => Promise<T>): Promise<T> {
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: answer });
  try {
    return await use(`http://127.0.0.1:${server.port}/opencode.tar.gz`);
  } finally {
    // Not awaited: it would wait for ever for an answer that never comes.
    void server.stop(true);
  }
}

/** A shell line that starts something that runs for ever in a process group of its own, and notes its pid. */
const leaveBehind = (command = "sleep 300") => `set -m; (${command}) & echo $! >> ${pidFile()}`;

describe("OpenCode cannot be downloaded or started", () => {
  test("host runner: a missing OpenCode fails with a clear message and never counts as a pass", async () => {
    await serving(
      () => new Response("gone", { status: 404 }),
      async (url) => {
        const { passed, output } = await run({ releaseFor: (host) => ({ ...pinnedRelease(host), url }) });
        expect(passed).toBe(false);
        for (const host of ["V1", "V2"] as const) {
          expect(output).toContain(`FAIL  ${CHECKS.starts(host)}`);
          expect(output).toContain(`OpenCode ${RELEASES[host].version} could not be downloaded from ${url}: the server answered 404`);
        }
        expect(output).not.toContain("pass  ");
      },
    );
    expect(readdirSync(work)).toEqual([]);
  });

  test("host runner: a download that never answers is stopped at its limit", async () => {
    await serving(
      () => new Promise<Response>(() => {}),
      async (url) => {
        const { passed, output } = await run({
          releaseFor: (host) => ({ ...pinnedRelease(host), url }),
          limits: { download: 200 },
        });
        expect(passed).toBe(false);
        // The words of our limit; the server's own idle limit closes the connection instead.
        expect(output).toMatch(/could not be downloaded from .*: The operation timed out/);
      },
    );
  });

  test("host runner: a download with another checksum is refused before it is unpacked", async () => {
    const started = join(files, "started");
    const releaseFor = (host: Host) => ({ ...archive(host, `#!/bin/sh\ntouch ${started}\n`), sha256: "0".repeat(64) });
    const { passed, output } = await run({ releaseFor });
    expect(passed).toBe(false);
    expect(output).toContain(`not the pinned ${"0".repeat(64)}; it was not unpacked`);
    expect(existsSync(started)).toBe(false);
  });

  test("host runner: an archive without OpenCode fails and says what it holds", async () => {
    const { passed, output } = await run({ releaseFor: (host) => archive(host, "hello", "readme.txt") });
    expect(passed).toBe(false);
    expect(output).toContain("holds no file named opencode; it holds: readme.txt");
  });

  test("host runner: a file that is no archive fails", async () => {
    const file = join(files, "broken.tar.gz");
    writeFileSync(file, "not an archive");
    const releaseFor = (host: Host) => ({ ...pinnedRelease(host), url: `file://${file}`, sha256: sha256(file) });
    const { passed, output } = await run({ releaseFor });
    expect(passed).toBe(false);
    expect(output).toContain("could not be unpacked");
  });

  test("host runner: an OpenCode that does not start fails", async () => {
    const { passed, output } = await run({ releaseFor: (host) => archive(host, "#!/bin/sh\necho no such library\nexit 6\n") });
    expect(passed).toBe(false);
    expect(output).toContain("does not start: --version exited with 6: no such library");
  });

  test.each(["1.18.0", "11.19.6", "1.19.60"])("host runner: an OpenCode that says it is %s is refused", async (said) => {
    const { passed, output } = await run({ releaseFor: (host) => archive(host, stub(host, "exit 0", said)) });
    expect(passed).toBe(false);
    expect(output).toContain(`expected OpenCode 1.19.6, but it says it is "${said}"`);
  });

  test("host runner: a platform without a pinned release fails", () => {
    expect(() => pinnedRelease("V2", "win32-x64")).toThrow("no OpenCode 2.6.7 is pinned for win32-x64");
  });

  test("host runner: a V1 that does not start does not hide V2, and the run still fails", async () => {
    const { passed, output } = await run({
      releaseFor: (host) => archive(host, host === "V1" ? "#!/bin/sh\nexit 1\n" : stub(host, "exit 0")),
    });
    expect(passed).toBe(false);
    expect(output).toContain(`FAIL  ${CHECKS.starts("V1")}`);
    expect(output).toContain(`pass  ${CHECKS.starts("V2")}`);
    expect(output).toContain(`FAIL  ${CHECKS.lifecycle("V2")}`);
  });
});

describe("the plugin fails to load", () => {
  test("host runner: a load error in OpenCode's log fails the run", async () => {
    const line = 'level=ERROR message="failed to load plugin" path=file:///plugin error="boom"';
    const { passed, output } = await run({ releaseFor: stubs(`echo '${line}'`) });
    expect(passed).toBe(false);
    expect(output).toContain(`FAIL  ${CHECKS.loads("V1")}\n        ${line}`);
    expect(output).toContain(`FAIL  ${CHECKS.loads("V2")}\n        ${line}`);
  });

  test("host runner: a load error that is only in OpenCode's log file fails the run", async () => {
    const log = 'mkdir -p "$XDG_DATA_HOME/opencode/log"; echo "failed to load plugin x" > "$XDG_DATA_HOME/opencode/log/opencode.log"';
    const { passed, output } = await run({ releaseFor: stubs(log) });
    expect(passed).toBe(false);
    expect(output).toContain(`FAIL  ${CHECKS.loads("V1")}\n        failed to load plugin x`);
  });

  test.each([
    "Failed to install plugin x",
    "failed to reload plugins",
    "Plugin x skipped: not compatible",
    "configured plugin path must be a directory",
    "disabled plugin after transform failure",
    "duplicate plugin id stride",
  ])("host runner: the log line %p is a load error", (line) => {
    expect(loadErrors(`a\n${line}\nb`)).toEqual([line]);
  });

  test.each(["failed to load internal plugin", "background dependency install failed", 'msg="loading plugin" id=/x'])(
    "host runner: the log line %p is no load error of ours",
    (line) => expect(loadErrors(line)).toEqual([]),
  );

  test("host runner: a load error that is in the output and in the log file is told once", () => {
    expect(loadErrors("failed to load plugin x\nfailed to load plugin x")).toEqual(["failed to load plugin x"]);
  });
});

describe("OpenCode never finishes", () => {
  test("host runner: a run past its time limit is stopped with everything it started", async () => {
    const body = `echo $$ >> ${pidFile()}\n${leaveBehind()}\nsleep 300`;
    const { passed, output } = await run({ releaseFor: stubs(body), limits: { script: 1500, grace: 200 } });
    expect(passed).toBe(false);
    expect(output).toContain("OpenCode did not finish within its time limit and was stopped");
    expect(pids()).toHaveLength(12);
    expect(pids().filter(alive)).toEqual([]);
    expect(readdirSync(work)).toEqual([]);
  });

  test("host runner: a process that ignores TERM is killed", async () => {
    const body = `${leaveBehind("trap '' TERM; while :; do sleep 1; done")}\nsleep 300`;
    await run({ releaseFor: stubs(body), limits: { script: 1500, grace: 200 } });
    expect(pids()).toHaveLength(6);
    expect(pids().filter(alive)).toEqual([]);
  });

  test("host runner: a process left behind by an OpenCode that ended is stopped", async () => {
    await run({ releaseFor: stubs(`${leaveBehind()}\nsleep 0.6`) });
    expect(pids()).toHaveLength(6);
    expect(pids().filter(alive)).toEqual([]);
  });

  test("host runner: an OpenCode whose --version never answers is stopped", async () => {
    const program = `#!/bin/sh\necho $$ >> ${pidFile()}\nsleep 300\n`;
    const { passed, output } = await run({ releaseFor: (host) => archive(host, program), limits: { version: 500, grace: 300 } });
    expect(passed).toBe(false);
    expect(output).toContain("did not answer --version in time");
    expect(pids().filter(alive)).toEqual([]);
  });

  test("host runner: a program that ended is no longer known by its pid alone", async () => {
    const tracker = new ProcessTracker(work, 200);
    const known: number[] = [];
    const stop = tracker.stop.bind(tracker);
    tracker.stop = () => (known.push(tracker.launched.size), stop());
    const options = { cwd: work, env: {}, logFile: join(work, "log"), signal: new AbortController().signal, tracker };
    await launch(["/bin/sh", "-c", "exit 0"], { ...options, limitMs: 5000 });
    await launch(["/bin/sh", "-c", "exec sleep 300"], { ...options, limitMs: 300 });
    expect(known).toEqual([0, 1]);
  });

  test.each([
    ["at once", "exit 0"],
    ["at once from a folder further down", "mkdir -p deep/er && cd deep/er && ORPHAN"],
  ])("host runner: a process that loses its parent %s is stopped", async (_when, more) => {
    // No look falls between its start and its parent's end, and nothing in its command names the run.
    const orphan = `(sleep 300 & echo $! >> ${pidFile()})`;
    await run({ releaseFor: stubs(more.includes("ORPHAN") ? more.replace("ORPHAN", orphan) : `${orphan}\n${more}`) });
    expect(pids()).toHaveLength(6);
    expect(pids().filter(alive)).toEqual([]);
  });

  test("host runner: a process in a folder whose name only starts the same is left alone", async () => {
    const beside = `${work}-beside`;
    mkdirSync(beside);
    const other = spawn("sleep", ["300"], { cwd: beside, detached: true, stdio: "ignore" });
    try {
      await new ProcessTracker(work, 200).stop();
      expect(alive(other.pid!)).toBe(true);
    } finally {
      other.kill("SIGKILL");
    }
  });

  test("host runner: a process the run did not start is left alone", async () => {
    const other = spawn("sleep", ["300"], { detached: true, stdio: "ignore" });
    try {
      await run({ releaseFor: stubs(`${leaveBehind()}\nsleep 300`), limits: { script: 1500, grace: 300 } });
      expect(alive(other.pid!)).toBe(true);
    } finally {
      other.kill("SIGKILL");
    }
  });
});

describe("clean-up after a failure", () => {
  test("host runner: a throw in the middle of a run removes the temporary folder", async () => {
    const print = () => {
      throw new Error("the terminal is gone");
    };
    await expect(main({ releaseFor: stubs("exit 0"), print })).rejects.toThrow("the terminal is gone");
    expect(readdirSync(work)).toEqual([]);
  });

  test.each([
    ["SIGINT", 130],
    ["SIGTERM", 143],
  ] as const)("host runner: %s stops everything and removes the temporary folder", async (signal, code) => {
    const releases = Object.fromEntries((["V1", "V2"] as const).map((host) => [host, stubs(`${leaveBehind()}\nsleep 300`)(host)]));
    const script = join(files, "command.ts");
    writeFileSync(
      script,
      `import { runAsCommand } from ${JSON.stringify(join(import.meta.dir, "run.ts"))};
       const releases = ${JSON.stringify(releases)};
       await runAsCommand({ releaseFor: (host) => releases[host], limits: { grace: 300 } });`,
    );
    const command = spawn(process.execPath, [script], { env: { ...process.env, TMPDIR: work }, stdio: "ignore" });
    const ended = new Promise((resolve) => command.once("exit", resolve));
    while (pids().length === 0) await Bun.sleep(50);
    command.kill(signal);
    expect(await ended).toBe(code);
    expect(pids().filter(alive)).toEqual([]);
    expect(readdirSync(work)).toEqual([]);
  });

  test("host runner: a program that does not end by itself is stopped when its driver is done or fails", async () => {
    const options = { cwd: work, env: {}, logFile: join(work, "log"), limitMs: 5000, signal: new AbortController().signal };
    const started = (drive: (signal: AbortSignal) => Promise<void>) =>
      launch(["/bin/sh", "-c", `echo $$ >> ${pidFile()}; exec sleep 300`], { ...options, tracker: new ProcessTracker(work, 200), drive });
    const running = async () => {
      while (pids().length === 0) await Bun.sleep(20);
    };
    expect(await started(running)).toEqual({ code: 0, timedOut: false });
    await expect(started(() => running().then(() => Promise.reject(new Error("no answer"))))).rejects.toThrow("no answer");
    expect(pids().filter(alive)).toEqual([]);
  });

  test("host runner: a driver is told when its program is over", async () => {
    const options = { cwd: work, env: {}, logFile: join(work, "log"), limitMs: 5000, signal: new AbortController().signal };
    let told: AbortSignal | undefined;
    const drive = (signal: AbortSignal) => ((told = signal), new Promise<void>(() => {}));
    expect(await launch(["/bin/sh", "-c", "exit 3"], { ...options, tracker: new ProcessTracker(work, 200), drive })).toEqual({ code: 3, timedOut: false });
    expect(told?.aborted).toBe(true);
  });

  test("host runner: a stopped run starts nothing more", async () => {
    const stopped = AbortSignal.abort(new Error("stopped"));
    const options = { cwd: files, env: {}, logFile: join(files, "log"), limitMs: 1000, signal: stopped, tracker: new ProcessTracker(work) };
    await expect(launch(["/usr/bin/touch", join(files, "started")], options)).rejects.toThrow("stopped");
    expect(existsSync(join(files, "started"))).toBe(false);
  });
});

describe("isolation", () => {
  test("host runner: OpenCode's environment holds nothing of the user's", () => {
    const names = ["OPENCODE_CONFIG", "STRIDE_API_TOKEN", "STRIDE_HOOKS_ACTIVE", "GITHUB_TOKEN"];
    const saved = names.map((name) => process.env[name]);
    for (const name of names) process.env[name] = "of the user";
    try {
      const env = childEnv(makeFolders(join(files, "root")), "http://127.0.0.1:9");
      expect(names.filter((name) => name in env)).toEqual([]);
      expect(Object.values(env)).not.toContain("of the user");
      for (const name of ["HOME", "TMPDIR", "XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_STATE_HOME", "XDG_CACHE_HOME"]) {
        expect(env[name]).toStartWith(join(files, "root"));
      }
    } finally {
      names.forEach((name, i) => (saved[i] === undefined ? delete process.env[name] : (process.env[name] = saved[i])));
    }
  });

  test("host runner: a call to the outside is refused and noted, and a local one is not", async () => {
    const recorder = await startOutsideRecorder();
    const stride = startStrideServer();
    try {
      const env = childEnv(makeFolders(join(files, "root")), recorder.url);
      const curl = async (url: string) => {
        const command = Bun.spawn(["curl", "-sS", "-m", "5", url], { env, stdout: "pipe", stderr: "ignore" });
        return { text: await new Response(command.stdout).text(), code: await command.exited };
      };
      expect((await curl("https://example.invalid/a")).code).not.toBe(0);
      await curl("http://plain.invalid/b?c=d");
      expect((await curl(`${stride.url}/api/tasks/4242/after_goal_status`)).text).toBe('{"after_goal_armed":false}');
      expect(recorder.calls).toEqual(["example.invalid:443", "plain.invalid"]);
    } finally {
      await Promise.all([recorder.stop(), stride.stop()]);
    }
  });

  test("host runner: each version's configuration names the plugin and the local model its own way", () => {
    const v1 = hostConfig("V1", "/a plugin", "http://127.0.0.1:1/v1") as any;
    const v2 = hostConfig("V2", "/a plugin", "http://127.0.0.1:1/v1") as any;
    expect(v1.plugin).toEqual(["file:///a%20plugin"]);
    expect(v1.provider.fake.options.baseURL).toBe("http://127.0.0.1:1/v1");
    expect(v2.plugins).toEqual(["file:///a%20plugin"]);
    expect(v2.providers.fake.settings.baseURL).toBe("http://127.0.0.1:1/v1");
  });
});

describe("the checks", () => {
  const passing: HostRun = {
    exitCode: 0,
    timedOut: false,
    flow: PASSING_FLOW,
    uploads: [
      {
        authorization: `Bearer ${TOKEN}`,
        files: [
          { path: "b.txt", diff: "+new" },
          { path: "a.txt", diff: "+two" },
        ],
        late: false,
      },
    ],
    waits: [],
    results: ["1.2.3\n", "{}", "(no output)", "{}"],
    finished: true,
    offered: ["bash"],
    outsideCalls: [],
    unknownRequests: [],
    log: "msg=ready",
  };
  const refused: HostRun = { ...passing, flow: REFUSED_FLOW, results: ["1.2.3\n", "{}", "(no output)", `Error: ${GATE_TEXT}`] };
  const asking: HostRun = { ...passing, flow: PASSING_FLOW.slice(0, 2), uploads: [], waits: WAITS };
  const runs = { passing, refused, asking };
  const starts = (["V1", "V2"] as const).map((host) => ({ name: CHECKS.starts(host), ok: true }));
  const every = () => [...starts, ...checkRuns("V1", runs, "1.2.3"), ...checkRuns("V2", runs, "1.2.3")];
  const failed = (pass: Partial<HostRun>, refuse: Partial<HostRun> = {}, ask: Partial<HostRun> = {}) =>
    checkRuns("V2", { passing: { ...passing, ...pass }, refused: { ...refused, ...refuse }, asking: { ...asking, ...ask } }, "1.2.3")
      .filter((check) => !check.ok)
      .map((check) => check.name);

  test("host runner: a run in which everything happened passes", () => {
    expect(every().filter((check) => !check.ok)).toEqual([]);
    expect(allPassed(every())).toBe(true);
  });

  test("host runner: a check that is missing or failed is no pass", () => {
    expect(allPassed([])).toBe(false);
    for (const [i, check] of every().entries()) {
      expect(allPassed(every().toSpliced(i, 1))).toBe(false);
      expect(allPassed(every().with(i, { ...check, ok: false }))).toBe(false);
    }
  });

  const { loads, active, lifecycle, refusal, upload, waits, outside } = CHECKS;
  const [first] = passing.uploads;
  test.each<[string, Partial<HostRun>, Partial<HostRun>, ((host: Host) => string)[]]>([
    ["a section that did not run", { flow: PASSING_FLOW.toSpliced(1, 1) }, {}, [lifecycle]],
    ["a section that ran twice", { flow: PASSING_FLOW.toSpliced(1, 0, PASSING_FLOW[1]) }, {}, [lifecycle]],
    ["sections in another order", { flow: PASSING_FLOW.toReversed() }, {}, [lifecycle]],
    ["an OpenCode that failed", { exitCode: 1 }, {}, [lifecycle]],
    ["an OpenCode that was stopped", { timedOut: true, exitCode: null }, {}, [lifecycle]],
    ["a script that stopped early", { finished: false }, {}, [lifecycle]],
    ["a request nothing answers", { unknownRequests: ["GET /x"] }, {}, [lifecycle]],
    ["no upload", { uploads: [] }, {}, [upload]],
    ["an upload after the completion", { uploads: [{ ...first, late: true }] }, {}, [upload]],
    ["an upload with another token", { uploads: [{ ...first, authorization: null }] }, {}, [upload]],
    ["an upload without a file", { uploads: [{ ...first, files: first.files.slice(1) }] }, {}, [upload]],
    ["an upload with a file too many", { uploads: [{ ...first, files: [...first.files, { path: "c.txt", diff: "+c" }] }] }, {}, [upload]],
    ["an upload with empty diffs", { uploads: [{ ...first, files: first.files.map((f) => ({ ...f, diff: "" })) }] }, {}, [upload]],
    ["another plugin version", { results: ["1.2.2\n"] }, {}, [active]],
    ["no variable, and nothing in the log", { results: ["(no output)"] }, {}, [loads, active]],
    ["no command at all", { results: [] }, {}, [loads, active]],
    ["a load error", { log: "failed to load plugin" }, {}, [loads]],
    ["a call to the outside", { outsideCalls: ["example.com:443"] }, {}, [outside]],
    ["a call to the outside in the second run", {}, { outsideCalls: ["example.com:443"] }, [outside]],
    ["a completion that was sent all the same", {}, { flow: PASSING_FLOW.slice(0, 4) }, [refusal]],
    ["a completion the agent never tried", {}, { results: refused.results.slice(0, 3), finished: false }, [refusal]],
    ["a refused run that had to be stopped", {}, { timedOut: true }, [refusal]],
    ["a refusal without after_doing's text", {}, { results: refused.results.with(3, "Error") }, [refusal]],
  ])("host runner: %s fails its check", (_, pass, refuse, names) => {
    expect(failed(pass, refuse)).toEqual(names.map((name) => name("V2")));
  });

  test.each<[string, Partial<HostRun>, ((host: Host) => string)[]]>([
    ["no waiting signal", { waits: [] }, [waits]],
    ["a wait without its end", { waits: WAITS.slice(0, 3) }, [waits]],
    ["a start that was sent twice", { waits: WAITS.toSpliced(1, 0, WAITS[0]) }, [waits]],
    ["a question reported as a permission prompt", { waits: WAITS.with(2, WAITS[0]) }, [waits]],
    ["prompts that nobody could answer", { timedOut: true, exitCode: null }, [waits]],
    ["a script with prompts that stopped early", { finished: false }, [waits]],
    ["a call to the outside in the run with prompts", { outsideCalls: ["example.com:443"] }, [outside]],
  ])("host runner: %s fails its check", (_, ask, names) => {
    expect(failed({}, {}, ask)).toEqual(names.map((name) => name("V2")));
  });
});

describe("the stand-in servers", () => {
  const ask = async (url: string, tools: string[], messages: object[]) => {
    const body = JSON.stringify({ messages, tools: tools.map((name) => ({ type: "function", function: { name } })) });
    return (await fetch(`${url}/chat/completions`, { method: "POST", body })).text();
  };

  test("host runner: the model asks for each command in turn, with the tool its host has", async () => {
    const model = startModelServer(["echo one", "echo two"]);
    try {
      const user = { role: "user", content: "Work the task" };
      const result = (content: unknown) => ({ role: "tool", content });
      expect(await ask(model.url, [], [user])).not.toContain("tool_calls");
      expect(await ask(model.url, ["read", "bash"], [user])).toMatch(/"name":"bash".*echo one/);
      expect(await ask(model.url, ["shell"], [user, result("1")])).toMatch(/"name":"shell".*echo two/);
      expect(model.finished()).toBe(false);
      const parts = [{ type: "text", text: "2" }, { type: "text", text: "Exit code: 1" }];
      expect(await ask(model.url, ["shell"], [user, result("1"), result(parts)])).toContain("finished");
      expect(model.finished()).toBe(true);
      expect(model.results).toEqual(["1", "2\nExit code: 1"]);
    } finally {
      await model.stop();
    }
  });

  test("host runner: the model asks a question with the question tool", async () => {
    const questions = [{ question: "Go on?" }];
    const model = startModelServer([{ questions }]);
    try {
      const said = await ask(model.url, ["bash", "question"], []);
      expect(said).toContain('"name":"question"');
      expect(said).toContain(JSON.stringify(JSON.stringify({ questions })));
    } finally {
      await model.stop();
    }
  });

  test("host runner: a host that offers no shell tool, or uses another address, is noted", async () => {
    const model = startModelServer(["echo one"]);
    try {
      await ask(model.url, ["read"], []);
      expect(model.offered).toEqual(["read"]);
      expect((await fetch(`${model.url}/responses`, { method: "POST" })).status).toBe(404);
      expect(model.unknown).toEqual(["POST /v1/responses"]);
      expect(model.finished()).toBe(false);
    } finally {
      await model.stop();
    }
  });

  test("host runner: the Stride server reads the upload and keeps other requests out of the order", async () => {
    const stride = startStrideServer();
    try {
      const send = (method: string, path: string, body = "{}") =>
        fetch(stride.url + path, { method, body, headers: { authorization: "Bearer x" } });
      const uploaded = [{ path: "a.txt", diff: "+é" }];
      const data = Buffer.from(JSON.stringify(uploaded)).toString("base64");
      const upload = JSON.stringify({ changed_files: { encoding: "base64", data } });
      await send("POST", "/api/tasks/claim");
      await send("POST", "/api/tasks/4242/activity");
      const wait = (state: string, kind?: string) => ({ events: [{ step: "user_wait", state, kind }] });
      for (const body of [wait("started", "question"), { events: [{ step: "heartbeat" }] }, wait("finished")]) {
        await send("POST", "/api/tasks/4242/activity", JSON.stringify(body));
      }
      expect(stride.waits).toEqual(["started question", "finished"]);
      await send("PUT", "/api/tasks/4242/changed_files", upload);
      await send("PATCH", "/api/tasks/4242/complete");
      await send("PUT", "/api/tasks/4242/changed_files", upload);
      expect((await send("POST", "/api/nothing")).status).toBe(404);
      expect(stride.flow).toEqual(["claim", "complete"]);
      expect(stride.uploads).toEqual([
        { authorization: "Bearer x", files: uploaded, late: false },
        { authorization: "Bearer x", files: uploaded, late: true },
      ]);
      expect(stride.unknown).toEqual(["POST /api/nothing"]);
    } finally {
      await stride.stop();
    }
  });
});
