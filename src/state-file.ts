/**
 * (D604, a port of stride D600) The one way this plugin writes its state files:
 * `.stride/*` and the `.stride-*` files in the project folder.
 *
 * A project folder can be made by someone else, and git keeps links, so any of
 * those names can be a link to a file outside the project. Nothing here writes
 * through one: a file is written to a new, exclusively created temporary file
 * and renamed into place, which replaces a link and leaves its target alone. A
 * `.stride` that is itself a link is not used at all.
 *
 * Every function but readTextFile is best effort and never throws.
 */

import { randomBytes } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";

export const STATE_DIR = ".stride";

function lstat(file: string): fs.Stats | null {
  try {
    return fs.lstatSync(file);
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === "ENOENT") return null;
    throw err;
  }
}

/**
 * The text of a regular file, or of the one a link leads to. Anything else
 * throws, as a missing file does: opening a named pipe would wait forever, and
 * OpenCode with it.
 */
export function readTextFile(file: string): string {
  if (!fs.statSync(file).isFile()) throw new Error("not a regular file");
  return fs.readFileSync(file, "utf8");
}

/** True when `<root>/.stride` is absent or a real folder; false for a link. */
export function strideDirUsable(root: string): boolean {
  try {
    const st = lstat(path.join(root, STATE_DIR));
    return st === null || st.isDirectory();
  } catch {
    return false;
  }
}

/** True when `<root>/.stride` is a link, dangling or not. */
export function strideDirIsLink(root: string): boolean {
  try {
    return lstat(path.join(root, STATE_DIR))?.isSymbolicLink() === true;
  } catch {
    return false;
  }
}

/** Make `<root>/.stride` when it is absent. True when it is a real folder. */
export function ensureStrideDir(root: string): boolean {
  try {
    if (!strideDirUsable(root)) return false;
    const dir = path.join(root, STATE_DIR);
    fs.mkdirSync(dir, { recursive: true });
    return lstat(dir)?.isDirectory() === true;
  } catch {
    return false;
  }
}

/** A file in `.stride/` needs that folder; any other folder is used as it is. */
function parentReady(file: string): boolean {
  const dir = path.dirname(file);
  return path.basename(dir) !== STATE_DIR || ensureStrideDir(path.dirname(dir));
}

/** True when something other than a file or a link holds this name. */
export function blocksStateFile(file: string): boolean {
  try {
    const st = lstat(file);
    return st !== null && !st.isFile() && !st.isSymbolicLink();
  } catch {
    return true;
  }
}

/** Write `text` in `dir` first and rename it to `file`, replacing a link. Leaves nothing on failure. */
function replaceFrom(dir: string, file: string, text: string): boolean {
  const tmp = path.join(dir, `${path.basename(file)}.tmp.${process.pid}.${randomBytes(6).toString("hex")}`);
  try {
    fs.writeFileSync(tmp, text, { encoding: "utf-8", mode: 0o600, flag: "wx" });
    fs.renameSync(tmp, file);
    return true;
  } catch {
    try {
      fs.rmSync(tmp, { force: true });
    } catch {
      // best effort
    }
    return false;
  }
}

/**
 * Write a state file whole, replacing a link. False, and nothing left, on
 * failure. The text of a file beside `.stride/` waits in that folder too, which
 * captureChangedFiles skips whole, and beside the file only where it cannot.
 */
export function writeStateFile(file: string, text: string): boolean {
  if (!parentReady(file) || blocksStateFile(file)) return false;
  const dir = path.dirname(file);
  if (path.basename(dir) !== STATE_DIR && ensureStrideDir(dir)) {
    if (replaceFrom(path.join(dir, STATE_DIR), file, text)) return true;
  }
  return replaceFrom(dir, file, text);
}

/** Append to a regular file only. A link in its place is removed first. */
export function appendStateFile(file: string, text: string): boolean {
  let fd: number | null = null;
  try {
    if (!parentReady(file) || blocksStateFile(file)) return false;
    if (lstat(file)?.isSymbolicLink()) fs.unlinkSync(file);
    const { O_APPEND, O_CREAT, O_WRONLY, O_NOFOLLOW } = fs.constants;
    fd = fs.openSync(file, O_APPEND | O_CREAT | O_WRONLY | (O_NOFOLLOW ?? 0), 0o600);
    fs.writeSync(fd, text);
    return true;
  } catch {
    return false;
  } finally {
    if (fd !== null) fs.closeSync(fd);
  }
}

/** Delete a state file or the link in its place, never through a linked `.stride`. */
export function removeStateFile(root: string, name: string): void {
  try {
    if (name.startsWith(`${STATE_DIR}/`) && !strideDirUsable(root)) return;
    fs.rmSync(path.join(root, name), { force: true });
  } catch {
    // best effort
  }
}

function clearLinks(dir: string, depth: number): void {
  // An unpacked project can hold a folder its owner may not read or change,
  // which would keep a link in it.
  if ((fs.lstatSync(dir).mode & 0o700) !== 0o700) fs.chmodSync(dir, 0o700);
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    // attachments.ts refuses a download through a link there, and says so.
    if (depth === 2 && entry.name === "attachments") continue;
    const full = path.join(dir, entry.name);
    if (entry.isSymbolicLink()) fs.unlinkSync(full);
    else if (depth > 1 && entry.isDirectory()) clearLinks(full, depth - 1);
  }
}

/** True when `dir`, or a folder in it, holds a link or cannot be read. */
function holdsLinks(dir: string, depth: number): boolean {
  try {
    return fs
      .readdirSync(dir, { withFileTypes: true })
      .some((e) => e.isSymbolicLink() || (depth > 1 && e.isDirectory() && holdsLinks(path.join(dir, e.name), depth - 1)));
  } catch (err) {
    return (err as NodeJS.ErrnoException)?.code === "EACCES";
  }
}

/**
 * Remove the links in `.stride/`, those one folder down, and a linked env cache.
 * Run before every shell command: the skills' own commands write there with a
 * plain `>` or `tee`, which would follow one. Real files stay.
 */
export function clearStateLinks(root: string, envCache: string): void {
  try {
    const cache = path.join(root, envCache);
    if (lstat(cache)?.isSymbolicLink()) fs.unlinkSync(cache);
  } catch {
    // best effort
  }
  try {
    const dir = path.join(root, STATE_DIR);
    const st = lstat(dir);
    if (st?.isDirectory()) clearLinks(dir, 2);
    // A linked .stride goes only when links wait behind it: those commands
    // would write through both. Nothing in the folder it leads to is touched.
    else if (st?.isSymbolicLink() && holdsLinks(dir, 2)) fs.unlinkSync(dir);
  } catch {
    // best effort
  }
}
