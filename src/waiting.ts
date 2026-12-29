// (W3388) The waiting signal: tells Stride when the agent stops to ask the user
// something and when it goes on. The contract is section 27 of
// stride/docs/porting-live-reporting.md, and the reference is the user-wait
// block of stride/hooks/stride-hook.sh.
//
// A host names every prompt with an id and says when it opens and when it is
// over, so prompts are paired by that id. Of a prompt only its kind, its id and
// its session's id are known here. The ids stay in memory: they are never sent,
// never logged and never part of a file name.
//
// The reference keeps files and a lock because each of its hooks is a process
// of its own. Here one queue does that work: it compares what is open with what
// the server was told, and posts only a difference. So prompts that are open
// together are one wait, and an end never overtakes its start.
//
// (W3406) An agent that ends its turn while it holds a task goes on only when the
// user writes, so that is a wait too, of the kind question. It counts once the
// main session has been idle for 15 seconds with no subagent and no command of
// its own still at work. Only events, ids and states decide it, never a message.
//
// Never fatal: nothing here is awaited by a caller, and nothing throws.
import { readCacheIds, type CacheIds, type HeartbeatDeps } from "./heartbeat";
import type { HostEvent, PromptKind } from "./host-call";
import { postStep } from "./step-events";

/** How long a prompt must be open before it is reported, so one answered at once is not shown. */
const START_DELAY_MS = 1000;
/** How long the turn must be over before that is a wait: something may start the next one by itself. */
const TURN_DELAY_MS = 15_000;
/** The sessions whose parent is kept, the most work kept in mind, and how far a subagent's parents are followed. */
const MAX_SESSIONS = 1024;
const MAX_DEPTH = 32;

interface OpenPrompt {
  readonly sessionId: string;
  readonly prompt: PromptKind;
  /** True once it has been open for the delay. */
  due: boolean;
}

/** One claim and its wait. A new claim gets a new one, so nothing is carried over. */
interface Claim {
  readonly ids: CacheIds;
  /** The session that claimed the task. */
  readonly sessionId: string;
  readonly open: Map<string, OpenPrompt>;
  /** The main session is idle, and was seen to go idle under this claim. */
  idle: boolean;
  /** The wait of a turn that ended, or null. */
  turn: { due: boolean } | null;
  /** What the server was told last: a kind, or null for no wait. "unsure" when an end got no answer. */
  told: PromptKind | "unsure" | null;
  /** An older server refused the signal. */
  refused: boolean;
}

export interface Waiting {
  /** A claim was made in this session, and its ids are in the env cache. */
  claimed(sessionId: string): void;
  handle(event: HostEvent): void;
}

const later = (run: () => void, ms: number) => {
  const timer = setTimeout(run, ms);
  (timer as { unref?: () => void }).unref?.();
};

export function createWaiting(
  deps: () => HeartbeatDeps,
  startDelayMs = START_DELAY_MS,
  turnDelayMs = TURN_DELAY_MS,
): Waiting {
  // Filled from the start of the plugin, not from the claim: a subagent's
  // session may be older than the claim it works on.
  const parents = new Map<string, string>();
  // The same goes for work: the sessions that are busy, and the commands
  // and jobs that run, each with its session. Neither makes room when it is full, since
  // work that is forgotten would show a wait that is none.
  const busy = new Set<string>();
  const commands = new Map<string, string>();
  let claim: Claim | null = null;
  let queue: Promise<void> = Promise.resolve();

  /** True for the session that claimed the task and for its subagents, at any depth. */
  const worksOn = (sessionId: string, own: Claim) => {
    let id: string | undefined = sessionId;
    for (let depth = 0; id !== undefined && depth < MAX_DEPTH; depth++) {
      if (id === own.sessionId) return true;
      id = parents.get(id);
    }
    return false;
  };

  /** The session at the top of the subagents, which is the one the user talks to. "" when there is none. */
  const mainOf = (sessionId: string) => {
    let id = sessionId;
    for (let depth = 0; depth < MAX_DEPTH; depth++) {
      const parent = parents.get(id);
      if (parent === undefined) return id;
      id = parent;
    }
    return "";
  };

  /** True when the turn is over and nothing of it is still at work. */
  const isTurnOver = (own: Claim) => {
    if (!own.idle || busy.size >= MAX_SESSIONS || commands.size >= MAX_SESSIONS) return false;
    const main = mainOf(own.sessionId);
    return ![...busy, ...commands.values()].some((id) => mainOf(id) === main);
  };

  const report = async (own: Claim): Promise<void> => {
    const due = [...own.open.values()].filter((open) => open.due);
    const now = due.find((open) => open.prompt === "question") ?? due[0];
    const want = own.turn?.due ? "question" : (now?.prompt ?? null);
    if (own.refused || want === own.told) return;
    const sent = postStep(deps(), {
      wantTid: own.ids.tid,
      wantCid: own.ids.cid,
      label: "user_wait",
      events:
        want === null
          ? '{"step":"user_wait","state":"finished"}'
          : `{"step":"user_wait","state":"started","kind":"${want}"}`,
      mark: null,
    });
    if (sent === null) {
      // The claim is over, or live reporting is off. The server ends the wait itself.
      own.open.clear();
      own.turn = null;
      own.told = null;
      return;
    }
    // Before the answer: a start that gets none may still have arrived, so its
    // end must go out. A lost start is not sent again.
    own.told = want;
    const status = (await sent)?.status ?? 0;
    if (status === 404 || status === 422) own.refused = true;
    // A lost end is sent again at the next event that ends a wait.
    else if (want === null && (status === 0 || status === 429 || status >= 500)) own.told = "unsure";
  };

  const sync = (own: Claim) => {
    queue = queue.then(() => report(own)).catch(() => {});
  };

  const close = (own: Claim, isOver: (id: string, open: OpenPrompt) => boolean) => {
    for (const [id, open] of [...own.open]) if (isOver(id, open)) own.open.delete(id);
    sync(own);
  };

  /** Starts or ends the wait of the turn, after any event that can change it. */
  const checkTurn = (own: Claim) => {
    const over = isTurnOver(own);
    if (over === (own.turn !== null)) return;
    if (!over) {
      own.turn = null;
      return sync(own);
    }
    const turn = { due: false };
    own.turn = turn;
    later(() => {
      turn.due = true;
      if (own.turn === turn) sync(own);
    }, turnDelayMs);
  };

  /** Keeps in mind what works now, and whether the main session does. */
  const noteWork = (event: HostEvent) => {
    switch (event.kind) {
      case "session-busy":
        if (event.sessionId === "") return;
        if (busy.size < MAX_SESSIONS) busy.add(event.sessionId);
        break;
      case "session-idle":
        if (event.sessionId === "") return;
        busy.delete(event.sessionId);
        break;
      case "command-started":
        if (commands.size < MAX_SESSIONS) commands.set(event.commandId, event.sessionId);
        return;
      case "command-ended":
        commands.delete(event.commandId);
        return;
      case "events-ended":
        busy.clear();
        commands.clear();
        if (claim) claim.idle = false;
        return;
      default:
        return;
    }
    if (claim && event.sessionId === mainOf(claim.sessionId)) {
      claim.idle = event.kind === "session-idle" && !event.deleted;
    }
  };

  return {
    claimed(sessionId) {
      const ids = readCacheIds(deps().root);
      claim = ids?.cid ? { ids, sessionId, open: new Map(), idle: false, turn: null, told: null, refused: false } : null;
    },

    handle(event) {
      if (event.kind === "child-session") {
        // A session heard of again counts as new, and the oldest one makes room.
        parents.delete(event.sessionId);
        if (parents.size >= MAX_SESSIONS) parents.delete(parents.keys().next().value!);
        parents.set(event.sessionId, event.parentId);
      }
      noteWork(event);
      const own = claim;
      if (!own) return;
      checkTurn(own);
      switch (event.kind) {
        case "prompt-opened": {
          const { sessionId, requestId, prompt } = event;
          if (own.open.has(requestId) || !worksOn(sessionId, own)) return;
          const open: OpenPrompt = { sessionId, prompt, due: false };
          own.open.set(requestId, open);
          later(() => {
            open.due = true;
            sync(own);
          }, startDelayMs);
          return;
        }
        // The only events that end a prompt. A tool call does not: calls run side
        // by side, so one of the same agent can finish while a prompt is open.
        case "prompt-closed":
          return close(own, (id) => id === event.requestId);
        case "session-idle":
          return close(own, (_, open) => open.sessionId === event.sessionId);
        case "events-ended":
          return close(own, () => true);
      }
    },
  };
}
