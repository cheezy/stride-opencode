// The checks RELEASE.md asks for before a release (W3386): the version and the
// changelog agree, and nothing is added below a heading that is already tagged.
// Also what an exploratory session on the README found missing or wrong in it.
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { ENV_CACHE_FILE } from "./capture";

const ROOT = resolve(import.meta.dir, "..");

/** The newest version heading and the text below it. `[Unreleased]` and "Release record" are not versions. */
function topRelease(changelog: string): { version: string; text: string } | null {
  const [, version, text] = /^## \[(\d+\.\d+\.\d+)\][^\n]*\n([\s\S]*?)(?=^## |(?![\s\S]))/m.exec(changelog) ?? [];
  return version ? { version, text: text.trim() } : null;
}

function git(repo: string, ...args: string[]): string {
  const { status, stdout, stderr } = spawnSync("git", ["-C", repo, ...args], { encoding: "utf8" });
  if (status !== 0) throw new Error(`git ${args[0]} failed: ${stderr}`);
  return stdout;
}

/** Whether the newest heading is already tagged and its text is no longer what was tagged. */
function rewritesATaggedRelease(repo: string): boolean {
  const now = topRelease(readFileSync(join(repo, "CHANGELOG.md"), "utf8"));
  if (!now) throw new Error("CHANGELOG.md has no version heading");
  const tag = `v${now.version}`;
  if (git(repo, "tag", "-l", tag).trim() === "") return false;
  return topRelease(git(repo, "show", `${tag}:CHANGELOG.md`))?.text !== now.text;
}

describe("this release", () => {
  it("release: package.json has the version of the newest changelog heading", () => {
    const { version } = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8"));
    expect(topRelease(readFileSync(join(ROOT, "CHANGELOG.md"), "utf8"))?.version).toBe(version);
  });

  it("release: the newest heading is untagged, or its entry is still the tagged one", () => {
    expect(rewritesATaggedRelease(ROOT)).toBe(false);
  });
});

describe("the README's steps for a new user", () => {
  const readme = readFileSync(join(ROOT, "README.md"), "utf8");
  /** The text below a heading, up to the next one of its level or higher. */
  const section = (heading: string) => {
    const [, level = "", rest = ""] = new RegExp(`^(#+) ${heading}[^\\n]*\\n([\\s\\S]*)`, "m").exec(readme) ?? [];
    return rest.split(new RegExp(`^#{1,${level.length}} `, "m"))[0] ?? "";
  };

  // macOS's zsh runs a pasted comment as a command, and an apostrophe in one
  // swallows every line after it.
  it("release: the install commands hold no comment", () => {
    const blocks = [...section("Installation").matchAll(/^```bash\n([\s\S]*?)^```/gm)].map(([, commands]) => commands);
    expect(blocks.length).toBeGreaterThan(3);
    expect(blocks.filter((commands) => /(^|\s)#/.test(commands))).toEqual([]);
  });

  it("release: Setup lists every state file this repository ignores", () => {
    const ignored = readFileSync(join(ROOT, ".gitignore"), "utf8").split("\n").filter((line) => line.startsWith(".stride"));
    const [, listed = ""] = /^```gitignore\n([\s\S]*?)^```/m.exec(section("Setup")) ?? [];
    expect(ignored).toContain(ENV_CACHE_FILE);
    expect(listed.trim().split("\n").sort()).toEqual(ignored.sort());
  });

  it("release: Setup says where to create the token it asks for", () => {
    expect(section("1\\. `\\.stride_auth\\.md`")).toMatch(/Create the token in Stride, on your board's \*\*Tokens\*\* tab/);
  });

  it("release: the discovery table names the global AGENTS.md", () => {
    const [row = ""] = /^\| AGENTS\.md \|.*$/m.exec(section("Skill and Agent Discovery Paths")) ?? [];
    expect(row).toContain("`~/.config/opencode/AGENTS.md`");
  });

  it("release: only the section that runs before its call is said to stop it", () => {
    const before = [...readme.matchAll(/^\| `[A-Z]+ [^|]*\| `tool\.execute\.before` \| `(\w+)`/gm)].map(([, name]) => name);
    expect(before).toEqual(["after_doing"]);
    expect(section("Hook lifecycle")).toContain("only a failing `after_doing` stops the call");
  });

  it("release: the hook variables are said to outlast a restart", () => {
    const text = section("Missing environment variables in hooks");
    expect(text).toContain(`The plugin keeps them in \`${ENV_CACHE_FILE}\`, so they outlast a restart of OpenCode`);
  });
});

describe("the check for a heading that is already tagged", () => {
  let repo = "";
  const write = (text: string) => writeFileSync(join(repo, "CHANGELOG.md"), `# Changelog\n\n## Release record\n\nA note.\n\n${text}`);

  beforeEach(() => {
    repo = mkdtempSync(join(tmpdir(), "stride-release-"));
    git(repo, "init", "-q");
    write("## [1.0.0] - 2026-01-01\n\n- One.\n");
    git(repo, "add", "-A");
    git(repo, "-c", "user.name=t", "-c", "user.email=t@example.invalid", "commit", "-q", "-m", "one");
    git(repo, "tag", "v1.0.0");
  });

  afterEach(() => rmSync(repo, { recursive: true, force: true }));

  it("release: an entry added below a tagged heading is found", () => {
    write("## [1.0.0] - 2026-01-01\n\n- One.\n- Two.\n");
    expect(rewritesATaggedRelease(repo)).toBe(true);
  });

  it("release: a new heading above the tagged one passes", () => {
    write("## [1.1.0] - 2026-01-02\n\n- Two.\n\n## [1.0.0] - 2026-01-01\n\n- One.\n");
    expect(rewritesATaggedRelease(repo)).toBe(false);
  });

  it("release: an unchanged tagged heading passes, also below [Unreleased]", () => {
    expect(rewritesATaggedRelease(repo)).toBe(false);
    write("## [Unreleased]\n\n- Two.\n\n## [1.0.0] - 2026-01-01\n\n- One.\n");
    expect(rewritesATaggedRelease(repo)).toBe(false);
  });

  it("release: a tag that only starts with the version is not that version's tag", () => {
    git(repo, "tag", "v1.1.0-rc1");
    write("## [1.1.0] - 2026-01-02\n\n- Two.\n");
    expect(rewritesATaggedRelease(repo)).toBe(false);
  });
});
