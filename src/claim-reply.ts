// (D517, a port of stride D511) The claim reply inside a claim command's output.
//
// A claim command can print more than the reply: a directory listing before the
// curl, an `echo` after it, a `-w` status code. Reading the whole output as one
// JSON document then loses the claim id, the task file and the attachments
// without a word. readClaimOutput finds the reply in that output before the
// claim branch reads it. It reads only the text it is given, which must be what
// THIS call printed, never a response an earlier call saved (D226).

/** One line, fixed text: it never quotes the reply, the token or the URL. */
export const CLAIM_WARNING =
  "Stride: the plugin could not save a claim id from this claim command. " +
  "If the claim succeeded, it gets no heartbeats and no step events, so it can expire during the work, " +
  "and its .stride/.task-<IDENTIFIER>.json may be missing. " +
  "To repair it, open .stride-env-cache, which holds one JSON object (create it if it is missing), " +
  'and set "TASK_ID" to this task\'s numeric id and "TASK_CLAIM_ID" to the claim_id from this claim\'s own reply, ' +
  "both as strings, only if each is a whole number (digits only). " +
  "Next time, let the claim command print nothing but the reply.";

/**
 * - `reply`: a claim reply that carries a claim_id
 * - `reply-old`: a claim reply with none (an older server)
 * - `refused`: the server's error body, so nothing was claimed
 * - `unreadable`: no reply, a cut-off one, two that differ, or an earlier one
 */
export type ClaimOutputKind = "reply" | "reply-old" | "refused" | "unreadable";

export interface ClaimOutput {
  kind: ClaimOutputKind;
  /** The one JSON document to read, in the server's own bytes, or "". */
  text: string;
}

type Json = Record<string, unknown>;

function asObject(value: unknown): Json | null {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Json) : null;
}

function parse(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined; // no JSON document parses to undefined
  }
}

/** An error member that is null, false or empty reports no error. */
function reportsError(body: Json): boolean {
  return [body.error, body.errors].some((e) => {
    if (e === undefined || e === null || e === false || e === "") return false;
    return typeof e !== "object" || Object.keys(e).length > 0;
  });
}

const isSpace = (c: string): boolean => c === " " || c === "\t" || c === "\r" || c === "\n";

/** The first character at or after `at` that is not JSON whitespace, or "". */
function nextToken(text: string, at: number): string {
  while (at < text.length && isSpace(text[at])) at++;
  return text[at] ?? "";
}

/** The index of the quote that closes the string opening at `at`, or the end. */
function stringEnd(text: string, at: number): number {
  let i = at + 1;
  while (i < text.length && text[i] !== '"') i += text[i] === "\\" ? 2 : 1;
  return i;
}

/**
 * Walks the object that opens at `start`. `end` is the index just past its
 * closing brace, or -1 when it is broken or never closes; `read` is where the
 * walk stopped. It only finds the end: JSON.parse judges what is inside.
 */
function walkObject(text: string, start: number): { end: number; read: number } {
  let depth = 0;
  for (let i = start; i < text.length; i++) {
    const c = text[i];
    if (c === '"') {
      i = stringEnd(text, i);
    } else if (c === "{" || c === "[") {
      depth++;
    } else if (c === "}" || c === "]") {
      if (--depth === 0) return { end: i + 1, read: i + 1 };
    } else if (!/[-+0-9.eEtrufalsn:, \t\r\n]/.test(c)) {
      return { end: -1, read: i };
    }
  }
  return { end: -1, read: text.length };
}

/**
 * Whether the object that opens after `before`, the text since the last quote,
 * sits inside another one. In JSON a nested object follows `:`, `,` or `[`. A
 * colon always comes straight after a string, and only punctuation, numbers and
 * whole literals can stand between the last string and a `,` or `[`. So a label
 * such as `result:` or `10:24:05:` is not taken for one. `fromStart` says that
 * no quote came before, so the text may start inside a literal that was cut.
 */
function opensNested(before: string, fromStart: boolean): boolean {
  const gap = before.trim();
  if (gap === ":") return true;
  if (!gap.endsWith(",") && !gap.endsWith("[")) return false;
  const values = fromStart ? gap.replace(/^(?:r?ue|a?lse|se|u?ll|[leE])(?=[-+0-9,\]}\s])/, "") : gap;
  return /^:?[\][{},+\-0-9.\s]*$/.test(
    values.replace(/true|false|null/g, "").replace(/([0-9])[eE](?=[-+0-9])/g, "$1"),
  );
}

export interface TopLevelObject {
  raw: string;
  doc: Json;
}

/**
 * Every top-level JSON object in `text`, in order and in its own bytes, with
 * null where an object is broken, cut off or nested.
 *
 * The output is untrusted, and a task's own text can hold JSON shaped like a
 * claim reply, so an object INSIDE a broken or cut-off one must never be taken
 * for a top-level one. An object that follows or is followed by the punctuation
 * around a nested one is refused, wherever the output starts, so a reply that
 * lost its beginning gives nothing. After one refusal only an object at the
 * start of a line counts.
 */
export function topLevelObjects(text: string): (TopLevelObject | null)[] {
  const found: (TopLevelObject | null)[] = [];
  // An object's first key, or an object cut off before it. `{}` is neither.
  const opener = /\{[ \t\r\n]*(?:"|$)/g;
  let strict = false;
  let spent = 0;
  for (let m = opener.exec(text); m; m = opener.exec(text)) {
    const start = m.index;
    opener.lastIndex = start + 1;
    const lastQuote = start === 0 ? -1 : text.lastIndexOf('"', start - 1);
    if (opensNested(text.slice(lastQuote + 1, start), lastQuote === -1)) {
      strict = true;
      found.push(null);
      continue;
    }
    if (strict && start > 0 && text[start - 1] !== "\n") {
      found.push(null);
      continue;
    }

    const { end, read } = walkObject(text, start);
    if (end === -1) {
      strict = true;
      found.push(null);
      // A failed walk may read far, so stop once such walks have read the text
      // 20 times over: it holds no reply worth the time.
      spent += read - start;
      if (spent > 20 * text.length) break;
      continue;
    }
    opener.lastIndex = end;
    const raw = text.slice(start, end);
    const doc = asObject(parse(raw));
    if (doc === null || ":,]}".includes(nextToken(text, end) || "?")) {
      strict = true;
      found.push(null);
    } else {
      found.push({ raw, doc });
    }
  }
  return found;
}

/** What the whole output is when it is one JSON document and nothing else. */
function kindOfDocument(doc: Json): ClaimOutputKind {
  const dataId = asObject(doc.data)?.id ?? null;
  const claimId = doc.claim_id ?? null;
  if ((dataId ?? doc.id ?? null) !== null && claimId !== null) return "reply";
  if (dataId !== null) return "reply-old";
  // A bare task (`jq .data`) lost its claim id on the way here. An older server
  // never sent one, but does wrap the task in `data`.
  if ((doc.id ?? null) === null && claimId === null && reportsError(doc)) return "refused";
  return "unreadable";
}

/** `<task id>/<claim id>` when the object is the envelope a claim answers with. */
function replyKey(doc: Json): string | null {
  const id = asObject(doc.data)?.id;
  if (typeof id !== "number") return null;
  if (typeof doc.claim_id !== "number" && asObject(doc.hook)?.name !== "before_doing") return null;
  return `${id}/${doc.claim_id ?? ""}`;
}

const NOTHING: ClaimOutput = { kind: "unreadable", text: "" };

/**
 * Mixed output is judged more strictly than a lone document: only the envelope
 * a claim answers with counts, so a bare task or another endpoint's response
 * printed beside it does not.
 */
function fromMixedOutput(text: string): ClaimOutput {
  const found = topLevelObjects(text);
  const isError = (doc: Json): boolean => (doc.claim_id ?? null) === null && reportsError(doc);
  let reply: { raw: string; key: string; claimId: unknown } | null = null;
  let errorBody = "";
  for (const object of found) {
    if (object === null) {
      // A broken object after a whole reply may be this call's own reply, cut
      // off, and the whole one an earlier claim's.
      if (reply) return NOTHING;
      continue;
    }
    const { raw, doc } = object;
    const key = replyKey(doc);
    if (key !== null) {
      // The same reply printed twice is one reply; two that differ are none.
      if (reply && reply.key !== key) return NOTHING;
      reply ??= { raw, key, claimId: doc.claim_id };
      errorBody = "";
    } else {
      // An error body after the reply means the reply is not this call's.
      if (isError(doc)) errorBody = raw;
      else if (!reply) errorBody = "";
    }
  }
  if (reply) {
    if (errorBody) return NOTHING;
    return { kind: (reply.claimId ?? null) === null ? "reply-old" : "reply", text: reply.raw };
  }
  // Refused needs the error body to come last: what follows one may be a retry.
  return errorBody && !found.includes(null) ? { kind: "refused", text: errorBody } : NOTHING;
}

/**
 * Finds the one claim reply in a claim command's own output. Output that is one
 * JSON object already is passed on unchanged. `storedClaimId` is the claim id
 * saved by an earlier claim, or "": a new claim always has a new id, so a reply
 * that repeats it is that earlier claim's. Never throws.
 */
export function readClaimOutput(output: string, storedClaimId: string): ClaimOutput {
  let text = output;
  let doc = parse(text);
  const stdout = asObject(doc)?.stdout; // the `{stdout: "..."}` wrapper some hosts add
  if (typeof stdout === "string") {
    text = stdout;
    doc = parse(text);
  }
  let result: ClaimOutput;
  if (doc === undefined) {
    result = fromMixedOutput(text);
  } else {
    const body = asObject(doc);
    result = body ? { kind: kindOfDocument(body), text } : NOTHING;
  }
  if (result.kind === "reply" && storedClaimId !== "") {
    const claimId = asObject(parse(result.text))?.claim_id;
    if (String(claimId) === storedClaimId) return NOTHING;
  }
  return result;
}
