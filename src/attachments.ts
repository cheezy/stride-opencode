/**
 * (W2530) Download a claimed task's attachments into
 * `.stride/attachments/<STEM>/`, and remove that directory on a proven
 * completion — the OpenCode port of stride W2522.
 *
 * The contract is `stride/docs/porting-attachments.md`; the source of record is
 * `download_task_attachments` in stride's `hooks/stride-hook.sh`. In short:
 *
 * - The list is the `data.attachments` of THIS claim's own proven response,
 *   never a cached or canonical file (the D226 trap). The caller passes it in.
 * - Each entry gets five checks in order — `unsafe_id`, `unsafe_url`,
 *   `too_large`, `count_cap`, `total_cap` — before any request is made. The
 *   two caps count ACCEPTED entries only, so the outcome depends on the list
 *   alone, never on timing.
 * - Only a `download_url` of exactly `/api/tasks/<claimed id>/attachments/<n>`
 *   is fetched, joined to the API URL from `.stride_auth.md`. The token is sent
 *   only to that origin. Redirects are NOT followed (`redirect: "manual"`): a
 *   3xx is recorded as `http_<code>`, which is how the token is kept off every
 *   other host.
 * - Each body is streamed to a staged file with a running byte count and an
 *   incremental SHA-256, and is renamed to `<id>-<sanitised basename>` only
 *   when both match. `manifest.json` is written LAST, staged and renamed, so
 *   its presence means every entry is settled.
 * - A symlinked `.stride`, `.stride/attachments` or task directory refuses the
 *   whole run. Nothing is ever written to stdout; one summary line goes to
 *   stderr. The token is never logged, printed or written to a file.
 *
 * Attachment contents and filenames are user-authored, untrusted data: they
 * are saved and described, never executed, opened or unpacked, and a filename
 * never reaches a path.
 *
 * Every export here is best-effort. A claim has already succeeded by the time
 * this runs, and a completion has already been accepted, so no failure in this
 * module may surface as an exception.
 *
 * The pure half — caps, naming, the five checks and the manifest's
 * serialisation — lives in ./attachments-plan and is re-exported here. This
 * module deliberately imports nothing from ./index (no import cycle).
 */
import { createHash } from "node:crypto";
import {
  closeSync,
  existsSync,
  lstatSync,
  mkdirSync,
  openSync,
  renameSync,
  rmSync,
  unlinkSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import {
  effectiveBudget,
  planAttachments,
  serialiseManifest,
  type ManifestEntry,
  type PlannedAttachment,
} from "./attachments-plan";
import { resolveStrideApiToken, resolveStrideApiUrl } from "./capture";
import { taskFileStem } from "./task-file";

export {
  ATTACHMENT_BUDGET_SECONDS,
  ATTACHMENT_FILE_BYTES,
  ATTACHMENT_MAX_FILES,
  ATTACHMENT_TOTAL_BYTES,
  attachmentDownloadPath,
  attachmentIdString,
  claimedTaskIdString,
  effectiveBudget,
  planAttachments,
  sanitiseAttachmentName,
  serialiseManifest,
  type AttachmentStatus,
  type ManifestEntry,
  type PlannedAttachment,
} from "./attachments-plan";

/**
 * The hosted API edge refuses library User-Agents (403, error code 1010), so
 * every request carries a curl-like one. `curl/8` is stride's own fallback.
 */
export const ATTACHMENT_USER_AGENT = "curl/8";

/** A fetch the tests can replace. Called as `fetch(url, init)`. */
export type AttachmentFetch = (url: string, init: RequestInit) => Promise<Response>;

export interface AttachmentDeps {
  /** Defaults to `globalThis.fetch`, read at call time. */
  fetch?: AttachmentFetch;
  /** Milliseconds since the epoch. Defaults to `Date.now`. */
  now?: () => number;
  /** May only SHORTEN the budget: an integer 0-120, anything else is ignored. */
  budgetSeconds?: number;
}

export interface AttachmentsSummary {
  stem: string;
  downloaded: number;
  skipped: number;
  failed: number;
}

const HTTPS_BASE = /^https:\/\/./;
const LOOPBACK_HTTP_BASE = /^http:\/\/(localhost|127\.0\.0\.1|\[::1\])(:[0-9]*)?$/;

function warn(stem: string, message: string): void {
  try {
    process.stderr.write(`stride: attachments ${stem}: ${message}\n`);
  } catch {
    // best effort
  }
}

/**
 * What sits at a directory path, judged by lstat so a symlink is judged as
 * itself. Anything that is not a plain directory — a symlink, a file, or an
 * lstat error other than "absent" — is refused (fail closed).
 */
function dirState(path: string): "absent" | "dir" | "refused" {
  try {
    const st = lstatSync(path);
    return st.isDirectory() && !st.isSymbolicLink() ? "dir" : "refused";
  } catch (err) {
    return (err as { code?: unknown })?.code === "ENOENT" ? "absent" : "refused";
  }
}

/** A staged name inside `dir`. Every prefix starts with `.`, which no `<id>-` name can. */
function stagedName(dir: string, prefix: string): string {
  return `${dir}/${prefix}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}`;
}

/** Remove a file, ignoring every error. */
function removeQuietly(path: string): void {
  try {
    rmSync(path, { force: true });
  } catch {
    // best effort
  }
}

/** Write `text` under a staged name and rename it onto `dest`. False on any failure. */
function writeStaged(dir: string, prefix: string, text: string, dest: string): boolean {
  const tmp = stagedName(dir, prefix);
  try {
    writeFileSync(tmp, text, { encoding: "utf-8", flag: "wx", mode: 0o600 });
    renameSync(tmp, dest);
    return true;
  } catch {
    removeQuietly(tmp);
    return false;
  }
}

/** Remove a task directory, its manifest FIRST, so no reader sees a manifest naming files already gone. */
function removeTaskDir(tdir: string): void {
  rmSync(`${tdir}/manifest.json`, { force: true });
  rmSync(tdir, { recursive: true, force: true });
}

interface ApiTarget {
  base: string;
  token: string;
}

/**
 * The API URL and token from `.stride_auth.md` ONLY — the empty command means
 * the resolvers' command-text fallback can never supply them. Plain http is
 * allowed only for a loopback API URL. Null means nothing is fetched.
 */
async function resolveApi(projectDir: string): Promise<ApiTarget | null> {
  const url = await resolveStrideApiUrl(projectDir, "");
  const token = await resolveStrideApiToken(projectDir, "");
  const base = (url ?? "").replace(/\/+$/, "");
  if (!token) return null;
  if (!HTTPS_BASE.test(base) && !LOOPBACK_HTTP_BASE.test(base)) return null;
  return { base, token };
}

/** Write every byte of `chunk` to `fd`. */
function writeAll(fd: number, chunk: Uint8Array): void {
  let offset = 0;
  while (offset < chunk.length) {
    offset += writeSync(fd, chunk, offset, chunk.length - offset);
  }
}

/**
 * One GET to the configured API origin, never followed: `redirect: "manual"`
 * leaves a 3xx as the response, so the token never reaches another host.
 * Returns the response, or the reason the request failed.
 */
async function requestAttachment(
  api: ApiTarget,
  url: string,
  signal: AbortSignal,
  fetchFn: AttachmentFetch,
): Promise<Response | string> {
  try {
    return await fetchFn(url, {
      method: "GET",
      headers: {
        Authorization: `Bearer ${api.token}`,
        "User-Agent": ATTACHMENT_USER_AGENT,
        "Accept-Encoding": "identity",
      },
      redirect: "manual",
      signal,
    });
  } catch {
    return signal.aborted ? "time_budget" : "transport";
  }
}

/** Null for a 200; otherwise the body is cancelled and the status is the reason. */
function statusReason(resp: Response): string | null {
  if (resp.status === 200) return null;
  try {
    void resp.body?.cancel().catch(() => {});
  } catch {
    // best effort
  }
  return resp.status >= 100 && resp.status <= 999 ? `http_${resp.status}` : "transport";
}

interface StreamedBody {
  got: number;
  over: boolean;
  readError: string | null;
  digest: string;
}

/**
 * Stream the body to `fd` with a running byte count and an incremental
 * SHA-256. Stops — and cancels the stream — at the first chunk that would take
 * it past `size`, so nothing past the declared size reaches the disk. A read
 * that fails because the budget's abort signal fired is `time_budget`.
 */
async function streamBody(
  resp: Response,
  fd: number,
  size: number,
  signal: AbortSignal,
): Promise<StreamedBody> {
  const hash = createHash("sha256");
  const out: StreamedBody = { got: 0, over: false, readError: null, digest: "" };
  const reader = resp.body?.getReader();
  try {
    for (;;) {
      if (!reader) break;
      const { done, value } = await reader.read();
      if (done) break;
      if (out.got + value.length > size) {
        out.over = true;
        void reader.cancel().catch(() => {});
        break;
      }
      writeAll(fd, value);
      hash.update(value);
      out.got += value.length;
    }
  } catch {
    out.readError = signal.aborted ? "time_budget" : "transport";
  }
  out.digest = hash.digest("hex");
  return out;
}

/**
 * The verdict on a 200's body, in the hook's precedence: an over-long body is
 * `size_mismatch` however the read stopped; then a failed read; then a short
 * body; then the hash. A missing or malformed server sha256 fails closed.
 */
function bodyReason(body: StreamedBody, size: number, sha: string | null): string | null {
  if (body.over) return "size_mismatch";
  if (body.readError) return body.readError;
  if (body.got !== size) return "size_mismatch";
  if (sha === null || body.digest !== sha) return "sha256_mismatch";
  return null;
}

/**
 * Download one accepted entry into a staged file, and rename it into place
 * only when its length and hash match. Returns null on success, else the
 * reason. The status decides first, so a 500 whose error body is longer than
 * the file is `http_500`. A failed file never stays on disk.
 */
async function fetchOne(
  api: ApiTarget,
  item: PlannedAttachment,
  tdir: string,
  leftMs: number,
  fetchFn: AttachmentFetch,
): Promise<string | null> {
  const url = `${api.base}${item.path}`;
  if (new URL(url).origin !== new URL(api.base).origin) return "transport";
  const part = stagedName(tdir, ".part");
  let fd: number | null = null;
  let kept = false;
  try {
    fd = openSync(part, "wx", 0o600);
    const signal = AbortSignal.timeout(Math.max(1, Math.floor(leftMs)));
    const resp = await requestAttachment(api, url, signal, fetchFn);
    if (typeof resp === "string") return resp;
    const failedStatus = statusReason(resp);
    if (failedStatus) return failedStatus;
    const body = await streamBody(resp, fd, item.size as number, signal);
    const failedBody = bodyReason(body, item.size as number, item.sha);
    if (failedBody) return failedBody;
    closeSync(fd);
    fd = null;
    renameSync(part, `${tdir}/${item.entry.local_file}`);
    kept = true;
    return null;
  } catch {
    return "transport";
  } finally {
    if (fd !== null) {
      try {
        closeSync(fd);
      } catch {
        // best effort
      }
    }
    if (!kept) removeQuietly(part);
  }
}

/**
 * Settle every pending entry, sequentially and in server order, inside the
 * wall-clock budget. An entry reached after the deadline is skipped as
 * `time_budget` without a request; with no usable API target every request
 * fails as `transport` without being made. An unexpected throw fails only
 * its own entry, so the manifest is still written.
 */
async function runPlan(
  plan: PlannedAttachment[],
  api: ApiTarget | null,
  tdir: string,
  deadline: number,
  now: () => number,
  fetchFn: AttachmentFetch,
): Promise<void> {
  for (const item of plan) {
    if (item.entry.status !== "pending") continue;
    const entry = item.entry;
    try {
      const left = deadline - now();
      if (left <= 0) {
        entry.status = "skipped";
        entry.reason = "time_budget";
        continue;
      }
      const reason = api ? await fetchOne(api, item, tdir, left, fetchFn) : "transport";
      entry.status = reason === null ? "downloaded" : "failed";
      entry.reason = reason;
    } catch {
      entry.status = "failed";
      entry.reason = "transport";
    }
  }
}

/**
 * Make `.stride/attachments/` and its `.gitignore` (staged and renamed, before
 * any file; a symlinked one is removed rather than written through, and one
 * that is a directory refuses), then replace the task directory. True when
 * the task directory is ready and empty.
 */
function prepareDirectories(stem: string, adir: string, tdir: string): boolean {
  try {
    mkdirSync(adir, { recursive: true });
  } catch {
    // judged just below
  }
  if (dirState(adir) !== "dir") {
    warn(stem, "could not create .stride/attachments; nothing written");
    return false;
  }
  const gitignore = `${adir}/.gitignore`;
  try {
    if (lstatSync(gitignore).isSymbolicLink()) unlinkSync(gitignore);
  } catch {
    // absent — the ordinary first claim
  }
  if (existsSync(gitignore) && !lstatSync(gitignore).isFile()) {
    warn(stem, ".stride/attachments/.gitignore is not a regular file; nothing downloaded");
    return false;
  }
  if (!writeStaged(adir, ".gitignore", "*\n", gitignore)) {
    warn(stem, "could not write .stride/attachments/.gitignore; nothing downloaded");
    return false;
  }
  if (dirState(tdir) === "dir") removeTaskDir(tdir);
  try {
    mkdirSync(tdir);
  } catch {
    // judged just below
  }
  if (dirState(tdir) !== "dir") {
    warn(stem, "could not create the task directory; nothing downloaded");
    return false;
  }
  return true;
}

/** Write the manifest LAST, staged and renamed, then print the one summary line. */
function finish(
  stem: string,
  data: unknown,
  budget: number,
  entries: ManifestEntry[],
  tdir: string,
): AttachmentsSummary | null {
  const manifest = serialiseManifest(data, budget, entries);
  if (!writeStaged(tdir, ".manifest", manifest, `${tdir}/manifest.json`)) {
    warn(stem, "could not write manifest.json");
    return null;
  }
  const count = (s: string) => entries.filter((e) => e.status === s).length;
  const summary = {
    stem,
    downloaded: count("downloaded"),
    skipped: count("skipped"),
    failed: count("failed"),
  };
  warn(stem, `${summary.downloaded} downloaded, ${summary.skipped} skipped, ${summary.failed} failed`);
  return summary;
}

/**
 * The two outcomes that need no download: a symlinked or non-directory
 * `.stride`, `.stride/attachments` or task directory refuses the run (announced
 * only when there was something to download), and a claim with no attachments
 * creates nothing while removing a directory an earlier claim of this task
 * left. True when either applied.
 */
function settledWithoutDownload(
  stem: string,
  projectDir: string,
  data: Record<string, unknown>,
  tdir: string,
): boolean {
  const count = Array.isArray(data.attachments) ? data.attachments.length : 0;
  const dirs = [`${projectDir}/.stride`, `${projectDir}/.stride/attachments`, tdir];
  if (dirs.some((d) => dirState(d) === "refused")) {
    if (count > 0) {
      warn(stem, "a .stride, .stride/attachments or task directory is a symlink or not a directory; nothing written");
    }
    return true;
  }
  if (count > 0) return false;
  if (dirState(tdir) === "dir") removeTaskDir(tdir);
  return true;
}

/**
 * Download the attachments a proven claim listed. `taskData` is the claim
 * response's `.data`, taken from that call's own output.
 *
 * A symlinked `.stride`, `.stride/attachments` or task directory refuses the
 * run. A claim with no attachments creates nothing, and removes a directory
 * an earlier claim of the same task left. A re-claim replaces the directory.
 *
 * @returns the counts written to the manifest, or null when no manifest was
 * written. Never throws.
 */
export async function downloadAttachments(
  projectDir: string,
  taskData: unknown,
  deps: AttachmentDeps = {},
): Promise<AttachmentsSummary | null> {
  let stem: string | null = null;
  try {
    stem = taskFileStem(taskData);
    if (!stem) return null;
    const data = taskData as Record<string, unknown>;
    const adir = `${projectDir}/.stride/attachments`;
    const tdir = `${adir}/${stem}`;
    if (settledWithoutDownload(stem, projectDir, data, tdir)) return null;
    const plan = planAttachments(data);
    if (!prepareDirectories(stem, adir, tdir)) return null;
    const api = await resolveApi(projectDir);
    const now = deps.now ?? Date.now;
    const budget = effectiveBudget(deps.budgetSeconds);
    const fetchFn: AttachmentFetch = deps.fetch ?? ((url, init) => globalThis.fetch(url, init));
    await runPlan(plan, api, tdir, now() + budget * 1000, now, fetchFn);
    return finish(stem, data, budget, plan.map((p) => p.entry), tdir);
  } catch {
    if (stem) warn(stem, "could not finish the download; the claim is unaffected");
    return null;
  }
}

/** The state of `.stride` and `.stride/attachments`: "ok", "absent" (nothing to do) or "refused". */
function parentsState(projectDir: string): "ok" | "absent" | "refused" {
  for (const dir of [`${projectDir}/.stride`, `${projectDir}/.stride/attachments`]) {
    const state = dirState(dir);
    if (state !== "dir") return state;
  }
  return "ok";
}

/**
 * Remove a completed task's attachments directory. Call it only after a proven
 * completion; after a failed or rejected one the directory stays, because a
 * retried completion may still need it. Requires a stem that passes the
 * task-file rule — an empty stem would name every task's files. Refuses a
 * symlinked `.stride`, `.stride/attachments` or task directory and never
 * touches a link's target. `.stride/attachments/.gitignore` is never removed.
 * Never throws.
 */
export async function removeAttachments(
  projectDir: string,
  taskData: unknown,
): Promise<void> {
  let stem: string | null = null;
  try {
    if (typeof projectDir !== "string" || projectDir === "") return;
    stem = taskFileStem(taskData);
    if (!stem) return;
    const parents = parentsState(projectDir);
    if (parents === "refused") {
      warn(stem, "a .stride or .stride/attachments directory is a symlink or not a directory; not removed");
    }
    if (parents !== "ok") return;
    const tdir = `${projectDir}/.stride/attachments/${stem}`;
    const state = dirState(tdir);
    if (state === "refused") {
      warn(stem, "the task directory is a symlink or not a directory; not removed");
    }
    if (state !== "dir") return;
    removeTaskDir(tdir);
    if (existsSync(tdir)) warn(stem, "the attachments directory could not be removed after completion");
  } catch {
    if (stem) warn(stem, "could not remove the completed task's attachments; continuing");
  }
}
