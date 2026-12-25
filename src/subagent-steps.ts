// The explorer, planner and reviewer step events of a host whose subagent call
// returns while the subagent still works, such as OpenCode V2 (W3383).
//
// There the call's own return says nothing about the work. The step ends when
// the subagent's session goes idle, whatever the outcome, so `started` goes out
// before the call and `finished` at the first end of the session the call
// named. A host that waits for its subagent uses agentStepPre and agentStepPost
// of ./step-events instead.
//
// Everything here is in memory. No marker and no stamp is written, so a
// dispatch that fails leaves nothing behind; after a restart of the host, a
// subagent that was already working gets no `finished`.
//
// Only the agent's name and the ids are read. The name must be one of the few
// agentStepName knows, and no id is sent or becomes part of a file name.
import type { CacheIds, HeartbeatDeps } from "./heartbeat";
import type { HostDispatch } from "./host-call";
import { agentStepEvent, agentStepName, claimedPair, clampDuration, postStep } from "./step-events";

/** One dispatch that was reported as started and has not ended. */
interface Run {
  /** The claim it was made under: its end is never reported to a later one. */
  readonly ids: CacheIds;
  readonly step: string;
  readonly startedAt: number;
  /** The calls that have yet to return, by key, each with the session that made it. */
  readonly calls: Map<string, string>;
  /** True once one of its calls has returned, so the subagent is at work. */
  working: boolean;
  /** The session the subagent works in, or "" while the host has not named it. */
  childId: string;
}

type Sent = Promise<unknown> | null;

export interface SubagentSteps {
  /** Before the call. */
  started(deps: HeartbeatDeps, parentId: string, dispatch: HostDispatch): Sent;
  /** The call returned, and the subagent works on. Sends `finished` only when it has already ended. */
  returned(deps: HeartbeatDeps, dispatch: HostDispatch): Sent;
  /** The call failed, so there is no subagent to wait for. */
  failed(key: string): void;
  /** Any session went idle, with or without success. */
  ended(deps: HeartbeatDeps, sessionId: string): Sent;
}

export function createSubagentSteps(): SubagentSteps {
  const runs = new Set<Run>();
  // Sessions that ended while a call had yet to name its subagent's session, and
  // when: a subagent can be done before the call that started it returns.
  const endedEarly = new Map<string, number>();

  const find = (test: (run: Run) => boolean) => [...runs].find(test);
  const unnamed = () => find((run) => run.childId === "") !== undefined;
  const tidy = () => {
    if (!unnamed()) endedEarly.clear();
  };
  const forget = (run: Run) => {
    runs.delete(run);
    tidy();
  };

  // A call that failed, or that is known never to return. Its step stays open
  // while the subagent is at work or another call to it is still out.
  const drop = (run: Run, key: string) => {
    run.calls.delete(key);
    if (!run.working && run.calls.size === 0) forget(run);
  };
  const failed = (key: string) => {
    const run = find(({ calls }) => calls.has(key));
    if (run) drop(run, key);
  };

  // No sent marker: a run is in the set once, and some providers give every
  // turn's first call the same id, whose marker would hold back the next step.
  const post = (deps: HeartbeatDeps, { ids, step }: Run, state: string, durationMs?: number) =>
    postStep(deps, {
      wantTid: ids.tid,
      wantCid: ids.cid,
      label: step,
      events: agentStepEvent(step, state, durationMs),
      mark: null,
    });
  const finish = (deps: HeartbeatDeps, run: Run, endedAt: number) => {
    forget(run);
    return post(deps, run, "finished", clampDuration(endedAt - run.startedAt));
  };

  return {
    started(deps, parentId, { agent, key, childSessionId }) {
      // A host may use a call id again. One still open then never returned.
      failed(key);
      const ids = claimedPair(deps);
      const step = agentStepName(agent);
      if (!ids || !step) return null;
      for (const run of [...runs]) if (run.ids.tid !== ids.tid || run.ids.cid !== ids.cid) forget(run);
      // A follow-up joins the work its subagent is still doing. One to a
      // subagent that had finished is new work, so it is a new step.
      const joined = childSessionId && find((run) => run.childId === childSessionId);
      if (joined) {
        joined.calls.set(key, parentId);
        return null;
      }
      const calls = new Map([[key, parentId]]);
      const run: Run = { ids, step, startedAt: deps.now(), calls, working: false, childId: childSessionId };
      runs.add(run);
      return post(deps, run, "started");
    },

    returned(deps, { key, childSessionId }) {
      const run = find(({ calls }) => calls.has(key));
      if (!run) return null;
      run.calls.delete(key);
      run.working = true;
      // A follow-up names its session, so an end remembered for it is an older one.
      if (run.childId) return null;
      run.childId = childSessionId;
      const endedAt = endedEarly.get(childSessionId);
      if (endedAt !== undefined) return finish(deps, run, endedAt);
      // With no session named, the end could never be recognised.
      if (!childSessionId) runs.delete(run);
      tidy();
      return null;
    },

    failed,

    ended(deps, sessionId) {
      // A session goes idle only once its calls are over, so one that has not
      // returned by now was declined or stopped and never will.
      for (const run of [...runs]) for (const [key, parentId] of [...run.calls]) if (parentId === sessionId) drop(run, key);
      const run = find(({ childId }) => childId === sessionId);
      if (run) return finish(deps, run, deps.now());
      if (unnamed()) endedEarly.set(sessionId, deps.now());
      return null;
    },
  };
}
