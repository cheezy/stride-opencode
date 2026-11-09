import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { createHash } from "node:crypto";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  chmodSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  ATTACHMENT_BUDGET_SECONDS,
  ATTACHMENT_FILE_BYTES,
  ATTACHMENT_MAX_FILES,
  ATTACHMENT_TOTAL_BYTES,
  attachmentDownloadPath,
  attachmentIdString,
  claimedTaskIdString,
  downloadAttachments,
  planAttachments,
  removeAttachments,
  sanitiseAttachmentName,
  serialiseManifest,
  type AttachmentFetch,
} from "./attachments";

// (W2530) Port of stride W2522's download_task_attachments. Download tests
// build a throwaway project dir with its own .stride_auth.md. The global fetch
// is stubbed to throw, so no test reaches the network: most inject a fake
// fetch, and the 3xx and stalled-body tests talk to loopback servers only.

const TOKEN = "tok-W2530-fixture-0123456789";
const BASE = "http://127.0.0.1:1";
const TASK_ID = 7720;

function sha(bytes: Uint8Array | string): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function project(base: string | null = BASE, token: string | null = TOKEN): string {
  const dir = mkdtempSync(join(tmpdir(), "stride-oc-attach-"));
  const lines: string[] = [];
  if (base !== null) lines.push(`- **API URL:** \`${base}\``);
  if (token !== null) lines.push(`- **API Token:** \`${token}\``);
  if (lines.length > 0) writeFileSync(join(dir, ".stride_auth.md"), lines.join("\n") + "\n");
  return dir;
}

function cleanup(dir: string): void {
  try {
    rmSync(dir, { recursive: true, force: true });
  } catch {
    /* best-effort */
  }
}

interface Att {
  id: unknown;
  filename: unknown;
  content_type: unknown;
  byte_size: unknown;
  sha256: unknown;
  comment_id: unknown;
  uploaded_at: unknown;
  download_url: unknown;
}

function att(id: number, bytes: Uint8Array | string, overrides: Partial<Att> = {}): Att {
  const buf = typeof bytes === "string" ? new TextEncoder().encode(bytes) : bytes;
  return {
    id,
    filename: `file-${id}.txt`,
    content_type: "text/plain",
    byte_size: buf.length,
    sha256: sha(buf),
    comment_id: null,
    uploaded_at: "2026-11-09T10:00:00Z",
    download_url: `/api/tasks/${TASK_ID}/attachments/${id}`,
    ...overrides,
  };
}

function task(attachments: unknown, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return { id: TASK_ID, identifier: "W7", attachments, ...extra };
}

interface Call {
  url: string;
  init: RequestInit;
}

/** A fetch serving `bodies[<attachment id>]`; anything else is a 404. */
function fakeFetch(
  bodies: Record<string, Uint8Array | string | (() => Response)>,
  onCall?: (call: Call) => void,
): { fetch: AttachmentFetch; calls: Call[] } {
  const calls: Call[] = [];
  const fetch: AttachmentFetch = async (url, init) => {
    const call = { url, init };
    calls.push(call);
    onCall?.(call);
    const id = url.split("/").pop() ?? "";
    const body = bodies[id];
    if (body === undefined) return new Response("not found", { status: 404 });
    if (typeof body === "function") return body();
    return new Response(body as BodyInit, { status: 200 });
  };
  return { fetch, calls };
}

/** Capture stderr, stdout and console output for the duration of `fn`. */
async function captured<T>(fn: () => Promise<T>): Promise<{ value: T; err: string; out: string }> {
  const origErr = process.stderr.write.bind(process.stderr);
  const origOut = process.stdout.write.bind(process.stdout);
  const origLog = console.log;
  const origError = console.error;
  const origWarn = console.warn;
  let err = "";
  let out = "";
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  (process.stderr as any).write = (chunk: unknown) => {
    err += String(chunk);
    return true;
  };
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  (process.stdout as any).write = (chunk: unknown) => {
    out += String(chunk);
    return true;
  };
  console.log = (...a: unknown[]) => {
    out += a.join(" ") + "\n";
  };
  console.error = (...a: unknown[]) => {
    err += a.join(" ") + "\n";
  };
  console.warn = (...a: unknown[]) => {
    err += a.join(" ") + "\n";
  };
  try {
    const value = await fn();
    return { value, err, out };
  } finally {
    process.stderr.write = origErr;
    process.stdout.write = origOut;
    console.log = origLog;
    console.error = origError;
    console.warn = origWarn;
  }
}

function tdirOf(dir: string, stem = "W7"): string {
  return join(dir, ".stride", "attachments", stem);
}

function manifestOf(dir: string, stem = "W7") {
  return JSON.parse(readFileSync(join(tdirOf(dir, stem), "manifest.json"), "utf8"));
}

function stagedLeftovers(dir: string): string[] {
  const out: string[] = [];
  const walk = (d: string) => {
    if (!existsSync(d)) return;
    for (const f of readdirSync(d)) {
      const p = join(d, f);
      if (lstatSync(p).isDirectory()) walk(p);
      else if (/^\.(part|manifest|gitignore)\./.test(f)) out.push(p);
    }
  };
  walk(join(dir, ".stride"));
  return out;
}

function allFiles(d: string): string[] {
  const out: string[] = [];
  if (!existsSync(d)) return out;
  for (const f of readdirSync(d)) {
    const p = join(d, f);
    const st = lstatSync(p);
    if (st.isDirectory()) out.push(...allFiles(p));
    else if (st.isFile()) out.push(p);
  }
  return out;
}

describe("attachments — W2530", () => {
  const originalFetch = globalThis.fetch;

  beforeEach(() => {
    // No test may reach the network through the default fetch.
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (globalThis as any).fetch = async () => {
      throw new Error("unexpected network access");
    };
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  it("downloads every listed attachment with an injected fetch, verifies sha256, writes manifest.json last and writes .stride/attachments/.gitignore", async () => {
    const dir = project();
    try {
      const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);
      const pdf = "%PDF-1.4\n%fixture\n";
      const text = "log line 1\nlog line 2\n";
      const list = [
        att(812, png, { filename: "screenshot.png", content_type: "image/png" }),
        att(813, pdf, { filename: "spec.pdf", content_type: "application/pdf", comment_id: 55 }),
        att(814, text, { filename: "server.log" }),
        att(815, "", { filename: "empty.txt" }),
        att(816, "second", { filename: "screenshot.png" }),
      ];
      const manifestPath = join(tdirOf(dir), "manifest.json");
      let manifestSeenDuringFetch = false;
      const { fetch, calls } = fakeFetch(
        { "812": png, "813": pdf, "814": text, "815": "", "816": "second" },
        () => {
          if (existsSync(manifestPath)) manifestSeenDuringFetch = true;
        },
      );
      const data = task(list);
      const { value, err, out } = await captured(() => downloadAttachments(dir, data, { fetch }));

      expect(value).toEqual({ stem: "W7", downloaded: 5, skipped: 0, failed: 0 });
      expect(manifestSeenDuringFetch).toBe(false);
      expect(readFileSync(join(tdirOf(dir), "812-screenshot.png"))).toEqual(Buffer.from(png));
      expect(readFileSync(join(tdirOf(dir), "813-spec.pdf"), "utf8")).toBe(pdf);
      expect(readFileSync(join(tdirOf(dir), "814-server.log"), "utf8")).toBe(text);
      expect(readFileSync(join(tdirOf(dir), "815-empty.txt"), "utf8")).toBe("");
      // The same filename twice stays two files, thanks to the id prefix.
      expect(readFileSync(join(tdirOf(dir), "816-screenshot.png"), "utf8")).toBe("second");
      expect(readFileSync(join(dir, ".stride", "attachments", ".gitignore"), "utf8")).toBe("*\n");

      // The manifest: compact, contract key order at every level, one LF, no BOM.
      const raw = readFileSync(manifestPath, "utf8");
      const expected =
        JSON.stringify({
          manifest_version: 1,
          task: { id: TASK_ID, identifier: "W7" },
          caps: {
            file_bytes: 26214400,
            files: 20,
            total_bytes: 104857600,
            budget_seconds: 120,
          },
          attachments: list.map((a, i) => ({
            id: a.id,
            filename: a.filename,
            local_file: [
              "812-screenshot.png",
              "813-spec.pdf",
              "814-server.log",
              "815-empty.txt",
              "816-screenshot.png",
            ][i],
            content_type: a.content_type,
            byte_size: a.byte_size,
            sha256: a.sha256,
            comment_id: a.comment_id,
            uploaded_at: a.uploaded_at,
            download_path: a.download_url,
            status: "downloaded",
            reason: null,
          })),
        }) + "\n";
      expect(raw).toBe(expected);
      expect(raw.charCodeAt(0)).not.toBe(0xfeff);
      expect(raw.endsWith("}\n")).toBe(true);
      expect(raw.endsWith("\n\n")).toBe(false);
      const m = JSON.parse(raw);
      expect(Object.keys(m)).toEqual(["manifest_version", "task", "caps", "attachments"]);
      expect(Object.keys(m.attachments[0])).toEqual([
        "id",
        "filename",
        "local_file",
        "content_type",
        "byte_size",
        "sha256",
        "comment_id",
        "uploaded_at",
        "download_path",
        "status",
        "reason",
      ]);
      expect(readdirSync(tdirOf(dir)).sort()).toEqual([
        "812-screenshot.png",
        "813-spec.pdf",
        "814-server.log",
        "815-empty.txt",
        "816-screenshot.png",
        "manifest.json",
      ]);
      expect(stagedLeftovers(dir)).toEqual([]);

      // One summary line on stderr, nothing on stdout.
      expect(err).toBe("stride: attachments W7: 5 downloaded, 0 skipped, 0 failed\n");
      expect(out).toBe("");

      // Every request: server order, the configured base, GET, manual redirects,
      // an abort signal, the token only as a bearer header, a curl-like UA.
      expect(calls.map((c) => c.url)).toEqual(list.map((a) => `${BASE}${a.download_url}`));
      for (const c of calls) {
        expect(c.init.method).toBe("GET");
        expect(c.init.redirect).toBe("manual");
        expect(c.init.signal).toBeInstanceOf(AbortSignal);
        const h = new Headers(c.init.headers);
        expect(h.get("authorization")).toBe(`Bearer ${TOKEN}`);
        expect(h.get("user-agent")).toMatch(/^curl\//);
      }
    } finally {
      cleanup(dir);
    }
  });

  it("no attachments key, null or [] creates no directory", async () => {
    for (const attachments of [undefined, null, [], "x", {}]) {
      const dir = project();
      try {
        const data: Record<string, unknown> = { id: TASK_ID, identifier: "W7" };
        if (attachments !== undefined) data.attachments = attachments;
        const { fetch, calls } = fakeFetch({});
        const { value, err, out } = await captured(() => downloadAttachments(dir, data, { fetch }));
        expect(value).toBeNull();
        expect(existsSync(join(dir, ".stride"))).toBe(false);
        expect(calls).toEqual([]);
        expect(err).toBe("");
        expect(out).toBe("");
      } finally {
        cleanup(dir);
      }
    }
  });

  it("a re-claim with no attachments removes the earlier claim's directory, and a stemless task writes nothing", async () => {
    const dir = project();
    try {
      const { fetch } = fakeFetch({ "1": "a" });
      await captured(() => downloadAttachments(dir, task([att(1, "a")]), { fetch }));
      expect(existsSync(join(tdirOf(dir), "manifest.json"))).toBe(true);
      await captured(() => downloadAttachments(dir, task([]), { fetch }));
      expect(existsSync(tdirOf(dir))).toBe(false);
      // The shared .gitignore stays.
      expect(existsSync(join(dir, ".stride", "attachments", ".gitignore"))).toBe(true);
    } finally {
      cleanup(dir);
    }

    const bare = project();
    try {
      const { fetch, calls } = fakeFetch({ "1": "a" });
      const { value } = await captured(() =>
        downloadAttachments(bare, { identifier: "W.1", attachments: [att(1, "a")] }, { fetch }),
      );
      expect(value).toBeNull();
      expect(calls).toEqual([]);
      expect(existsSync(join(bare, ".stride"))).toBe(false);
      expect(await downloadAttachments(bare, null, { fetch })).toBeNull();
      expect(await downloadAttachments(bare, [att(1, "a")], { fetch })).toBeNull();
    } finally {
      cleanup(bare);
    }
  });

  it("over-25 MiB, 21st-file and over-100 MiB entries are skipped with their reasons and never fetched", async () => {
    const MiB = 1024 * 1024;
    const big = (id: number, size: unknown) =>
      ({ ...att(id, ""), byte_size: size, sha256: "0".repeat(64) }) as Att;
    const list: Att[] = [
      big(1, ATTACHMENT_FILE_BYTES + 1), // too_large
      big(2, ATTACHMENT_FILE_BYTES), // accepted: exactly the cap
      big(3, ATTACHMENT_FILE_BYTES),
      big(4, ATTACHMENT_FILE_BYTES),
      big(5, ATTACHMENT_FILE_BYTES), // accepted: total exactly 100 MiB
      big(6, 1), // total_cap
      big(7, 1.5), // too_large: not an integer
      big(8, -1), // too_large: negative
      big(9, "10"), // too_large: not a number
    ];
    for (let i = 0; i < 16; i++) list.push(big(100 + i, 0)); // accepted up to 20
    list.push(big(200, 0)); // the 21st accepted candidate: count_cap
    const dir = project();
    try {
      const { fetch, calls } = fakeFetch({});
      await captured(() => downloadAttachments(dir, task(list), { fetch }));
      const m = manifestOf(dir);
      const reasons = Object.fromEntries(
        m.attachments.map((e: { id: number; status: string; reason: string | null }) => [
          e.id,
          `${e.status}:${e.reason}`,
        ]),
      );
      expect(reasons[1]).toBe("skipped:too_large");
      expect(reasons[6]).toBe("skipped:total_cap");
      expect(reasons[7]).toBe("skipped:too_large");
      expect(reasons[8]).toBe("skipped:too_large");
      expect(reasons[9]).toBe("skipped:too_large");
      expect(reasons[200]).toBe("skipped:count_cap");
      // Accepted entries were requested (the fake 404s them); skipped ones never.
      const accepted = [2, 3, 4, 5, ...Array.from({ length: 16 }, (_, i) => 100 + i)];
      expect(calls.map((c) => Number(c.url.split("/").pop()))).toEqual(accepted);
      expect(accepted.length).toBe(ATTACHMENT_MAX_FILES);
      expect(m.attachments.length).toBe(list.length);
      // A skipped entry keeps every key, with local_file null.
      const skipped = m.attachments.find((e: { id: number }) => e.id === 1);
      expect(skipped.local_file).toBeNull();
      expect(skipped.download_path).toBe(`/api/tasks/${TASK_ID}/attachments/1`);
    } finally {
      cleanup(dir);
    }

    // The contract's own example: 60, 60 and 30 MiB (each as declared, the
    // per-file cap aside) → accepted, total_cap, accepted. The planner is
    // checked directly, since 60 MiB is over the per-file cap.
    const plan = planAttachments(
      task([
        { ...att(1, ""), byte_size: 25 * MiB },
        { ...att(2, ""), byte_size: 25 * MiB },
        { ...att(3, ""), byte_size: 25 * MiB },
        { ...att(4, ""), byte_size: 25 * MiB },
        { ...att(5, ""), byte_size: 25 * MiB }, // 125 MiB would pass the cap
        { ...att(6, ""), byte_size: 0 }, // still accepted: 100 MiB in total
      ]),
    );
    expect(plan.map((p) => p.entry.reason)).toEqual([null, null, null, null, "total_cap", null]);
    expect(ATTACHMENT_TOTAL_BYTES).toBe(100 * MiB);

    // 21 small valid files: the first 20 are downloaded, the 21st is count_cap.
    const dir2 = project();
    try {
      const small = Array.from({ length: 21 }, (_, i) => att(i + 1, `body-${i + 1}`));
      const bodies = Object.fromEntries(small.map((a, i) => [String(a.id), `body-${i + 1}`]));
      const { fetch, calls } = fakeFetch(bodies);
      const { value } = await captured(() => downloadAttachments(dir2, task(small), { fetch }));
      expect(value).toEqual({ stem: "W7", downloaded: 20, skipped: 1, failed: 0 });
      expect(calls.length).toBe(20);
      expect(manifestOf(dir2).attachments[20].reason).toBe("count_cap");
    } finally {
      cleanup(dir2);
    }
  });

  it("a body longer than byte_size or failing sha256 is removed and recorded failed", async () => {
    let pulls = 0;
    const endless = () =>
      new Response(
        new ReadableStream<Uint8Array>({
          pull(controller) {
            pulls += 1;
            controller.enqueue(new Uint8Array(1024));
          },
        }),
        { status: 200 },
      );
    const list = [
      att(1, "12345"), // body is 10 bytes: too long
      att(2, "x".repeat(4096)), // endless stream: cut off
      att(3, "123456789"), // body is 3 bytes: too short
      att(4, "right", { sha256: sha("wrong") }), // right length, wrong hash
      att(5, "upper", { sha256: sha("upper").toUpperCase() }), // malformed server sha
      att(6, "nosha", { sha256: undefined }), // missing server sha
      att(7, "good"),
    ];
    const dir = project();
    try {
      const { fetch } = fakeFetch({
        "1": "1234567890",
        "2": endless,
        "3": "123",
        "4": "right",
        "5": "upper",
        "6": "nosha",
        "7": "good",
      });
      const { value } = await captured(() => downloadAttachments(dir, task(list), { fetch }));
      expect(value).toEqual({ stem: "W7", downloaded: 1, skipped: 0, failed: 6 });
      const m = manifestOf(dir);
      expect(m.attachments.map((e: { reason: string | null }) => e.reason)).toEqual([
        "size_mismatch",
        "size_mismatch",
        "size_mismatch",
        "sha256_mismatch",
        "sha256_mismatch",
        "sha256_mismatch",
        null,
      ]);
      for (const e of m.attachments.slice(0, 6)) {
        expect(e.status).toBe("failed");
        expect(e.local_file).toBeNull();
      }
      // The missing sha256 is still a key, recorded as null.
      expect(m.attachments[5].sha256).toBeNull();
      expect(readdirSync(tdirOf(dir)).sort()).toEqual(["7-file-7.txt", "manifest.json"]);
      expect(stagedLeftovers(dir)).toEqual([]);
      // The endless stream was cancelled shortly past the declared size.
      expect(pulls).toBeLessThan(20);
    } finally {
      cleanup(dir);
    }
  });

  it("unsafe filenames are sanitised to <id>-<basename>; unsafe ids and download_url values are refused without a fetch", async () => {
    const names: Array<[unknown, string]> = [
      ["screenshot.png", "screenshot.png"],
      ["../../etc/passwd", "passwd"],
      ["C:\\temp\\.env", "env"],
      ["..", "attachment"],
      [".env", "env"],
      ["résumé final.pdf", "r_sum__final.pdf"],
      ["café résumé.pdf", "caf__r_sum_.pdf"],
      ["a\nb\u0000c.txt", "a_b_c.txt"],
      ["dir\\x.txt", "x.txt"],
      ["shot-😀.png", "shot-_.png"],
      ["", "attachment"],
      ["...", "attachment"],
      [null, "attachment"],
      [42, "attachment"],
    ];
    for (const [input, expected] of names) {
      expect(sanitiseAttachmentName(input)).toBe(expected);
    }
    const longWithExt = sanitiseAttachmentName("a".repeat(150) + ".pdf");
    expect(longWithExt.length).toBe(100);
    expect(longWithExt.endsWith(".pdf")).toBe(true);
    const longExt = sanitiseAttachmentName("a".repeat(150) + "." + "e".repeat(20));
    expect(longExt).toBe("a".repeat(100));
    const extOf16 = sanitiseAttachmentName("b".repeat(150) + "." + "e".repeat(15));
    expect(extOf16).toBe("b".repeat(84) + "." + "e".repeat(15));
    expect(sanitiseAttachmentName("." + "c".repeat(150))).toBe("c".repeat(100));

    expect(attachmentIdString(812)).toBe("812");
    expect(attachmentIdString("ab-12")).toBe("ab-12");
    for (const bad of ["../x", "a b", -1, 1.5, 1e21, "x".repeat(65), "", null, {}, "W1\n"]) {
      expect(attachmentIdString(bad)).toBeNull();
    }
    expect(claimedTaskIdString({ id: 7 })).toBe("7");
    expect(claimedTaskIdString({ id: "7" })).toBe("7");
    for (const bad of [{ id: -1 }, { id: 1.5 }, { id: "7a" }, { id: null }, null, [1]]) {
      expect(claimedTaskIdString(bad)).toBeNull();
    }
    expect(attachmentDownloadPath("/api/tasks/7/attachments/9", "7")).toBe(
      "/api/tasks/7/attachments/9",
    );
    expect(attachmentDownloadPath("/api/tasks/7/attachments/9", null)).toBeNull();

    const unsafeUrls = [
      "https://evil.example/x",
      "//evil.example/api/x",
      "/api/../x",
      `/api/tasks/${TASK_ID}?x=y`,
      `/api/tasks/${TASK_ID}/attachments/5?x=y`,
      `/api/tasks/9999/attachments/5`,
      `/api/tasks/${TASK_ID}/attachments/%35`,
      `/api/tasks/${TASK_ID}/attachments/5#f`,
      `/api/tasks/${TASK_ID}/attachments/5\n`,
      `/api/tasks/${TASK_ID}/attachments/5/../6`,
      `/api/tasks/${TASK_ID}//attachments/5`,
      `https://127.0.0.1:1/api/tasks/${TASK_ID}/attachments/5`,
      42,
      null,
    ];
    const list: Att[] = [
      att(1, "ok", { filename: "../../etc/passwd" }),
      { ...att(2, "x"), id: "../x" },
      { ...att(3, "x"), id: "a b" },
      { ...att(4, "x"), id: -1 },
      ...unsafeUrls.map((u, i) => att(10 + i, "x", { download_url: u })),
    ];
    const dir = project();
    try {
      const { fetch, calls } = fakeFetch({ "1": "ok" });
      await captured(() => downloadAttachments(dir, task(list), { fetch }));
      expect(calls.map((c) => c.url)).toEqual([`${BASE}/api/tasks/${TASK_ID}/attachments/1`]);
      expect(readdirSync(tdirOf(dir)).sort()).toEqual(["1-passwd", "manifest.json"]);
      const m = manifestOf(dir);
      expect(m.attachments[0].local_file).toBe("1-passwd");
      expect(m.attachments[0].filename).toBe("../../etc/passwd");
      for (const e of m.attachments.slice(1, 4)) expect(e.reason).toBe("unsafe_id");
      // An unsafe_id entry with a good URL keeps its download_path.
      expect(m.attachments[1].download_path).toBe(`/api/tasks/${TASK_ID}/attachments/2`);
      for (const e of m.attachments.slice(4)) {
        expect(e.status).toBe("skipped");
        expect(e.reason).toBe("unsafe_url");
        expect(e.download_path).toBeNull();
      }
      // Nothing landed outside the task directory.
      expect(allFiles(join(dir, ".stride")).sort()).toEqual(
        [
          join(dir, ".stride", "attachments", ".gitignore"),
          join(tdirOf(dir), "1-passwd"),
          join(tdirOf(dir), "manifest.json"),
        ].sort(),
      );
    } finally {
      cleanup(dir);
    }

    // A task with no numeric id cannot prove any path: every URL is unsafe.
    const dir2 = project();
    try {
      const { fetch, calls } = fakeFetch({ "1": "ok" });
      await captured(() =>
        downloadAttachments(dir2, { identifier: "W7", attachments: [att(1, "ok")] }, { fetch }),
      );
      expect(calls).toEqual([]);
      const m = manifestOf(dir2);
      expect(m.task).toEqual({ id: null, identifier: "W7" });
      expect(m.attachments[0].reason).toBe("unsafe_url");
    } finally {
      cleanup(dir2);
    }
  });

  it("a 500 for one attachment records http_500 and the rest still download; the function never throws", async () => {
    const list = [
      att(1, "a"),
      att(2, "bb"),
      att(3, "ccc"),
      att(4, "dddd"),
      att(5, "eeeee"),
      att(6, "ffffff"),
      att(7, "ggggggg"),
    ];
    const dir = project();
    try {
      const { fetch } = fakeFetch({
        // A 500 whose error body is longer than the file: the status decides.
        "1": () => new Response(JSON.stringify({ error: "boom", detail: "x".repeat(200) }), { status: 500 }),
        "2": () => new Response("nope", { status: 404 }),
        "3": () => new Response("slow down", { status: 429, headers: { "retry-after": "60" } }),
        "4": "dddd",
        "5": () => {
          throw new Error("synchronous throw");
        },
        "6": () => Promise.reject(new TypeError("fetch failed")) as unknown as Response,
        "7": "ggggggg",
      });
      const { value, out } = await captured(() => downloadAttachments(dir, task(list), { fetch }));
      expect(value).toEqual({ stem: "W7", downloaded: 2, skipped: 0, failed: 5 });
      expect(manifestOf(dir).attachments.map((e: { reason: string | null }) => e.reason)).toEqual([
        "http_500",
        "http_404",
        "http_429",
        null,
        "transport",
        "transport",
        null,
      ]);
      expect(out).toBe("");
    } finally {
      cleanup(dir);
    }

    // Never-throw paths: each resolves.
    const dirN = project();
    try {
      const throwing = {
        id: TASK_ID,
        identifier: "W7",
        get attachments(): unknown {
          throw new Error("getter");
        },
      };
      const r1 = await captured(() => downloadAttachments(dirN, throwing));
      expect(r1.value).toBeNull();
      const r2 = await captured(() =>
        downloadAttachments(dirN, task([att(1, "a")]), {
          fetch: fakeFetch({ "1": "a" }).fetch,
          now: () => {
            throw new Error("clock");
          },
        }),
      );
      expect(r2.value).toBeNull();
      const file = join(dirN, "not-a-dir");
      writeFileSync(file, "x");
      const r3 = await captured(() => downloadAttachments(file, task([att(1, "a")])));
      expect(r3.value).toBeNull();
    } finally {
      cleanup(dirN);
    }
  });

  it("a request that outlives the wall-clock budget fails as time_budget and the rest are skipped", async () => {
    const dir = project();
    try {
      // The first now() fixes the deadline; the second leaves 5 ms for the
      // first request; the abort then moves the clock past the deadline.
      const times = [1_000_000, 1_000_000 + 120_000 - 5];
      let clock = 0;
      const now = () => (times.length > 0 ? (clock = times.shift() as number) : clock);
      const urls: string[] = [];
      const fetch: AttachmentFetch = (url, init) => {
        urls.push(url);
        return new Promise((_, reject) => {
          init.signal?.addEventListener("abort", () => {
            clock = 1_000_000 + 121_000;
            reject(init.signal?.reason);
          });
        });
      };
      const { value } = await captured(() =>
        downloadAttachments(dir, task([att(1, "a"), att(2, "b"), att(3, "c")]), { fetch, now }),
      );
      expect(value).toEqual({ stem: "W7", downloaded: 0, skipped: 2, failed: 1 });
      expect(urls.length).toBe(1);
      const m = manifestOf(dir);
      expect(m.attachments.map((e: { status: string; reason: string }) => `${e.status}:${e.reason}`)).toEqual([
        "failed:time_budget",
        "skipped:time_budget",
        "skipped:time_budget",
      ]);
      expect(stagedLeftovers(dir)).toEqual([]);
    } finally {
      cleanup(dir);
    }

    // budgetSeconds may only shorten the budget: 0 skips everything with no
    // request; 500, -1 and 1.5 fall back to the 120 s contract budget.
    const dir0 = project();
    try {
      const { fetch, calls } = fakeFetch({ "1": "a" });
      await captured(() => downloadAttachments(dir0, task([att(1, "a")]), { fetch, budgetSeconds: 0 }));
      expect(calls).toEqual([]);
      const m = manifestOf(dir0);
      expect(m.caps.budget_seconds).toBe(0);
      expect(m.attachments[0].reason).toBe("time_budget");
      expect(m.attachments[0].status).toBe("skipped");
    } finally {
      cleanup(dir0);
    }
    for (const budgetSeconds of [500, -1, 1.5]) {
      const d = project();
      try {
        const { fetch } = fakeFetch({ "1": "a" });
        await captured(() => downloadAttachments(d, task([att(1, "a")]), { fetch, budgetSeconds }));
        expect(manifestOf(d).caps.budget_seconds).toBe(ATTACHMENT_BUDGET_SECONDS);
      } finally {
        cleanup(d);
      }
    }
  });

  it("a 3xx is recorded http_302 and never followed, so no Authorization leaves the API origin, and every request carries a curl-like User-Agent", async () => {
    // Real fetch against two loopback servers: A redirects to B.
    globalThis.fetch = originalFetch;
    // Headers are copied inside the handler: a Request is not readable after it.
    const seenB: Record<string, string>[] = [];
    const seenA: Record<string, string>[] = [];
    const serverB = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch(req) {
        seenB.push(Object.fromEntries(req.headers));
        return new Response("from B");
      },
    });
    const serverA = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch(req) {
        seenA.push(Object.fromEntries(req.headers));
        return new Response(null, {
          status: 302,
          headers: { location: `http://127.0.0.1:${serverB.port}/x` },
        });
      },
    });
    const dir = project(`http://127.0.0.1:${serverA.port}`);
    try {
      const { value } = await captured(() => downloadAttachments(dir, task([att(1, "from B")])));
      expect(value).toEqual({ stem: "W7", downloaded: 0, skipped: 0, failed: 1 });
      expect(manifestOf(dir).attachments[0].reason).toBe("http_302");
      expect(seenA.length).toBe(1);
      expect(seenA[0].authorization).toBe(`Bearer ${TOKEN}`);
      expect(seenA[0]["user-agent"]).toMatch(/^curl\//);
      expect(seenB.length).toBe(0);
    } finally {
      serverA.stop(true);
      serverB.stop(true);
      cleanup(dir);
    }

    // Which API URLs and tokens may be used at all. https is fine; plain http
    // only on loopback; no token or no auth file fetches nothing.
    const cases: Array<[string | null, string | null, boolean]> = [
      ["https://stride.test", TOKEN, true],
      ["https://stride.test/", TOKEN, true],
      ["http://localhost:4000", TOKEN, true],
      ["http://stride.test", TOKEN, false],
      ["http://127.0.0.1.evil.test", TOKEN, false],
      ["ftp://stride.test", TOKEN, false],
      [BASE, "", false],
      [BASE, null, false],
      [null, TOKEN, false],
      [null, null, false],
    ];
    for (const [base, token, allowed] of cases) {
      const d = project(base, token);
      try {
        const { fetch, calls } = fakeFetch({ "1": "a" });
        await captured(() => downloadAttachments(d, task([att(1, "a")]), { fetch }));
        const e = manifestOf(d).attachments[0];
        if (allowed) {
          expect(calls.length).toBe(1);
          expect(calls[0].url).toBe(`${(base as string).replace(/\/+$/, "")}/api/tasks/${TASK_ID}/attachments/1`);
          expect(e.status).toBe("downloaded");
        } else {
          expect(calls).toEqual([]);
          expect(`${e.status}:${e.reason}`).toBe("failed:transport");
        }
      } finally {
        cleanup(d);
      }
    }
  });

  it("a symlinked attachments directory is refused; a re-claim replaces the directory", async () => {
    const setups: Array<[string, (dir: string, outside: string) => void]> = [
      [".stride", (dir, outside) => symlinkSync(outside, join(dir, ".stride"))],
      [
        ".stride/attachments",
        (dir, outside) => {
          mkdirSync(join(dir, ".stride"));
          symlinkSync(outside, join(dir, ".stride", "attachments"));
        },
      ],
      [
        "<STEM>",
        (dir, outside) => {
          mkdirSync(join(dir, ".stride", "attachments"), { recursive: true });
          symlinkSync(outside, join(dir, ".stride", "attachments", "W7"));
        },
      ],
    ];
    for (const [, setup] of setups) {
      const dir = project();
      const outside = mkdtempSync(join(tmpdir(), "stride-oc-attach-outside-"));
      try {
        setup(dir, outside);
        const { fetch, calls } = fakeFetch({ "1": "a" });
        const { value, err } = await captured(() =>
          downloadAttachments(dir, task([att(1, "a")]), { fetch }),
        );
        expect(value).toBeNull();
        expect(calls).toEqual([]);
        expect(readdirSync(outside)).toEqual([]);
        expect(err).toContain("symlink");
        expect(err.trim().split("\n").length).toBe(1);
      } finally {
        cleanup(dir);
        cleanup(outside);
      }
    }

    // A regular file where the task directory belongs is refused too.
    const dirF = project();
    try {
      mkdirSync(join(dirF, ".stride", "attachments"), { recursive: true });
      writeFileSync(join(dirF, ".stride", "attachments", "W7"), "squatter");
      const { fetch, calls } = fakeFetch({ "1": "a" });
      await captured(() => downloadAttachments(dirF, task([att(1, "a")]), { fetch }));
      expect(calls).toEqual([]);
      expect(readFileSync(join(dirF, ".stride", "attachments", "W7"), "utf8")).toBe("squatter");
    } finally {
      cleanup(dirF);
    }

    // A symlinked .gitignore is replaced, its target untouched; a .gitignore
    // that is a directory refuses the run.
    const dirG = project();
    const target = mkdtempSync(join(tmpdir(), "stride-oc-attach-gi-"));
    try {
      const adir = join(dirG, ".stride", "attachments");
      mkdirSync(adir, { recursive: true });
      writeFileSync(join(target, "victim"), "keep me");
      symlinkSync(join(target, "victim"), join(adir, ".gitignore"));
      const { fetch } = fakeFetch({ "1": "a" });
      await captured(() => downloadAttachments(dirG, task([att(1, "a")]), { fetch }));
      expect(lstatSync(join(adir, ".gitignore")).isFile()).toBe(true);
      expect(readFileSync(join(adir, ".gitignore"), "utf8")).toBe("*\n");
      expect(readFileSync(join(target, "victim"), "utf8")).toBe("keep me");
    } finally {
      cleanup(dirG);
      cleanup(target);
    }
    const dirD = project();
    try {
      mkdirSync(join(dirD, ".stride", "attachments", ".gitignore"), { recursive: true });
      const { fetch, calls } = fakeFetch({ "1": "a" });
      const { value, err } = await captured(() => downloadAttachments(dirD, task([att(1, "a")]), { fetch }));
      expect(value).toBeNull();
      expect(calls).toEqual([]);
      expect(err).toContain(".gitignore is not a regular file");
      expect(existsSync(tdirOf(dirD))).toBe(false);
    } finally {
      cleanup(dirD);
    }

    // Re-claim: the second claim's directory holds only its own files, and no
    // manifest is visible while it downloads.
    const dir = project();
    try {
      const first = fakeFetch({ "1": "a", "2": "b" });
      await captured(() => downloadAttachments(dir, task([att(1, "a"), att(2, "b")]), { fetch: first.fetch }));
      expect(readdirSync(tdirOf(dir)).sort()).toEqual(["1-file-1.txt", "2-file-2.txt", "manifest.json"]);
      let manifestDuringSecond = false;
      const second = fakeFetch({ "3": "c" }, () => {
        if (existsSync(join(tdirOf(dir), "manifest.json"))) manifestDuringSecond = true;
      });
      await captured(() => downloadAttachments(dir, task([att(3, "c")]), { fetch: second.fetch }));
      expect(manifestDuringSecond).toBe(false);
      expect(readdirSync(tdirOf(dir)).sort()).toEqual(["3-file-3.txt", "manifest.json"]);
      expect(manifestOf(dir).attachments.map((e: { id: number }) => e.id)).toEqual([3]);
    } finally {
      cleanup(dir);
    }
  });

  it("the token appears in no written file and no console output", async () => {
    const dir = project();
    try {
      const fetch: AttachmentFetch = async (url) => {
        const id = url.split("/").pop();
        if (id === "1") return new Response("a");
        if (id === "2") throw new Error(`boom with Bearer ${TOKEN}`);
        if (id === "3") return new Response(`echo ${TOKEN}`, { status: 401 });
        return new Response("wrong body");
      };
      const { err, out } = await captured(() =>
        downloadAttachments(dir, task([att(1, "a"), att(2, "b"), att(3, "c"), att(4, "d")]), { fetch }),
      );
      expect(err).not.toContain(TOKEN);
      expect(out).not.toContain(TOKEN);
      for (const file of allFiles(join(dir, ".stride"))) {
        expect(readFileSync(file, "utf8")).not.toContain(TOKEN);
      }
      const raw = readFileSync(join(tdirOf(dir), "manifest.json"), "utf8");
      expect(raw).not.toContain("http://");
      expect(raw).not.toContain("https://");
      expect(raw).not.toContain("127.0.0.1");
    } finally {
      cleanup(dir);
    }
  });

  it("removeAttachments deletes the task directory and refuses a symlink", async () => {
    const dir = project();
    try {
      const { fetch } = fakeFetch({ "1": "a" });
      await captured(() => downloadAttachments(dir, task([att(1, "a")]), { fetch }));
      await captured(() =>
        downloadAttachments(dir, { id: 8, identifier: "W8", attachments: [] }, { fetch }),
      );
      mkdirSync(join(dir, ".stride", "attachments", "W9"));
      writeFileSync(join(dir, ".stride", "attachments", "W9", "manifest.json"), "{}\n");
      expect(existsSync(tdirOf(dir))).toBe(true);
      const { err } = await captured(() => removeAttachments(dir, { id: TASK_ID, identifier: "W7" }));
      expect(err).toBe("");
      expect(existsSync(tdirOf(dir))).toBe(false);
      expect(existsSync(join(dir, ".stride", "attachments", ".gitignore"))).toBe(true);
      expect(existsSync(join(dir, ".stride", "attachments", "W9", "manifest.json"))).toBe(true);
      // Absent, stemless and non-object inputs are quiet no-ops.
      const quiet = await captured(async () => {
        await removeAttachments(dir, { id: TASK_ID, identifier: "W7" });
        await removeAttachments(dir, { identifier: "../x" });
        await removeAttachments(dir, null);
        await removeAttachments("", { identifier: "W9" });
      });
      expect(quiet.err).toBe("");
      expect(existsSync(join(dir, ".stride", "attachments", "W9"))).toBe(true);
    } finally {
      cleanup(dir);
    }

    // A project with no .stride at all.
    const bare = project();
    try {
      await removeAttachments(bare, { identifier: "W7" });
      expect(existsSync(join(bare, ".stride"))).toBe(false);
    } finally {
      cleanup(bare);
    }

    // Symlinks at each level are left in place with their targets intact.
    const levels: Array<(dir: string, outside: string) => void> = [
      (dir, outside) => symlinkSync(outside, join(dir, ".stride")),
      (dir, outside) => {
        mkdirSync(join(dir, ".stride"));
        symlinkSync(outside, join(dir, ".stride", "attachments"));
      },
      (dir, outside) => {
        mkdirSync(join(dir, ".stride", "attachments"), { recursive: true });
        symlinkSync(outside, join(dir, ".stride", "attachments", "W7"));
      },
    ];
    for (const setup of levels) {
      const d = project();
      const outside = mkdtempSync(join(tmpdir(), "stride-oc-attach-rm-"));
      try {
        mkdirSync(join(outside, "W7"));
        writeFileSync(join(outside, "W7", "keep"), "k");
        writeFileSync(join(outside, "keep"), "k");
        setup(d, outside);
        const { err } = await captured(() => removeAttachments(d, { identifier: "W7" }));
        expect(err).toContain("symlink");
        expect(readFileSync(join(outside, "keep"), "utf8")).toBe("k");
        expect(readFileSync(join(outside, "W7", "keep"), "utf8")).toBe("k");
      } finally {
        cleanup(d);
        cleanup(outside);
      }
    }
  });

  it("serialiseManifest keeps every key for a non-object task and null server values", () => {
    const text = serialiseManifest("not a task", 120, [
      {
        id: null,
        filename: null,
        local_file: "x",
        content_type: null,
        byte_size: null,
        sha256: null,
        comment_id: null,
        uploaded_at: null,
        download_path: null,
        status: "failed",
        reason: "transport",
      },
    ]);
    const m = JSON.parse(text);
    expect(m.task).toEqual({ id: null, identifier: null });
    // A non-downloaded entry never names a local file.
    expect(m.attachments[0].local_file).toBeNull();
    expect(Object.keys(m.attachments[0]).length).toBe(11);
    // A non-object list item plans as an unsafe_id entry with every key null.
    const plan = planAttachments(task(["junk"]));
    expect(plan[0].entry.reason).toBe("unsafe_id");
    expect(plan[0].entry.id).toBeNull();
  });

  it("a body that stalls partway is cut off by the budget and recorded failed time_budget", async () => {
    // Real fetch against a loopback server that sends half the body and then
    // stalls: the per-request abort signal must stop the body read too.
    globalThis.fetch = originalFetch;
    const serverS = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch() {
        return new Response(
          new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(new TextEncoder().encode("half"));
              // never closes: the rest of the body never arrives
            },
          }),
          { status: 200, headers: { "content-length": "8" } },
        );
      },
    });
    const dir = project(`http://127.0.0.1:${serverS.port}`);
    try {
      // The deadline is 300 ms after the first request starts.
      const start = Date.now();
      const times = [start - 120_000 + 300];
      const now = () => (times.length > 0 ? (times.shift() as number) : Date.now());
      const began = Date.now();
      const { value } = await captured(() =>
        downloadAttachments(dir, task([att(1, "halfhalf")]), { now }),
      );
      expect(Date.now() - began).toBeLessThan(5_000);
      expect(value).toEqual({ stem: "W7", downloaded: 0, skipped: 0, failed: 1 });
      const e = manifestOf(dir).attachments[0];
      expect(`${e.status}:${e.reason}`).toBe("failed:time_budget");
      expect(stagedLeftovers(dir)).toEqual([]);
      expect(readdirSync(tdirOf(dir))).toEqual(["manifest.json"]);
    } finally {
      serverS.stop(true);
      cleanup(dir);
    }
  });

  it("filesystem failures are announced and never throw; a read-only directory keeps only an unremovable staged part", async () => {
    const isRoot = typeof process.getuid === "function" && process.getuid() === 0;
    if (isRoot) return; // root ignores the mode bits these cases rely on

    // .stride is not writable: .stride/attachments cannot be created.
    const d1 = project();
    try {
      mkdirSync(join(d1, ".stride"), { mode: 0o500 });
      const { value, err } = await captured(() =>
        downloadAttachments(d1, task([att(1, "a")]), { fetch: fakeFetch({ "1": "a" }).fetch }),
      );
      expect(value).toBeNull();
      expect(err).toContain("could not create .stride/attachments");
    } finally {
      chmodSync(join(d1, ".stride"), 0o700);
      cleanup(d1);
    }

    // .stride/attachments is not writable: the .gitignore cannot be written.
    const d2 = project();
    try {
      mkdirSync(join(d2, ".stride", "attachments"), { recursive: true });
      chmodSync(join(d2, ".stride", "attachments"), 0o500);
      const { fetch, calls } = fakeFetch({ "1": "a" });
      const { value, err } = await captured(() => downloadAttachments(d2, task([att(1, "a")]), { fetch }));
      expect(value).toBeNull();
      expect(calls).toEqual([]);
      expect(err).toContain("could not write .stride/attachments/.gitignore");
    } finally {
      chmodSync(join(d2, ".stride", "attachments"), 0o700);
      cleanup(d2);
    }

    // The task directory turns read-only mid-download: the rename and the
    // manifest both fail, nothing staged survives, and the call resolves.
    const d3 = project();
    try {
      const { fetch } = fakeFetch({ "1": "a" }, () => chmodSync(tdirOf(d3), 0o500));
      const { value, err } = await captured(() => downloadAttachments(d3, task([att(1, "a")]), { fetch }));
      expect(value).toBeNull();
      expect(err).toContain("could not write manifest.json");
      chmodSync(tdirOf(d3), 0o700);
      expect(readdirSync(tdirOf(d3)).filter((f) => !f.startsWith(".part."))).toEqual([]);
    } finally {
      try {
        chmodSync(tdirOf(d3), 0o700);
      } catch {
        /* best-effort */
      }
      cleanup(d3);
    }

    // removeAttachments on a directory it cannot empty announces and resolves.
    const d4 = project();
    try {
      const locked = join(tdirOf(d4), "locked");
      mkdirSync(locked, { recursive: true });
      writeFileSync(join(locked, "f"), "x");
      chmodSync(locked, 0o500);
      const { err } = await captured(() => removeAttachments(d4, { identifier: "W7" }));
      expect(err).toContain("W7");
    } finally {
      try {
        chmodSync(join(tdirOf(d4), "locked"), 0o700);
      } catch {
        /* best-effort */
      }
      cleanup(d4);
    }
  });

  it("a non-200 whose body cannot be cancelled is still recorded by its status", async () => {
    const dir = project();
    try {
      const fetch: AttachmentFetch = async () =>
        ({
          status: 503,
          body: {
            cancel() {
              throw new Error("cancel threw");
            },
          },
        }) as unknown as Response;
      await captured(() => downloadAttachments(dir, task([att(1, "a")]), { fetch }));
      expect(manifestOf(dir).attachments[0].reason).toBe("http_503");
    } finally {
      cleanup(dir);
    }
  });

  it("an entry whose settling throws fails as transport and the manifest is still written", async () => {
    const dir = project();
    try {
      let calls = 0;
      const now = () => {
        calls += 1;
        if (calls === 2) throw new Error("clock failed for the first entry only");
        return 1_000_000;
      };
      const { fetch } = fakeFetch({ "1": "a", "2": "b" });
      const { value } = await captured(() =>
        downloadAttachments(dir, task([att(1, "a"), att(2, "b")]), { fetch, now }),
      );
      expect(value).toEqual({ stem: "W7", downloaded: 1, skipped: 0, failed: 1 });
      expect(manifestOf(dir).attachments.map((e: { reason: string | null }) => e.reason)).toEqual([
        "transport",
        null,
      ]);
    } finally {
      cleanup(dir);
    }
  });
});
