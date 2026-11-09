/**
 * (W2530) The pure, IO-free half of the attachment download: the caps, the
 * naming rules, the five pre-download checks and the manifest's serialisation.
 * `src/attachments.ts` does the IO and re-exports everything here.
 *
 * The contract is `stride/docs/porting-attachments.md`; the source of record is
 * `ATTACHMENT_PLAN_JQ` and the manifest step of `download_task_attachments` in
 * stride's `hooks/stride-hook.sh`. Every input is user-authored or server data
 * and is treated as data: a filename never reaches a path, and an id or a
 * download path is used only after it passes its anchored shape check.
 *
 * Nothing here touches the filesystem or the network, and nothing imports from
 * ./index (no import cycle).
 */

/** 25 MiB per file — the server's own limit, in bytes. */
export const ATTACHMENT_FILE_BYTES = 26_214_400;
/** 20 files per task. */
export const ATTACHMENT_MAX_FILES = 20;
/** 100 MiB per task, in bytes. */
export const ATTACHMENT_TOTAL_BYTES = 104_857_600;
/**
 * The wall-clock budget. OpenCode has no host hook timeout, so the plugin's
 * own code enforces this one.
 */
export const ATTACHMENT_BUDGET_SECONDS = 120;

export type AttachmentStatus = "downloaded" | "skipped" | "failed";

/** One `manifest.json` entry, keys in the contract's order. */
export interface ManifestEntry {
  id: unknown;
  filename: unknown;
  local_file: string | null;
  content_type: unknown;
  byte_size: unknown;
  sha256: unknown;
  comment_id: unknown;
  uploaded_at: unknown;
  download_path: string | null;
  status: AttachmentStatus | "pending";
  reason: string | null;
}

/** A planned entry: the manifest entry plus what the download needs. */
export interface PlannedAttachment {
  entry: ManifestEntry;
  path: string | null;
  size: number | null;
  sha: string | null;
}

const ATTACHMENT_ID_NUMBER = /^[0-9]{1,64}$/;
const ATTACHMENT_ID_STRING = /^[A-Za-z0-9-]{1,64}$/;
const TASK_ID_DIGITS = /^[0-9]{1,20}$/;
const SHA256_HEX = /^[0-9a-f]{64}$/;
const NAME_CHAR = /^[A-Za-z0-9._-]$/;

export function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** A server value "as the server sent it": absent becomes null, so every key survives JSON. */
function asSent(o: Record<string, unknown>, key: string): unknown {
  const value = o[key];
  return value === undefined ? null : value;
}

/** Cap a sanitised name at 100 characters, keeping an extension of at most 16. */
function capLength(name: string): string {
  if (name.length <= 100) return name;
  const dot = name.lastIndexOf(".");
  const extLength = name.length - dot;
  return dot > 0 && extLength <= 16
    ? name.slice(0, 100 - extLength) + name.slice(dot)
    : name.slice(0, 100);
}

/**
 * The saved basename for a user-supplied filename (contract "File naming",
 * steps 1-5). The part after the last `/` and then the last `\`; every code
 * point outside `A-Za-z0-9._-` becomes one `_` (`for…of` walks code points, so
 * an emoji is one `_`, not two); leading dots stripped; capped at 100
 * characters keeping an extension of at most 16; empty becomes `attachment`.
 */
export function sanitiseAttachmentName(filename: unknown): string {
  let name = typeof filename === "string" ? filename : "";
  name = name.slice(name.lastIndexOf("/") + 1);
  name = name.slice(name.lastIndexOf("\\") + 1);
  let out = "";
  for (const ch of name) out += NAME_CHAR.test(ch) ? ch : "_";
  out = capLength(out.replace(/^\.+/, ""));
  return out === "" ? "attachment" : out;
}

/**
 * The attachment id as the `<id>-` prefix, or null (`unsafe_id`). A number
 * must render as plain digits, so -1, 1.5 and 1e21 are refused; a string must
 * be 1-64 characters of `A-Za-z0-9-`.
 */
export function attachmentIdString(id: unknown): string | null {
  if (typeof id === "number") {
    const text = String(id);
    return ATTACHMENT_ID_NUMBER.test(text) ? text : null;
  }
  if (typeof id === "string" && ATTACHMENT_ID_STRING.test(id)) return id;
  return null;
}

/** The claimed task's numeric id as 1-20 digits, or null. */
export function claimedTaskIdString(data: unknown): string | null {
  if (!isPlainObject(data)) return null;
  const id = data.id;
  const text = typeof id === "number" ? String(id) : id;
  return typeof text === "string" && TASK_ID_DIGITS.test(text) ? text : null;
}

/**
 * The download path when it is exactly `/api/tasks/<tid>/attachments/<digits>`,
 * else null (`unsafe_url`). The anchored match refuses an absolute or
 * protocol-relative URL, `..`, `//`, a query, a fragment, percent-encoding, a
 * backslash, whitespace, and any other task's files. `tid` is digits only, so
 * it is safe inside the pattern.
 */
export function attachmentDownloadPath(url: unknown, tid: string | null): string | null {
  if (tid === null || typeof url !== "string") return null;
  return new RegExp(`^/api/tasks/${tid}/attachments/[0-9]{1,20}$`).test(url) ? url : null;
}

/** A declared byte_size the caps can use: a non-negative integer, else null. */
function declaredSize(b: unknown): number | null {
  return typeof b === "number" && Number.isInteger(b) && b >= 0 ? b : null;
}

/**
 * The first of the five checks that fails, in the contract's order, or null
 * when the entry is accepted. `accepted` and `total` count accepted entries
 * only.
 */
function rejection(
  sid: string | null,
  path: string | null,
  size: number | null,
  accepted: number,
  total: number,
): string | null {
  if (sid === null) return "unsafe_id";
  if (path === null) return "unsafe_url";
  if (size === null || size > ATTACHMENT_FILE_BYTES) return "too_large";
  if (accepted >= ATTACHMENT_MAX_FILES) return "count_cap";
  if (total + size > ATTACHMENT_TOTAL_BYTES) return "total_cap";
  return null;
}

/**
 * The plan: one entry per server entry, in server order, with the five
 * pre-download checks applied in the contract's order. An accepted entry is
 * `pending` until the download settles it. `download_path` is computed on its
 * own, so an `unsafe_id` entry with a good URL still carries its path.
 */
export function planAttachments(data: unknown): PlannedAttachment[] {
  const task = isPlainObject(data) ? data : {};
  const list = Array.isArray(task.attachments) ? task.attachments : [];
  const tid = claimedTaskIdString(task);
  const plan: PlannedAttachment[] = [];
  let accepted = 0;
  let total = 0;
  for (const item of list) {
    const o = isPlainObject(item) ? item : {};
    const sid = attachmentIdString(o.id);
    const path = attachmentDownloadPath(o.download_url, tid);
    const size = declaredSize(o.byte_size);
    const reason = rejection(sid, path, size, accepted, total);
    if (reason === null) {
      accepted += 1;
      total += size as number;
    }
    const s = o.sha256;
    plan.push({
      entry: {
        id: asSent(o, "id"),
        filename: asSent(o, "filename"),
        local_file: reason === null ? `${sid}-${sanitiseAttachmentName(o.filename)}` : null,
        content_type: asSent(o, "content_type"),
        byte_size: asSent(o, "byte_size"),
        sha256: asSent(o, "sha256"),
        comment_id: asSent(o, "comment_id"),
        uploaded_at: asSent(o, "uploaded_at"),
        download_path: path,
        status: reason === null ? "pending" : "skipped",
        reason,
      },
      path,
      size,
      sha: typeof s === "string" && SHA256_HEX.test(s) ? s : null,
    });
  }
  return plan;
}

/**
 * `manifest.json` version 1: compact JSON with the contract's key order and
 * one trailing LF. No timestamp of its own, no URL, no header, no token.
 */
export function serialiseManifest(
  data: unknown,
  budgetSeconds: number,
  entries: ManifestEntry[],
): string {
  const task = isPlainObject(data) ? data : {};
  return (
    JSON.stringify({
      manifest_version: 1,
      task: {
        id: typeof task.id === "number" ? task.id : null,
        identifier: typeof task.identifier === "string" ? task.identifier : null,
      },
      caps: {
        file_bytes: ATTACHMENT_FILE_BYTES,
        files: ATTACHMENT_MAX_FILES,
        total_bytes: ATTACHMENT_TOTAL_BYTES,
        budget_seconds: budgetSeconds,
      },
      attachments: entries.map((e) => ({
        id: e.id,
        filename: e.filename,
        local_file: e.status === "downloaded" ? e.local_file : null,
        content_type: e.content_type,
        byte_size: e.byte_size,
        sha256: e.sha256,
        comment_id: e.comment_id,
        uploaded_at: e.uploaded_at,
        download_path: e.download_path,
        status: e.status,
        reason: e.status === "downloaded" ? null : e.reason,
      })),
    }) + "\n"
  );
}

/** The budget actually used: a requested value may only SHORTEN it (an integer 0-120). */
export function effectiveBudget(requested: unknown): number {
  return typeof requested === "number" &&
    Number.isInteger(requested) &&
    requested >= 0 &&
    requested <= ATTACHMENT_BUDGET_SECONDS
    ? requested
    : ATTACHMENT_BUDGET_SECONDS;
}
