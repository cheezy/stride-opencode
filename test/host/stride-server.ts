// A stand-in for the Stride API on 127.0.0.1, for a real OpenCode to talk to
// (W3385). It answers one task's claim and completion and records what arrives.
// The sections of the test project's .stride.md report to it as well, so their
// order beside the API calls can be checked.

/** The made-up token in the test project's .stride_auth.md. */
export const TOKEN = "host-test-token";
export const TASK = { id: 4242, identifier: "W9001", title: "Host test" };

/** One uploaded file, as the plugin sends it. */
export interface UploadedFile {
  path: string;
  diff: string;
}

export interface Upload {
  authorization: string | null;
  files: UploadedFile[];
  /** True when the completion request had already arrived. */
  late: boolean;
}

export interface StrideServer {
  url: string;
  /** The claim, the completion and the sections that ran, in order: "claim", "before_doing 4242 W9001", ... */
  flow: string[];
  uploads: Upload[];
  /** The waiting signals, in order: "started permission", "finished", ... */
  waits: string[];
  /** Requests this server has no answer for: "GET /api/tasks/1". */
  unknown: string[];
  stop(): Promise<void>;
}

// needs_review is true because the plugin uploads no diff for a task without a review.
const task = { ...TASK, status: "in_progress", needs_review: true };
const hook = (name: string) => ({
  name,
  env: { TASK_ID: String(TASK.id), TASK_IDENTIFIER: TASK.identifier, TASK_TITLE: TASK.title, HOOK_NAME: name },
});

/** The files of a changed_files request, whose list is base64 inside JSON. */
function uploadedFiles(body: string): UploadedFile[] {
  const { data } = JSON.parse(body).changed_files;
  return JSON.parse(Buffer.from(data, "base64").toString("utf8"));
}

export function startStrideServer(): StrideServer {
  const flow: string[] = [];
  const uploads: Upload[] = [];
  const waits: string[] = [];
  const unknown: string[] = [];
  const base = `/api/tasks/${TASK.id}`;

  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const body = await request.text();
      const call = `${request.method} ${new URL(request.url).pathname}`;
      switch (call) {
        case "POST /hook":
          flow.push(body);
          return new Response("ok");
        case "POST /api/tasks/claim":
          flow.push("claim");
          return Response.json({ data: task, claim_id: 777, hook: hook("before_doing") });
        case `PATCH ${base}/complete`:
          flow.push("complete");
          return Response.json({
            data: { ...task, status: "completed" },
            hooks: [hook("after_doing"), hook("before_review")],
          });
        case `PUT ${base}/changed_files`:
          uploads.push({
            authorization: request.headers.get("authorization"),
            files: uploadedFiles(body),
            late: flow.includes("complete"),
          });
          return Response.json({ data: { id: TASK.id } });
        case `GET ${base}/after_goal_status`:
          return Response.json({ after_goal_armed: false });
        case `POST ${base}/activity`:
          for (const { step, state, kind } of JSON.parse(body).events ?? []) {
            if (step === "user_wait") waits.push(kind ? `${state} ${kind}` : state);
          }
          return Response.json({ accepted: 1, directive: null });
        case "POST /api/agent_sessions/signal":
          return Response.json({ accepted: 1, directive: null });
        default:
          unknown.push(call);
          return Response.json({ error: "not found" }, { status: 404 });
      }
    },
  });

  return { url: `http://127.0.0.1:${server.port}`, flow, uploads, waits, unknown, stop: () => server.stop(true) };
}
