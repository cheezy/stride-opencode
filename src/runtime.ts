// The one place this plugin starts a process, and how capture.ts, core.ts and
// diff-upload.ts read and write their files (W3380). The loop-state record in
// capture.ts and the other modules use node:fs directly.
// It uses only Node's own modules, which OpenCode's Bun and Node builds both
// have: V1 hands a plugin Bun's `$`, V2 does not. Keep the TypeScript here
// erasable (no enums), so Node can load the file as it is.
import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { access, chmod, constants, lstat, mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";

export interface CommandResult {
  stdout: string;
  stderr: string;
  exitCode: number;
}

export interface HookCommandResult extends CommandResult {
  timedOut: boolean;
}

/** GNU timeout convention, shared with stride-hook.sh (W1454). */
export const TIMEOUT_EXIT_CODE = 124;

/** The shell's code for a command that could not be started. */
export const NOT_STARTED_EXIT_CODE = 127;

/**
 * Resolves with a child's whole output once it has ended and its pipes have
 * closed, and rejects if it never started. The chunks are joined before they
 * are decoded, so a character split across two of them survives.
 */
function collect(child: ChildProcess): Promise<{ stdout: Buffer; stderr: Buffer; code: number | null }> {
  return new Promise((resolve, reject) => {
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    child.stdout?.on("data", (chunk: Buffer) => stdout.push(chunk));
    child.stderr?.on("data", (chunk: Buffer) => stderr.push(chunk));
    // Stays attached for the child's whole life: an "error" event nobody
    // listens for would take the host down.
    child.on("error", reject);
    child.on("close", (code) =>
      resolve({ stdout: Buffer.concat(stdout), stderr: Buffer.concat(stderr), code }),
    );
  });
}

/**
 * Run git with an argument list, never through a shell, so no file or branch
 * name can become a command. Never rejects: a git that could not start (not
 * installed, folder gone) gives {@link NOT_STARTED_EXIT_CODE} and the error in
 * `stderr`.
 */
export async function runGit(cwd: string, args: readonly string[]): Promise<CommandResult> {
  try {
    const child = spawn("git", args, { cwd, stdio: ["ignore", "pipe", "pipe"] });
    const { stdout, stderr, code } = await collect(child);
    return { stdout: stdout.toString("utf8"), stderr: stderr.toString("utf8"), exitCode: code ?? 1 };
  } catch (err: unknown) {
    return { stdout: "", stderr: String(err), exitCode: NOT_STARTED_EXIT_CODE };
  }
}

/** Signal the child's whole process group, or the child alone if that fails. */
function killGroup(child: ChildProcess, signal: "SIGTERM" | "SIGKILL"): void {
  // Without a pid there is no group, and -0 would name the host's own.
  if (!child.pid || child.pid <= 0) return;
  try {
    process.kill(-child.pid, signal);
  } catch {
    try {
      child.kill(signal);
    } catch {
      // Process already gone
    }
  }
}

/**
 * Run one hook command, which the user wrote in .stride.md, through `sh`. Past
 * `timeoutMs` its process group gets TERM, then KILL after `killGraceMs` if
 * anything in it still holds the output open, and the result is
 * {@link TIMEOUT_EXIT_CODE} with the output so far. `env` is the whole environment, not an addition to this process's.
 * Rejects only when `sh` could not start.
 */
export async function runHookCommand(
  cmd: string,
  opts: { cwd: string; env: Record<string, string>; timeoutMs: number; killGraceMs: number },
): Promise<HookCommandResult> {
  // detached puts sh in its own process group (setsid), so the group kill
  // reaps grandchildren too — a hung `mix test` must not orphan a BEAM.
  const child = spawn("sh", ["-c", cmd], {
    cwd: opts.cwd,
    env: opts.env,
    stdio: ["ignore", "pipe", "pipe"],
    detached: true,
  });

  let timedOut = false;
  let termTimer: ReturnType<typeof setTimeout> | undefined;
  let killTimer: ReturnType<typeof setTimeout> | undefined;
  if (child.pid !== undefined) {
    termTimer = setTimeout(() => {
      // sh may have ended already, at the deadline or before it with a
      // background child still holding the pipes: that is not a timeout.
      if (child.exitCode !== null || child.signalCode !== null) return;
      timedOut = true;
      killGroup(child, "SIGTERM");
      killTimer = setTimeout(() => killGroup(child, "SIGKILL"), opts.killGraceMs);
    }, opts.timeoutMs);
    // On "close", not "exit": when TERM ends sh but not a child that ignores
    // it, KILL must still reach the group or the open pipes never close.
    child.on("close", () => {
      clearTimeout(termTimer);
      clearTimeout(killTimer);
    });
  }

  const { stdout, stderr, code } = await collect(child);
  const decode = (bytes: Buffer) => new TextDecoder().decode(bytes);
  return {
    // Killed by a signal leaves no code; a timeout reports 124 by convention.
    exitCode: timedOut ? TIMEOUT_EXIT_CODE : (code ?? 1),
    stdout: decode(stdout),
    stderr: decode(stderr),
    timedOut,
  };
}

/**
 * The file's text without a leading byte order mark, or null when it is
 * missing or unreadable. An empty file gives "", so compare with null.
 */
export async function readText(path: string): Promise<string | null> {
  try {
    return new TextDecoder().decode(await readFile(path));
  } catch {
    return null;
  }
}

/** What stopped the staging, not the write itself; writing in place may still work. */
const CANNOT_STAGE = new Set(["EACCES", "EPERM", "EROFS", "EXDEV", "ENOENT"]);

/**
 * Write a file whole: a reader sees the old text or the new, never half of
 * one. Creates the file's folder. The text is staged in `stagingDir` (by
 * default the file's own folder) and renamed into place.
 *
 * An existing file keeps its mode, and a read-only one still refuses. A
 * destination that is a link is written through, not replaced, and where
 * nothing can be staged the file is written in place. Rejects when the text
 * could not be written.
 */
export async function writeText(path: string, text: string, stagingDir?: string): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  const current = await lstat(path).catch(() => null);
  if (current && !current.isFile()) return writeFile(path, text);
  if (current) await access(path, constants.W_OK);

  const staging = stagingDir ?? dirname(path);
  await mkdir(staging, { recursive: true }).catch(() => {});
  // lstat, not stat: never stage through a linked folder.
  const folder = await lstat(staging).catch(() => null);
  if (!folder?.isDirectory()) return writeFile(path, text);

  const mode = current ? current.mode & 0o777 : 0o666;
  const tmp = join(staging, `write.${process.pid}.${randomUUID()}.tmp`);
  try {
    await writeFile(tmp, text, { flag: "wx", mode });
    if (current) await chmod(tmp, mode); // the umask may have narrowed it
    await rename(tmp, path);
  } catch (err: unknown) {
    await removeFile(tmp);
    if (!CANNOT_STAGE.has((err as NodeJS.ErrnoException).code ?? "")) throw err;
    await writeFile(path, text);
  }
}

/** Delete a file. A missing one is the expected case; never rejects. */
export async function removeFile(path: string): Promise<void> {
  try {
    await unlink(path);
  } catch {
    // Not there, or not ours to delete
  }
}
