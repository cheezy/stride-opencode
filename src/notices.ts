// What the plugin adds to a tool result, the only part of a finished call that
// the agent sees: OpenCode shows it neither the plugin's stdout nor its stderr.
import type { HookContext } from "./hook-context";
import { lateFetch } from "./hook-context";
import { takeStopNotice } from "./heartbeat";
import type { FinishedHostCall, HostOptions, HostResult } from "./host-call";
import { callsStrideApi } from "./stride-command";
import { checkPluginCurrent, versionCheckEnabled } from "./version-check";

/** Adds a paragraph to a result, set off by a blank line from what is there. */
export function tellAgent(result: HostResult | null, text: string): void {
  const shown = result?.shownText() ?? null;
  if (shown === null) return;
  result?.append(shown ? `\n\n${text}` : text);
}

/**
 * The result a notice may ride on, or null. A Stride API call is never one: its
 * reply is parsed as JSON, by this plugin and by the agent.
 */
function carrier(call: FinishedHostCall): HostResult | null {
  if (callsStrideApi(call.command)) return null;
  return call.result !== null && call.result.shownText() !== null ? call.result : null;
}

// (W3253, port of stride W3189) Hand a pending stop notice to the model once,
// by appending stride's fixed text to this tool's result. OpenCode has no
// PostToolUse JSON channel, so the result text is the carrier, as for the
// version notice. Without a usable carrier the notice stays on disk for the
// next one. Runs before the due and opt-out checks of the heartbeat.
export function deliverStopNotice(ctx: HookContext, call: FinishedHostCall): void {
  try {
    const result = carrier(call);
    if (!result) return;
    const text = takeStopNotice(ctx.projectDir);
    if (text !== null) tellAgent(result, text);
  } catch {
    // never fatal to the tool call
  }
}

/**
 * (W2302) Stale-install notice, once per plugin instance (one OpenCode run).
 * Returns the function that offers it to each finished call.
 *
 * The lookup starts here and is never awaited: session start and every tool
 * call proceed at full speed whether or not GitHub answers. When it settles
 * with a line, the first ordinary tool result after that carries it, and the
 * flag makes sure no later one does. "Once" is per OpenCode process, so the
 * carrier can be a subagent's tool result.
 */
export function startVersionNotice(
  versionCheck: HostOptions["versionCheck"],
): (call: FinishedHostCall) => void {
  let notice: string | null = null;
  let settled = false;
  let done = false;
  try {
    if (versionCheckEnabled(process.env)) {
      checkPluginCurrent({
        fetch: versionCheck?.fetch ?? lateFetch,
        readPackageJson: versionCheck?.readPackageJson,
        timeoutMs: versionCheck?.timeoutMs,
      }).then(
        (line) => {
          notice = line;
          settled = true;
        },
        () => {
          settled = true;
        },
      );
    } else {
      done = true;
    }
  } catch {
    done = true;
  }

  return (call) => {
    try {
      if (done || !settled) return;
      if (notice === null) {
        done = true;
        return;
      }
      // Not a usable carrier: wait for the next tool result, flag unspent.
      const result = carrier(call);
      if (!result) return;
      tellAgent(result, notice);
      done = true;
    } catch {
      // Advisory only: a failure here must never touch the tool call.
    }
  };
}
