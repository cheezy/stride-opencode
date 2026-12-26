// A model on 127.0.0.1 that speaks OpenAI's chat completions and always gives
// the same answers, so a real OpenCode runs a fixed script with no account
// (W3385). Each turn asks for the next step; the last one is text.

/** What the shell tool is called: `bash` in OpenCode V1, `shell` in V2. */
const SHELL_TOOLS = ["bash", "shell"];

/** A shell command, or the arguments of a call to the question tool. */
export type Step = string | { questions: object[] };

export interface ModelServer {
  /** What OpenCode's provider settings take as `baseURL`. */
  url: string;
  /** The text of each call's result, in the order of the steps. */
  results: string[];
  /** The tools of the last request that offered any. */
  offered: string[];
  /** Requests this server has no answer for. */
  unknown: string[];
  /** True when every step has a result and OpenCode got the closing text. */
  finished(): boolean;
  stop(): Promise<void>;
}

interface Message {
  role?: string;
  content?: unknown;
}

const chunk = (delta: unknown, finish: string | null) => ({
  id: "host-test",
  object: "chat.completion.chunk",
  created: 1,
  model: "fake",
  choices: [{ index: 0, delta, finish_reason: finish }],
  usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
});

function stream(delta: object, finish: string): Response {
  const events = [chunk({ role: "assistant", ...delta }, null), chunk({}, finish)];
  const body = events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join("");
  return new Response(`${body}data: [DONE]\n\n`, { headers: { "content-type": "text/event-stream" } });
}

/** A tool result's text: a string, or the text of its parts. */
function textOf(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return JSON.stringify(content) ?? "";
  return content.map((part: { text?: unknown }) => (typeof part?.text === "string" ? part.text : "")).join("\n");
}

export function startModelServer(steps: Step[]): ModelServer {
  const results: string[] = [];
  const offered: string[] = [];
  const unknown: string[] = [];
  let finished = false;

  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const { pathname } = new URL(request.url);
      if (request.method !== "POST" || pathname !== "/v1/chat/completions") {
        unknown.push(`${request.method} ${pathname}`);
        return Response.json({ error: { message: "not found" } }, { status: 404 });
      }
      const asked = (await request.json()) as {
        messages?: Message[];
        tools?: { function?: { name?: string } }[];
      };
      // OpenCode also asks for a session title, with no tools: that is no turn.
      const tools = (asked.tools ?? []).map((tool) => tool.function?.name ?? "");
      if (tools.length === 0) return stream({ content: "Host test" }, "stop");
      offered.splice(0, offered.length, ...tools);
      const shell = tools.find((tool) => SHELL_TOOLS.includes(tool));
      if (!shell) return stream({ content: "no shell tool" }, "stop");

      const answers = (asked.messages ?? []).filter((message) => message.role === "tool");
      results.splice(0, results.length, ...answers.map((message) => textOf(message.content)));
      const turn = answers.length;
      if (turn >= steps.length) {
        finished = true;
        return stream({ content: "finished" }, "stop");
      }
      const step = steps[turn];
      const args = typeof step === "string" ? { command: step, description: "host test" } : step;
      const call = {
        index: 0,
        id: `call_${turn}`,
        type: "function",
        function: { name: typeof step === "string" ? shell : "question", arguments: JSON.stringify(args) },
      };
      return stream({ tool_calls: [call] }, "tool_calls");
    },
  });

  return {
    url: `http://127.0.0.1:${server.port}/v1`,
    results,
    offered,
    unknown,
    finished: () => finished,
    stop: () => server.stop(true),
  };
}
