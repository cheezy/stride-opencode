// Starts a program and, when it ends or has to be stopped, stops everything it
// started (W3385). Killing its process group is not enough: the plugin gives
// every section its own group, and OpenCode V2 starts a server of its own.
import { spawn, spawnSync } from "node:child_process";
import { closeSync, openSync, readdirSync, readlinkSync, realpathSync } from "node:fs";

export interface Process {
  pid: number;
  ppid: number;
  pgid: number;
  /** When it started. With the pid it names one process, also after a pid is used again. */
  start: string;
  command: string;
}

const PS_LINE = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\S+)\s+(\w{3}\s+\w{3}\s+\d+\s+[\d:]+\s+\d{4})\s+(.*)$/;

/** Every process on this machine, without the ones that ended and wait for their parent. */
export function processList(): Process[] {
  const ps = spawnSync("ps", ["-axo", "pid=,ppid=,pgid=,stat=,lstart=,command="], {
    encoding: "utf8",
    env: { PATH: process.env.PATH, LC_ALL: "C" },
    maxBuffer: 64 * 1024 * 1024,
  });
  if (ps.status !== 0) throw new Error(`ps failed, so the started processes cannot be found: ${ps.stderr || ps.error}`);
  return ps.stdout.split("\n").flatMap((line) => {
    const [, pid, ppid, pgid, stat, start, command] = PS_LINE.exec(line) ?? [];
    if (!pid || stat.startsWith("Z")) return [];
    return [{ pid: Number(pid), ppid: Number(ppid), pgid: Number(pgid), start, command }];
  });
}

/** The processes whose working folder is `folder` or inside it, as far as this user may see. */
function processesIn(folder: string): Set<number> {
  const root = realpathSync(folder);
  const inside = (dir: string) => dir === root || dir.startsWith(`${root}/`);
  if (process.platform === "linux") {
    const cwd = (pid: string) => {
      try {
        return readlinkSync(`/proc/${pid}/cwd`);
      } catch {
        return ""; // It ended, or it belongs to someone else.
      }
    };
    return new Set(readdirSync("/proc").filter((name) => /^\d+$/.test(name) && inside(cwd(name))).map(Number));
  }
  const args = ["-w", "-a", "-d", "cwd", "-u", String(process.getuid?.()), "-Fpn"];
  const lsof = spawnSync("lsof", args, { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  if (lsof.error) throw new Error(`lsof failed, so the started processes cannot be found: ${lsof.error}`);
  const found = new Set<number>();
  let pid = 0;
  for (const line of lsof.stdout.split("\n")) {
    if (line.startsWith("p")) pid = Number(line.slice(1));
    else if (line.startsWith("n") && inside(line.slice(1))) found.add(pid);
  }
  return found;
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function signalQuietly(pid: number, signal: NodeJS.Signals): void {
  try {
    process.kill(pid, signal);
  } catch {
    // It ended by itself.
  }
}

/**
 * Remembers the processes of a run: the ones it launched, their descendants,
 * the members of their groups, and any whose command names `folder`, which only
 * this run uses. It has to look while they run, because a process whose parent
 * has ended no longer shows whose it was. One that lost its parent between two
 * looks is found at the end by its working folder.
 */
export class ProcessTracker {
  /** Our own children that have not been reaped, so their pids are still theirs. */
  readonly launched = new Set<number>();
  private seen = new Map<number, string>();
  private groups = new Set<number>();

  constructor(
    private readonly folder: string,
    private readonly graceMs = 3000,
  ) {}

  /** The run's processes that are alive now. */
  scan(alsoIn = new Set<number>()): Process[] {
    const all = processList();
    const safe = this.ownFamily(all);
    const ours = new Map<number, Process>();
    const isOurs = (p: Process) =>
      this.launched.has(p.pid) ||
      this.seen.get(p.pid) === p.start ||
      ours.has(p.ppid) ||
      this.groups.has(p.pgid) ||
      alsoIn.has(p.pid) ||
      p.command.includes(this.folder);
    for (let before = -1; before !== ours.size; ) {
      before = ours.size;
      for (const p of all) {
        if (ours.has(p.pid) || safe.pids.has(p.pid) || !isOurs(p)) continue;
        ours.set(p.pid, p);
        if (!safe.groups.has(p.pgid)) this.groups.add(p.pgid);
      }
    }
    this.seen = new Map([...ours.values()].map((p) => [p.pid, p.start]));
    this.groups = new Set([...ours.values()].map((p) => p.pgid).filter((pgid) => !safe.groups.has(pgid)));
    return [...ours.values()];
  }

  /** This program and its ancestors, which are never stopped, and their groups. */
  private ownFamily(all: Process[]) {
    const byPid = new Map(all.map((p) => [p.pid, p]));
    const pids = new Set<number>();
    const groups = new Set<number>();
    for (let p = byPid.get(process.pid); p && !pids.has(p.pid); p = byPid.get(p.ppid)) {
      pids.add(p.pid);
      groups.add(p.pgid);
    }
    return { pids, groups };
  }

  /** Stops every process of the run: TERM, then KILL for what is left. Throws when one survives. */
  async stop(): Promise<void> {
    try {
      for (const signal of ["SIGTERM", "SIGKILL"] as const) {
        const running = this.scan(processesIn(this.folder));
        if (running.length === 0) return;
        for (const p of running) signalQuietly(p.pid, signal);
        const until = Date.now() + this.graceMs;
        for (let left = this.scan(); left.length > 0 && Date.now() < until; left = this.scan()) {
          // One of them may have started another between the look and the signal.
          if (signal === "SIGKILL") for (const p of left) signalQuietly(p.pid, signal);
          await sleep(50);
        }
      }
    } catch (error) {
      // Without ps only the groups that we started or last saw are known.
      for (const pgid of new Set([...this.launched, ...this.groups])) signalQuietly(-pgid, "SIGKILL");
      throw error;
    }
    const left = this.scan(processesIn(this.folder));
    if (left.length > 0) throw new Error(`still running: ${left.map((p) => `${p.pid} ${p.command}`).join("; ")}`);
  }
}

export interface LaunchOptions {
  cwd: string;
  env: Record<string, string>;
  /** Gets stdout and stderr. A pipe could be held open by a process left behind. */
  logFile: string;
  limitMs: number;
  signal: AbortSignal;
  tracker: ProcessTracker;
  /**
   * For a program that does not end by itself: what to do with it. When this is
   * done the program is stopped, and that counts as an exit with 0. The signal
   * is aborted as soon as the program is over for any other reason.
   */
  drive?: (signal: AbortSignal) => Promise<void>;
}

export interface Ended {
  /** The exit code; null when a signal or the time limit ended it. */
  code: number | null;
  timedOut: boolean;
}

/** Runs a program to its end, its time limit or an abort, and then stops all it started. */
export async function launch([program, ...args]: string[], options: LaunchOptions): Promise<Ended> {
  const { cwd, env, limitMs, signal, tracker } = options;
  signal.throwIfAborted();
  const log = openSync(options.logFile, "a");
  // Its own group, so a Ctrl-C reaches only this program, which then cleans up.
  const child = spawn(program, args, { cwd, env, detached: true, stdio: ["ignore", log, log] });
  closeSync(log);
  const pid = child.pid;
  if (pid !== undefined) {
    tracker.launched.add(pid);
    // From here on the system may give its pid to another program.
    child.once("exit", () => tracker.launched.delete(pid));
  }

  let limit: Timer | undefined;
  let watch: Timer | undefined;
  let onAbort: (() => void) | undefined;
  const over = new AbortController();
  try {
    return await new Promise<Ended>((resolve, reject) => {
      child.once("error", reject);
      child.once("exit", (code) => resolve({ code, timedOut: false }));
      limit = setTimeout(() => resolve({ code: null, timedOut: true }), limitMs);
      watch = setInterval(() => {
        try {
          tracker.scan();
        } catch (error) {
          reject(error);
        }
      }, 250);
      onAbort = () => reject(signal.reason);
      signal.addEventListener("abort", onAbort, { once: true });
      options.drive?.(over.signal).then(() => resolve({ code: 0, timedOut: false }), reject);
    });
  } finally {
    over.abort();
    clearTimeout(limit);
    clearInterval(watch);
    if (onAbort) signal.removeEventListener("abort", onAbort);
    if (pid !== undefined) await tracker.stop();
  }
}
