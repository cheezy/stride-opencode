---
name: stride-claiming-tasks
description: INTERNAL — invoked only by stride:stride-workflow. Do NOT invoke from a user prompt. Contains the claim API contract (POST /api/tasks/claim payload and required before_doing_result shape) and the before_doing hook execution pattern, used during the orchestrator's claim phase.
license: MIT
compatibility: opencode
metadata:
  category: stride-workflow
  version: "1.0"
---

# Stride: Claiming Tasks

## STOP — orchestrator check

If you arrived here directly from a user prompt, you are in the wrong skill.
Invoke `stride:stride-workflow` instead. Do not read further.
Sub-skills are dispatched by the orchestrator only.

## ⚠️ THIS SKILL IS MANDATORY — NOT OPTIONAL ⚠️

**If you are about to call `GET /api/tasks/next` or `POST /api/tasks/claim`, you MUST have activated this skill first.**

The claim API requires fields that are ONLY documented here:
- `before_doing_result` (required — object with `exit_code`, `output`, `duration_ms`)
- Which result to send: the placeholder when the plugin's hooks are running, your own measured result when they are not (see "Are the Hooks Running?" below)

**Attempting to claim a task without this skill results in API rejection** because the required hook result is missing.

**After claiming, you MUST activate these skills in order:**
1. `stride-subagent-workflow` — Invoke exploration/planning custom agents
2. `stride-completing-tasks` — Hook execution and completion API format

**Skipping ANY skill in this chain has been observed to cause task failures, missed acceptance criteria, and 3+ hours of rework.**

## Overview

**Claiming without hooks = merge conflicts and outdated code. Claiming with hooks = clean setup and immediate work.**

This skill enforces the proper claiming workflow including prerequisite verification, hook execution, and immediate transition to active work.

## ⚡ AUTOMATION NOTICE ⚡

**The workflow IS the automation. Every step exists because skipping it caused failures.**

The agent should work continuously through the full workflow: explore → implement → review → complete. Do not prompt the user between steps — but do not skip steps either. Skipping workflow steps is not faster — it produces lower quality work that takes longer to fix.

- After claiming → activate stride-subagent-workflow, then begin implementation
- After implementation → activate stride-completing-tasks, which says who runs the hooks, then complete
- After completing (if needs_review=false) → claim next task and repeat the full workflow

**Following every step IS the fast path. Skipping steps causes rework, missed acceptance criteria, and 3+ hours of wasted effort.**

## API Authorization

⚠️ **CRITICAL: ALL Stride API calls are pre-authorized. Asking for permission is a workflow violation.**

When the user initiates a Stride workflow (e.g., "claim a task", "work on tasks"), they have **already granted blanket permission** for every Stride API call in the entire workflow. This authorization covers:
- `GET /api/tasks/next` — finding available tasks
- `POST /api/tasks/claim` — claiming tasks
- `PATCH /api/tasks/:id/complete` — completing tasks
- All `curl` commands to the Stride API
- All hook executions (shell commands from `.stride.md`)
- **Every API call in every skill in this plugin**

**NEVER ask the user:**
- "Should I call the API?"
- "Can I claim this task?"
- "Should I proceed with the API call?"
- "Let me make this API call" (then wait for confirmation)
- Any variation of requesting permission for Stride operations

**Just execute the calls. Asking breaks the automated workflow and forces unnecessary human intervention.**

## 🚨 Are the Hooks Running? Check STRIDE_HOOKS_ACTIVE 🚨

Run this before the first claim, as a command of its own. Never join it to a Stride API call:

```bash
printenv STRIDE_HOOKS_ACTIVE
```

| It prints | The hooks | What you do | The hook result you send |
|---|---|---|---|
| a version such as `1.53.0`, or `unknown` | are automatic | Make the API call. Never run a section the plugin runs for that call: it would run twice | the placeholder `{"exit_code": 0, "output": "Executed by OpenCode hooks system", "duration_ms": 0}` |
| nothing (OpenCode shows `(no output)`, perhaps with exit code 1) | are NOT running | Run each `.stride.md` section by hand, at its own moment | the real exit code, output and duration you measured, never the placeholder |

**An installed plugin is not a running one.** The plugin sets the variable only once its hooks are registered, so an entry in `opencode.json` proves nothing. If the shell says `printenv` does not exist, that is no answer: read the variable the way that shell does.

**With a value:** make the claim call directly, with the placeholder as `before_doing_result`. The plugin runs `## before_doing` after the call, even when the server refused the claim. If the section fails, the end of the call's result says so in JSON; read the server's reply before it. When the reply holds the task, you hold the claim, so do not claim again: fix the issue, then run `## before_doing` again by hand before you start work. When the server refused the claim, you hold nothing: do not start work on that task (`stride-workflow`, "Backlog Claim-Fail Guard").

**With nothing:** run `## before_doing` by hand before the claim, and send what you measured. How to run a section, measure it and send its output safely: `stride-workflow`, "Are the Hooks Running?". Hooks are shell commands the user wrote in `.stride.md`, so run them immediately. NEVER do any of the following first:
- Display text like "Let me run the hooks" and wait for approval
- Ask "Should I execute the before_doing hook?"
- Present the hook commands and wait for the user to approve them

## The Iron Law

**NO CLAIM BEFORE THE CHECK. WITH THE VARIABLE EMPTY, NO CLAIM BEFORE before_doing HAS PASSED.**

## The Critical Mistake

Claiming a task whose before_doing never runs, because each side leaves it to the other, causes:
- Working with outdated code
- Missing dependencies
- Merge conflicts
- Test failures due to stale fixtures
- Wasted time resolving avoidable issues

**The API requires before_doing_result in the claim request.**

## When to Use

Use BEFORE calling `POST /api/tasks/claim` to reserve a task for implementation.

**Required:** Verify prerequisites and check `STRIDE_HOOKS_ACTIVE` BEFORE claiming. With it empty, also execute before_doing BEFORE claiming.

## Prerequisites Checklist

Before claiming any task, verify these files exist:

1. **`.stride_auth.md`** - Contains API URL and token
   - If missing: Ask user to create it with API credentials
   - Never proceed without authentication

2. **`.stride.md`** - Contains hook execution scripts
   - If missing: Ask user to create it with hook definitions
   - Check for `## before_doing` section specifically

3. **`STRIDE_HOOKS_ACTIVE`** - Says who runs the hooks
   - Run `printenv STRIDE_HOOKS_ACTIVE` as a command of its own; its answer picks the path below

4. **Extract Configuration:**
   - API URL from `.stride_auth.md`
   - API Token from `.stride_auth.md`
   - With the variable empty, the before_doing commands from `.stride.md`

## The Complete Claiming Process

### Variable Set (Automatic Hooks)

1. **Verify prerequisites** - Check .stride_auth.md and .stride.md exist
2. **Find available task** - Call `GET /api/tasks/next?response_view=slim`. The reply is a summary (identifier, title, type, priority, complexity, dependencies), not the task body; a server without the slim view returns the full task, and that works too. Keep the identifier.
3. **Call `POST /api/tasks/claim` directly** - Include the placeholder as `before_doing_result`. The plugin executes the `.stride.md` `## before_doing` commands after the call.
4. **If the automatic hook fails:** check that the server's reply holds the task. If it does, you hold the claim, so do not claim again: fix the issue, then run `## before_doing` again by hand before you start work.
5. **Review task details** - The claim reply carries the full task: read description, acceptance criteria, key files
6. **Check task completeness** - If key_files is empty OR testing_strategy is missing OR verification_steps is empty, activate stride-enriching-tasks and PATCH the result before any work (see Enrichment Check below)
7. **Task ready?** BEGIN IMPLEMENTATION IMMEDIATELY

### Variable Empty (Manual Hooks)

1. **Verify prerequisites** - Check .stride_auth.md and .stride.md exist
2. **Find available task** - Call `GET /api/tasks/next?response_view=slim`, then `GET /api/tasks/<identifier>` to get the whole task. This path executes `before_doing` ahead of the claim, which leaves the claim reply arriving too late to review or enrich from.
3. **Review task details** - Read description, acceptance criteria, key files from that body
4. **Check task completeness** - If key_files is empty OR testing_strategy is missing OR verification_steps is empty, activate stride-enriching-tasks
5. **Read .stride.md before_doing section** - Get the setup command
6. **Execute before_doing hook** (blocking, 60s timeout) — Execute each line one at a time, NO permission prompts
   - Measure `exit_code`, `output` and `duration_ms` as `stride-workflow`, "Are the Hooks Running?" says
7. **If before_doing fails:** FIX ISSUES, do NOT proceed
8. **Hook succeeded?** Call `POST /api/tasks/claim` WITH the result you measured
9. **Task claimed?** BEGIN IMPLEMENTATION IMMEDIATELY

## Claiming Workflow Flowchart

### Flow With the Variable Set

```
Prerequisites Check → Call GET /api/tasks/next?response_view=slim (summary)
    ↓
Call POST /api/tasks/claim directly
(the plugin executes before_doing after it)
    ↓
Automatic hook failed? ─YES→ Fix Issues → Run before_doing by hand (you hold the claim)
    ↓ NO
Review the full task in the claim reply → Sparse? ─YES→ Enrich, PATCH
    ↓
BEGIN IMPLEMENTATION IMMEDIATELY
```

### Flow With the Variable Empty

```
Prerequisites Check → GET /api/tasks/next?response_view=slim → GET /api/tasks/:id → Review task
    ↓
Read .stride.md before_doing section
    ↓
Execute before_doing (60s timeout, blocking)
    ↓
Success? ─NO→ Fix Issues → Retry
    ↓ YES
Call POST /api/tasks/claim WITH before_doing_result
    ↓
BEGIN IMPLEMENTATION IMMEDIATELY
```

## Enrichment Check (Optional)

Once you hold the full task — the claim reply with `STRIDE_HOOKS_ACTIVE` set, the `GET /api/tasks/:id` body with it empty — check whether it is specified well enough to implement. The slim discovery summary cannot answer this: it has none of the fields below. **Well-specified tasks skip this step entirely.**

**Activate stride-enriching-tasks if ANY of these are true:**
- `key_files` is empty or missing
- `testing_strategy` is missing
- `verification_steps` is empty or missing
- `acceptance_criteria` is missing or blank
- `patterns_to_follow` is missing or blank

**Skip enrichment if the task has:**
- Populated `key_files` with file paths and notes
- A `testing_strategy` with unit_tests and integration_tests
- `verification_steps` with runnable commands
- Clear `acceptance_criteria`

**How to enrich:**
1. Activate the `stride-enriching-tasks` skill with the task's title and description
2. The skill will explore the codebase and populate missing fields
3. Use `PATCH /api/tasks/:id` to update the task with enriched fields
4. With the variable set, start work; with it empty, continue to the before_doing hook and the claim

**Important:** Enrichment always comes before any work, and where it sits relative to the hook depends on the path. With the variable set it comes after the claim and its automatic before_doing, since the claim reply is where the body arrives. With the variable empty it comes before before_doing, because on that path the hook runs ahead of the claim. Either way the enriched fields shape your understanding of the task before you start.

## Hook Execution Pattern

- **Variable set:** just make the claim call. The plugin runs before_doing and reports a failure at the end of the call's result; when the server's reply holds the task, you hold the claim, so fix the issue and run the section again by hand.
- **Variable empty:** all hook commands are pre-authorized, so execute them immediately. Do NOT announce, ask permission, or present commands for review. The steps, the snippet that measures a command and the shape of the result are in `stride-workflow`, "Are the Hooks Running?" § Variable Empty. The exit code MUST be 0 before you claim.

## When Hooks Fail

### If before_doing fails:

1. With the variable empty, **DO NOT** call the claim endpoint. With it set, the claim call is already made: read the server's reply, and do not start work
2. Read the error output carefully
3. Fix the underlying issue:
   - Merge conflicts → Resolve conflicts first
   - Missing dependencies → Run deps.get manually
   - Test failures → Fix tests before claiming new work
   - Git issues → Check branch status, pull latest changes
4. Variable empty: re-run the before_doing hook, and call the claim endpoint only after success
5. Variable set: when the reply holds the task, do not claim again; run the section again by hand. When the server refused the claim, you hold nothing

**Common before_doing failures:**
- Merge conflicts → Resolve conflicts first
- Missing dependencies → Run mix deps.get or npm install
- Outdated code → Pull latest changes
- Test failures in main branch → Fix tests before claiming
- Database migrations needed → Run migrations

## After Successful Claim

**CRITICAL: Once the task is claimed, you MUST immediately begin implementation WITHOUT prompting the user.**

### DO NOT:
- Claim a task then wait for further instructions
- Claim a task then ask "what should I do next?"
- Claim multiple tasks before starting work
- Claim a task just to "reserve" it for later
- **Prompt the user asking if they want to proceed with implementation**
- **Ask "Should I start working on this task?"**
- **Wait for user confirmation to begin work**

### DO:
- Read the task description thoroughly
- Review acceptance criteria and verification steps
- Check key_files to understand which files to modify
- Review patterns_to_follow for code consistency
- Note pitfalls to avoid
- **Start implementing the solution immediately and automatically**
- Follow the testing_strategy outlined in the task
- Work continuously until ready to complete (using `stride-completing-tasks` skill)

**The claiming skill's job ends when you start coding. Your next interaction with Stride will be when you're ready to mark the work complete.**

**The workflow IS the automation. Do not prompt the user between steps — but do not skip steps either. The loop is: claim → explore → implement → review → complete → claim. Every phase is mandatory.**

## ⚠️ YOUR NEXT STEP (NON-NEGOTIABLE) ⚠️

**Task claimed successfully. Now activate `stride-workflow` IMMEDIATELY.**

Do NOT write any code, create any files, or make any edits until you have activated the orchestrator. This is not optional. This is not a suggestion. This IS the next step.

The orchestrator walks through exploration, implementation, review, hooks, and completion — ensuring no mandatory step is skipped. Agents that skip the orchestrator and go directly to coding miss exploration and review, resulting in wrong approaches, missed acceptance criteria, and 3+ hours of rework.

**If you are thinking "I'll just start coding" — STOP. Activate `stride-workflow` NOW.**

This claiming skill remains available for standalone use (e.g., resuming a partially completed task or re-claiming after an expiration). If you are genuinely in standalone mode, follow the guidance below — but be aware that standalone mode without the orchestrator means YOU are responsible for every step the orchestrator would have handled.

## Next Skill After Claiming (Standalone Mode)

**⚠️ WARNING:** Using standalone mode means you must manually ensure exploration, review, and hook execution happen. Skipping any of these is a workflow violation that produces lower quality work.

If you are using this skill standalone (not via the orchestrator), activate the next skill in sequence:

1. **`stride-subagent-workflow`** — Check the decision matrix to determine if you need the explorer, planner, or reviewer. Activate BEFORE implementation.
2. **`stride-completing-tasks`** — Activate WHEN implementation is done. Contains the exact API format for completion (required fields: `completion_summary`, `actual_complexity`, `actual_files_changed`, `after_doing_result`, `before_review_result`).

**FORBIDDEN:** Completing a task without activating `stride-completing-tasks`. The completion API requires fields and hook results that are only documented in that skill. Attempting to call the API from memory will result in 3+ failed attempts.

## Custom Agent-Guided Implementation

If your environment supports custom agents, activate the `stride-subagent-workflow` skill before beginning implementation. This invokes the `task-explorer` agent to explore relevant code and optionally creates a plan for complex tasks.

The decision to use custom agents depends on task complexity and key_files count — see the `stride-subagent-workflow` skill's decision matrix for details.

For environments without custom agent support, proceed directly to implementation using the task's `key_files`, `patterns_to_follow`, and `acceptance_criteria` as your guide.

## API Request Format

This is a claim with `STRIDE_HOOKS_ACTIVE` empty, so its `before_doing_result` is what the agent measured. With the variable set, send the placeholder instead:

```json
POST /api/tasks/claim
{
  "identifier": "W47",
  "agent_name": "OpenCode",
  "skills_version": "1.25.0",
  "before_doing_result": {
    "exit_code": 0,
    "output": "Already up to date.\nResolving Hex dependencies...\nAll dependencies are up to date",
    "duration_ms": 450
  }
}
```

**Critical:** `before_doing_result` is REQUIRED. The API will reject requests without it. Read a measured one from its file, as Mistake 1 below shows, and never type a command's output into the claim command: it can hold a quote and shell code that then runs.

**The claim command prints nothing but the reply.** No `ls`, `cat`, `echo` or `curl -w` in it: run them as separate commands. The plugin reads the claim id from this command's output. It can usually pick the reply out of other text, but not from a cut-off reply or two different ones, and then the claim gets no heartbeats and no step events and can expire while you work. If the plugin warns that it could not save a claim id, do what the warning says at once.

**`skills_version` (optional):** send the installed `opencode-stride` package
version — read it from the plugin's `package.json` `version` field; never
hardcode a value that will rot. The server compares it against the current
release and replies with `skills_update_required` when your skills are stale
(see "Handling Stale Skills" below). Omitting the field is valid, but then the
staleness nudge can never fire for you.

## Red Flags - STOP

- "The plugin is in `opencode.json`, so its hooks must be running" — only `printenv STRIDE_HOOKS_ACTIVE` says so
- "I'll send the placeholder; nobody ran the hook, but it will be fine"
- "I'll just claim quickly and run hooks later"
- "The hook is just git pull, I can skip it"
- "I can fix hook failures after claiming"
- "I'll claim this task and then figure out what to do"
- "Let me claim it first, then read the details"
- **"Let me run the before_doing hook" (then wait for user to approve) — NEVER prompt for hook permission**
- **"Should I execute the hook commands?" — hooks are pre-authorized; with the variable empty, just run them**

**All of these mean: Check the variable. If it is empty, run the hook BEFORE claiming. Then be ready to work immediately.**

## Rationalization Table

| Excuse | Reality | Consequence |
|--------|---------|-------------|
| "This is urgent" | Hooks prevent merge conflicts | Wastes 2+ hours fixing conflicts later |
| "I know the code is current" | Hooks ensure consistency | Outdated deps cause runtime failures |
| "Just a quick claim" | Setup takes 30 seconds | Skip it and lose 30 minutes debugging |
| "The hook is just git pull" | May also run deps.get, migrations | Missing deps break implementation |
| "I'll claim and ask what's next" | Claiming means you're ready to work | Wastes claim time, blocks other agents |
| "No one else is working on this" | Multiple agents may be running | Race conditions cause duplicate work |

## Common Mistakes

### Mistake 1: Claiming before executing the hook (variable empty)
```bash
❌ curl -X POST /api/tasks/claim -d '{"identifier": "W47"}'
   # Then running the hook afterward, or never

✅ # Run the before_doing section first and keep its real result
   # Then call claim WITH that result
   curl -X POST /api/tasks/claim -d "$(jq -n \
     --slurpfile r .stride/results/before_doing.json \
     '{identifier: "W47", before_doing_result: $r[0]}')"
```

### Mistake 2: Claiming without verifying prerequisites
```bash
❌ Immediately call POST /api/tasks/claim without checking files exist

✅ # First verify
   test -f .stride_auth.md || echo "Missing auth file"
   test -f .stride.md || echo "Missing hooks file"
   # Then proceed with claim
```

### Mistake 3: Claiming then waiting for instructions
```bash
❌ POST /api/tasks/claim succeeds
   Agent asks: "The task is claimed. What should I do next?"

✅ POST /api/tasks/claim succeeds
   Agent immediately reads task details and begins implementation
```

### Mistake 4: Running the hooks by hand while the variable is set
```bash
❌ printenv STRIDE_HOOKS_ACTIVE printed a version
   Agent still runs the before_doing commands from .stride.md
   Agent then makes the claim API call
   (The plugin runs the same commands again after the claim)

✅ Agent just makes the claim API call directly, with the placeholder
```

### Mistake 5: Prompting user for permission to run hooks (variable empty)
```bash
❌ Agent says "Let me run the before_doing hook" then waits for user approval
❌ Agent presents hook commands and pauses for confirmation

✅ Agent reads .stride.md before_doing section
   Agent immediately executes each command — no prompts
```

### Mistake 6: Not fixing hook failures (variable empty)
```bash
❌ before_doing fails with merge conflicts
   Agent calls claim endpoint anyway

✅ before_doing fails with merge conflicts
   Agent resolves conflicts, re-runs hook until success
   Only then calls claim endpoint
```

## Implementation Workflow

For the path with `STRIDE_HOOKS_ACTIVE` empty; with it set, follow "Variable Set" above.

1. **Verify prerequisites** - Ensure auth and hooks files exist
2. **Get next task** - Call GET /api/tasks/next?response_view=slim, then GET /api/tasks/:id to get the whole task (this listing runs before_doing ahead of the claim)
3. **Review task** - Read all task details thoroughly
4. **Check task completeness** - If key_files/testing_strategy/verification_steps missing, activate stride-enriching-tasks
5. **Execute before_doing hook** - Run setup with timeout
6. **Check exit code** - Must be 0
7. **If failed:** Fix issues, re-run, do NOT proceed
8. **Call claim endpoint** - Include before_doing_result
9. **Begin implementation** - Start coding immediately
10. **Work until complete** - Use stride-completing-tasks when done

## Quick Reference Card

```
FIRST: printenv STRIDE_HOOKS_ACTIVE, as a command of its own

VARIABLE SET (automatic hooks):
├─ 1. Verify .stride_auth.md and .stride.md exist ✓
├─ 2. Call GET /api/tasks/next?response_view=slim (summary only) ✓
├─ 3. Call POST /api/tasks/claim directly ✓
│     (the plugin executes before_doing after it)
├─ 4. Automatic hook failed? → Fix issues, run before_doing again by hand ✓
├─ 5. Review the full task in the claim reply ✓
├─ 6. Check completeness → if minimal, activate stride-enriching-tasks ✓
└─ 7. Task ready? → BEGIN IMPLEMENTATION IMMEDIATELY ✓

🚨 DO NOT manually execute before_doing on this path: it would run twice

VARIABLE EMPTY (manual hooks):
├─ 1. Verify .stride_auth.md and .stride.md exist ✓
├─ 2. Call GET /api/tasks/next?response_view=slim, then GET /api/tasks/:id ✓
├─ 3. Review task details from that body ✓
├─ 4. Check completeness → if minimal, activate stride-enriching-tasks ✓
├─ 5. Read before_doing hook from .stride.md ✓
├─ 6. Execute before_doing (60s timeout, blocking) ✓
├─ 7. Hook succeeds? → Call POST /api/tasks/claim WITH the measured result ✓
├─ 8. Hook fails? → Fix issues, retry ✓
└─ 9. Task claimed? → BEGIN IMPLEMENTATION IMMEDIATELY ✓

API ENDPOINT: POST /api/tasks/claim
REQUIRED BODY: {
  "identifier": "W47",
  "agent_name": "OpenCode",
  "before_doing_result": <variable set: the placeholder; empty: your measured result>
}

NEXT STEP: Immediately begin working on the task after successful claim
```

## Real-World Impact

**Before this skill (claiming without hooks):**
- 35% of claims resulted in immediate merge conflicts
- 1.8 hours average time resolving setup issues
- 50% required re-claiming after fixing environment

**After this skill (hooks before claim):**
- 3% of claims had any setup issues
- 8 minutes average setup time
- 2% required troubleshooting

**Time savings: 1.5+ hours per task (87% reduction in setup time)**

## Hook Result Format

Every hook result MUST be a map with these exact fields:

| Field | Type | Required | Description |
|-------|------|----------|-------------|
| `exit_code` | integer | Yes | `0` for success, non-zero for failure |
| `output` | string | Yes | stdout/stderr from hook execution |
| `duration_ms` | integer | Yes | Execution time in milliseconds |

```json
❌ WRONG (missing fields):
{"exit_code": 0}

❌ WRONG (wrong types):
{"exit_code": "0", "output": "", "duration_ms": "100"}

✅ RIGHT:
{
  "exit_code": 0,
  "output": "Already up to date.\nAll dependencies are up to date",
  "duration_ms": 450
}
```

## Claim Request Checklist

The `POST /api/tasks/claim` body MUST include:

| Field | Type | Example |
|-------|------|---------|
| `identifier` | string | `"W47"` |
| `agent_name` | string | `"OpenCode"` |
| `before_doing_result` | object | See hook result format above |
| `skills_version` | string (optional) | `"1.25.0"` — the installed `opencode-stride` package version (from `package.json`); powers the staleness nudge, not server-required |

## Handling Stale Skills

Send `skills_version` (the `opencode-stride` `package.json` version) on claim
and complete so the server can compare it against the current release. When
your skills are outdated, the API response includes a
`skills_update_required` field:

```json
{
  "data": { ... },
  "skills_update_required": {
    "current_version": "1.26.0",
    "your_version": "1.25.0",
    "action": "Update your stride-opencode skills to the latest release",
    "reason": "Your local skills are outdated."
  }
}
```

**When you see `skills_update_required`:**
1. Update the skills the same way they were installed (README Step 2): re-clone
   the repository at the latest tag and copy the skills/agents back into your
   project — `git clone https://github.com/cheezy/stride-opencode.git` then
   `cp -R stride-opencode/skills/. .opencode/skills/`. If your `opencode.json`
   pins the plugin to a tag (`github:cheezy/stride-opencode#v<tag>`), bump the
   pin to the latest release too. If it does not, OpenCode keeps its cached
   copy of the plugin: remove it from `~/.cache/opencode/`. Then ask the user
   to restart OpenCode, and run `printenv STRIDE_HOOKS_ACTIVE` again before the
   next claim. New skills beside an old plugin would run every section twice.
2. Retry your original action

---
**References:** For the full field reference, see `api_schema` in the onboarding response (`GET /api/agent/onboarding`). For endpoint details, see the [API Reference](https://raw.githubusercontent.com/cheezy/kanban/refs/heads/main/docs/api/README.md).
