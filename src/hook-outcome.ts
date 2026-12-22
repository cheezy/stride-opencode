// (W3285) The hook outcomes — the port of stride's W3280, section 24 of
// stride/docs/porting-live-reporting.md. The reference is
// stride_hook_outcome_event, stride_hook_attempt_next,
// stride_hook_outcome_start and stride_hook_outcome_end in
// stride/hooks/stride-hook.sh.
//
// The posts go out through the step events' gates and the run's shared budget
// (src/step-events.ts). Never fatal: startHookOutcome and end() never throw.

import { closeSync, lstatSync, mkdirSync, openSync } from "node:fs";
import { join } from "node:path";
import { readAuth, stateDir, type HeartbeatDeps } from "./heartbeat";
import {
  HOOK_ATTEMPT,
  claimedPair,
  clampDuration,
  jqString,
  postForeground,
  strideDirReal,
  type StepBudget,
} from "./step-events";

/** A failed_command is cut to this many code points. */
export const COMMAND_MAX_CODE_POINTS = 200;
const ATTEMPT_MAX = 999;

/** The sections that report an outcome. */
export type OutcomeHook = "after_doing" | "before_review";

/**
 * The command line a failed event carries, as stride's jq filter cuts it: over
 * 200 code points it keeps the first 200 back to the end of the last whole word
 * in them, so a token straddling the cut is dropped whole rather than sent in
 * part, where the server's redaction could no longer recognise it. "" when
 * nothing is left.
 */
export function cutCommand(command: string): string {
  const points = Array.from(command);
  if (points.length <= COMMAND_MAX_CODE_POINTS) return command;
  let kept = points.slice(0, COMMAND_MAX_CODE_POINTS).join("");
  if (!/^[ \t\r\n]/.test(points[COMMAND_MAX_CODE_POINTS])) kept = kept.replace(/[^ \t\r\n]+$/, "");
  return kept.replace(/[ \t\r\n]+$/, "");
}

/** What a failed section adds to its outcome. */
export interface OutcomeFailure {
  timedOut: boolean;
  command: string;
}

/** One outcome event, keys in stride's fixed order. */
export function hookOutcomeEvent(
  step: OutcomeHook,
  state: "started" | "finished" | "failed",
  attempt: number,
  durationMs = 0,
  failure?: OutcomeFailure,
): string {
  let ev = `{"step":"${step}","state":"${state}","attempt":${attempt}`;
  if (state !== "started") ev += `,"duration_ms":${clampDuration(durationMs)}`;
  if (state === "failed" && failure) {
    if (failure.timedOut) ev += `,"reason_code":"timed_out"`;
    const command = cutCommand(failure.command);
    if (command) ev += `,"failed_command":${jqString(command)}`;
  }
  return `${ev}}`;
}

/**
 * The attempt number of this run of `hook`: the first n from 1 whose
 * .stride/.hook-attempt.<task>.<claim>.<hook>.<n> this call creates, so two
 * runs racing get different numbers. A name that exists in any form, a dangling
 * link included, is skipped without being opened. A name that cannot be created
 * and does not exist means .stride/ is unusable: null.
 */
export function nextHookAttempt(root: string, tid: string, cid: string, hook: OutcomeHook): number | null {
  try {
    mkdirSync(stateDir(root), { recursive: true });
    if (!strideDirReal(root)) return null;
  } catch {
    return null;
  }
  for (let n = 1; n <= ATTEMPT_MAX; n++) {
    const file = join(stateDir(root), `${HOOK_ATTEMPT}${tid}.${cid}.${hook}.${n}`);
    if (lstatExists(file)) continue;
    try {
      closeSync(openSync(file, "wx"));
      return n;
    } catch {
      if (!lstatExists(file)) return null;
    }
  }
  return null;
}

/** True when the name exists, without following it. */
function lstatExists(path: string): boolean {
  try {
    lstatSync(path);
    return true;
  } catch {
    return false;
  }
}

/** A hook run to report on. */
export interface HookOutcomeRequest {
  hook: OutcomeHook;
  /** The task id the completion names, or "cache" to take the env cache's. */
  want: "cache" | string;
  /** A before_review run of a task held for review. */
  review?: boolean;
  budget: StepBudget;
}

/** How the section ended: its duration, and the failure when there was one. */
export interface SectionEnd {
  status: string;
  duration_ms: number;
  timed_out?: boolean;
  failed_command?: string;
}

export interface HookOutcomeRun {
  end(result: SectionEnd): Promise<void>;
}

/**
 * Before a section's first command: decides whether this run reports, takes the
 * attempt number and posts started, awaited. Returns the run whose end() posts
 * finished or failed once, or null when nothing is reported. Never throws.
 */
export async function startHookOutcome(
  deps: HeartbeatDeps,
  request: HookOutcomeRequest,
): Promise<HookOutcomeRun | null> {
  try {
    const { hook, review, budget } = request;
    if (budget.down) return null;
    const ids = claimedPair(deps, review);
    if (!ids) return null;
    if (request.want !== "cache" && request.want !== ids.tid) return null;
    if (!readAuth(deps.root)) return null;
    const attempt = nextHookAttempt(deps.root, ids.tid, ids.cid, hook);
    if (attempt === null) return null;
    const post = (events: string) =>
      postForeground(deps, {
        wantTid: ids.tid,
        wantCid: ids.cid,
        label: hook,
        events,
        mark: null,
        review,
        budget,
      });
    await post(hookOutcomeEvent(hook, "started", attempt));
    let ended = false;
    return {
      async end(result: SectionEnd): Promise<void> {
        try {
          if (ended) return;
          ended = true;
          const event =
            result.status === "failed"
              ? hookOutcomeEvent(hook, "failed", attempt, result.duration_ms, {
                  timedOut: result.timed_out === true,
                  command: result.failed_command ?? "",
                })
              : hookOutcomeEvent(hook, "finished", attempt, result.duration_ms);
          await post(event);
        } catch {
          // never fatal
        }
      },
    };
  } catch {
    return null;
  }
}
