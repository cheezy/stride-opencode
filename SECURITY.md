# Security Model

This document describes what the **stride-opencode** plugin sends over the network for its claim heartbeat, for a reviewer deciding whether to install it. Every claim is backed by the plugin's own code: [`src/heartbeat.ts`](src/heartbeat.ts), which holds the heartbeat, and [`src/index.ts`](src/index.ts) and [`src/hook-exec.ts`](src/hook-exec.ts), which call it.

## Trust boundary

- **What runs on your machine:** the plugin (TypeScript, loaded by OpenCode), and the shell commands **you** write in your project's `.stride.md`, which the plugin runs around Stride API calls.
- **Where your secret lives:** `.stride_auth.md`, a project-local file you create and never commit. The plugin reads its `API URL` and `API Token` lines and never logs the token.
- **Where requests go:** only to the API URL in `.stride_auth.md`.

## The claim heartbeat

While a task is claimed, the plugin posts at most once a minute from OpenCode's `tool.execute.before` and `tool.execute.after` events, and between a `.stride.md` section's commands on the same 60-second rule.

- **Request:** `POST /api/tasks/<id>/activity` with `Content-Type: application/json`, `User-Agent: curl/8.0 (stride-heartbeat)`, `Authorization: Bearer <token>` and the body `{"claim_id":<n>,"agent_name":"<agent>","events":[{"step":"heartbeat"}],"client":{"plugin":"stride-opencode","version":"<v>"}}`. `<id>` and `<n>` are digits; `agent_name` is left out unless it is at most 255 characters of `A-Z a-z 0-9 space . _ : ( ) / + -`; `client` is left out unless the version is at most 40 characters of `A-Z a-z 0-9 . + -`.
- **Never sent:** the tool input or output (the heartbeat is never handed either), hook output, task text, file contents or diffs.
- **Hosts:** the `.stride_auth.md` API URL only, and only when it is `https`, or plain `http` to exactly `localhost` or `127.0.0.1` with an optional port and path. Anything else sends nothing, because the token rides in every heartbeat. Redirects are not followed.
- **The token:** it must match `[A-Za-z0-9._~+/=-]+`, so no CR or LF can reach a header. The request is made in-process with `fetch`, so the token is never on a command line, in a child process's arguments or in a log.
- **Limits:** the post runs in the background with a 2-second limit on the whole request and is never awaited on the tool path; it never blocks, slows or fails a tool call or a hook.
- **Local files:** `.stride-env-cache` gains `TASK_CLAIM_ID`, written only from the claim call's own response, and only when that response's task id is the one claimed. Under `.stride/`: `.heartbeat-last` (a timestamp), `.heartbeat-stopped`, `.heartbeat-notice`, `.heartbeat-404`, and `heartbeat.log`, which holds fixed fields only: task id, HTTP status, a curl-style exit code and a server error code of `[a-z_]{1,40}`. Never the token, a header or a response body.
- **What reaches the model:** after a 409 with `claim_released`, `claim_expired` or `not_claim_holder`, the fixed line `this task is no longer yours - stop and run the next-task step` is appended once to the next ordinary tool result. Nothing from the server's response is ever added to it, and it blocks nothing.
- **Opt-out:** `STRIDE_LIVE_REPORTING` set to `0`, `false`, `off` or `no`, or a `live_reporting: off` line in `.stride.md` outside a code fence, sends nothing.

## Other network calls

The claim's attachment download, the changed-files upload, the opt-in advisory loop continuation and the plugin update check are also made in-process with `fetch`; the README describes each. The update check goes to the GitHub releases API with no credentials and no project data. The continuous-mode wait script (`skills/stride-workflow/stride-wait.sh`) calls the same API URL with curl and passes the token on curl's stdin.
