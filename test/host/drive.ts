// Works a script in OpenCode through its server, as its own screen does, and
// answers the prompts itself (W3388). `opencode run` cannot show a prompt to
// anyone: it answers permission prompts by itself and refuses questions.
//
// The requests are those of the pinned releases: V1's groups/session.ts,
// permission.ts and question.ts in packages/opencode/src/server/routes/instance/httpapi,
// and V2's in packages/protocol/src/groups.
import { readFileSync } from "node:fs";
import type { Host } from "./setup";

/** Made up for this run: whoever can reach OpenCode's server can have it run commands. */
const PASSWORD = crypto.randomUUID();
/** What makes OpenCode's server ask for it, in V1 and in V2. */
export const PASSWORD_ENV = { OPENCODE_SERVER_PASSWORD: PASSWORD, OPENCODE_PASSWORD: PASSWORD };

/** The question the model asks, for the `question` tool of both versions. */
export const QUESTION = {
  questions: [{ question: "Go on?", header: "Go on", options: [{ label: "yes", description: "Go on" }, { label: "no", description: "Stop" }] }],
};

/** The commands that need the user's leave. The others run without a prompt. */
const ASK_FOR = "printenv *";

type Request = readonly [path: string, body: object];
interface Api {
  create: Request;
  send(session: string): Request;
  /** Where each kind of prompt is listed, and the answer to one. */
  prompts(session: string): Request[];
}

const API: Record<Host, Api> = {
  V1: {
    create: ["/session", { permission: [{ permission: "bash", pattern: ASK_FOR, action: "ask" }] }],
    send: (session: string) => [`/session/${session}/prompt_async`, { parts: [{ type: "text", text: "Work the task" }] }],
    prompts: () => [
      ["/permission", { reply: "once" }],
      ["/question", { answers: [["yes"]] }],
    ],
  },
  V2: {
    create: ["/api/session", { permissions: [{ action: "shell", resource: ASK_FOR, effect: "ask" }] }],
    send: (session: string) => [`/api/session/${session}/prompt`, { text: "Work the task" }],
    prompts: (session: string) => [
      [`/api/session/${session}/permission`, { decision: "once" }],
      [`/api/session/${session}/form`, { answer: { q0: "yes" } }],
    ],
  },
};

export interface Drive {
  host: Host;
  /** What OpenCode prints, its address among it. */
  logFile: string;
  /** How many waiting signals reached the Stride server so far. */
  waits(): number;
  /** True when the model's script is at its end. */
  finished(): boolean;
}

/**
 * Starts the script in a new session, and answers the permission prompt and
 * then the question, each only once its start has reached the Stride server. So
 * nothing here depends on how long anything takes. Ends when the script is done
 * and both ends have arrived; until then `signal` is what stops it.
 */
export async function drive({ host, logFile, waits, finished }: Drive, signal: AbortSignal): Promise<void> {
  const until = async <T>(look: () => T | Promise<T>): Promise<NonNullable<T>> => {
    for (;;) {
      signal.throwIfAborted();
      const found = await look();
      if (found) return found;
      await Bun.sleep(50);
    }
  };
  const url = await until(() => /listening on (http:\/\/127\.0\.0\.1:\d+)/.exec(readFileSync(logFile, "utf8"))?.[1]);
  const ask = async (method: string, path: string, body?: object) => {
    const headers = { "content-type": "application/json", authorization: `Basic ${btoa(`opencode:${PASSWORD}`)}` };
    const response = await fetch(url + path, { method, headers, body: body && JSON.stringify(body), signal });
    const text = await response.text();
    if (!response.ok) throw new Error(`OpenCode answered ${response.status} to ${method} ${path}: ${text.slice(0, 500)}`);
    const answer = text && JSON.parse(text);
    return host === "V2" ? answer?.data : answer;
  };

  const api = API[host];
  const { id: session } = await ask("POST", ...api.create);
  await ask("POST", ...api.send(session));
  for (const [i, [list, answer]] of api.prompts(session).entries()) {
    const [prompt] = await until(async () => {
      const open = await ask("GET", list);
      return open.length > 0 && open;
    });
    await until(() => waits() > 2 * i);
    await ask("POST", `${list}/${prompt.id}/reply`, answer);
  }
  await until(() => finished() && waits() >= 4);
}
