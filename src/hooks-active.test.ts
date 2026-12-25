// The signal that the plugin's hooks are running, and the skills that read it
// (W3384). The text pins assert that a phrase occurs once in what they read, so
// a break at the site that carries the rule turns them red.
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { existsSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { v1PluginInput, v1ShellEnv } from "./fixtures/v1-payloads";
import { v2Host, v2ShellCreate } from "./fixtures/v2-events";
import { HOOKS_ACTIVE_ENV, hooksActiveValue } from "./hooks-active";
import { parseStrideMd } from "./parser";
import { formatHookResultJson } from "./section-runner";
import { StridePlugin } from "./v1";
import { setup } from "./v2";

const ROOT = join(import.meta.dir, "..");
const read = (...parts: string[]) => readFileSync(join(ROOT, ...parts), "utf8");
const PRINT = `printenv ${HOOKS_ACTIVE_ENV}`;
const OWN_VERSION = JSON.parse(read("package.json")).version as string;

const packageJson = (version: unknown, name = "opencode-stride") => () => JSON.stringify({ name, version });
const VERSION = packageJson("7.8.9");
const OFF = { fetch: (async () => Response.json({})) as unknown as typeof fetch };

let dir: string;
const saved = { active: process.env[HOOKS_ACTIVE_ENV], check: process.env.STRIDE_OPENCODE_VERSION_CHECK };
const restore = (name: string, value: string | undefined) => {
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
};

beforeEach(() => {
  delete process.env[HOOKS_ACTIVE_ENV];
  process.env.STRIDE_OPENCODE_VERSION_CHECK = "0";
  dir = realpathSync(mkdtempSync(join(tmpdir(), "stride-active-")));
});

afterEach(() => {
  restore(HOOKS_ACTIVE_ENV, saved.active);
  restore("STRIDE_OPENCODE_VERSION_CHECK", saved.check);
  rmSync(dir, { recursive: true, force: true });
});

/** What V1 adds to a command's environment. */
async function v1Env(readPackageJson?: () => string): Promise<Record<string, string>> {
  const hooks = await StridePlugin({ ...v1PluginInput(dir), versionCheck: { ...OFF, readPackageJson } } as never);
  const [input, output] = v1ShellEnv(dir);
  await hooks["shell.env"]?.(input, output);
  return output.env;
}

/** A V2 host whose plugin is set up; `more` replaces parts of its context. */
async function v2Served(readPackageJson?: () => string, more: object = {}) {
  const host = v2Host(dir, dir, { versionCheck: { ...OFF, readPackageJson }, ...more });
  const unload = await setup(host.ctx);
  return { host, unload };
}

/** The whole environment V2 gives a command, from the one it starts with. */
async function v2Env(readPackageJson?: () => string, env: Record<string, string | undefined> = {}) {
  const { host, unload } = await v2Served(readPackageJson);
  unload();
  return (await host.create(v2ShellCreate(PRINT, env))).env;
}

/** Runs the check as a shell tool does, with exactly this environment. */
function runCheck(env: Record<string, string | undefined>, command = PRINT) {
  const defined = Object.fromEntries(Object.entries(env).filter((entry): entry is [string, string] => entry[1] !== undefined));
  const run = Bun.spawnSync(["/bin/sh", "-c", command], { env: defined });
  return { printed: run.stdout.toString(), exit: run.exitCode };
}

describe("the signal", () => {
  it("V1 shell.env: STRIDE_HOOKS_ACTIVE holds the plugin version", async () => {
    expect(await v1Env(VERSION)).toEqual({ STRIDE_HOOKS_ACTIVE: "7.8.9" });
    expect(await v1Env()).toEqual({ STRIDE_HOOKS_ACTIVE: OWN_VERSION });
  });

  it("V2 shell create.before: STRIDE_HOOKS_ACTIVE holds the plugin version", async () => {
    expect(await v2Env(VERSION, { PATH: "/bin" })).toEqual({ PATH: "/bin", STRIDE_HOOKS_ACTIVE: "7.8.9" });
    expect(await v2Env()).toEqual({ STRIDE_HOOKS_ACTIVE: OWN_VERSION });
  });

  it("V1 and V2: the variable reaches a command started by the shell tool stand-in", async () => {
    expect(runCheck({ ...process.env, ...(await v1Env(VERSION)) })).toEqual({ printed: "7.8.9\n", exit: 0 });
    expect(runCheck(await v2Env(VERSION, { ...process.env, GONE: undefined }))).toEqual({ printed: "7.8.9\n", exit: 0 });
  });

  it("without the plugin the workflow's own check prints nothing and exits 1", () => {
    const command = /^## Are the Hooks Running\?$[\s\S]*?```bash\n(.*)\n```/m.exec(read("skills", "stride-workflow", "SKILL.md"))?.[1];
    expect(command).toBeDefined();
    expect(runCheck({ ...process.env }, command)).toEqual({ printed: "", exit: 1 });
  });
});

describe("an inherited value", () => {
  it("signal: an inherited STRIDE_HOOKS_ACTIVE is replaced by the plugin's own value", async () => {
    expect((await v2Env(VERSION, { STRIDE_HOOKS_ACTIVE: "9.9.9" })).STRIDE_HOOKS_ACTIVE).toBe("7.8.9");
    process.env[HOOKS_ACTIVE_ENV] = "9.9.9";
    expect(runCheck({ ...process.env, ...(await v1Env(VERSION)) }).printed).toBe("7.8.9\n");
  });

  it("is replaced when it is an empty string", async () => {
    expect((await v2Env(VERSION, { STRIDE_HOOKS_ACTIVE: "" })).STRIDE_HOOKS_ACTIVE).toBe("7.8.9");
    process.env[HOOKS_ACTIVE_ENV] = "";
    expect(runCheck({ ...process.env, ...(await v1Env(VERSION)) }).printed).toBe("7.8.9\n");
  });

  it("is never read for the value, not even when the version is unreadable", async () => {
    process.env[HOOKS_ACTIVE_ENV] = "9.9.9";
    const broken = () => "not json";
    expect(hooksActiveValue(broken)).toBe("unknown");
    expect((await v1Env(broken)).STRIDE_HOOKS_ACTIVE).toBe("unknown");
    expect((await v2Env(broken, { ...process.env })).STRIDE_HOOKS_ACTIVE).toBe("unknown");
  });

  it("stays the plugin's value for every command", async () => {
    const { host, unload } = await v2Served(VERSION);
    unload();
    for (const inherited of ["1.0.0", "2.0.0"]) {
      const event = await host.create(v2ShellCreate(PRINT, { STRIDE_HOOKS_ACTIVE: inherited }));
      expect(event.env.STRIDE_HOOKS_ACTIVE).toBe("7.8.9");
    }
  });
});

describe("an unreadable version", () => {
  const unreadable = () => {
    throw new Error("ENOENT");
  };

  it("signal: an unreadable version still gives a non-empty value", async () => {
    expect((await v1Env(unreadable)).STRIDE_HOOKS_ACTIVE).toBe("unknown");
    expect((await v2Env(unreadable)).STRIDE_HOOKS_ACTIVE).toBe("unknown");
  });

  for (const [what, reader] of [
    ["an empty file", () => ""],
    ["broken JSON", () => "{"],
    ["JSON null", () => "null"],
    ["another package's file", packageJson("1.2.3", "other")],
    ["no version", packageJson(undefined)],
    ["an empty version", packageJson("")],
    ["a pre-release version", packageJson("1.2.3-beta")],
    ["a version that is not a string", packageJson(1)],
  ] as const) {
    it(`gives "unknown" for ${what}`, () => {
      expect(hooksActiveValue(reader)).toBe("unknown");
    });
  }
});

describe("hooks that could not be registered", () => {
  /** A V2 context part whose hook() fails for `refused`, and the names it was asked for. */
  const refusing = (refused: string, fail: () => Promise<never>) => {
    const asked: string[] = [];
    const hook = (name: string) => {
      asked.push(name);
      return name === refused ? fail() : Promise.resolve({ dispose: async () => {} });
    };
    return { asked, hook };
  };
  const rejects = () => Promise.reject(new Error("refused"));
  const throws = (): Promise<never> => {
    throw new Error("refused");
  };

  it("signal: failed hook registration leaves the variable unset", async () => {
    const tool = refusing("execute.after", rejects);
    const host = v2Host(dir, dir, { tool: { hook: tool.hook } });
    await expect(setup(host.ctx)).rejects.toThrow("refused");
    expect(tool.asked).toEqual(["execute.before", "execute.after"]);
    expect((await host.create(v2ShellCreate(PRINT))).env).toEqual({});
  });

  it("leaves it unset when execute.before is refused, by a rejection or a throw", async () => {
    for (const fail of [rejects, throws]) {
      const host = v2Host(dir, dir, { tool: { hook: refusing("execute.before", fail).hook } });
      await expect(setup(host.ctx)).rejects.toThrow("refused");
      expect((await host.create(v2ShellCreate(PRINT))).env).toEqual({});
    }
  });

  it("fails setup when the shell hook is refused, so V2 removes the tool hooks too", async () => {
    for (const fail of [rejects, throws]) {
      const host = v2Host(dir, dir, { shell: { hook: refusing("create.before", fail).hook } });
      await expect(setup(host.ctx)).rejects.toThrow("refused");
      expect(host.listening()).toBe(0);
    }
  });

  it("fails setup when the host has no shell hooks at all", async () => {
    const host = v2Host(dir, dir, { shell: undefined });
    await expect(setup(host.ctx)).rejects.toThrow();
    expect(host.listening()).toBe(0);
  });

  it("V1 that fails to start returns no hooks, so none sets the variable", async () => {
    await expect(StridePlugin(undefined as never)).rejects.toThrow();
  });
});

const skill = (name: string) => read("skills", name, "SKILL.md");
const CHECKING = ["stride-claiming-tasks", "stride-completing-tasks", "stride-workflow"];
const PLACEHOLDER = "Executed by OpenCode hooks system";
const occurrences = (text: string, phrase: string) => text.split(phrase).length - 1;

/** Every Markdown file under skills/, with its path from there. */
const skillFiles = () =>
  readdirSync(join(ROOT, "skills"), { recursive: true })
    .map(String)
    .filter((file) => file.endsWith(".md"))
    .map((file) => ({ file, text: read("skills", file) }));

describe("the skills follow the signal", () => {
  it("skills: claiming, completing and workflow each check STRIDE_HOOKS_ACTIVE before saying hooks are automatic", () => {
    for (const name of CHECKING) {
      const text = skill(name);
      // The fenced block holds the check alone, so nobody joins it to a call.
      const check = text.indexOf("```bash\n" + PRINT + "\n```");
      const automatic = text.search(/hooks?\b[^\n]*\bautomatic|automatic[^\n]*\bhooks?\b/i);
      expect({ name, found: check >= 0 }).toEqual({ name, found: true });
      expect({ name, first: check < automatic }).toEqual({ name, first: true });
    }
  });

  it("the workflow runs the check in Step 0, before the claim", () => {
    const text = skill("stride-workflow");
    const step0 = text.slice(text.indexOf("## Step 0: "), text.indexOf("## Step 1: "));
    expect(occurrences(step0, `\`${PRINT}\``)).toBe(1);
  });

  it("skills: no skill says hooks.json runs the hooks", () => {
    const offenders = skillFiles().filter(({ text }) => /hooks\.json|stride-hook\.sh/.test(text));
    expect(offenders.map(({ file }) => file)).toEqual([]);
  });

  it("allow the placeholder once each, only in the row for a printed version", () => {
    for (const { file, text } of skillFiles()) {
      const lines = text.split("\n").filter((line) => line.includes(PLACEHOLDER));
      const checks = CHECKING.some((name) => file === join(name, "SKILL.md"));
      expect({ file, count: lines.length }).toEqual({ file, count: checks ? 1 : 0 });
      for (const line of lines) expect(line).toMatch(/^\| a version such as `[\d.]+`, or `unknown` \| are automatic \|/);
    }
  });

  it("ask for the real result when it prints nothing", () => {
    for (const name of CHECKING) {
      const row = skill(name).split("\n").filter((line) => line.startsWith("| nothing ("));
      expect(row).toHaveLength(1);
      expect(row[0]).toContain("the real exit code, output and duration you measured, never the placeholder");
    }
  });

  // The plugin and the by-hand steps run each line as a command of its own.
  it("no .stride.md example continues a command on the next line", () => {
    const examples = [...skill("stride-workflow").matchAll(/````markdown\n([\s\S]*?)\n````/g)].map((match) => match[1]!);
    expect(examples.length).toBeGreaterThan(0);
    for (const hook of ["before_review", "after_goal"] as const) {
      const commands = examples.flatMap((example) => parseStrideMd(example, hook));
      expect(commands).toHaveLength(1);
      expect(commands[0]).toMatch(/^gh pr create --title .* --body ".*"$/);
    }
  });

  it("the by-hand path covers all five sections", () => {
    const text = skill("stride-workflow");
    const byHand = text.slice(text.indexOf("### Variable Empty: "), text.indexOf("## Step 0: "));
    for (const section of ["before_doing", "after_doing", "before_review", "after_review", "after_goal"]) {
      expect(occurrences(byHand, `\n| \`## ${section}\` |`)).toBe(1);
    }
  });

  it("no skill decides by whether the plugin is installed", () => {
    for (const name of CHECKING) {
      const text = skill(name);
      expect(text).not.toMatch(/plugin is (NOT )?installed|with(out)? plugin\b|plugin not installed/i);
      expect(text).not.toContain("hook fires automatically");
    }
  });

  it("after_review after a needs_review=false completion is the agent's on both paths", () => {
    const text = skill("stride-completing-tasks");
    const process = text.slice(text.indexOf("## The Complete Completion Process"), text.indexOf("## Hook Execution Pattern"));
    for (const path of ["### Variable Set (Automatic Hooks)", "### Variable Empty (Manual Hooks)"]) {
      const steps = process.slice(process.indexOf(path)).split("\n### ")[0]!;
      expect({ path, line: steps.match(/`needs_review=false`: run `## after_review`/)?.length }).toEqual({ path, line: 1 });
    }
    const approval = text.slice(text.indexOf("### If needs_review=false:"), text.indexOf("## Completion Request Field Reference"));
    expect(approval).toContain("**Run `## after_review` yourself, once, by hand**");
    expect(read("AGENTS.md")).toContain("**On both paths** you run `## after_review` yourself, once");
  });

  // The claim went through before before_doing ran, and the server refuses a second one.
  it("no skill says to claim again after before_doing failed in the plugin", () => {
    const offenders = skillFiles().filter(({ text }) => /retry (the )?claim\b/i.test(text));
    expect(offenders.map(({ file }) => file)).toEqual([]);
  });

  // The plugin runs before_doing and before_review after a refused call too, so
  // a failed section must not read as "the call went through".
  it("no skill takes a failed section as proof that the server accepted the call", () => {
    const offenders = skillFiles().filter(({ text }) => /(claim|call itself|completion) already (went through|succeeded)|after the (claim|call) succeeds/i.test(text));
    expect(offenders.map(({ file }) => file)).toEqual([]);
    expect(skill("stride-workflow")).toContain("**The server refused it** (a `422`, for example): the task is not claimed, completed or reviewed.");
    expect(skill("stride-claiming-tasks")).toContain("When the server refused the claim, you hold nothing: do not start work on that task");
    expect(skill("stride-completing-tasks")).toContain("When the server refused the completion, the task is not complete: fix both causes and send the call again");
  });

  it("the by-hand steps cover the sections left to the agent while the variable is set", () => {
    const text = skill("stride-workflow");
    expect(occurrences(text, "Whenever you run a section by hand, **on either path**, set these yourself")).toBe(1);
    expect(occurrences(text, "by hand ([the steps](#variable-empty-run-the-sections-by-hand), variables included)")).toBe(1);
    expect(skill("stride-completing-tasks")).toContain('"Variable Empty: Run the Sections by Hand", steps 1-3');
  });

  it("no figure is asked for that nobody measured", () => {
    const row = skill("stride-workflow").split("\n").find((line) => line.startsWith("| `duration_ms` | integer |"));
    expect(row).toContain("with `STRIDE_HOOKS_ACTIVE` set, send `0`");
  });

  it("an outdated plugin is replaced before the new skills claim", () => {
    for (const name of ["stride-claiming-tasks", "stride-completing-tasks"]) {
      const stale = skill(name).split("## Handling Stale Skills")[1]!.split("\n## ")[0]!;
      expect(stale).toContain("remove it from `~/.cache/opencode/`");
      expect(stale).toContain(`\`${PRINT}\``);
    }
  });

  it("AGENTS.md names the check and SECURITY.md the variable", () => {
    expect(read("AGENTS.md")).toContain(`\`${PRINT}\``);
    expect(read("SECURITY.md")).toContain(`\`${HOOKS_ACTIVE_ENV}\``);
  });
});

// Runs the commands the skill gives, on output that would run as shell code if
// it were ever read as part of a command.
describe("a section run by hand", () => {
  const HOSTILE = `it's "$(touch pwned)" \`touch pwned\`'; touch pwned; '`;
  const byHand = () => {
    const text = skill("stride-workflow");
    const part = text.slice(text.indexOf("### Variable Empty: "), text.indexOf("## Step 0: "));
    const blocks = [...part.matchAll(/ {3}```bash\n([\s\S]*?) {3}```/g)].map((m) => m[1]!.replace(/<section>/g, "after_doing"));
    const [title, start, measure, build] = blocks as [string, string, string, string];
    return { title, start, measure, build };
  };
  const sh = (script: string) => {
    const run = Bun.spawnSync(["/bin/bash", "-c", script], { cwd: dir, env: { ...process.env, HOSTILE } });
    return { out: run.stdout.toString(), exit: run.exitCode };
  };
  const measured = (command: string) => sh(byHand().measure.replace(/<one command line[^\n]*>/, () => command));
  const built = (code: string, ms: string) => sh(byHand().build.replace("<exit code>", code).replace("<sum>", ms));
  const result = () => JSON.parse(readFileSync(join(dir, ".stride", "results", "after_doing.json"), "utf8"));

  beforeEach(() => {
    expect(sh(byHand().start).exit).toBe(0);
  });

  it("measures the exit code of the command, and keeps its output and its errors", () => {
    expect(measured("echo one; echo two >&2; exit 3").out).toMatch(/^exit_code=3 duration_ms=\d+\none\ntwo\n$/);
    expect(measured("true").out).toMatch(/^exit_code=0 duration_ms=\d+\none\ntwo\n$/);
  });

  it("sends output that holds quotes and shell code as plain text", () => {
    measured(`printf '%s\\n' "$HOSTILE"`);
    expect(built("0", "1000").exit).toBe(0);
    expect(result()).toEqual({ exit_code: 0, output: `${HOSTILE}\n`, duration_ms: 1000 });
    expect(existsSync(join(dir, "pwned"))).toBe(false);
  });

  it("builds a result for a command that printed nothing", () => {
    measured("true");
    built("0", "0");
    expect(result()).toEqual({ exit_code: 0, output: "", duration_ms: 0 });
  });

  it("keeps its files out of a commit, and starts each run with an empty one", () => {
    const git = Bun.spawnSync(["git", "init", "-q", "."], { cwd: dir });
    expect(git.exitCode).toBe(0);
    measured("echo secret");
    expect(sh("git status --porcelain --untracked-files=all").out).toBe("");
    sh(byHand().start);
    expect(measured("true").out).toMatch(/^exit_code=0 duration_ms=\d+\n$/);
  });

  it("reads the title from the reply's data, as plain text, and an absent one as empty", () => {
    const reply = (data: object) => writeFileSync(join(dir, ".stride", "results", "task.json"), JSON.stringify({ data }));
    reply({ title: HOSTILE });
    expect(sh(`${byHand().title}printf '%s' "$TASK_TITLE"`).out).toBe(HOSTILE);
    reply({});
    expect(sh(`${byHand().title}printf '%s' "$TASK_TITLE"`).out).toBe("");
    expect(existsSync(join(dir, "pwned"))).toBe(false);
  });

  it("turns the plugin's after_goal JSON into the body the server accepts", () => {
    const text = skill("stride-workflow");
    const convert = /```bash\n(jq '\{exit_code:[\s\S]*?)```/.exec(text)?.[1];
    expect(convert).toBeDefined();
    const body = (given: Parameters<typeof formatHookResultJson>[0]) => {
      writeFileSync(join(dir, ".stride", "results", "plugin.json"), formatHookResultJson(given));
      expect(sh(convert!).exit).toBe(0);
      return JSON.parse(readFileSync(join(dir, ".stride", "results", "after_goal.json"), "utf8"));
    };
    const outputs = [{ command: "a", stdout: `${HOSTILE}\n`, stderr: "warned\n" }, { command: "b", stdout: "done\n", stderr: "" }];
    expect(body({ hook: "after_goal", status: "success", commands_completed: ["a", "b"], commands_output: outputs, duration_ms: 12 } as never)).toEqual({
      exit_code: 0,
      output: `${HOSTILE}\nwarned\ndone\n`,
      duration_ms: 12,
    });
    expect(body({ hook: "after_goal", status: "success", commands_completed: [], duration_ms: 0 } as never)).toEqual({ exit_code: 0, output: "", duration_ms: 0 });
    expect(body({ hook: "after_goal", status: "failed", exit_code: 7, stdout: "one\n", stderr: "two\n", duration_ms: 3 } as never)).toEqual({
      exit_code: 7,
      output: "one\ntwo\n",
      duration_ms: 3,
    });
  });

  it("the completion command reads both results and every text from their files, unchanged", () => {
    const text = skill("stride-completing-tasks");
    const program = /-d "(\$\(jq -n \\\n[\s\S]*?\} \+ \$tx\[0\]'\))"/.exec(text)?.[1]?.replace(/<IDENTIFIER>/g, "W1");
    expect(program).toBeDefined();
    const save = (name: string, value: unknown) => writeFileSync(join(dir, ".stride", name), JSON.stringify(value));
    const sent = { exit_code: 0, output: HOSTILE, duration_ms: 7 };
    save(".outcomes-W1.json", { workflow_steps: [] });
    save("results/after_doing.json", sent);
    save("results/before_review.json", { ...sent, duration_ms: 8 });
    const texts = {
      completion_notes: HOSTILE,
      completion_summary: HOSTILE,
      review_report: `${HOSTILE}\n${HOSTILE}`,
      explorer_result: { dispatched: false, summary: HOSTILE },
      reviewer_result: { dispatched: true, acceptance_criteria: [{ criterion: HOSTILE }] },
    };
    save("results/completion-W1.json", texts);
    const body = JSON.parse(sh(`PROJECT_DIR=.; printf '%s' "${program}"`).out);
    expect(body.after_doing_result).toEqual(sent);
    expect(body.before_review_result).toEqual({ ...sent, duration_ms: 8 });
    expect(body).toMatchObject(texts);
    expect(text).not.toMatch(/--arg (notes|summary|report) /);
    expect(existsSync(join(dir, "pwned"))).toBe(false);
  });

  it("the claim and after_goal commands read their result from a file", () => {
    expect(skill("stride-claiming-tasks")).toContain("--slurpfile r .stride/results/before_doing.json");
    expect(skill("stride-workflow")).toContain("--data-binary @.stride/results/after_goal.json");
  });
});
