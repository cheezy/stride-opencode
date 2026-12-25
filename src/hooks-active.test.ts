// The signal that the plugin's hooks are running, and the skills that read it
// (W3384). The text pins assert that a phrase occurs once in what they read, so
// a break at the site that carries the rule turns them red.
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { v1PluginInput, v1ShellEnv } from "./fixtures/v1-payloads";
import { v2Host, v2ShellCreate } from "./fixtures/v2-events";
import { HOOKS_ACTIVE_ENV, hooksActiveValue } from "./hooks-active";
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
function runCheck(env: Record<string, string | undefined>) {
  const defined = Object.fromEntries(Object.entries(env).filter((entry): entry is [string, string] => entry[1] !== undefined));
  const run = Bun.spawnSync(["/bin/sh", "-c", PRINT], { env: defined });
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

  it("without the plugin the check prints nothing and exits 1", () => {
    expect(runCheck({ ...process.env })).toEqual({ printed: "", exit: 1 });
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

  it("AGENTS.md names the check and SECURITY.md the variable", () => {
    expect(read("AGENTS.md")).toContain(`\`${PRINT}\``);
    expect(read("SECURITY.md")).toContain(`\`${HOOKS_ACTIVE_ENV}\``);
  });
});
