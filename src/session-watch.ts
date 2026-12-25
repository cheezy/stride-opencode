// What the plugin keeps about the host's sessions: which ones are subagents',
// whose hash the session signal sends, and the turn it may start when one goes
// idle with work waiting.
import {
  advisoryEnabled,
  decideAdvisoryContinuation,
  resetInjectionCounter,
} from "./advisory-continuation";
import { lateFetch } from "./hook-context";
import type { SessionEvent } from "./host-call";
import { writeSessionKey } from "./session-signal";

export interface SessionWatch {
  noteSessionKey(sessionId: string): void;
  handle(event: SessionEvent): Promise<void>;
  resetAdvisory(): void;
}

export function createSessionWatch(projectDir: string): SessionWatch {
  // (W3265) Child sessions (a subagent's session, which the host creates under
  // a parent) never become sessions of their own: their tool calls keep the
  // parent's key. Filled from child-session events; bounded.
  const childSessions = new Set<string>();

  // (W2152) Advisory-continuation state, per plugin instance.
  //
  // `advisoryInFlight` is set SYNCHRONOUSLY before the first await: two idle
  // events in one tick would otherwise both read count 0 from
  // disk and both prompt. `advisoryMemCounts` mirrors the on-disk counter so a
  // counter file removed mid-session (an `after_doing` `git clean -xdf` is not
  // hypothetical) cannot turn a bounded advisory into a self-driven prompt loop
  // — this mechanism re-triggers itself, so that is a runaway, not a hiccup.
  const advisoryInFlight = new Set<string>();
  const advisoryMemCounts = new Map<string, number>();

  // (W2152) Loop continuation — advisory, OFF unless STRIDE_OPENCODE_ADVISORY
  // is explicitly enabled. NOT a gate: nothing here can refuse a stop. When
  // enabled this STARTS A NEW TURN after the old one already ended. See the
  // CHANGELOG entry. It never rejects, because a host may drop the promise.
  async function continueIdleSession(
    event: Extract<SessionEvent, { kind: "session-idle" }>,
  ): Promise<void> {
    const { sessionId, prompt } = event;
    // Tracks whether THIS invocation made the reservation. Releasing
    // unconditionally in the finally would let any early return -- a bounced
    // concurrent idle, for one -- clear a reservation still held by an
    // in-flight invocation, after which a later idle reserves afresh and two
    // decides run concurrently on one budget.
    let reserved = false;
    try {
      if (!advisoryEnabled(process.env)) return;
      if (prompt === null) return;
      if (!sessionId) return;
      // Reserved synchronously, before any await.
      if (advisoryInFlight.has(sessionId)) return;
      advisoryInFlight.add(sessionId);
      reserved = true;

      const decision = await decideAdvisoryContinuation({
        projectDir,
        sessionId,
        fetch: lateFetch,
        memCounts: advisoryMemCounts,
      });
      if (!decision.inject) return;

      await prompt(decision.text);
    } catch {
      // The budget stays spent on a delivery failure: retrying is how a
      // bounded mechanism becomes unbounded, and the cost is one missed
      // advisory.
      try {
        process.stderr.write("stride: advisory continuation could not be delivered; continuing\n");
      } catch {
        // best effort
      }
    } finally {
      if (reserved) advisoryInFlight.delete(sessionId);
    }
  }

  return {
    // (W3265) Store the SHA-256 of this tool call's own session id for the
    // session signal. Never the tool arguments; never the raw id.
    noteSessionKey(sessionId) {
      try {
        if (!sessionId || childSessions.has(sessionId)) return;
        writeSessionKey(projectDir, sessionId);
      } catch {
        // never fatal
      }
    },

    async handle(event) {
      if (event.kind === "session-idle") return continueIdleSession(event);
      if (childSessions.size >= 1024) childSessions.clear();
      childSessions.add(event.sessionId);
    },

    // (W2152) A claim opens a new task window, so the advisory budget for the
    // previous completion is moot.
    resetAdvisory() {
      resetInjectionCounter(projectDir);
      advisoryMemCounts.clear();
    },
  };
}
