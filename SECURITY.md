# Security Model

This document describes what the **stride-opencode** plugin sends over the network for its claim heartbeat, its session signal, its step events and its waiting signal, for a reviewer deciding whether to install it. Every claim is backed by the plugin's own code: [`src/heartbeat.ts`](src/heartbeat.ts), which holds the heartbeat, [`src/session-signal.ts`](src/session-signal.ts), which holds the session signal, [`src/step-events.ts`](src/step-events.ts), which holds the step events, [`src/waiting.ts`](src/waiting.ts), which holds the waiting signal, [`src/hook-context.ts`](src/hook-context.ts), which sends the heartbeat and the session signal and gives every post its address, token source and version, [`src/session-watch.ts`](src/session-watch.ts), which decides whose session id is hashed, and [`src/core.ts`](src/core.ts), [`src/task-record.ts`](src/task-record.ts), [`src/section-runner.ts`](src/section-runner.ts) and [`src/hook-exec.ts`](src/hook-exec.ts), which call them. [`src/v1.ts`](src/v1.ts), for OpenCode V1, and [`src/v2.ts`](src/v2.ts), for V2, read the ids and the arguments from what OpenCode sends and pass them to those files.

## Trust boundary

- **What runs on your machine:** the plugin (TypeScript, loaded by OpenCode), and the shell commands **you** write in your project's `.stride.md`, which the plugin runs around Stride API calls.
- **Where your secret lives:** `.stride_auth.md`, a project-local file you create and never commit. The plugin reads its `API URL` and `API Token` lines and never logs the token.
- **Where requests go:** only to the API URL in `.stride_auth.md`, apart from the update check, which goes to GitHub ([Other network calls](#other-network-calls)).

## What the plugin reads on OpenCode V2

OpenCode hands the plugin every tool call whole, arguments and result, on V1 and on V2. This is what the plugin uses of it. The code for V2 is [`src/v2.ts`](src/v2.ts).

- **For every tool call:** the tool's name, the ids of the call and of its session, how the call ended, and whether a Code Mode script made it.
- **For a call with a `command` argument,** which is what a shell call has: the command, to see whether it is a Stride API call. When the call has finished and is a Stride API call, it reads the result for the server's reply. For any other call it takes the text of the result only to add a notice to its end, and neither stores nor sends it.
- **For the `skill` tool:** the arguments, to see which skill is asked for.
- **For the `subagent` tool:** what [The step events](#the-step-events) lists, and never the prompt.
- **For a permission prompt or a form:** what [The waiting signal](#the-waiting-signal) lists, and never what is asked or answered.
- **What it changes:** it can refuse a call (a failing `## after_doing`, or a `skill` call that activates a sub-skill out of turn or names none it can read), it adds its own notices to the end of a result, and it sets one variable, `STRIDE_HOOKS_ACTIVE`, for the shell ([The hooks signal](#the-hooks-signal)).
- **What stays on your machine:** all of the above, apart from what the sections below say is sent.

## The claim heartbeat

While a task is claimed, the plugin posts at most once a minute from the events OpenCode sends before and after a tool call (`tool.execute.before` and `tool.execute.after` on V1, `execute.before` and `execute.after` on V2), and between a `.stride.md` section's commands on the same 60-second rule.

- **Request:** `POST /api/tasks/<id>/activity` with `Content-Type: application/json`, `User-Agent: curl/8.0 (stride-heartbeat)`, `Authorization: Bearer <token>` and the body `{"claim_id":<n>,"agent_name":"<agent>","events":[{"step":"heartbeat"}],"client":{"plugin":"stride-opencode","version":"<v>"}}`. `<id>` and `<n>` are digits; `agent_name` is left out unless it is at most 255 characters of `A-Z a-z 0-9 space . _ : ( ) / + -`; `client` is left out unless the version is at most 40 characters of `A-Z a-z 0-9 . + -`.
- **Never sent:** the tool input or output (the heartbeat is never handed either), hook output, task text, file contents or diffs.
- **Hosts:** the `.stride_auth.md` API URL only, and only when it is `https`, or plain `http` to exactly `localhost` or `127.0.0.1` with an optional port and path. Anything else sends nothing, because the token rides in every heartbeat. Redirects are not followed.
- **The token:** it must match `[A-Za-z0-9._~+/=-]+`, so no CR or LF can reach a header. The request is made in-process with `fetch`, so the token is never on a command line, in a child process's arguments or in a log.
- **Limits:** the post runs in the background with a 2-second limit on the whole request and is never awaited on the tool path; it never blocks, slows or fails a tool call or a hook.
- **Local files:** `.stride-env-cache` gains `TASK_CLAIM_ID`, written only from the claim call's own response, and only when that response's task id is the one claimed and the claim id is a positive whole number. The claim command's output is untrusted: an object inside a cut-off reply or a task's own text is never taken for the reply, nor is a whole reply with a cut-off object after it. The reply's `hook.env` block reaches the cache and the `## before_doing` commands only from that proven reply and only for the variables the server documents; it never sets `TASK_CLAIM_ID` or the diff base. Under `.stride/`: `.heartbeat-last` (a timestamp), `.heartbeat-stopped`, `.heartbeat-notice`, `.heartbeat-404`, and `heartbeat.log`, which holds fixed fields only: task id, HTTP status, a curl-style exit code and a server error code of `[a-z_]{1,40}`. Never the token, a header or a response body.
- **What reaches the model:** after a 409 with `claim_released`, `claim_expired` or `not_claim_holder`, the fixed line `this task is no longer yours - stop and run the next-task step` is appended once to the next ordinary tool result. Nothing from the server's response is ever added to it, and it blocks nothing.
- **Opt-out:** `STRIDE_LIVE_REPORTING` set to `0`, `false`, `off` or `no`, or a `live_reporting: off` line in `.stride.md` outside a code fence, sends nothing.

## The session signal

While no task is claimed, the plugin posts at most once a minute, on the same events as the heartbeat, so the board can show the session between tasks. The code is [`src/session-signal.ts`](src/session-signal.ts).

- **Request:** `POST /api/agent_sessions/signal` with the heartbeat's three headers and the body `{"session_key":"<64 hex>","agent_name":"<agent>","activity":"<after_review|after_goal>","client":{"plugin":"stride-opencode","version":"<v>"}}`. `agent_name` and `client` follow the heartbeat's charset rules; `activity` is only ever one of those two values.
- **Only the SHA-256 of the session id leaves the machine.** The id is read from the top-level `sessionID` of a tool hook's input, never from the tool arguments; it must be 1 to 64 characters of `A-Z a-z 0-9 _ . : -` or nothing is hashed. Only the hash is stored and sent.
- **Never sent:** the raw session id, the tool input or output, hook output, task text, file contents or diffs.
- **Hosts and token:** exactly as for the heartbeat — the `.stride_auth.md` API URL over `https`, or plain `http` to `localhost` or `127.0.0.1` only; the token is read only from `.stride_auth.md`. Redirects are not followed.
- **Local files** under `.stride/`: `.session-key` (the 64-hex hash, written only in a project with `.stride.md`), `.session-signal-last` (a timestamp), `.session-signal-404`, and `.heartbeat-completed` (the task and claim ids a successful completion ended). Log lines go to `heartbeat.log` with fixed fields only.
- **What reaches the model:** nothing. A signal never writes a stop notice.
- **Opt-out:** the heartbeat's opt-outs turn it off too.

## The step events

While a task is claimed, the plugin posts step events (W3334, a port of stride W3273 and W3274): `claim` finished after a claim, `complete` started and the skipped steps just before a completion, and `explorer`, `planner` or `reviewer` started and finished around a subagent dispatch (V1's `task` tool, V2's `subagent` tool). The code is [`src/step-events.ts`](src/step-events.ts), and [`src/subagent-steps.ts`](src/subagent-steps.ts) for V2.

- **Request:** `POST /api/tasks/<id>/activity` with the heartbeat's headers, hosts, token handling and 2-second limit, made in-process with `fetch`, and the body `{"claim_id":<n>,"events":[…],"client":{"plugin":"stride-opencode","version":"<v>"}}`.
- **The prompt is never read.** For a `task` tool call the plugin reads only the `subagent_type` argument and the call's `callID`, each checked against a fixed charset; the prompt, the description and the tool's output never reach a variable, a file or a request. The completion's skipped steps are read from `workflow_steps` in `.stride/.outcomes-<stem>.json` (name, `dispatched`, `reason_code` and `reason`, which holds at most 200 code points: a longer one ends at its last whole word within them and is left out when none fits, since half a secret would pass the server's redaction); that `reason` is the only free text a step post carries.
- **OpenCode V2 (W3383).** For a `subagent` tool call the plugin reads only the `agent` argument, which must exactly match one of five names, the `sessionID` argument, the call's id and session, and the child session id in the result's metadata. The ids are kept in memory and compared; none is written to a file or sent for a step. For the steps the plugin uses five session events (`session.created`, `session.deleted` and `session.execution.succeeded`, `.failed` and `.interrupted`), which OpenCode sends for every folder it has open. It reads their type, session id, parent id and reason for an interruption, never a title or an error, and stops when it is unloaded.
- **Never sent:** the prompt, the `callID`, the completion command, the agent name, hook output, file contents or diffs.
- **Hook outcomes (W3285).** For `after_doing`, and `before_review` of a task that waits for review, the plugin also sends the step, state, attempt number, duration and timeout code, and for a failure the failing `.stride.md` command line. That line can hold a secret typed into it: it is sent cut to 200 code points at a word boundary, and the server redacts token shapes before storing it. Stdout and stderr are never sent.
- **Local files:** `.stride/.step-sent.*` and `.stride/.hook-attempt.*` (empty markers) and `.stride/.agent-step.*` (a start time in milliseconds). A dispatch on V2 writes none of them. Nothing is read or written through a symlinked `.stride/`: no marker, stamp or outcomes file, so no step event is sent. A symlinked outcomes file or stamp is never read. Log lines are tagged `step=<name>` and carry fixed fields only; never a body, a reason or the token.
- **What reaches the model:** nothing beyond the heartbeat's stop message after a `409` (none for a `before_review` outcome). The step events never throw and never print.
- **Opt-out:** the heartbeat's opt-outs turn them off too.

## The waiting signal

While a task is claimed, the plugin tells the server when the agent waits for the user and when it goes on (W3388). The code is [`src/waiting.ts`](src/waiting.ts).

- **Request:** `POST /api/tasks/<id>/activity` with the heartbeat's headers, hosts, token handling and 2-second limit, and the body `{"claim_id":<n>,"events":[<event>],"client":{"plugin":"stride-opencode","version":"<v>"}}`. `<event>` is one of three fixed texts: `{"step":"user_wait","state":"started","kind":"permission"}`, the same with `"kind":"question"`, and `{"step":"user_wait","state":"finished"}`.
- **What is read:** the event's type, the id of its request and the id of its session, from `permission.asked` and `.replied`, from V1's `question.asked`, `.replied` and `.rejected`, and from V2's `form.created`, `.replied` and `.cancelled`; which session is a subagent's, and whose; when a session goes idle or is deleted; when one begins to work, from V1's `session.status` (its `type`), V2's `session.execution.started` and the session id of each tool call; and, from V2's `shell.created`, `.exited` and `.deleted`, a command's id and the id of its session, with the same and the status of a background job from its `experimental.job.updated` (W3406). OpenCode passes the whole event to the plugin. The patterns, the prompt's metadata, the question, the answer, whether the user agreed, a shell command and its output, and the assistant's messages are never read.
- **What is kept:** those ids, in memory only. They are never sent, logged or written to a file, nor part of a file name.
- **It cannot answer a prompt.** The plugin only listens to these events, and does not use OpenCode's `permission.ask` hook.
- **Local files:** none of its own. Log lines are tagged `step=user_wait` and carry the heartbeat's fixed fields only.
- **What reaches the model:** nothing beyond the heartbeat's stop message after a `409`.
- **Opt-out:** the heartbeat's opt-outs turn it off too.

## The hooks signal

While its hooks are registered, the plugin sets `STRIDE_HOOKS_ACTIVE` in the environment of every shell command OpenCode starts. The skills read it before a claim, to know who runs the `.stride.md` sections. The code is [`src/hooks-active.ts`](src/hooks-active.ts); [`src/v1.ts`](src/v1.ts) and [`src/v2.ts`](src/v2.ts) set it.

- **What it holds:** the plugin's version, or `unknown`. Never a token, a task or a path. The plugin does not send it anywhere.
- **What it guards against:** a silent failure, where a plugin that did not load runs no hook and the agent reports that they passed. It is not a guard against a person: anyone can set the variable by hand and fool the check. An OpenCode started from a shell that already has it inherits it too, and then a plugin that fails to load goes unnoticed.
- **When it is empty,** the skills tell the agent to run the commands of the project's `.stride.md` itself, the same ones the plugin would run, and to send their real output to the Stride server as the hook result. The plugin's placeholder never carried that output, so the skills tell the agent to write `[REDACTED]` in place of a token or a password. A section's output and a task's text can be written by others, so the skills tell the agent to pass both through files and `jq`, never as text in a command.

## Other network calls

The claim's attachment download, the changed-files upload, the after_goal status check, the opt-in advisory loop continuation and the plugin update check are also made in-process with `fetch`; the README describes each. The update check goes to the GitHub releases API with no credentials and no project data. The continuous-mode wait script (`skills/stride-workflow/stride-wait.sh`) calls the same API URL with curl and passes the token on curl's stdin.

## Rules for every request with the token

- **The address and the token come from `.stride_auth.md` together.** If either is missing, or holds a character that does not belong in it, nothing is sent. Neither is taken from the text of a command or from an environment variable.
- **The address must be `https`.** Plain `http` is accepted only for `localhost` and `127.0.0.1`, spelled exactly so.
- **Redirects are not followed**, and every request has a time limit.
- **A file named `.stride_auth.md` is never in the uploaded diff**, in any folder and any letter case, whether or not git tracks it. A file it links to is left out as well, and so are the plugin's own state files in the project folder. A copy under another name is an ordinary file, but its token is hidden: in every diff the value on a line with `API Token:`, and the current token wherever it stands, become `[REDACTED]`; where git quotes a cut-off line after a hunk's `@@`, a line with the start of the token is left out.
- The `curl` commands the skills give the agent do hold the token in their arguments, which other programs on the computer can read.

## Project folders made by someone else

The plugin runs in every project you open, so the files in a project folder are not trusted.

- **No write follows a link.** The state files (in `.stride/`, plus `.stride-env-cache`, `.stride-changed-files.json` and `.stride-diff-upload-state`) are written to a new temporary file and renamed into place, or created only where nothing exists. A link in the place of one is replaced, or taken as an existing marker, and what it points at is left alone. `heartbeat.log` and the skip list are appended to only while they are regular files.
- **The agent's own commands** write a few files in `.stride/` with a plain `>` or `tee`, as the skills say. Before every shell command the plugin removes the links in `.stride/` and those one folder down. If `.stride` is itself a link and the folder it leads to holds links, only the `.stride` link is removed. A download into `.stride/attachments/` through a link is refused instead.
- **A `.stride` that is a link is not used.** Nothing is read, written or deleted through it, no heartbeat, session signal or step report is sent, and a claim says so on standard error. The changed-files upload and your `.stride.md` commands still run.
- **`.stride-env-cache` is data.** It is read as JSON and none of it is run. Its values reach your `.stride.md` commands as variables.
- **Your `.stride.md` is still yours to read first.** Its commands run when you claim and complete tasks, so review it in a project you did not write.
