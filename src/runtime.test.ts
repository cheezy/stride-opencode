import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  BACKGROUND_OUTPUT_MS,
  NOT_STARTED_EXIT_CODE,
  TIMEOUT_EXIT_CODE,
  readText,
  removeFile,
  runGit,
  runHookCommand,
  writeText,
} from "./runtime";

const MB = 1024 * 1024;
const isRoot = process.getuid?.() === 0;

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "stride-runtime-"));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

async function git(...args: string[]): Promise<string> {
  const result = await runGit(dir, args);
  if (result.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${result.stderr}`);
  return result.stdout;
}

/** A repository with one empty commit, on a branch called main. */
async function repo(): Promise<void> {
  await git("init", "-q");
  await git("symbolic-ref", "HEAD", "refs/heads/main");
  await git("config", "user.email", "test@test.local");
  await git("config", "user.name", "Test");
  await git("config", "commit.gpgsign", "false");
  await git("commit", "-q", "--allow-empty", "-m", "initial");
}

/** Runs `body` with a PATH that holds no programs at all. */
async function withoutPrograms<T>(body: () => Promise<T>): Promise<T> {
  const path = process.env.PATH;
  const empty = join(dir, "no-programs");
  mkdirSync(empty);
  process.env.PATH = empty;
  try {
    return await body();
  } finally {
    process.env.PATH = path;
  }
}

/** A folder that existed and has been deleted. */
function deletedFolder(): string {
  const gone = mkdtempSync(join(tmpdir(), "stride-runtime-gone-"));
  rmSync(gone, { recursive: true });
  return gone;
}

const hook = (cmd: string, opts: Partial<Parameters<typeof runHookCommand>[1]> = {}) =>
  runHookCommand(cmd, {
    cwd: dir,
    env: { PATH: process.env.PATH ?? "/usr/bin:/bin" },
    timeoutMs: 10_000,
    killGraceMs: 100,
    ...opts,
  });

/** True once `pid` has ended; TERM is not instantaneous, so it looks for a while. */
async function ends(pid: number): Promise<boolean> {
  for (let attempt = 0; attempt < 40; attempt++) {
    try {
      process.kill(pid, 0);
    } catch {
      return true;
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  return false;
}

describe("runGit", () => {
  it("runtime: a git command returns stdout, stderr and the exit code", async () => {
    await repo();
    expect(await runGit(dir, ["symbolic-ref", "HEAD"])).toEqual({
      stdout: "refs/heads/main\n",
      stderr: "",
      exitCode: 0,
    });
  });

  it("a failing git command gives its own exit code and stderr", async () => {
    await repo();
    const result = await runGit(dir, ["rev-parse", "--verify", "no-such-branch"]);
    expect(result.exitCode).toBe(128);
    expect(result.stdout).toBe("");
    expect(result.stderr).toContain("fatal:");
  });

  it("keeps stdout when git exits 1, as diff --no-index does", async () => {
    writeFileSync(join(dir, "new.txt"), "hello\n");
    const result = await runGit(dir, ["diff", "--no-index", "--no-color", "/dev/null", "new.txt"]);
    expect(result.exitCode).toBe(1);
    expect(result.stdout).toEndWith("+hello\n");
  });

  it("runtime: an argument list reaches git as separate arguments", async () => {
    // --sq-quote prints the arguments it was given, each in quotes.
    expect(await git("rev-parse", "--sq-quote", "", "a b", "*", "-x")).toBe(" '' 'a b' '*' '-x'\n");
  });

  it("runtime: an argument with shell characters is passed literally", async () => {
    for (const argument of [
      "; touch pwned",
      "$(touch pwned)",
      "`touch pwned`",
      '"; touch pwned; "',
      "&& touch pwned",
      "| touch pwned",
      "a\ntouch pwned",
      "$HOME ~ > pwned",
    ]) {
      expect(await git("rev-parse", "--sq-quote", argument)).toBe(` '${argument}'\n`);
    }
    expect(await git("rev-parse", "--sq-quote", "'; touch pwned; '")).toBe(" ''\\''; touch pwned; '\\'''\n");
    expect(existsSync(join(dir, "pwned"))).toBe(false);
  });

  it("a branch name holding a semicolon is a name, not a command", async () => {
    await repo();
    await git("branch", "a;touch${IFS}pwned");
    expect(await git("rev-parse", "--verify", "a;touch${IFS}pwned")).toBe(await git("rev-parse", "HEAD"));
    expect(existsSync(join(dir, "pwned"))).toBe(false);
  });

  it("runtime: a missing git gives a failed result and does not throw", async () => {
    const result = await withoutPrograms(() => runGit(dir, ["status"]));
    expect(result.exitCode).toBe(NOT_STARTED_EXIT_CODE);
    expect(result.stdout).toBe("");
    expect(result.stderr).toContain("git"); // Bun and Node word it differently
  });

  it("an argument no process can be given is a failed result too", async () => {
    // A NUL byte makes spawn throw at once instead of sending an error event.
    const result = await runGit(dir, ["rev-parse", "a\0b"]);
    expect(result.exitCode).toBe(NOT_STARTED_EXIT_CODE);
    expect(result.stderr).not.toBe("");
  });

  it("runtime: a missing working folder gives a failed result", async () => {
    const result = await runGit(deletedFolder(), ["--version"]);
    expect(result.exitCode).toBe(NOT_STARTED_EXIT_CODE);
    expect(result.stdout).toBe("");
    expect(result.stderr).not.toBe("");
  });

  it("a working folder that is a file gives a failed result", async () => {
    writeFileSync(join(dir, "file"), "");
    expect((await runGit(join(dir, "file"), ["--version"])).exitCode).toBe(NOT_STARTED_EXIT_CODE);
  });

  /** Commits `text` as one file and gives it back through git show. */
  async function shown(text: string): Promise<string> {
    await repo();
    writeFileSync(join(dir, "big.txt"), text);
    await git("add", "big.txt");
    await git("commit", "-q", "-m", "big");
    return git("show", "HEAD:big.txt");
  }

  it("runtime: large output is returned whole", async () => {
    const text = "0123456789abcde\n".repeat((5 * MB) / 16);
    expect((await shown(text)) === text).toBe(true);
  });

  it("output just over 1 MiB, where execFile stops, is returned whole", async () => {
    const text = "x".repeat(MB + 1);
    expect((await shown(text)) === text).toBe(true);
  });

  it("a character split across two chunks of large output survives", async () => {
    // One byte first, so the three-byte characters straddle every even boundary.
    const text = "x" + "\u20ac".repeat(MB);
    expect((await shown(text)) === text).toBe(true);
  });
});

describe("runHookCommand", () => {
  it("returns stdout, stderr and the exit code", async () => {
    expect(await hook("echo out; echo err >&2; exit 3")).toEqual({
      stdout: "out\n",
      stderr: "err\n",
      exitCode: 3,
      timedOut: false,
    });
  });

  it("gives the command only the environment it was passed, and no stdin", async () => {
    process.env.STRIDE_RUNTIME_TEST = "leaked";
    try {
      const env = { PATH: process.env.PATH ?? "", GIVEN: "a; b" };
      const result = await hook('echo "[$STRIDE_RUNTIME_TEST][$GIVEN]"; cat', { env });
      expect(result.stdout).toBe("[][a; b]\n");
    } finally {
      delete process.env.STRIDE_RUNTIME_TEST;
    }
  });

  it("drops a leading byte order mark from the output", async () => {
    expect((await hook("printf '\\357\\273\\277hi'")).stdout).toBe("hi");
  });

  it("large output on both streams is returned whole and does not block", async () => {
    const fill = (char: string) => `head -c ${3 * MB} /dev/zero | tr '\\0' ${char}`;
    const result = await hook(`${fill("a")}; ${fill("b")} >&2`);
    expect(result.exitCode).toBe(0);
    expect(result.stdout === "a".repeat(3 * MB)).toBe(true);
    expect(result.stderr === "b".repeat(3 * MB)).toBe(true);
  });

  it("runtime: a hook that exceeds its time budget is stopped with its child processes", async () => {
    const result = await hook("echo early; sleep 30 & echo $! > child.pid; sleep 30", { timeoutMs: 200 });
    expect(result).toMatchObject({ exitCode: TIMEOUT_EXIT_CODE, timedOut: true, stdout: "early\n" });
    expect(await ends(Number(readFileSync(join(dir, "child.pid"), "utf8")))).toBe(true);
  });

  it("a command that ignores TERM is killed after the grace, with its child processes", async () => {
    // An ignored signal stays ignored in the child, so only KILL ends either.
    const started = Date.now();
    const result = await hook("trap '' TERM; sleep 30 & echo $! > child.pid; wait; sleep 30", { timeoutMs: 200 });
    expect(result).toMatchObject({ exitCode: TIMEOUT_EXIT_CODE, timedOut: true });
    expect(Date.now() - started).toBeLessThan(5_000);
    expect(await ends(Number(readFileSync(join(dir, "child.pid"), "utf8")))).toBe(true);
  });

  it("a child that ignores TERM is killed too, though sh itself has ended", async () => {
    const started = Date.now();
    const result = await hook("(trap '' TERM; sleep 30) & echo $! > child.pid; sleep 30", { timeoutMs: 200 });
    expect(result).toMatchObject({ exitCode: TIMEOUT_EXIT_CODE, timedOut: true });
    expect(Date.now() - started).toBeLessThan(5_000);
    expect(await ends(Number(readFileSync(join(dir, "child.pid"), "utf8")))).toBe(true);
  });

  it("a command that ended in time is not timed out by a child holding its output", async () => {
    const result = await hook("sleep 0.8 & echo hi", { timeoutMs: 400 });
    expect(result).toEqual({ stdout: "hi\n", stderr: "", exitCode: 0, timedOut: false });
  });

  it("a process left in the background is not waited for past a second, and goes on running", async () => {
    const started = Date.now();
    const result = await hook("(sleep 2; echo late; echo done > late.txt; sleep 30) & echo $! > child.pid; echo hi; exit 3", { timeoutMs: 20_000 });
    expect(result).toEqual({ stdout: "hi\n", stderr: "", exitCode: 3, timedOut: false });
    expect(Date.now() - started).toBeLessThan(BACKGROUND_OUTPUT_MS + 900);
    const child = Number(readFileSync(join(dir, "child.pid"), "utf8"));
    try {
      // It can still write to the output nobody reads, without being ended by it.
      await new Promise((resolve) => setTimeout(resolve, 1_500));
      expect(readFileSync(join(dir, "late.txt"), "utf8")).toBe("done\n");
      expect(() => process.kill(child, 0)).not.toThrow();
    } finally {
      process.kill(child, "SIGKILL");
    }
  });

  it("the output that a background process writes within that second is kept", async () => {
    const result = await hook("(sleep 0.3; echo soon; echo oops >&2) & echo hi", { timeoutMs: 5_000 });
    expect(result).toEqual({ stdout: "hi\nsoon\n", stderr: "oops\n", exitCode: 0, timedOut: false });
  });

  it("a process that sends its output elsewhere does not hold the command up", async () => {
    const started = Date.now();
    const result = await hook("sleep 30 >/dev/null 2>&1 & echo $! > child.pid; echo hi", { timeoutMs: 5_000 });
    process.kill(Number(readFileSync(join(dir, "child.pid"), "utf8")), "SIGKILL");
    expect(result).toMatchObject({ stdout: "hi\n", exitCode: 0 });
    expect(Date.now() - started).toBeLessThan(BACKGROUND_OUTPUT_MS);
  });

  it("a command killed by a signal of its own is a failure, not a timeout", async () => {
    expect(await hook("kill -KILL $$")).toMatchObject({ exitCode: 1, timedOut: false });
  });

  it("a missing sh or working folder rejects, and signals no process", async () => {
    const kill = spyOn(process, "kill");
    try {
      const short = { timeoutMs: 20, killGraceMs: 20 };
      const env = { PATH: join(dir, "nowhere") };
      const failures = await Promise.allSettled([
        hook("true", { ...short, cwd: deletedFolder() }),
        withoutPrograms(() => hook("true", { ...short, env })),
      ]);
      expect(failures.map((f) => f.status)).toEqual(["rejected", "rejected"]);
      // Past the budget and the grace: a timer left behind would fire here.
      await new Promise((resolve) => setTimeout(resolve, 100));
      expect(kill).not.toHaveBeenCalled();
    } finally {
      kill.mockRestore();
    }
  });
});

describe("readText", () => {
  it("runtime: reading a missing file gives null", async () => {
    expect(await readText(join(dir, "missing.txt"))).toBeNull();
  });

  it("a missing folder, a folder and a dangling link each give null", async () => {
    symlinkSync(join(dir, "nowhere"), join(dir, "dangling"));
    expect(await readText(join(dir, "no", "such", "file"))).toBeNull();
    expect(await readText(dir)).toBeNull();
    expect(await readText(join(dir, "dangling"))).toBeNull();
  });

  it("an empty file gives an empty string, not null", async () => {
    writeFileSync(join(dir, "empty"), "");
    expect(await readText(join(dir, "empty"))).toBe("");
  });

  it("drops a leading byte order mark and keeps the rest", async () => {
    writeFileSync(join(dir, "bom"), "\ufeff## before_doing\n\u20ac \ufeff\n");
    expect(await readText(join(dir, "bom"))).toBe("## before_doing\n\u20ac \ufeff\n");
  });
});

describe("writeText", () => {
  const mode = (path: string) => statSync(path).mode & 0o777;

  it("runtime: a file write is atomic and creates its folder", async () => {
    const path = join(dir, "a", "b", "state");
    const texts = ["a".repeat(MB), "b".repeat(MB)];
    await writeText(path, texts[0]);
    let writing = true;
    const writes = (async () => {
      for (let i = 1; i <= 40; i++) await writeText(path, texts[i % 2]);
      writing = false;
    })();
    let torn = 0;
    while (writing) {
      if (!texts.includes((await readText(path)) ?? "")) torn++;
    }
    await writes;
    expect(torn).toBe(0);
    expect(readdirSync(join(dir, "a", "b"))).toEqual(["state"]);
  });

  it("stages in the folder it is given, creates both folders and leaves nothing there", async () => {
    const staging = join(dir, "staging");
    await writeText(join(dir, "new", "state"), "text", staging);
    expect(readFileSync(join(dir, "new", "state"), "utf8")).toBe("text");
    expect(readdirSync(staging)).toEqual([]);
  });

  it("an existing file keeps its mode, and a new one gets the usual one", async () => {
    writeFileSync(join(dir, "plain"), "");
    await writeText(join(dir, "new"), "text");
    expect(mode(join(dir, "new"))).toBe(mode(join(dir, "plain")));
    for (const kept of [0o600, 0o666, 0o640]) {
      const path = join(dir, `mode-${kept}`);
      writeFileSync(path, "old");
      chmodSync(path, kept);
      await writeText(path, "text");
      expect(mode(path)).toBe(kept);
      expect(readFileSync(path, "utf8")).toBe("text");
    }
  });

  it("writes through a link instead of replacing it", async () => {
    writeFileSync(join(dir, "target"), "old");
    symlinkSync(join(dir, "target"), join(dir, "link"));
    await writeText(join(dir, "link"), "text");
    expect(lstatSync(join(dir, "link")).isSymbolicLink()).toBe(true);
    expect(readFileSync(join(dir, "target"), "utf8")).toBe("text");
  });

  it.skipIf(isRoot)("refuses a read-only file and leaves it as it was", async () => {
    const path = join(dir, "read-only");
    writeFileSync(path, "old");
    chmodSync(path, 0o444);
    await expect(writeText(path, "text")).rejects.toThrow();
    expect(readFileSync(path, "utf8")).toBe("old");
    expect(readdirSync(dir)).toEqual(["read-only"]);
  });

  it("rejects when the destination is a folder", async () => {
    mkdirSync(join(dir, "folder"));
    await expect(writeText(join(dir, "folder"), "text")).rejects.toThrow();
    expect(readdirSync(dir)).toEqual(["folder"]);
  });

  it("writes in place when the staging folder is a file or a link", async () => {
    const outside = mkdtempSync(join(tmpdir(), "stride-runtime-outside-"));
    try {
      writeFileSync(join(dir, "file"), "kept");
      symlinkSync(outside, join(dir, "link"));
      await writeText(join(dir, "one"), "text", join(dir, "file"));
      await writeText(join(dir, "two"), "text", join(dir, "link"));
      expect(readFileSync(join(dir, "one"), "utf8")).toBe("text");
      expect(readFileSync(join(dir, "two"), "utf8")).toBe("text");
      expect(readFileSync(join(dir, "file"), "utf8")).toBe("kept");
      expect(readdirSync(outside)).toEqual([]);
    } finally {
      rmSync(outside, { recursive: true, force: true });
    }
  });

  it.skipIf(isRoot)("writes in place when the staging folder is read-only", async () => {
    const staging = join(dir, "staging");
    mkdirSync(staging, { mode: 0o500 });
    await writeText(join(dir, "state"), "text", staging);
    expect(readFileSync(join(dir, "state"), "utf8")).toBe("text");
    expect(readdirSync(staging)).toEqual([]);
  });
});

describe("removeFile", () => {
  it("removes a file, and a missing one is not an error", async () => {
    writeFileSync(join(dir, "file"), "");
    await removeFile(join(dir, "file"));
    expect(existsSync(join(dir, "file"))).toBe(false);
    await removeFile(join(dir, "file"));
    await removeFile(join(dir, "no", "such", "file"));
  });

  it("removes a link and keeps what it points to", async () => {
    writeFileSync(join(dir, "target"), "kept");
    symlinkSync(join(dir, "target"), join(dir, "link"));
    await removeFile(join(dir, "link"));
    expect(readdirSync(dir)).toEqual(["target"]);
  });
});

describe("no Bun in what ships", () => {
  it("no code line of a non-test file names the Bun global, a bun module or a $ shell call", () => {
    const uses = readdirSync(import.meta.dir)
      .filter((name) => name.endsWith(".ts") && !name.endsWith(".test.ts"))
      .flatMap((name) =>
        readFileSync(join(import.meta.dir, name), "utf8")
          .split("\n")
          .filter((line) => !/^\s*(\*|\/\/|\/\*)/.test(line))
          // A `$` ending a regular expression in a template is not a shell call.
          .filter((line) => /\bBun\b|from "bun|(^|[^\w})\].*+?])\$`/.test(line))
          .map((line) => `${name}: ${line.trim()}`),
      );
    expect(uses).toEqual([]);
  });

  // `bun test` proves only Bun's own version of Node's modules.
  const node = Bun.which("node");
  const version = node ? Bun.spawnSync([node, "--version"]).stdout.toString() : "";
  const [major, minor] = version.replace("v", "").split(".").map(Number);
  const loadsTypeScript = major > 22 || (major === 22 && minor >= 18);

  it.skipIf(!loadsTypeScript)("runtime.ts works the same in Node", async () => {
    const script = `
      import { runGit, runHookCommand, readText, writeText, removeFile } from ${JSON.stringify(join(import.meta.dir, "runtime.ts"))};
      const env = { PATH: process.env.PATH };
      const opts = { cwd: process.cwd(), env, timeoutMs: 200, killGraceMs: 100 };
      await writeText("folder/state", "text");
      const read = await readText("folder/state");
      await removeFile("folder/state");
      console.log(JSON.stringify({
        read,
        removed: await readText("folder/state"),
        quoted: (await runGit(process.cwd(), ["rev-parse", "--sq-quote", "; x"])).stdout,
        noFolder: (await runGit("/no/such/folder", ["--version"])).exitCode,
        hook: await runHookCommand("echo hi; exit 3", { ...opts, timeoutMs: 10000 }),
        slow: await runHookCommand("echo hi; sleep 30 & sleep 30", opts),
        noShell: await runHookCommand("true", { ...opts, cwd: "/no/such/folder" }).catch(() => "rejected"),
      }));`;
    const child = Bun.spawnSync([node!, "--input-type=module", "-e", script], { cwd: dir });
    expect(child.stderr.toString()).not.toContain("Error");
    expect(JSON.parse(child.stdout.toString())).toEqual({
      read: "text",
      removed: null,
      quoted: " '; x'\n",
      noFolder: NOT_STARTED_EXIT_CODE,
      hook: { stdout: "hi\n", stderr: "", exitCode: 3, timedOut: false },
      slow: { stdout: "hi\n", stderr: "", exitCode: TIMEOUT_EXIT_CODE, timedOut: true },
      noShell: "rejected",
    });
  });
});
