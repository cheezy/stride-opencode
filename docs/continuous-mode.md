# Continuous mode on OpenCode: how it waits, and why (W3008) — unmeasured

stride 1.90.0 added continuous mode: when the Ready column is empty, or a
completed task is waiting for human review, the agent waits for more work
instead of stopping. The waiting is done by a wait script that polls the server
without spending model turns. The porting guide
(`stride/docs/PORTING-continuous-mode.md`) asks each port to use the host's own
way of waiting: a background command that wakes the agent when it exits, if the
host has one; otherwise the script in the foreground, run again after each
`no task yet` or `no decision yet`. It also warns never to make the wait window
longer than the host's command time limit. This file records which way this
port uses, and why. The procedure itself is
[skills/stride-workflow/optional-continuous-mode.md](../skills/stride-workflow/optional-continuous-mode.md).

## OpenCode version: unmeasured

**No `opencode` binary was installed where this was written**, and neither was
`bun`, so no wait was timed against OpenCode's `bash` tool, and the manual test
the task names (explore the host's command time limit with the wait window)
could not be run. Nothing below is a runtime observation.

## What this repository records

- **A stop hook that can refuse a turn end: no.** The plugin's `event` handler
  is fire-and-forget (`void hook["event"]?.()`), so it cannot block a session
  ending. So the porting guide's waiting record and stride's terminal state 5
  do not apply, and this port writes no waiting record.
- **A background `bash` command that wakes the agent: not recorded**
  (unmeasured). Nothing in this repository describes a shell command that runs
  in the background and starts a new turn when it exits.
- **A plugin-side way to start a turn: yes.** The opt-in advisory continuation
  (`STRIDE_OPENCODE_ADVISORY=1`, `src/advisory-continuation.ts`) calls
  `client.session.promptAsync` from a `session.idle` handler, and on OpenCode V2
  `ctx.session.synthetic` when `session.execution.succeeded` arrives. See
  "Turned down" below.
- **The `bash` tool's time limit: not recorded** (unmeasured). The only
  timeouts recorded here are hook budgets (`src/hook-exec.ts`), not the limit on
  a command the agent runs.
- **Whether `OPENCODE_SESSION_ID` reaches the agent's shell: not recorded**
  (unmeasured). The plugin reads the session id from the event input, which a
  script the agent runs never sees.

## Decisions

- **The wait runs in the foreground** through the agent's `bash` tool, and the
  agent runs it again after each `no task yet` or `no decision yet`. Each window
  costs one model turn and nothing in between, which is what the porting guide
  allows when the host has no background wake-up.
- **The window default is 90 seconds, set in the script itself**
  (`STRIDE_WAIT_WINDOW_S`; stride's default is 540). One window plus one request
  (`STRIDE_WAIT_MAX_TIME_S`, 15 seconds) is at most about 105 seconds, which
  stays under a two-minute command limit if OpenCode's `bash` tool has one.
  Setting it in the script means the agent never has to type the variable for
  the default to hold. The skill also tells the agent to pass the `bash` tool an
  explicit timeout of at least 120000 ms. Every output line and exit code is
  stride's byte for byte. If the tool returns without a line, the skill halves
  the window once and then stops.
- **The scripts ship inside the skill folder**
  (`skills/stride-workflow/stride-wait.sh`, `stride-continuous.sh` and, since
  W3329, `stride-skip-list.sh`). OpenCode
  loads skills only from the copied `skills/` tree, never from the installed
  plugin package, so a `hooks/` directory would not reach the user's machine.
  The documented `cp -R skills/.` install carries them, and the skill finds them
  by OpenCode's own skill discovery order.
- **The activation marker is refreshed on every poll.** The plugin's skill gate
  treats `.stride/.orchestrator_active` as stale four hours after `started_at`,
  so the wait script rewrites `started_at` — only when the marker exists, never
  through a symlinked `.stride/`, keeping `session_id` and `pid`.
- **Session ids.** The helper records `OPENCODE_SESSION_ID`, else
  `CLAUDE_SESSION_ID`, when it is identifier-shaped, else `unknown`. It never
  falls back to `uuidgen` (as the marker does), because a fresh id per call
  would make every later `status` read the file as foreign.
- **`stop` removes the loop-state file instead of writing a halt record**, as in
  stride-codex: there is no stop gate to read a halt record, and removing
  `.stride/.loop-state.json` keeps the advisory continuation from nudging the
  agent to claim right after the user stopped.
- **A command.** OpenCode has native command files, so this port ships
  `commands/work-continuously.md` (source `command`), alongside the user's own
  words and `STRIDE_CONTINUOUS=1`.
- **bash and curl are required; jq is optional.** The wait and state scripts fall back to a
  sed parser without jq. There is no PowerShell twin.

## Turned down: an in-plugin poller

The plugin could poll from TypeScript and start the next turn itself with
`client.session.promptAsync` (V2: `ctx.session.synthetic`), which would make
waiting cost no model turns at all. It was not used:

- it starts turns on its own, which is exactly why the advisory continuation is
  off by default;
- how `promptAsync` behaves with `noReply` is not verified (see CHANGELOG
  1.36.0);
- it would put the wait contract in TypeScript, where the canon checker
  (`stride/scripts/check-port-canon.sh`) cannot see it, and away from the
  scripts every other port shares.

It stays the way to reach zero model turns per window if the foreground cost
proves too high.

## Interaction with the advisory continuation

With `STRIDE_OPENCODE_ADVISORY=1` the plugin nudges an idle session to claim
the next task after a completion. In continuous mode the agent is already
looping, so the nudge is redundant but harmless; after a user stop, `stop`
removes the loop-state file the nudge reads, so it stays quiet. The nudge
does not read the skip list (`.stride/.session-skip`): its `/next` check sends
no `exclude=`, so it can name a task the loop skipped. The agent's own Step 1
still sends `exclude=` and never claims a skipped task, so the worst case is
one wasted nudge.

## Re-measure

When OpenCode can be run, in a throwaway project with a test board and no real
credentials:

1. Run `STRIDE_WAIT_WINDOW_S=150 bash .opencode/skills/stride-workflow/stride-wait.sh ready`
   against an empty Ready column through the agent's `bash` tool, once with an
   explicit tool timeout and once without. Time it, and note whether the call
   returns, is killed, or is detached. Then set the default to the longest
   window that returned, minus the 15-second request timeout. If the host limit
   is shorter than 105 seconds, lower the default until a window returns.
2. Check whether the `bash` tool can start a command in the background and wake
   the agent when it exits. If it can, switch the wait loop to that and drop the
   per-window model turn.
3. Check whether `printenv OPENCODE_SESSION_ID` prints a value in the agent's
   shell.
4. Run the end-to-end check: run `/work-continuously` with an empty Ready
   column, add a task, and confirm the agent claims it without user input; then
   complete a `needs_review` task, approve it on the board, and confirm the
   loop carries on.

Record the OpenCode version and the date beside the result.
