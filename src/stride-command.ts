// Which Stride API call a shell command makes, and the hook that belongs to it.
import type { HookName } from "./parser";

const CLAIM_PATTERN = /\/api\/tasks\/claim/;
const COMPLETE_PATTERN = /\/api\/tasks\/[^/]+\/complete/;
const MARK_REVIEWED_PATTERN = /\/api\/tasks\/[^/]+\/mark_reviewed/;

// (D127, D309) Extract the authoritative task id from a /complete or
// /mark_reviewed command URL. The after_doing finalize and before_review
// self-heal paths always process such a command, whose URL carries the real
// task id — preferring it over the env-cache TASK_ID guards against a stale or
// corrupt cache targeting the changed_files PUT at the wrong (previous) task.
// Pure string parse, no network call. Two id forms are accepted, the two the
// server resolves: a numeric database id, or a task identifier (G/W/D plus
// digits, e.g. W2185). Before D309 only the numeric form was read, so an
// identifier URL fell through to the env cache — stale whenever the claim
// response was concealed — and the diff went to the previous task with no
// error. A claim/next URL or any other segment still yields null (the caller
// then falls back to the env-cache id). The closed class is what makes the
// captured id safe to interpolate into the changed_files PUT path: no slash,
// dot, percent, query or fragment can enter it. This capturing regex is
// intentionally distinct from the structural COMPLETE_PATTERN /
// MARK_REVIEWED_PATTERN above, which route on shape (any segment) rather than
// identity.
const TASK_ID_FROM_COMMAND_PATTERN =
  /\/api\/tasks\/(\d+|[GWD]\d+)\/(?:complete|mark_reviewed)/;

export function taskIdFromCommand(command: string): string | null {
  const match = TASK_ID_FROM_COMMAND_PATTERN.exec(command);
  return match ? match[1] : null;
}

/** Programs that only read or print text: they send no request and run no other program. */
const TEXT_PROGRAMS = new Set(["cat", "cd", "echo", "egrep", "fgrep", "grep", "head", "jq", "ls", "printf", "rg", "tail", "tee", "wc"]);
const TEXT_GIT_COMMANDS = new Set(["add", "diff", "log", "show", "status"]);
// What makes one of them do more, bash's network files and ripgrep's preprocessor,
// and a line joined to the next, which can put a substitution together.
const DOUBTFUL = /\/dev\/(?:tcp|udp)\/|--pre\b|\\\n/;

// One piece of a shell command. A substitution, a parenthesis, an unclosed quote
// and a here-document named in any other way match none of these, so a command
// with one is never taken for text only.
const SHELL_PIECE = new RegExp(
  [
    String.raw`(?<space>[ \t]+)`,
    String.raw`<<(?<tabs>-?)[ \t]*(?:'(?<quoted>[^'\n]+)'|"(?<quoted2>[^"\\$\x60\n]+)"|(?<bare>[\w.-]+))(?=[\s;&|<>]|$)`,
    String.raw`(?<redirect>[<>]&|&>|<<<|>\|)`,
    String.raw`(?<end>[;&|\n])`,
    String.raw`(?<text>\\[^\n;&|]|'[^']*'|"(?:[^"\\$\x60]|\\.|\$(?![({]))*"|\$(?![('{])|<(?![(<])|>(?!\()|[^\\'"$\x60<>;&|()\s])`,
  ].join("|"),
  "y",
);

/** The words of each simple command in a shell command, or null when that cannot be told for sure. */
function simpleCommands(command: string): string[][] | null {
  const found: string[][] = [];
  const bodies: { until: string; tabs: boolean; literal: boolean }[] = [];
  let words: string[] = [];
  let word = "";
  const endWord = () => {
    if (word) words.push(word);
    word = "";
  };
  const endCommand = () => {
    endWord();
    if (words.length > 0) found.push(words);
    words = [];
  };
  for (let at = 0; at < command.length; ) {
    SHELL_PIECE.lastIndex = at;
    const piece = SHELL_PIECE.exec(command);
    if (!piece) return null;
    at += piece[0].length;
    const { space, tabs, quoted, quoted2, bare, redirect, end, text } = piece.groups ?? {};
    // A comment may hold half of a quote, which would hide the lines after it.
    if (text === "#" && word === "") return null;
    if (text) word += text;
    else if (space) endWord();
    else if (redirect) word += redirect;
    else if (end) endCommand();
    else bodies.push({ until: quoted ?? quoted2 ?? bare, tabs: tabs === "-", literal: bare === undefined });
    if (end !== "\n") continue;
    // The bodies of the here-documents start on the next line.
    for (const { until, tabs: indented, literal } of bodies.splice(0)) {
      for (;;) {
        if (at >= command.length) return null;
        const next = command.indexOf("\n", at);
        const line = command.slice(at, next === -1 ? command.length : next);
        at = next === -1 ? command.length : next + 1;
        if ((indented ? line.replace(/^\t+/, "") : line) === until) break;
        if (!literal && /`|\$\(/.test(line)) return null;
      }
    }
  }
  endCommand();
  return bodies.length > 0 ? null : found;
}

/**
 * Whether a command can only read or print text, so a Stride URL in it is a
 * mention and not a call: a search, a note, a commit's log. Every doubt says
 * no, because a hook that runs too often costs less than a completion that
 * skips its after_doing. On Windows it is always no: PowerShell and cmd quote
 * in other ways than the shells this reads.
 */
function onlyHandlesText(command: string, platform: NodeJS.Platform): boolean {
  if (platform === "win32" || DOUBTFUL.test(command)) return false;
  const commands = simpleCommands(command);
  return (
    commands !== null &&
    commands.every(([program, first]) => TEXT_PROGRAMS.has(program) || (program === "git" && TEXT_GIT_COMMANDS.has(first)))
  );
}

export function detectHook(
  phase: "before" | "after",
  command: string,
  platform: NodeJS.Platform = process.platform,
): HookName | null {
  const hook = hookForUrl(phase, command);
  return hook && onlyHandlesText(command, platform) ? null : hook;
}

function hookForUrl(phase: "before" | "after", command: string): HookName | null {
  if (phase === "after") {
    if (CLAIM_PATTERN.test(command)) return "before_doing";
    if (MARK_REVIEWED_PATTERN.test(command)) return "after_review";
    if (COMPLETE_PATTERN.test(command)) return "before_review";
  } else if (phase === "before") {
    if (COMPLETE_PATTERN.test(command)) return "after_doing";
  }
  return null;
}

// (W2302) Any call to the Stride API, not only the three that fire hooks:
// /api/tasks/* (next, claim, complete, PATCH, batch, unclaim, after_goal, ...)
// and /api/agent/*.
const STRIDE_API_CALL_PATTERN = /\/api\/(?:tasks|agent)\b/;

export function callsStrideApi(command: string): boolean {
  return STRIDE_API_CALL_PATTERN.test(command);
}
