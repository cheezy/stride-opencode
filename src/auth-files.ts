// (D604, a port of stride D600) What keeps the credentials file, and the token
// in it, out of the diff that ./capture uploads.
import * as fs from "node:fs";
import * as path from "node:path";
import { runGit } from "./runtime";
import { STRIDE_AUTH_FILE } from "./stride-auth";

/**
 * The credentials file, in any folder and any letter case, since macOS
 * and Windows open it whatever its case. git quotes a path with special
 * characters, so a closing quote may follow the name.
 */
export const AUTH_PATH = /(^"?|\/)\.stride_auth\.md"?$/i;

export function statOf(file: string, cwd: string): fs.Stats | null {
  try {
    return fs.statSync(path.resolve(cwd, file));
  } catch {
    return null;
  }
}

export const comparable = (file: string): string => file.normalize("NFC").toLowerCase();

/** The project paths a link leads through, whether or not they still exist. */
function linkTargets(link: string, root: string): string[] {
  const targets: string[] = [];
  let at = path.resolve(root, link);
  try {
    for (let i = 0; i < 40 && fs.lstatSync(at).isSymbolicLink(); i++) {
      at = path.resolve(fs.realpathSync(path.dirname(at)), fs.readlinkSync(at));
      const inProject = path.relative(root, at).split(path.sep).join("/");
      if (inProject && !inProject.startsWith("../")) targets.push(inProject);
    }
  } catch {
    // the end of the chain does not exist
  }
  return targets;
}

/**
 * Every credentials file, by its identity and, for a linked one, by the path
 * the link leads to: what is written there lands in the file it points at, so
 * that one is left out too, even after the task deleted it.
 */
export async function authFiles(cwd: string): Promise<{ ids: Set<string>; targets: string[] }> {
  const listed = (await runGit(cwd, ["ls-files", "-z", "--cached", "--others"])).stdout.split("\0");
  const ids = new Set<string>();
  const targets: string[] = [];
  let root = cwd;
  try {
    root = fs.realpathSync(cwd);
  } catch {
    // no such folder: nothing is listed either
  }
  for (const file of [STRIDE_AUTH_FILE, ...listed.filter((f) => AUTH_PATH.test(f))]) {
    const st = statOf(file, cwd);
    if (st) ids.add(`${st.dev}:${st.ino}`);
    targets.push(...linkTargets(file, root));
  }
  return { ids, targets };
}

/**
 * A diff without the token, for a credentials file that is not found by its
 * name or link: a moved, copied or deleted one. The value on a line with the
 * file's token label goes, and the current token goes wherever it stands. This
 * runs before the line limit is applied.
 */
export function withoutToken(diff: string, token: string): string {
  const text = diff.replace(/(API Token:).*/gi, "$1 [REDACTED]");
  if (token.length < 8) return text;
  // git cuts the line it quotes after a hunk's second @@, and the token in it.
  const start = token.slice(0, 8);
  return text
    .replaceAll(token, "[REDACTED]")
    .replace(/^(@@ [^@]* @@) .*$/gm, (line, head) => (line.includes(start) ? head : line));
}

/** Every credentials file as git pathspecs, for the diff of one tracked file. */
export function withoutAuthPathspecs(targets: string[]): string[] {
  return [
    `:(exclude,top,icase,glob)**/${STRIDE_AUTH_FILE}`,
    ...targets.map((target) => `:(exclude,top,icase,literal)${target}`),
  ];
}
