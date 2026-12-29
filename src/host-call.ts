// What a host tells the hook logic about one tool call, in this plugin's own
// words (W3381). An adapter, ./v1 for OpenCode V1 or ./v2 for V2, turns the
// host's payloads into these shapes, and ./core reads nothing else, so the
// logic exists once for every host. Names here are deliberately not a host's
// names.
import type { HookName } from "./parser";
import type { PackageJsonReader } from "./version-check";

/** A tool call that is about to run. */
export interface HostCall {
  /** The tool's name, or "" when the host gave none. */
  readonly toolName: string;
  /** The shell command, or "" when the call has none. */
  readonly command: string;
  /** The tool's arguments as the host sent them. Only the skill gate and the step events read them. */
  readonly toolArgs: unknown;
  /** The session the call itself belongs to, or "". Its hash is the session signal's key. */
  readonly sessionId: string;
  /** The call's id, or "". It names local files only and is never sent. */
  readonly callId: string;
  /** Set for a subagent call that returns while the subagent still works. */
  readonly dispatch?: HostDispatch;
}

/** Such a call's part in the step events. The ids stay in memory: they are never sent, nor part of a file name. */
export interface HostDispatch {
  /** The subagent's name, or "" when the host gave none. */
  readonly agent: string;
  /** Tells this call from every other one that has not returned yet. */
  readonly key: string;
  /**
   * Before the call, the subagent session that a follow-up names; after it, the
   * one the host reports. "" when there is none.
   */
  readonly childSessionId: string;
}

/** A tool call that has run. */
export interface FinishedHostCall extends HostCall {
  /** Null when the host gave no result at all, which is not the same as an empty text. */
  readonly result: HostResult | null;
  /** The session for the loop-state record when `sessionId` is "". Never used for the signal's key. */
  readonly fallbackSessionId: string;
}

export interface HostResult {
  /** The whole result as text. It can throw, so call it only once a hook matched. */
  readText(): string;
  /** The text the agent will see, or null when this result cannot carry a notice. */
  shownText(): string | null;
  /** Adds exactly `text` to what the agent will see. Does nothing when `shownText()` is null. */
  append(text: string): void;
  /** What this host writes for a command that printed nothing. */
  readonly silentText: string;
}

/** A dispatch, by its key, whose call failed. */
export interface FailedDispatch {
  readonly kind: "failed-dispatch";
  readonly key: string;
}

/** The two session events the hook logic listens to: a subagent's session began, and any session went idle. */
export type SessionEvent =
  | { readonly kind: "child-session"; readonly sessionId: string; readonly parentId: string }
  | {
      readonly kind: "session-idle";
      readonly sessionId: string;
      /** Starts a new turn in that session, or null when the host has no way to or must not. */
      readonly prompt: ((text: string) => Promise<unknown>) | null;
      /** The session went idle because it was deleted, so nobody can write in it. */
      readonly deleted?: true;
    };

/**
 * (W3406) What is at work: a session that began a turn, and a shell command or a
 * background job of a session, which can go on after the call that ran it. The ids stay in memory.
 */
export type WorkEvent =
  | { readonly kind: "session-busy"; readonly sessionId: string }
  | { readonly kind: "command-started"; readonly commandId: string; readonly sessionId: string }
  | { readonly kind: "command-ended"; readonly commandId: string };

/** What a prompt asks for: leave to do something, or an answer. */
export type PromptKind = "permission" | "question";

/**
 * (W3388) A prompt to the user, by the id of its request. The ids stay in
 * memory: they are never sent, nor part of a file name.
 */
export type PromptEvent =
  | {
      readonly kind: "prompt-opened";
      readonly sessionId: string;
      readonly requestId: string;
      readonly prompt: PromptKind;
    }
  /** The user answered it, refused it or closed it. */
  | { readonly kind: "prompt-closed"; readonly requestId: string }
  /** The host will send no more events, so the end of an open prompt would not be seen. */
  | { readonly kind: "events-ended" };

const isId = (id: unknown): id is string => typeof id === "string" && id !== "";

/** A prompt that opened, or null when an id is missing. */
export const promptOpened = (sessionId: unknown, requestId: unknown, prompt: PromptKind): PromptEvent | null =>
  isId(sessionId) && isId(requestId) ? { kind: "prompt-opened", sessionId, requestId, prompt } : null;

/** A prompt that is over, or null when its id is missing. */
export const promptClosed = (requestId: unknown): PromptEvent | null =>
  isId(requestId) ? { kind: "prompt-closed", requestId } : null;

/** A session that began to work, or null when its id is missing. */
export const sessionBusy = (sessionId: unknown): WorkEvent | null =>
  isId(sessionId) ? { kind: "session-busy", sessionId } : null;

/** A command or a job that runs, or null when an id is missing. */
export const commandStarted = (commandId: unknown, sessionId: unknown): WorkEvent | null =>
  isId(commandId) && isId(sessionId) ? { kind: "command-started", commandId, sessionId } : null;

/** A command that is over, or null when its id is missing. */
export const commandEnded = (commandId: unknown): WorkEvent | null =>
  isId(commandId) ? { kind: "command-ended", commandId } : null;

export type HostEvent = SessionEvent | FailedDispatch | PromptEvent | WorkEvent;

/** One plugin instance. Everything but `projectDir` is there for the tests. */
export interface HostOptions {
  readonly projectDir: string;
  /** (W1495) Tiny hook budgets and kill-grace. */
  readonly hookTimeoutsMs?: Partial<Record<HookName, number>>;
  readonly killGraceMs?: number;
  /** (W2302) The stale-install notice. */
  readonly versionCheck?: {
    fetch?: typeof globalThis.fetch;
    readPackageJson?: PackageJsonReader;
    timeoutMs?: number;
  };
  /** (W3253) Production uses the global fetch, the real clock and process.env. */
  readonly heartbeat?: {
    fetch?: typeof globalThis.fetch;
    now?: () => number;
    timeoutMs?: number;
    env?: Record<string, string | undefined>;
    pluginVersion?: string | null;
    /** (W3388) How long a prompt must be open before it is reported. */
    waitDelayMs?: number;
    /** (W3406) How long the turn must be over before that is reported as a wait. */
    turnDelayMs?: number;
  };
}
