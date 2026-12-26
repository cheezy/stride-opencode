// Runs this plugin inside a real OpenCode V1 and a real OpenCode V2 (W3385):
//
//   bun run test:host
//
// The other tests call the plugin with payloads written by hand, which cannot
// show that OpenCode loads it or sends those payloads. This one downloads both
// pinned releases into a temporary folder and lets each work one task, against
// a model and a Stride API on 127.0.0.1. It uses no account and none of the
// user's settings, and it stops and removes everything it made. It is not part
// of `bun test`, because the downloads are about 180 MB.
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { constants, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { HOOKS_ACTIVE_ENV } from "../../src/hooks-active";
import { drive, PASSWORD_ENV, QUESTION } from "./drive";
import { startModelServer, type Step } from "./model-server";
import { launch, ProcessTracker } from "./processes";
import {
  childEnv,
  fetchRelease,
  GATE_TEXT,
  hostConfig,
  makeFolders,
  pinnedRelease,
  readLogs,
  startOutsideRecorder,
  writeConfig,
  writeProject,
  type Host,
  type Release,
} from "./setup";
import { startStrideServer, TASK, TOKEN, type Upload } from "./stride-server";

const REPO = resolve(import.meta.dir, "../..");
const HOSTS: Host[] = ["V1", "V2"];

export interface Check {
  name: string;
  ok: boolean;
  /** What was wrong. */
  detail?: string;
}

/** What one run of the script in one OpenCode left behind. */
export interface HostRun {
  /** The exit code; null when it was stopped at its time limit. */
  exitCode: number | null;
  timedOut: boolean;
  /** The claim, the completion and the sections, in the order they reached the Stride server. */
  flow: string[];
  uploads: Upload[];
  /** The waiting signals, in the order they reached the Stride server. */
  waits: string[];
  /** The result of each step, as the model got it. */
  results: string[];
  finished: boolean;
  offered: string[];
  outsideCalls: string[];
  unknownRequests: string[];
  log: string;
}

// --- The script ---

/** What one run is about: sections that pass, an after_doing that fails, or prompts to the user. */
type Script = "passing" | "refused" | "asking";

const printenv = `printenv ${HOOKS_ACTIVE_ENV}`;
const claim = (stride: string) =>
  `curl -sS -X POST ${stride}/api/tasks/claim -H 'Content-Type: application/json' -d '{"identifier":"${TASK.identifier}"}'`;

/** What the model asks for, one per turn. */
const commands = (stride: string): Step[] => [
  printenv,
  claim(stride),
  "printf 'two\\n' >> a.txt && printf 'new\\n' > b.txt",
  `curl -sS -X PATCH ${stride}/api/tasks/${TASK.id}/complete -H 'Content-Type: application/json' -d '{"agent_name":"host-test"}'`,
];
const COMPLETION = 3;
/** The claim, a command that needs the user's leave, and a question. */
const prompts = (stride: string): Step[] => [claim(stride), printenv, QUESTION];

const ran = (section: string) => `${section} ${TASK.id} ${TASK.identifier}`;
/** What must reach the Stride server when every section passes, and when after_doing fails. */
export const PASSING_FLOW = ["claim", ran("before_doing"), ran("after_doing"), "complete", ran("before_review")];
export const REFUSED_FLOW = PASSING_FLOW.slice(0, 3);
/** The waiting signals of a permission prompt and then a question, each answered. */
export const WAITS = ["started permission", "finished", "started question", "finished"];

// --- The checks ---

export const CHECKS = {
  starts: (host: Host) => `host: OpenCode starts (${host})`,
  loads: (host: Host) => `host: the plugin loads (${host})`,
  active: (host: Host) => `host: ${HOOKS_ACTIVE_ENV} is set in a command OpenCode runs (${host})`,
  lifecycle: (host: Host) =>
    host === "V1"
      ? "host V1: a scripted claim and completion run before_doing, after_doing and before_review in OpenCode 1.x"
      : "host V2: the same script gives the same result in OpenCode 2.x",
  refusal: (host: Host) => `host ${host}: a failing after_doing stops the completion request`,
  upload: (host: Host) => `host: the changed files reach the stand-in Stride server (${host})`,
  waits: (host: Host) => `host: a permission prompt and a question each report one start and one end (${host})`,
  outside: (host: Host) => `host: OpenCode calls nothing outside this machine (${host})`,
};

/** The lines OpenCode logs for a plugin that is not there; it goes on without it, and exits 0. */
const LOAD_ERRORS = [
  /failed to load plugin/i,
  /failed to install plugin/i,
  /failed to reload plugins/i,
  /plugin .*skipped/i,
  /configured plugin path must be a directory/i,
  /disabled plugin after transform failure/i,
  /duplicate plugin id/i,
];

/** Each such line once: OpenCode writes its log to its file and to its output. */
export const loadErrors = (log: string) => [
  ...new Set(log.split("\n").filter((line) => LOAD_ERRORS.some((pattern) => pattern.test(line)))),
];

/**
 * Why the plugin did not load. The log alone does not tell: OpenCode 1.19.6
 * writes nothing there about a module that throws while it is imported.
 */
function loadProblems({ log, results }: HostRun): string[] {
  const silent = !results[0]?.trim() || results[0].startsWith("(no output");
  return [...loadErrors(log), ...(silent ? [`${HOOKS_ACTIVE_ENV} is not set, so the plugin is not running`] : [])];
}

/** Why a run did not reach its end, or nothing. */
function unfinished(run: HostRun): string[] {
  if (run.timedOut) return ["OpenCode did not finish within its time limit and was stopped"];
  return [
    ...(run.exitCode === 0 ? [] : [`OpenCode exited with ${run.exitCode}`]),
    ...(run.finished ? [] : [`the script stopped after ${run.results.length} commands; tools offered: ${run.offered}`]),
    ...run.unknownRequests.map((request) => `a request no stand-in server answers: ${request}`),
  ];
}

const differs = (what: string, expected: unknown, actual: unknown) =>
  JSON.stringify(expected) === JSON.stringify(actual)
    ? []
    : [`${what}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`];

function uploadProblems({ uploads }: HostRun): string[] {
  const last = uploads.findLast((upload) => !upload.late);
  if (!last) return ["no changed files arrived before the completion"];
  const diffs = last.files.map((file) => file.diff).join("\n");
  return [
    ...differs("the token", `Bearer ${TOKEN}`, last.authorization),
    ...differs("the files", ["a.txt", "b.txt"], last.files.map((file) => file.path).sort()),
    ...["+two", "+new"].filter((line) => !diffs.includes(line)).map((line) => `no "${line}" in the diffs`),
  ];
}

/** The checks of one OpenCode version, from its run of each script. */
export function checkRuns(host: Host, { passing, refused, asking }: Record<Script, HostRun>, pluginVersion: string): Check[] {
  const both = [passing, refused];
  const check = (name: string, problems: string[]): Check =>
    problems.length === 0 ? { name, ok: true } : { name, ok: false, detail: problems.join("\n") };
  const value = passing.results[0]?.split("\n")[0];
  const answer = refused.results[COMPLETION] ?? "";
  return [
    check(CHECKS.loads(host), both.flatMap(loadProblems)),
    check(CHECKS.active(host), differs(HOOKS_ACTIVE_ENV, pluginVersion, value)),
    check(CHECKS.lifecycle(host), [...unfinished(passing), ...differs("the order", PASSING_FLOW, passing.flow)]),
    check(CHECKS.refusal(host), [
      ...unfinished(refused),
      ...differs("the order", REFUSED_FLOW, refused.flow),
      // Without this, a run that never tried to complete the task would pass.
      ...(answer.includes(GATE_TEXT) ? [] : [`the agent did not get after_doing's text, but: ${JSON.stringify(answer)}`]),
    ]),
    check(CHECKS.upload(host), uploadProblems(passing)),
    check(CHECKS.waits(host), [...unfinished(asking), ...differs("the waiting signals", WAITS, asking.waits)]),
    check(CHECKS.outside(host), [...both, asking].flatMap((run) => run.outsideCalls).map((call) => `it tried to reach ${call}`)),
  ];
}

/** True only when every check of every host was made and passed: a check that is missing did not pass. */
export function allPassed(checks: Check[]): boolean {
  const names = HOSTS.flatMap((host) => Object.values(CHECKS).map((name) => name(host)));
  return checks.every((check) => check.ok) && names.every((name) => checks.some((check) => check.name === name));
}

// --- The run ---

export interface Options {
  /** Stops the run, which then cleans up and throws the signal's reason. `runAsCommand` sets it. */
  signal?: AbortSignal;
  // The rest is for the tests of this runner.
  releaseFor?: (host: Host) => Release;
  limits?: Partial<typeof LIMITS>;
  print?: (line: string) => void;
}

/** In milliseconds. `version` is long because macOS checks a new program at its first start. */
const LIMITS = { download: 300_000, version: 60_000, script: 180_000, grace: 3000 };

interface Context {
  limits: typeof LIMITS;
  signal: AbortSignal;
  tracker: ProcessTracker;
}

/** Downloads one OpenCode and proves that it starts and is the pinned version. Gives its program. */
async function prepare(release: Release, dir: string, { limits, signal, tracker }: Context): Promise<string> {
  const folders = makeFolders(dir);
  // Nothing listens on port 9 here, so a call to the outside fails at once.
  const env = childEnv(folders, "http://127.0.0.1:9");
  const program = await fetchRelease(release, folders.tmp, limits.download, { env, signal, tracker });
  const logFile = join(dir, "version.log");
  const options = { cwd: folders.project, env, logFile, limitMs: limits.version, signal, tracker };
  const { code, timedOut } = await launch([program, "--version"], options);
  const said = readFileSync(logFile, "utf8").trim();
  if (timedOut) throw new Error(`OpenCode ${release.version} did not answer --version in time`);
  if (code !== 0) throw new Error(`OpenCode ${release.version} does not start: --version exited with ${code}: ${said}`);
  if (!said.split(/\s+/).some((word) => word.replace(/^v/, "") === release.version)) {
    throw new Error(`expected OpenCode ${release.version}, but it says it is ${JSON.stringify(said)}`);
  }
  return program;
}

/** Lets OpenCode work the script once, in a home and a project of its own. */
async function runScript(host: Host, program: string, dir: string, script: Script, context: Context): Promise<HostRun> {
  const { limits, signal, tracker } = context;
  const folders = makeFolders(dir);
  const stride = startStrideServer();
  const asking = script === "asking";
  const model = startModelServer((asking ? prompts : commands)(stride.url));
  const outside = await startOutsideRecorder();
  try {
    writeProject(folders, stride.url, script === "refused");
    writeConfig(host, folders, hostConfig(host, REPO, model.url));
    const logFile = join(dir, "output.log");
    const args = asking
      ? ["serve", "--print-logs", "--hostname", "127.0.0.1", "--port", "0"]
      : ["run", ...(host === "V2" ? ["--standalone"] : []), "--print-logs", "--auto", "Work the task"];
    const env = { ...childEnv(folders, outside.url), ...(asking && PASSWORD_ENV) };
    const { finished } = model;
    const { code, timedOut } = await launch([program, ...args], {
      ...{ cwd: folders.project, env, logFile, limitMs: limits.script, signal, tracker },
      ...(asking && { drive: (over) => drive({ host, logFile, waits: () => stride.waits.length, finished }, over) }),
    });
    return {
      exitCode: code,
      timedOut,
      flow: stride.flow,
      uploads: stride.uploads,
      waits: stride.waits,
      results: model.results,
      finished: model.finished(),
      offered: model.offered,
      outsideCalls: outside.calls,
      unknownRequests: [...stride.unknown, ...model.unknown],
      log: readLogs(folders, logFile),
    };
  } finally {
    await Promise.all([stride.stop(), model.stop(), outside.stop()]);
  }
}

const lastLines = (log: string) => log.trimEnd().split("\n").slice(-40).join("\n");

/**
 * Runs every check, prints them, and says whether all passed. What goes wrong
 * with one version is a failed check; it throws when `signal` stopped it or
 * when the runner itself fails.
 */
export async function main(options: Options = {}): Promise<boolean> {
  const { releaseFor = pinnedRelease, print = console.log } = options;
  const signal = options.signal ?? new AbortController().signal;
  const limits = { ...LIMITS, ...options.limits };
  const pluginVersion = JSON.parse(readFileSync(join(REPO, "package.json"), "utf8")).version;
  const checks: Check[] = [];
  const report = (check: Check) => {
    checks.push(check);
    print(`${check.ok ? "pass" : "FAIL"}  ${check.name}`);
    if (check.detail) print(check.detail.replace(/^/gm, "        "));
  };

  const root = mkdtempSync(join(tmpdir(), "soc-"));
  try {
    const context = { limits, signal, tracker: new ProcessTracker(root, limits.grace) };
    for (const host of HOSTS) {
      const dir = join(root, host);
      mkdirSync(dir);
      let program: string;
      try {
        const release = releaseFor(host);
        print(`\nOpenCode ${release.version} (${host})`);
        program = await prepare(release, join(dir, "r"), context);
        report({ name: CHECKS.starts(host), ok: true });
      } catch (error) {
        signal.throwIfAborted();
        report({ name: CHECKS.starts(host), ok: false, detail: (error as Error).message });
        continue;
      }
      try {
        const passing = await runScript(host, program, join(dir, "1"), "passing", context);
        const refused = await runScript(host, program, join(dir, "2"), "refused", context);
        const asking = await runScript(host, program, join(dir, "3"), "asking", context);
        const results = checkRuns(host, { passing, refused, asking }, pluginVersion);
        results.forEach(report);
        if (!results.every((check) => check.ok)) {
          // The folder with the logs is about to be removed.
          print(`\nthe end of the log, passing sections:\n${lastLines(passing.log)}`);
          print(`\nthe end of the log, failing after_doing:\n${lastLines(refused.log)}`);
          print(`\nthe end of the log, prompts to the user:\n${lastLines(asking.log)}`);
        }
      } catch (error) {
        signal.throwIfAborted();
        report({ name: CHECKS.lifecycle(host), ok: false, detail: (error as Error).message });
      }
    }
  } finally {
    rmSync(root, { recursive: true, force: true, maxRetries: 3 });
  }
  const passed = allPassed(checks);
  print(passed ? "\nBoth OpenCode versions passed every check." : "\nThe host test FAILED.");
  return passed;
}

/** `main` as a program: 0 when every check passed, 1 when not, and 128 plus the signal when one stopped it. */
export async function runAsCommand(options: Options = {}): Promise<never> {
  const stop = new AbortController();
  let code = 1;
  // `on`, not `once`: a second Ctrl-C must not end the program before it has cleaned up.
  for (const name of ["SIGINT", "SIGTERM", "SIGHUP"] as const) {
    process.on(name, () => {
      if (stop.signal.aborted) return;
      code = 128 + constants.signals[name];
      stop.abort(new Error(`stopped by ${name}`));
    });
  }
  try {
    if (await main({ ...options, signal: stop.signal })) code = 0;
  } catch (error) {
    console.error((error as Error).message);
  }
  process.exit(code);
}

if (import.meta.main) await runAsCommand();
