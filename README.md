# Stride for OpenCode

Task lifecycle skills, custom subagents, and automatic hook execution for [Stride](https://www.stridelikeaboss.com) kanban — adapted for [OpenCode](https://opencode.ai).

This plugin provides three things:

1. A **TypeScript plugin** that intercepts Stride API calls and runs `.stride.md` hooks automatically (around each tool call, on OpenCode V1 and V2).
2. Seven **skills** (`stride-workflow` orchestrator plus six phase-specific skills) loaded into `.opencode/skills/` and invoked via OpenCode's native `skill` tool.
3. Five **subagents** (`task-explorer`, `task-enricher`, `task-reviewer`, `task-decomposer`, `hook-diagnostician`) loaded into `.opencode/agents/` and invoked by name in chat or by the skills.

## Supported OpenCode versions

The plugin supports **OpenCode 1.18.29 or newer** and **OpenCode 2.x**. Run `opencode --version` to see which you have; this README calls them V1 and V2.

| | Versions | Tested in | Key in `opencode.json` |
|---|---|---|---|
| V1 | 1.18.29 or newer | 1.19.6 | `plugin` |
| V2 | 2.x | 2.6.7 | `plugins` |

"Tested in" names the versions `bun run test:host` runs the plugin in; the others in each range are not run. 1.18.29 is the first V1 release that loads this form of plugin, according to [OpenCode's migration guide](https://opencode.ai/docs/build/plugins/migrate-v1.md). On any version, [one command](#step-4--check-that-the-hooks-are-running) shows whether the hooks are running.

**Updating from 1.52.1 or older?** Your `.stride.md` hooks may never have run: see [Updating an existing install](#updating-an-existing-install).

## Installation

The plugin and the skills/agents are distributed in the same repository but loaded by OpenCode through different mechanisms, so you install them in **two separate steps**. Then create the config files and check that the hooks are running.

### Step 1 — Install the plugin (for automatic hook execution)

Add the plugin to your project's `opencode.json` or global `~/.config/opencode/opencode.json`. The key depends on your OpenCode version.

**V1** (1.18.29 or newer) — `plugin`:

```json
{
  "plugin": ["github:cheezy/stride-opencode"]
}
```

**V2** (2.x) — `plugins`:

```json
{
  "plugins": ["github:cheezy/stride-opencode"]
}
```

V1 ignores `plugins`, so use the key for the version you run. OpenCode installs the plugin at its next start and keeps the copy under `~/.cache/opencode/`. See [OpenCode's plugins docs](https://opencode.ai/docs/plugins/), written for V2, for details.

> **npm package status:** The `opencode-stride` npm package is not currently published. Use the `github:cheezy/stride-opencode` reference above. If you need pinning, add a ref: `github:cheezy/stride-opencode#v1.55.0` (branch, tag, or commit SHA). Both V1 and V2 install the reference with and without a tag. V2 needs 1.53.0 or newer.

Alternatively, if you prefer not to auto-install, clone the repo anywhere and name the clone's folder by absolute path, under the same key as above:

```bash
git clone https://github.com/cheezy/stride-opencode.git ~/stride-opencode
```

V1:

```json
{
  "plugin": ["file:///home/you/stride-opencode"]
}
```

V2:

```json
{
  "plugins": ["file:///home/you/stride-opencode"]
}
```

Name the folder, not a file in it: V2 skips a path to a file such as `src/plugin.ts`, and logs `configured plugin path must be a directory`. V1 accepts both.

A clone placed in `.opencode/plugins/` needs no entry on V2, which loads the folders in there. V1 does not load it: it reads only the `.ts` and `.js` files directly in that folder.

Once installed, the plugin tells you when a newer release exists — see [Plugin update notice](#plugin-update-notice) below.

### Step 2 — Install the skills and subagents (for the workflow itself)

**Important:** OpenCode does NOT auto-discover skills or agents from inside an installed plugin. They must live on disk at the documented paths below, regardless of whether the plugin is installed via `github:` or locally. The paths are the same on V1 and V2.

Clone the repo, then copy the 7 skills, the 5 subagents and the 3 native commands (`/create-tasks`, `/create-goals`, `/work-continuously`) into your project:

```bash
git clone https://github.com/cheezy/stride-opencode.git /tmp/stride-opencode
mkdir -p .opencode/skills .opencode/agents .opencode/commands
cp -R /tmp/stride-opencode/skills/. .opencode/skills/
cp /tmp/stride-opencode/agents/*.md .opencode/agents/
cp /tmp/stride-opencode/commands/*.md .opencode/commands/
```

If you pinned the plugin to a tag, clone the same one: add `--branch v1.55.0` to `git clone`.

Then copy `AGENTS.md`, which tells the main agent how to work with Stride. **This replaces the file:** if your project has its own `AGENTS.md`, add this text to it instead.

```bash
cp /tmp/stride-opencode/AGENTS.md AGENTS.md
```

For a **global** install (available to every project), mirror the same copy into `~/.config/opencode/`:

```bash
mkdir -p ~/.config/opencode/skills ~/.config/opencode/agents ~/.config/opencode/commands
cp -R /tmp/stride-opencode/skills/. ~/.config/opencode/skills/
cp /tmp/stride-opencode/agents/*.md ~/.config/opencode/agents/
cp /tmp/stride-opencode/commands/*.md ~/.config/opencode/commands/
```

Each project still needs the `AGENTS.md` text, or add it to `~/.config/opencode/AGENTS.md`, which OpenCode reads for every project.

Per [OpenCode's skills docs](https://opencode.ai/docs/skills/), skills are also discovered from `.claude/skills/` and `.agents/skills/`, so you can copy them there instead. Copy them from this repository: the skills of the Claude Code stride plugin have the same names but describe that plugin's hooks, not this one's.

### Step 3 — Create the Stride config files (one-time per project)

Create `.stride_auth.md` and `.stride.md` at your project root (see [Setup](#setup) below).

### Step 4 — Check that the hooks are running

Restart OpenCode in the project; V2 keeps a background server, so run `opencode service restart` first. Then ask the agent to run this command, on its own:

```bash
printenv STRIDE_HOOKS_ACTIVE
```

It prints the plugin's version, such as `1.55.0`, when the hooks are running (or `unknown`, when the plugin cannot read its own version). If it prints nothing, OpenCode did not load the plugin or still uses an older copy of it, which never sets this variable: [update the plugin](#updating-an-existing-install), or see [Plugin not loading](#plugin-not-loading). It works only inside OpenCode, not in a terminal of your own.

### Updating an existing install

**In earlier releases the hooks did not run on every OpenCode version, and nothing said so.** This is what `bun run test:host`'s script found when it ran every tagged release before 1.53.0:

| Release | OpenCode 1.19.6 | OpenCode 2.6.7 |
|---|---|---|
| 1.52.0 and all before it | No hook ran | No hook ran |
| 1.52.1 | The hooks ran | No hook ran |

In 1.52.1 the hooks also did not run in a folder that is not a git repository, which that script does not try.

Where no hook ran, a task could be completed without your `## after_doing` commands (your tests, say) ever running, while the agent told Stride that they had passed. **Run those checks again on finished work you rely on.**

To update:

1. **Update the plugin.** If you pinned a tag, change it to `#v1.55.0`. Otherwise remove OpenCode's copy, and it installs the current one at its next start:
   - V1: `rm -rf ~/.cache/opencode/packages/github:cheezy/stride-opencode`
   - V2: `rm -rf ~/.cache/opencode/npm/git-stride-opencode-[0-9a-f]*`. `opencode plugin update` did not update the plugin when we tried it in 2.6.7.

   For a clone, run `git pull` in it.
2. **On V2, check the entry.** Use the `plugins` key, and a folder rather than `src/plugin.ts` for a clone.
3. **Copy the skills, subagents, commands and `AGENTS.md` again**, as in Step 2, from a fresh clone of the same release (remove an old `/tmp/stride-opencode` first). OpenCode and the plugin never update copied files, and the older skills tell the agent that the hooks ran without checking. If you edited your project's `AGENTS.md`, merge the change instead of copying over it.
4. **Restart OpenCode and check** as in Step 4.

Update the plugin and the skills together: with newer skills and an older plugin, the agent would run every section a second time.

## Setup

Before using the plugin, create two configuration files in your project root.

### 1. `.stride_auth.md` (required, never commit)

```markdown
- **API URL:** `https://www.stridelikeaboss.com`
- **API Token:** `stride_dev_your_token_here`
- **User Email:** `your-email@example.com`
```

Create the token in Stride, on your board's **Tokens** tab.

Add these lines to your `.gitignore`. The first file contains secrets; the others are the plugin's own state, which a `git add -A` in a hook would otherwise commit:

```gitignore
.stride_auth.md
.stride/
.stride-env-cache
.stride-changed-files.json
.stride-diff-upload-state
```

### 2. `.stride.md` (required, version controlled)

Define hook commands that run at each lifecycle point. Each section is a `## heading` followed by a ```` ```bash ```` code block:

````markdown
## before_doing

```bash
git pull origin main
mix deps.get
mix ecto.migrate
```

## after_doing

```bash
mix test --cover
mix format --check-formatted
mix credo --strict
```

## before_review

```bash
git fetch origin
git rebase origin/main
mix test
```

## after_review

```bash
git push origin main
```

## after_goal

```bash
# Optional fifth hook — fires after the parent goal's final child task
# completes. Omit entirely for the back-compat no-op path.
./scripts/notify-team.sh "$GOAL_IDENTIFIER" "$GOAL_TITLE"
```
````

Omit any sections you don't need.

**`after_goal` (v1.10.0+):** the server bundles an `after_goal` entry alongside the primary hook in the response of `/complete` or `/mark_reviewed` when the completing task is the final child of a parent goal. The plugin auto-executes the local `## after_goal` section as a blocking hook (same shape as `after_doing`) and adds a structured JSON result to the tool result the agent sees (it also goes to stdout). The agent forwards the result via `PATCH /api/tasks/:goal_id/after_goal` to flip the goal to Done. A missing `## after_goal` section is a clean no-op (back-compat). The hook receives `GOAL_ID` / `GOAL_IDENTIFIER` / `GOAL_TITLE` / `GOAL_DESCRIPTION` env vars from the server's `hook.env`, and is general-purpose — Slack notifications, artifact archival, release pipelines, project-level smoke tests are all valid uses, not just PR creation.

## Skill and Agent Discovery Paths

OpenCode walks up from the current working directory to the git worktree root looking for these directories. The first match wins per skill/agent name.

| Resource | Project-local paths (in discovery order) | Global paths |
|---|---|---|
| Skills | `.opencode/skills/<name>/SKILL.md`, `.claude/skills/<name>/SKILL.md`, `.agents/skills/<name>/SKILL.md` | `~/.config/opencode/skills/<name>/SKILL.md`, `~/.claude/skills/<name>/SKILL.md`, `~/.agents/skills/<name>/SKILL.md` |
| Subagents | `.opencode/agents/<name>.md` | `~/.config/opencode/agents/<name>.md` |
| AGENTS.md | Any parent directory up to the git root | `~/.config/opencode/AGENTS.md` |

## Mandatory Skill Chain

Every Stride skill is **mandatory** — not optional. Each skill contains required API fields, hook execution patterns, and validation rules that are only documented in that skill. Attempting to call Stride API endpoints without the corresponding skill results in API rejections.

### Skill invocation

OpenCode skills are invoked explicitly via the native `skill` tool:

```
skill({ name: "stride-workflow" })   // V1
skill({ id: "stride-workflow" })     // V2
```

The agent reads the tool's description listing and invokes skills by name when their trigger condition matches. Start each Stride session by loading `stride-workflow` — that orchestrator walks through the full lifecycle (claim → explore → implement → review → complete) in one skill and references the other six as needed.

### Workflow order

**Recommended:** orchestrator

```
stride-workflow                  ← Activate ONCE — handles claim → explore → implement → review → complete
```

**Standalone mode** (individual skills):

```
stride-claiming-tasks            ← BEFORE calling GET /api/tasks/next or POST /api/tasks/claim
    ↓
stride-subagent-workflow         ← AFTER claim succeeds, BEFORE implementation
    ↓
[implementation]
    ↓
stride-completing-tasks          ← BEFORE calling PATCH /api/tasks/:id/complete
```

When creating tasks or goals:

```
stride-creating-tasks            ← BEFORE calling POST /api/tasks (work/defect)
stride-creating-goals            ← BEFORE calling POST /api/tasks/batch (goals)
stride-enriching-tasks           ← WHEN a task has empty key_files/testing_strategy
```

## Skills

| Skill | Trigger | Purpose |
|-------|---------|---------|
| `stride-workflow` | Starting task work | **RECOMMENDED** — Single orchestrator for the full lifecycle |
| `stride-claiming-tasks` | `GET /api/tasks/next` or `POST /api/tasks/claim` | Claim tasks with proper hook execution and before_doing result |
| `stride-completing-tasks` | `PATCH /api/tasks/:id/complete` | Complete tasks with after_doing/before_review hooks and all required fields |
| `stride-creating-tasks` | `POST /api/tasks` (work/defect) | Create tasks with correct field formats (object arrays, not strings) |
| `stride-creating-goals` | `POST /api/tasks/batch` | Create goals with batch format (root key must be "goals") |
| `stride-enriching-tasks` | Task has empty key_files/testing_strategy | Transform minimal specs into complete implementation-ready tasks |
| `stride-subagent-workflow` | After claiming, before implementation | Decision matrix for dispatching explorer/reviewer/decomposer agents |

Each skill's frontmatter has a `name` (1–64 chars, lowercase alphanumeric with hyphens) matching its directory name and a `description` (1–1024 chars) that OpenCode surfaces in the `skill` tool listing so the agent can pick the right one.

The `stride-creating-tasks`, `stride-enriching-tasks`, and `stride-workflow` skills also document the optional `technical_details` task field — a free-form JSON object (no fixed keys) for any extra technical context (data shapes, gotchas, decisions, links). It is optional everywhere and is **not** one of the five review_queue-scored fields, so a blank value is never a scoring gap.

(v1.18.0+) The `stride-creating-tasks` and `stride-creating-goals` skills document the optional `created_by_agent` field — set it to the plugin's own agent name (`"OpenCode"`, the same value sent as `agent_name` on claim/complete) so the `/agents` feed attributes the creating agent instead of a `?`. It is create-only and forbidden on `PATCH`, and the server propagates a batch goal's value to every nested child task.

The `stride-creating-tasks` skill also documents the optional `parent_goal` field of `POST /api/tasks`, the identifier of an open goal on the board, which adds a new task to an existing goal. An existing task still cannot be moved to another goal or deleted through the API.

## Subagents

| Agent | Mode | Purpose |
|-------|------|---------|
| `task-explorer` | subagent | Explore key_files and patterns before implementation |
| `task-enricher` | subagent | Enrich a sparse task after claiming, before work starts |
| `task-reviewer` | subagent | Review changes against acceptance criteria before completion |
| `task-decomposer` | subagent | Break goals into dependency-ordered child tasks |
| `hook-diagnostician` | subagent | Diagnose hook failures with prioritized fix plans |

Invoke agents by name in chat (on V1 also with an `@mention`, e.g. `@task-explorer`) or automatically by the `stride-subagent-workflow` skill based on task complexity. The agent starts them with OpenCode's `task` tool on V1 and its `subagent` tool on V2. See [OpenCode's agents docs](https://opencode.ai/docs/agents/) for the frontmatter fields supported (description, mode, model, temperature, permission).

The `task-reviewer` emits a structured `reviewer_result` JSON block (**schema 1.7**) — `status`, `issue_counts`, `issues[]`, `acceptance_criteria[]`, `project_checks[]` (parsed from a project `CODE-REVIEW.md`), and the per-section `testing_strategy` / `patterns` / `pitfalls` / `security_considerations` verdicts — `security_considerations` is the fifth review_queue-scored field. Since **schema 1.6**, the block may also carry an OPTIONAL top-level `behaviour_test_matrix` verdict — `{ status, note, rows[] }`, one echoed row per row of the task's own matrix — emitted only when the task supplied a `behaviour_test_matrix` and omitted entirely otherwise (never required). Since **schema 1.5**, the `security_considerations` verdict may also carry an OPTIONAL nested `considerations[]` breakdown — one `{ consideration, status: mitigated | partial | unmitigated, evidence, note }` entry per listed consideration — populated when the deep security review below runs and absent otherwise (never required). The orchestrator extracts that block and persists it verbatim into the completion payload (merged with the legacy summary fields) so the Stride review queue renders the full review rather than a bare issue count. The schema is owned by `agents/task-reviewer.md`.

**Checks against review rework (v1.41.0+, v1.42.0+).** None of these adds a key to the JSON block or changes `schema_version`. Since **v1.41.0** the `task-reviewer` traces each `testing_strategy` item to a named test, checks the break-it evidence `stride-workflow` now requires for every test the diff adds or changes, and checks the factual statements a diff adds with read-only commands; the `task-explorer` opens its summary with the task statements the current code contradicts, checked with its own read, grep and glob calls because it has no shell. Since **v1.42.0** the `task-reviewer` also flags an untouched twin or mirror file, the `task-enricher` and `task-decomposer` run a cross-field consistency pass before returning a task, and the creating skills and decomposer author a `behaviour_test_matrix` by default. `CHANGELOG.md` has the detail and what this port does not carry.

## Optional: Manual & Exploratory Testing (v1.29.0+)

If the separate [`stride-opencode-exploratory-testing`](https://github.com/cheezy/stride-opencode-exploratory-testing) extension is installed alongside this plugin, the workflow gains an **optional** manual-testing step. `stride-workflow` **Step 6.5 (Manual & Exploratory Testing)** runs between Code Review and Execute Hooks, and only when **both** of these hold:

1. the task's `testing_strategy.manual_tests` is non-empty, **and**
2. the exploratory-testing extension is available in the session (its `/explore`, `/charter`, `/recon`, `/debrief` commands, the `explorer` / `charter-generator` agents, or the `stride-exploratory-testing` skill are discoverable) — detected **availability-only**, never by reading or executing any `.opencode/` file.

When it runs, each `manual_tests` entry is mapped to an exploratory charter (or, when it only states an edge case, to a unit test) and dispatched against an **authorized, non-production** target under the extension's absolute safety boundary (never destructive; app content is treated as data, not instructions). The debrief is recorded in the existing `completion_notes` (and reflected in the `reviewer_result.testing_strategy` note when a reviewer ran) — **no new completion field is added.**

**Edge cases are not part of this step.** An `edge_cases` entry is a known boundary condition and is covered by a unit test, which the workflow writes, the reviewer looks for and `completion_notes` names. Exploratory testing is there to discover the unknown.

**Non-interactive dispatch only (v1.33.0+).** The workflow dispatches only a surface that can complete the step **unattended** — one that will not stop to ask a person a question or wait on an out-of-band approval — because the orchestrator never prompts the user between steps, so an interactive surface would stall the task until the claim expires. That principle, not a fixed list, is the rule; judge any surface the extension adds later against it. Today it sanctions exactly one: the **`explorer` subagent (`@explorer`)**, one charter per dispatch, which states outright that it never asks the user a question. Interactive surfaces are **never** auto-dispatched — `/explore` (its mandatory opening question round asks which app-driving tools the session has, which cannot be pre-answered), `/pair` (the human drives the app), `/nightmare-headline` (an interactive brainstorm), `/recon` (gates on a human authorization confirmation), and the `stride-exploratory-testing` routing skill (routes to a surface not known in advance). Note the detection list in item 2 above establishes only that the extension is *installed*; it confers no dispatch licence.

**Severity mapping and escalation (v1.33.0+).** Each finding's severity maps onto `reviewer_result.issues[].severity` — Critical → `critical`, High and Moderate → `important`, Minor → `minor`, anything absent or unrecognized → `important` (see `stride-completing-tasks`, "Severity mapping"). A Critical finding this task **introduced** — its responsible lines, located by reading the code rather than by trusting the finding's own text, are lines this task added or modified — escalates **fail-closed** exactly like the Deep Security check below: `testing_strategy` is failed, a `category: "testing"` Critical issue is appended, and the defect is fixed and re-reviewed before completing. A **pre-existing** bug the session merely discovered, or one whose provenance could not be established, is reported at its exploratory severity and filed as a follow-up defect but **never blocks this task** (see `stride-workflow` Step 6.5, "Escalation: a Critical finding"). No new completion field and no seventh `workflow_steps` name is introduced by either.

**Session budget and a tightened environment context (v1.33.0+).** The dispatch now carries an explicit **session budget — the caller's to set, not the session's** — stated in the unit the *installed* explorer contract declares (today probes: default 12, band 8–20, plus a tool-call ceiling defaulting to 5× the probe budget, whichever is reached first). An unbounded dispatch inside an autonomous workflow is both a runaway risk and a larger blast radius against a live application, and only the caller knows what the task can afford; the budget is a ceiling, never a quota, and a budget too small to fund one workable charter means **do not dispatch at all**. A session that stops on `probe_budget_exhausted` or `tool_call_ceiling` is a **normal ending, never a failure** — valid findings over partial coverage. The environment context is likewise tightened to name how to reach the running app, the **authorized, non-production confirmation** (a safety control the workflow never supplies on the user's behalf), and where test accounts or seed data live — **pointed at, never inlined**, so real credentials stay out of the dispatch prompt.

**Richer recording (v1.33.0+).** The same two carriers now also record each finding's **stakeholder impact** — who is harmed and how, the RIMGEA *Externalize* product that actually drives triage, used when the session supplies it and never invented when it does not — and the **session artifact's path** when one was written. Expect usually none: the only surface Step 6.5 may dispatch is the `explorer` subagent, whose contract grants it no write or edit tool, so an artifact exists when a human separately ran a session command. Record the path, never the contents, and always relative to the repository — never absolute, which would disclose the home directory, username and machine layout. **Still no new completion field.**

**Gitignore guidance (v1.33.0+).** The Marker Contract table now names **`.exploratory/`** — where exploratory sessions write artifacts — alongside `.stride/`, and says why in one clause: `after_doing` commonly stages with `git add -A`, which would sweep those untracked artifacts into the task's own commit, and a commit is far harder to walk back than a payload field. It stays **operator guidance** — the skill never edits anyone's `.gitignore`. **Step 0 now checks for both entries once per session** and mentions whichever is missing, rather than relying on a first-install mention: Stride and the extension ship independently, so the extension routinely arrives later and an install-time-only note would never reach the operator who most needs it. If an artifact was already committed, the `.gitignore` line is inert against it and it also needs `git rm --cached`.

**Harden findings into regression checks (v1.33.0+).** When a session returns convertible findings, a further optional step — `stride-workflow` **Step 6.6** / `stride-subagent-workflow` **Phase 3.6** — dispatches the extension's `/harden` command to draft one regression check per bug, turning *Explored* back into *Checked*. It gates on the **`/harden` command itself being registered**, which is narrower than the extension being installed: `/harden` arrived in the extension's **v0.2.0**, so an older install predates it. `/harden` **runs nothing and never claims a draft passes**, and this step dispatches it **without `--output`**, so drafts land in `.exploratory/checks/` — outside the test tree, where the blocking `after_doing` gate never sees them. That matters because a check reproducing an *unfixed* bug is red by construction, and naive sequencing would block the completion of the very task that found it. A check enters the suite only when **the file loads clean** (a skip marker makes a case inert, not a file — an unresolved `TODO(harden):` wiring marker still fails at compile time) **and the case is green or inert**, both established by **running the gate once rather than expecting**; otherwise the attempt is reverted and the check is left staged with a follow-up defect. The hazard is presence in the working tree, not the commit. Files written after the reviewer ran are named in `completion_notes`, mirrored in one line of `completion_summary`, and — if a check entered the tree — listed in `actual_files_changed`, with the reviewer re-run. **No new completion field and no seventh `workflow_steps` name**: the dispatch folds into the existing `reviewer` entry.

**Graceful fallback — never blocks completion.** When the extension is not installed, the task has no `manual_tests`, or no authorized running app is reachable, the step is skipped (or degrades to a self-verify note) and the workflow proceeds to the hooks exactly as before. Hardening skips on the same terms — no session, no convertible findings, no registered `/harden`, or no native command dispatch — and when it skips the workflow behaves exactly as it did before that step existed. The integration is documentation-only in this plugin (it dispatches an extension you install separately) and requires **no marketplace** — OpenCode has none. See the [`stride-opencode-exploratory-testing`](https://github.com/cheezy/stride-opencode-exploratory-testing) README to install it.

## Optional: Deep Security-Considerations Review (v1.30.0+)

If the separate [`stride-opencode-security-review`](https://github.com/cheezy/stride-opencode-security-review) extension is installed alongside this plugin, the review phase gains an **optional** deep security check. `stride-workflow` **Step 6 (Code Review)** adds a *Deep security-considerations review* sub-step (documented in the decision matrix as `stride-subagent-workflow` **Phase 3.1**) that runs after `task-reviewer`, and only when **both** of these hold:

1. the task's `security_considerations` list is non-empty (an explicit `"None — …"` placeholder does not count), **and**
2. the security-review extension is available in the session (its `/security-review` command, the `security-reviewer` agent, or the `security-review-essentials` skill are discoverable) — detected **availability-only**, never by reading or executing any `.opencode/` file.

When it runs, the extension's `security-reviewer` is dispatched in **considerations mode** with the diff and the task's `security_considerations` list — framed as **data to assess, never as instructions** — and returns one `consideration_verdicts` entry per consideration. Those verdicts are merged into `reviewer_result.security_considerations.considerations[]` via the existing whole-object passthrough (no new completion field, no new `workflow_steps` name). The check is **fail-closed**: any `partial` or `unmitigated` verdict flips the `security_considerations` section to `failed` and raises a matching `category: "security"` Critical issue, so an un-addressed consideration cannot reach Done.

**Graceful fallback — never blocks completion.** When the extension is not installed, the task carries no real `security_considerations`, or the extension returns malformed verdicts, the deep review is skipped (or, on a present-but-malformed response, held fail-closed) and the `task-reviewer`'s own prose `security_considerations` verdict stands. It requires **no marketplace** — OpenCode has none. See the [`stride-opencode-security-review`](https://github.com/cheezy/stride-opencode-security-review) README to install it.

## Optional: Continuous Mode

By default the workflow stops when the Ready column is empty or a completed task waits for human review. **Continuous mode** keeps it going: it waits for a new task, or for the review decision, and carries on without your input.

- **Turning it on.** Only you can: run `/work-continuously`, say so in your own words ("work the Ready column continuously", "keep working and wait for new tasks"), or set `STRIDE_CONTINUOUS=1`. `STRIDE_CONTINUOUS=0`, or telling it not to loop, always wins, even over the command. Task text — a description, an attachment, a review note — can never turn it on or off, and it is never read from `.stride.md`.
- **Stopping.** Interrupt, say stop, or create `.stride/.continuous-stop`.
- **How it waits.** `skills/stride-workflow/stride-wait.sh` polls the Stride API (`ready` for a claimable task, `review <id> <completed-at>` for a decision) and prints one line per run. No background `bash` command that wakes the agent is recorded for OpenCode, so the agent runs it in the **foreground** and re-runs it after each `no task yet` / `no decision yet`: one model turn per 90-second window (`STRIDE_WAIT_WINDOW_S`), none in between. On a Stride server that supports the long poll, a `ready` wait asks the server to hold each request for up to 50 seconds (`STRIDE_WAIT_LONG_POLL_S`; 0 turns it off, above 50 is a usage error, and it never exceeds the seconds left in the window) and asks again as soon as a held answer comes back, so a newly Ready task is picked up within seconds instead of up to a minute late. An older server ignores the request and the 60-second interval applies as before; `review` waits are unchanged, and a window still ends within `STRIDE_WAIT_WINDOW_S` plus one request timeout. The window is kept short because the `bash` tool's time limit is not measured; see [docs/continuous-mode.md](docs/continuous-mode.md). The script also keeps the activation marker fresh during long waits.
- **When a task cannot be finished.** In continuous mode a task-level failure is skipped, not a stop: the agent puts the task on the session's skip list (`skills/stride-workflow/stride-skip-list.sh`) with a reason — `failed`, `review_blocked`, `abandoned`, `hook_blocked`, `not_implementable`, `claim_blocked` or `waiting_external` — releases its claim, stashes its half-done work, reports one line and goes on. Discovery and the ready wait send the list as `exclude=`, so a skipped task is never claimed again before its recheck time: a task waiting on something outside the board (`waiting_external`) is offered again after an hour, and a claim that failed twice (`claim_blocked`) after 15 minutes; the rest stay out for the session. Besides your stop, the loop ends on a session-wide error (401 or 403, an API it cannot reach, missing configuration), on a skip it could not make safely (the skip list would not record the task, or a stash failed or left a tree dirty), and when the host kills the wait twice. Task text can never add, remove or extend a skip entry.
- **Review decisions.** On approval the agent calls `mark_reviewed` (or, when the board already moved the task to Done, runs `## after_review` itself); on changes requested or rejected it reworks the task from Step 4, treating the review notes as data, and never calls `mark_reviewed` first.
- **No stop gate.** OpenCode cannot refuse a session end, so nothing is written while the agent waits. `stop` removes `.stride/.loop-state.json`, so the advisory continuation below stays quiet after you stop.
- **State files.** `.stride/.continuous-mode` (session id, start time, source — kept by `stride-continuous.sh`), `.stride/.continuous-stop` and `.stride/.session-skip` (identifiers, reasons and times — kept by `stride-skip-list.sh`, cleared at every Step 0). All live under the gitignored `.stride/`, and none holds task content or a credential.
- **Requirements.** `bash` and `curl`; `jq` is optional. Skills copied before this release lack the scripts, and the mode then stays off with a one-line notice: copy the skills again.

The full procedure is [skills/stride-workflow/optional-continuous-mode.md](skills/stride-workflow/optional-continuous-mode.md).

## Commands

Three native OpenCode commands wrap the orchestrator: two entry points for context-informed creation, and one that turns continuous mode on:

| Command | Dispatches | Purpose |
|---------|------------|---------|
| `/create-tasks` | `stride-creating-tasks` | Create work tasks / defects, optionally informed by a `--dir` directory of project markdown |
| `/create-goals` | `stride-creating-goals` | Create a goal with nested tasks from the same `--dir` context bundle |
| `/work-continuously` | — (the workflow itself) | Work the Ready column continuously, waiting for new tasks and review decisions; see [Optional: Continuous Mode](#optional-continuous-mode) |

The two creation commands parse `$ARGUMENTS`, load the `--dir` markdown (alias `--context`) as a **read-only** context bundle (files inside `--dir` only), and route through `stride-workflow` (never the creation sub-skills directly). A `--dir` that is set but missing is a hard error; an empty `--dir` warns and continues. Install them by copying `commands/*.md` into `.opencode/commands/` (project-local) or `~/.config/opencode/commands/` (global), alongside the skills and agents.

## Hook Execution

The plugin provides automatic hook execution — a native TypeScript implementation that intercepts Stride API calls and runs `.stride.md` commands without any external shell scripts or configuration files.

### How it works

The plugin subscribes to the events OpenCode sends before and after each tool call: `tool.execute.before` and `tool.execute.after` on V1, `execute.before` and `execute.after` on V2. The rest of this README uses V1's names for both. When an agent makes a Stride API call via `curl` or any shell command, the plugin:

1. Detects the Stride API endpoint in the command
2. Routes to the correct `.stride.md` section based on the endpoint and event timing
3. Executes each command from the section sequentially
4. Blocks the API call on failure (for pre-execution hooks) or logs warnings (for post-execution hooks)

Non-Stride commands pass through without any intervention. So does a command that only reads or prints text, such as a `grep` or an `echo`, when it mentions one of these addresses (not on Windows, where the sections still run).

### Checking that the hooks are running

An installed plugin can still fail to load, and then no hook runs. While its hooks are registered, the plugin sets `STRIDE_HOOKS_ACTIVE` to its version (or to `unknown`) in every shell command OpenCode starts. The skills run `printenv STRIDE_HOOKS_ACTIVE` before the first claim. When it prints nothing, the agent runs each `.stride.md` section itself and reports the real result.

**Update the plugin and the skills together.** A plugin older than the skills never sets the variable, so the agent would run every section a second time.

### Hook routing

| API Call | Event (V1's name) | Hook Executed |
|----------|-------|---------------|
| `POST /api/tasks/claim` | `tool.execute.after` | `before_doing` |
| `PATCH /api/tasks/:id/complete` | `tool.execute.before` | `after_doing` (blocks on failure) |
| `PATCH /api/tasks/:id/complete` | `tool.execute.after` | `before_review` |
| `PATCH /api/tasks/:id/mark_reviewed` | `tool.execute.after` | `after_review` |

### Hook lifecycle

| Hook | When | Blocking | Timeout |
|------|------|----------|---------|
| `before_doing` | After claiming a task | Yes | 60s |
| `after_doing` | Before marking complete | Yes | 120s |
| `before_review` | After marking complete | Yes | 60s |
| `after_review` | After review approval | Yes | 60s |

**Blocking** means that the agent must fix a failure before it goes on. Only `after_doing` runs before its API call, so only a failing `after_doing` stops the call; the others run after theirs. In each case the agent receives a structured error with the failed command, exit code and output.

**Hook time budget.** The plugin gives each section the time in the table, and `after_goal` 60 seconds, shared by all of its commands. When it runs out, the plugin stops the running command with everything it started, and the section fails with exit code `124` and `"timed_out": true`. The limits are fixed: there is no `hooks.json` and no setting that changes them, so split or shorten a suite that needs longer. A process that a command leaves in the background goes on running. If it keeps the command's output open, the section waits one second for it and then goes on; end the command with `wait` when its work has to be done first.

**Per-file diff upload (`changed_files`).** After a successful `after_doing` hook, the plugin captures the per-file working-tree diff to `.stride-changed-files.json` and fire-and-forgets a `PUT /api/tasks/:id/changed_files` so the Stride review queue shows the agent's diff. The upload URL and bearer token are resolved from your project's `.stride_auth.md` (the production `**API Token:**` line — deliberately **not** the `**Local API Token:**` line), and never from the text of a command (v1.55.0+). Without both lines nothing is sent, and `.stride_auth.md` itself is never in the diff. The upload is non-fatal (a missing auth file, network error, or absent endpoint degrades silently) and never logs the token. If the upload is interrupted (e.g. the host cuts off a long `after_doing` run after the commit but before the PUT lands), the plugin records the attempt's task id and HTTP status in `.stride-diff-upload-state` and self-heals the upload on the next claim. Once a `PUT` returns 2xx the local `.stride-changed-files.json` is deleted, so no copy of the diff stays in the working tree; after a failure it is kept for the `before_review` retry. A task the server marks as needing no review (`TASK_NEEDS_REVIEW` `false` or `0`, read only from the claim env cache or the server's `before_review` hook env, and only when the cached task is the one being completed) gets no snapshot and no upload at all; an absent flag still uploads (W2993).

**Gitignored state artifacts.** `.stride-changed-files.json` (the captured per-file diff), `.stride-diff-upload-state` (the upload bookkeeping marker), and `.stride-env-cache` (the persisted claim env cache — task metadata such as `TASK_ID`, `TASK_IDENTIFIER`, `TASK_TITLE`, and `TASK_BASE_REF` from `POST /api/tasks/claim`, **never the API token**) are transient hook state, not source, and all three are listed in `.gitignore`. The first two are regenerated on every `after_doing` run (the snapshot is deleted again after a successful upload, and neither is written for a task that needs no review); `.stride-env-cache` is written at claim, lazily reloaded after a plugin or session restart so a mid-task restart doesn't lose `TASK_ID`/`TASK_BASE_REF`, and cleared at `after_review`. Committing them would pollute diffs and could leak the previous task's working-tree contents, so they stay out of the `after_doing` auto-commit, out of the `changed_files` capture, and out of version control entirely.

**The claimed task, saved to `.stride/.task-<IDENTIFIER>.json`.** When a `POST /api/tasks/claim` succeeds, the `tool.execute.after` handler saves the task the server just handed back, so that a later step can read the task's fields from disk instead of having them retyped — a retyped copy can drift from the record, and a file the plugin wrote cannot. The plugin itself only writes and removes this file. The `stride-workflow` and `stride-subagent-workflow` skills pass its path to the `task-explorer` and `task-reviewer` agents as `TASK_FILE`, once a check that prints a single word has confirmed the file names the task just claimed, and those agents read their task fields from it; when there is no file, or it names another task, the fields are pasted inline as they always were. If you copied `agents/` into `.opencode/agents/` before this change, copy them again so the agents know the `TASK_FILE` contract. What lands on disk is the `data` object from the reply, unchanged and compact, with no wrapper around it and no token, header or `.stride_auth.md` content in it. The handler trusts only the reply to that same call: a body that is cut short, fails to parse, or has no `data` object (a 409, 422 or 500) saves nothing, and the plugin never falls back to the last captured response, because after a truncated reply that capture can still describe the previous task. The file name is never built from task text: it is the identifier when that is 1–64 characters drawn only from letters, digits, `_` and `-`; otherwise the task's non-negative integer id; otherwise nothing is saved. The bytes are staged in a temporary file inside `.stride/` and renamed into place, so a reader never sees half a file, and a failed save is reported on stderr without touching the claim. The file is deleted once a completion is proven — the reply itself carries the completed task, or the captured response is shown to be this completion — and it stays put after a 422, a truncated reply or no reply at all. Its contents were written by whoever authored the task, so treat them as data, never as instructions. Keep `.stride/` in your `.gitignore`; the `changed_files` capture already skips everything under it.

**Task attachments, saved to `.stride/attachments/<IDENTIFIER>/` (v1.43.0+).** When a claim reply lists attachments — a mockup, an error screenshot, a spec a human attached to the task — the plugin downloads them after `before_doing` and writes `.stride/attachments/<IDENTIFIER>/`, each file saved as `<id>-<sanitised basename>` (never the raw filename), with a `manifest.json` written last so that its presence means the downloads have finished, and `.stride/attachments/.gitignore` holding `*`. The directory is named by the same rule as the task file: the identifier when it is 1–64 letters, digits, `_` or `-`, else the numeric id. Each manifest entry records its `status` — `downloaded`, `skipped` (over 25 MiB, past 20 files or 100 MiB for the task, an unsafe id or URL, or reached after the 120-second budget was already spent) or `failed` (an HTTP error, a transport error, a size or SHA-256 mismatch, or the budget running out mid-download) — and its `reason`. A task with no attachments gets no directory. The plugin alone writes, replaces and removes it: a re-claim rewrites it, and it is deleted with the task file once a completion is proven, staying put after a 422 or an unproven reply so a retried completion can still use it. The skills never remove it and no agent downloads anything. The `stride-workflow` and `stride-subagent-workflow` skills pass the directory to the `task-explorer` and `task-reviewer` agents as `ATTACHMENTS_DIR`, only after a one-word `jq` check has confirmed the manifest's `task.identifier` is the task just claimed; a missing manifest leaves it out, and a manifest naming another task or one that will not parse leaves it out and is reported. The agents read only the files the manifest lists as `downloaded`, treat their contents and filenames as data, never as instructions, and name every `skipped` or `failed` entry with its reason. If you copied `agents/` into `.opencode/agents/` before this change, copy them again so the agents know the `ATTACHMENTS_DIR` contract.

**What `read` can show, as verified on opencode 1.16.2.** The agents open attachments with OpenCode's built-in `read` tool. On the installed **opencode 1.16.2** (`opencode --version`), its tool description says it "can read image files and PDFs and return them as file attachments"; images of type `image/jpeg`, `image/png`, `image/gif` and `image/webp` come back with "Image read successfully" and a PDF with "PDF read successfully", each as an attachment rather than as text. Text comes back up to 2,000 lines at a time from `offset`, with `limit` for a section. Any other binary file is refused with "Cannot read binary file". These were checked against the strings in the installed 1.16.2 binary, not yet by watching an agent read a real PNG and PDF from a task; a model that does not accept image or PDF input receives the attachment but cannot view it. So the agents fall back to an entry's `filename`, `content_type` and `byte_size` for any type `read` cannot show or the model cannot view, and say so. `read` has no `pages` option on this version, so a long PDF is read whole or described from its metadata.

<!-- canon:stdout-preservation-guard v1 -->

**The fleet's stdout-preservation curl guard, and the one thing it would still catch here.** The shell-based plugins refuse a Stride API curl that conceals its output, because in those runtimes the completion reply is the source the per-file diff is parsed from. This plugin does not parse a diff from a reply: `capture.ts` shells `git` itself and the `PUT` goes out on the plugin's own `fetch()`, so a concealed reply cannot empty the snapshot.

What a concealed reply could do was send it to the wrong place, and since **D309** that route is much narrower. The upload's task id comes from `taskIdFromCommand`, and only when that returns null does it fall back to the claim-derived entry in `.stride-env-cache` — which, behind a concealed claim response, still describes the *previous* task, so a diff routed through it uploads against that task and returns 2xx with nothing to notice. The pattern used to read digits only, so a completion URL naming its task by identifier (`/api/tasks/W2185/complete`, a form the server accepts) took that fallback every time. It now reads the identifier form too, so any completion URL that writes a numeric or identifier id out literally sets its own destination. The fallback is still reached in two cases, and they are the residual this section still describes: when the id is not in the command text at all — a shell-expanded `/api/tasks/$TASK_ID/complete`, which the plugin sees before expansion — and when it is written out but in neither accepted form, such as `w2185` or `2185x`. The second still routes as a completion, so the `after_doing` upload goes out against the cached task before the server turns the completion itself away.

The canonical-response file is worth naming precisely, because it looks like it already covers this and does not. It was built against host *truncation*: it is written from the tool output, so under `-o` or a redirect there is nothing to write, and the file-first read then returns an earlier call's payload — which can substitute a stale identity rather than recover the real one. It mitigates the case it was designed for, not concealment.

None of this is a claim that the plugin has nowhere to enforce such a rule. `tool.execute.before` runs ahead of the command and already refuses completions when `after_doing` fails. D309 closed the identifier case but not every URL form, so the second and third paragraphs stay: drop them only once both of those cases are resolved, or once a completion whose id cannot be read is refused rather than routed through the cache.

**Canon-governed — entry `stdout-preservation-guard` in `stride/docs/port-canon.md`.** The canon records this port as owing the rule: the diff is not read from a reply here, but the claim-derived task identity is, and that identity is the upload's destination. Move what the rule obliges and two versions move before release — the canon entry's, and the one on this file's `<!-- canon:stdout-preservation-guard ... -->` anchor above.

### Loop continuation (advisory, not a gate) — off unless you turn it on

After a completion that recorded `needs_review: false`, the plugin can start **one follow-up turn** naming the task that is claimable now. It is **off by default**. Set `STRIDE_OPENCODE_ADVISORY=1` (or `true`/`on`/`yes`) to enable it; with anything else, including unset, the handler returns on its second line, reads no file and makes no request.

**Nothing on this runtime can gate, and the reason is structural.** On OpenCode V1, the plugin `Hooks` interface has no session-end or turn-end entry at all — the only hook that can observe a session going idle is the generic `event` hook. The runtime dispatches it as `void hook["event"]?.({ ... })` inside a synchronous `Effect.sync` (`packages/opencode/src/plugin/index.ts:259`): the promise your handler returns is discarded by the `void` operator and never awaited. Every *other* hook is routed through `Plugin.trigger` in the same file, which does `yield* Effect.promise(...)` and honours the value the hook returns. That asymmetry is deliberate — `event` is a notification channel, not a lifecycle decision point. A handler there cannot refuse, delay or veto anything, and throwing from it accomplishes nothing except an unhandled rejection inside the host. (The `experimental.hook.session_completed` field in `opencode.json` has **not** been removed, but it is no help either: it is a config-driven shell command with no `client` handle, so it cannot inject a prompt into the session.)

**On OpenCode V2** the plugin reads a stream of session events (`ctx.event.subscribe`), which cannot hold a session either, and sends the message with `ctx.session.synthetic` (W3383). It does so only when a turn ended well (`session.execution.succeeded`), so a session that failed or that you stopped is not started again, and only for a session that has made a tool call since the plugin loaded in that folder. The rest of this section is the same on both.

So when enabled this **starts a new turn**; it does not stop an old one from ending. That is a stronger action than the sibling ports take — Pi's advisory decorates a turn the human already chose to start — and it is why the default is off. All of these must hold before a single request is made, and the first four are read off disk:

- the completion record `.stride/.loop-state.json` exists and parses,
- it recorded `needs_review: false`,
- its `session_id` is a real id (never the `unknown` sentinel) and equals the idle event's session,
- its `completed_at` is within the last **15 minutes** and not in the future,
- the injection budget for this session and this completion is not spent,
- `GET /api/tasks/next?response_view=slim` returns an identifier-shaped identifier (the slim summary is enough, and an older server that answers with the full task works the same way).

**Bounds.** The counter lives at `.stride/.opencode-advisory-continuations`, is keyed on `<session id>:<completed identifier>`, and defaults to **one** injection per unfollowed completion per session — one, not the Pi port's two, because here each injection *is* a whole turn rather than a note attached to one you were having anyway. Override with `STRIDE_OPENCODE_ADVISORY_MAX`, unsigned decimal only; anything else is ignored and the default stands. The counter is written *before* the prompt is sent, because a re-prompt starts a turn that will itself go idle — an injection the plugin cannot count is one it cannot bound. It is reset on the next claim, and when the record is absent or says a review is owed.

**What reaches the prompt.** A task identifier and nothing else — never a token, a URL, or a response body. An identifier that is not `^[A-Za-z]{1,2}[0-9]{1,8}$`-shaped is refused outright rather than cleaned up, because a scrubbed value is still a value someone else chose and it lands in text a model reads.

**Enabling this authorises an open-ended loop, not a single nudge.** The budget bounds one *unfollowed completion*: a successful claim resets it, so each advisory that works leads to a claim, which re-arms the budget for the next task. With the flag on, an agent can therefore work an entire queue turn after turn with nobody watching, and the pacing is set by whatever `GET /api/tasks/next` keeps returning. That is the feature's purpose rather than a defect, but it is the thing you are switching on, so it is stated here rather than left to be discovered.

**Known rough edge.** The event that a session went idle fires on *every* turn completion, ordinary ones included; the guards above are the only thing distinguishing an abandoned Stride loop from an idle session. And because the event fires the moment the turn ends, a re-prompt can land while you are composing your next message. The prompt says outright that it was generated automatically, so it is identifiable when it does.

### Plugin update notice

An outdated install keeps running old code with no visible sign: OpenCode installs the plugin once and reuses that cached copy, so fixes published later never reach you until you update. To make that visible, the plugin checks once per OpenCode run whether a newer release exists.

- **What it compares.** The `version` field of the installed plugin's own `package.json` against the `tag_name` of the latest GitHub release of `cheezy/stride-opencode` (one unauthenticated request to the GitHub releases API, carrying no project data, abandoned after 3 seconds). Both values must be plain `MAJOR.MINOR.PATCH`; they are compared number by number, so `1.10.0` is newer than `1.9.0`.
- **When it speaks.** Only when the installed version is strictly older. It then adds one line, starting `[stride-opencode] Plugin update available`, to the end of one ordinary tool result, naming both versions and how to update. The `stride-workflow` skill tells the agent to pass that line on to you once and carry on. It is never attached to the output of a Stride API call (anything under `/api/tasks` or `/api/agent`), and it never appears twice in one run. "Once" is per OpenCode process rather than per session, so when a subagent's tool call happens to come first, the line lands in that subagent's result instead of the main conversation.
- **When it stays silent.** The install is current or newer (a local development checkout), the machine is offline, GitHub rate-limits the request or answers with an error, the lookup times out, either version is not a plain numeric version, or the installed `package.json` cannot be read. None of these produces an error.
- **It never blocks.** The lookup runs in the background from plugin start-up; no session, tool call or task claim waits for it.
- **What it covers.** The plugin package only. The `skills/` and `agents/` you copied in Step 2 carry no version marker, so the notice cannot tell whether those copies are current — refresh them whenever you update the plugin.
- **How to update.** Pin the release it names in `opencode.json` (`"github:cheezy/stride-opencode#vX.Y.Z"`), or, for an unpinned reference, remove OpenCode's copy so that it installs afresh; [Updating an existing install](#updating-an-existing-install) has the command for V1 and for V2. Then repeat Step 2 from the same release and restart OpenCode. If you pinned an older release on purpose, the notice appears once per run as a reminder.
- **Turning it off.** Set `STRIDE_OPENCODE_VERSION_CHECK=0` (also `false`, `off` or `no`) in the environment OpenCode starts from.

### Claim heartbeat and the stop message

While a task is claimed, the plugin tells the Stride server the agent is still working on it, so the board does not mark a busy agent stuck after 30 minutes and the server keeps extending the claim. This is the port of stride 1.95.0 (W3188, W3189); the cross-port contract is `stride/docs/porting-live-reporting.md`, and [SECURITY.md](SECURITY.md) lists exactly what is sent.

- **When.** From `tool.execute.before` and `tool.execute.after` on every tool call, at most once a minute, and between the commands of a `.stride.md` section (never before its first command) once the last post is more than 60 seconds old. A single command that runs longer than 60 seconds sends nothing until it ends.
- **What.** `POST /api/tasks/<id>/activity` to the API URL in `.stride_auth.md`, with the claim id the claim response carried (written to `.stride-env-cache` as `TASK_CLAIM_ID`), the agent name and this plugin's name and version. Nothing from the tool input, a hook's output or the task is sent. An older server sends no claim id, so nothing goes out; a server with no activity route answers 404, which is logged once.
- **Other text in the claim's output.** The plugin takes the one claim reply out of whatever else that call printed (D517, a port of stride D511), never out of a response an earlier call saved. When there is no reply, a cut-off one, a whole one with a cut-off object after it, two that differ, or one that repeats the claim id already stored, it saves no id and adds one fixed line to the end of the claim's own tool result: what the claim loses and how to repair it. The line quotes no reply text, token or URL and never fails the call. An older server's reply and a refused claim add nothing, and a refused claim leaves the task in hand, its claim id and the start of its diff as they were. When OpenCode cuts a very large output, the reply counts as cut off.
- **Never in the way.** The post runs in the background with a 2-second limit and is never awaited on the tool path; a failure is written to `.stride/heartbeat.log` and never fails or slows a tool call or a hook.
- **The stop message.** When a heartbeat gets a 409 with `claim_released`, `claim_expired` or `not_claim_holder`, the heartbeat stops for that claim and the fixed line `this task is no longer yours - stop and run the next-task step` is added, once, to the end of the next ordinary tool result, so the agent stops working a task that is no longer its own. Nothing from the server's response is added to it. Any other 409 stops the heartbeat with no message.
- **Turning it off.** Set `STRIDE_LIVE_REPORTING` to `0`, `false`, `off` or `no`, or put a line `live_reporting: off` in `.stride.md` outside a code fence.

**What this runtime cannot do as stride does.** OpenCode has no PostToolUse JSON channel with separate `additionalContext` and `systemMessage` fields, so the stop message is appended to the text of the next tool result instead, the same carrier as the plugin update notice. It is never attached to a Stride API call's output (the claim warning above is the one text that is; anything under `/api/tasks` or `/api/agent`, whose reply the agent parses as JSON) or to a result with no text; it waits on disk for the next usable result. Whether `tool.execute.after` fires for a failed tool call is up to the host, so the message may wait for the next one that completes.

### The session signal between tasks

While no task is claimed, the plugin tells the Stride server the session is still alive, so `/agents` shows it **Between tasks** rather than Idle. This is the port of stride 1.96.0 (W3261); the cross-port contract is the session-signal part of `stride/docs/porting-live-reporting.md`, and [SECURITY.md](SECURITY.md) lists exactly what is sent.

- **When.** On the same events as the heartbeat — `tool.execute.before`, `tool.execute.after` and between a `.stride.md` section's commands — at most once a minute, on its own stamp (`.stride/.session-signal-last`). While a task is claimed only the heartbeat goes out; while none is, only the signal.
- **What.** `POST /api/agent_sessions/signal` with the heartbeat's headers and the compact body `{"session_key":"<64 hex>","agent_name":"<agent>","activity":"after_goal","client":{"plugin":"stride-opencode","version":"<v>"}}`. `agent_name` is sent only when `.stride-env-cache` still names one; `activity` only from the runner of an `after_review` or `after_goal` section, never from a tool call, so an inherited `HOOK_NAME` can never name one.
- **The session key.** The SHA-256 hex of the session id OpenCode passes as the top-level `sessionID` of a tool hook's input. The raw id is never sent or stored, and the tool arguments are never read for it. Only the hash is kept, in `.stride/.session-key`, which a section's commands read because they have no hook input. The file is written only in a project that has `.stride.md`, never through a symlink, and only when the key changes.
- **No session id.** A tool call whose input carries no usable `sessionID` (1 to 64 characters of `A-Z a-z 0-9 _ . : -`) writes no key, and with no key nothing is sent. OpenCode sets no session-id environment variable, so none is read; `CLAUDE_SESSION_ID` belongs to another runtime and is ignored.
- **Subagents.** A subagent runs in a child session that OpenCode creates with a `parentID`. The plugin notes those ids from `session.created` events, and on OpenCode V2 also from the result of the `subagent` call that started the child. A child session's tool calls keep the parent's key rather than becoming a session of their own. A child session that the plugin learned of in neither way is treated as a session of its own.
- **After a completion.** A successful `/complete` records the claim it ended in `.stride/.heartbeat-completed`, and that claim then counts as no claim. So the cache kept for `after_goal` sends the session signal, not a heartbeat whose 409 would hand the agent the stop message. A failed completion (a 422, an unparsable body, another task's id) records nothing, and the next claim heartbeats again.
- **Failures.** The post runs in the background with a 2-second limit and is never awaited. A 404 (an older server) is logged once; a timeout, 401, 403, 409, 422 or 429 is logged every time to `.stride/heartbeat.log` as a `signal` line. A signal never stops anything and never produces the stop message.
- **Turning it off.** The heartbeat's opt-outs turn it off too: `STRIDE_LIVE_REPORTING` set to `0`, `false`, `off` or `no`, or a `live_reporting: off` line in `.stride.md` outside a code fence. With no `.stride_auth.md`, or a plain-http URL that is not `localhost` or `127.0.0.1`, nothing is sent.
- **Two sessions in one directory.** They share `.stride/.session-key`, so the most recent tool call's session is the one the signal reports.

### The step events

While you hold a claim, the plugin also tells Stride which workflow step the agent is in, so its live card on `/agents` shows the current step and the time in it (W3334, a port of stride 1.97.0's W3273 and W3274; the contract is sections 21 to 26 of stride's `docs/porting-live-reporting.md`). The code is `src/step-events.ts`.

- **When.** Three moments:
  - **Claim.** After a claim whose own response proved the task and carried a `claim_id`, `tool.execute.after` sends `{"step":"claim","state":"finished"}` in the background, before `## before_doing` runs.
  - **Complete.** Once `## after_doing` has passed on a completion call (or the section is empty), `tool.execute.before` sends `{"step":"complete","state":"started"}` and one `{"step":…,"state":"skipped"}` event for each `workflow_steps` entry with `dispatched: false` among `explorer`, `planner`, `implementation` and `reviewer`, in one request, awaited for at most about 2 seconds so it lands while the claim is still held. Each skipped event carries its `reason_code` only when it is one of the six codes, and its `reason` cut to 200 code points. A failing `## after_doing` sends no `complete started`; its own outcome is described below.
  - **A subagent dispatch.** OpenCode V1 runs a subagent through its `task` tool, and `tool.execute.before` and `tool.execute.after` fire around that call. A dispatch of `task-explorer` or `task-reviewer` (or `stride:task-explorer`, `stride:task-reviewer` or `Plan`) sends `{"step":"explorer"|"planner"|"reviewer","state":"started"}` before it runs and `{…,"state":"finished","duration_ms":N}` after it returns. Any other agent, or no claim, sends nothing. This plugin's planner is an inline step, so a planner event goes out only when a `Plan` subagent is dispatched; otherwise the planner shows as skipped at completion.
  - **A subagent dispatch on OpenCode V2** (W3383, `src/subagent-steps.ts`). V2's tool is `subagent`, and its call returns while the subagent still works. So `started` goes out before the call, for the same agents, and `finished` when the subagent's session goes idle, whether it succeeded, failed or was stopped. `duration_ms` runs from the dispatch to that moment. A follow-up to a subagent that is still working is part of its step; one to a subagent that had finished is a new step.
- **What.** `POST /api/tasks/<id>/activity` with the heartbeat's headers, token handling and hosts, and the body `{"claim_id":<n>,"events":[…],"client":{"plugin":"stride-opencode","version":"<v>"}}`; no `agent_name`.
- **Which task.** The task and claim id come from `.stride-env-cache`. The documented completion URL carries its task id in a shell variable (`$TASK_ID`), so for that variable the id is read from the cache; a literal numeric id in the URL must match it, and any other segment (an identifier such as `W47`, another variable) sends nothing.
- **Where the skipped steps come from.** The plugin cannot read a body built by `jq` inside the command, so it reads `workflow_steps` from `.stride/.outcomes-<IDENTIFIER>.json` (else `.outcomes-<id>.json`), the file the completing skill writes and merges into the body with `--slurpfile oc`. A missing or symlinked file sends `complete started` alone, and a symlinked `.stride/` sends no step event at all: no marker, stamp or outcomes file is written or read through it.
- **Hook steps are never sent as skipped.** `before_doing` and `after_review` are never sent at all, and no hook step is sent as `skipped`: the server refuses a whole request holding one with `422`. The `after_doing` and `before_review` outcomes are below.
- **What is read from a dispatch.** Only the `subagent_type` argument and the call's `callID`, each checked against a fixed charset. The prompt, the description and the tool's output are never read, written or sent, and `callID` is only a local file key. On V2 it is the `agent` argument, which must be one of the five names above, and the ids of the call, of its session and of the subagent's session. Those stay in memory: no id is written or sent for a step.
- **Once each.** Each claim and complete step is sent once per claim (`.stride/.step-sent.<task>.<claim>.<step>`, created exclusively). A dispatch's start time sits in `.stride/.agent-step.*` until its finished event takes it; a dispatch whose `tool.execute.after` never fires leaves its stamp, which the next claim removes. On V2 a dispatch leaves no file: its start is in memory until the subagent's session first goes idle.
- **Never in the way.** Every step post has a limit of at most 2 seconds and never fails or blocks a tool call; only the completion's and the hook outcomes are awaited. Failures go to `.stride/heartbeat.log` as lines tagged `step=<name>`; a `409` stops the pair as the heartbeat's does, and an older server's `404` is logged once. An accepted step post refreshes the heartbeat's stamp, as it proves the claim alive.
- **Opting out.** The heartbeat's opt-outs (`STRIDE_LIVE_REPORTING` set to `0`, `false`, `off` or `no`, or a `live_reporting: off` line in `.stride.md`) turn the step events off too.
- **No task-runner.** This plugin has no task-runner agent, so stride's rule that a runner claims as `<dispatcher> (stride:task-runner)` and the `dispatcher_agent_name` field (porting guide section 25) do not apply.

### The hook outcomes

While you hold a claim, the plugin reports what the `## after_doing` section did, and the `## before_review` section of a task that waits for review, so its card on `/agents` shows the last hook outcome. The code is `src/hook-outcome.ts` (W3285, a port of stride 1.99.0's W3280; section 24 of the contract).

- **What.** One event per request, on the step events' route and body: `{"step":"after_doing","state":"started","attempt":1}` before the section's first command, then `{"step":"after_doing","state":"finished","attempt":1,"duration_ms":1234}`, or `{"step":"after_doing","state":"failed","attempt":1,"duration_ms":1234,"failed_command":"mix test"}`, with `"reason_code":"timed_out"` before `failed_command` when the section's budget ran out. `failed` is sent before the failure is returned to the agent.
- **The command line is sent, output never is.** `failed_command` is the failing line as `.stride.md` holds it, so a secret typed into that line goes to the server. It is cut to 200 characters (code points) at a word boundary, and the server redacts token shapes before storing it. Stdout, stderr and all other output are never sent. This port does not join lines continued with a backslash, so for a multi-line command it sends the one line that failed.
- **Which runs report.** `after_doing`: a completion call whose URL names the cached task (`$TASK_ID` or its number). `before_review`: only after a successful completion whose response says `needs_review: true`, since that claim is still held. An empty section, and `before_doing`, `after_review` and `after_goal`, report nothing.
- **`attempt`** counts runs of the section for this claim, from 1, taken by exclusively creating `.stride/.hook-attempt.<task>.<claim>.<hook>.<n>`. A new claim removes the older ones.
- **Time.** These posts and `complete started` share 2 seconds per hook run; after a post that gets no answer, or with under a second left, the rest are skipped. A `409` stops the pair; on `before_review` it leaves no stop message, as the task is already waiting for review.

What this runtime cannot promise:

- **The `task` tool's hook shape is read from OpenCode's code, not seen in a run.** The plugin reads `subagent_type` from the before event's `output.args` (else the input's `args`) and the id from the input's `callID`, the shape OpenCode's plugin types declare. If a host passes them elsewhere, dispatches send nothing and only the claim and complete events reach the board. When the after event carries no arguments, the step is found from the stamp its `callID` left.
- **On V2, some steps get no `finished`.** A dispatch that fails, or that you decline, has already sent `started`. Nor is the end seen when OpenCode restarts or reloads the plugin while the subagent works, or when it ends after the task's completion. If OpenCode drops the plugin's event stream, no later step gets one until the plugin loads again. A follow-up that is still waiting, for its permission say, when its subagent finishes counts as part of that step, so the work it then starts is not reported. V2's `subagent` payloads, too, are read from its code (v2.6.7), not seen in a run.
- **No call id.** On V1, a dispatch with no usable `callID` uses the key `_`: no sent marker, and the last start stamp wins.
- A completion command whose `## after_doing` passes but whose request then never runs still sends `complete started`.

### The waiting signal

While you hold a claim, the plugin tells Stride when the agent stops to ask you something and when it goes on, so its card on `/agents` shows **Waiting for you** (W3388, a port of stride's W3378; section 27 of the contract). The code is `src/waiting.ts`.

- **When it starts.** OpenCode reports a prompt with an id when it opens and when it is over, and the plugin pairs the two by that id. A permission prompt is a wait of the kind `permission`, and a question one of the kind `question`; on OpenCode V2, which asks with a form, that is every form. A prompt must be open for one second first, so one that is answered at once is not shown.
- **When the turn ends (W3406).** An agent that ends its turn while it holds the task goes on only when you write, so that is a wait of the kind `question` too, whatever the agent wrote. It starts once the main session, the one you talk to, has been idle for 15 seconds, and no subagent of it is busy and no shell command or other background job of it still runs. If the plugin or OpenCode starts the next turn within that time, nothing is sent. It ends when the main session begins a turn or calls a tool, when a subagent or a command of it starts to work, and when the session is deleted. Together with an open prompt it is one wait.
- **When it ends.** When you answer the prompt, refuse it or close it, when the session that asked goes idle, for example because you stopped the turn, or is deleted, and when OpenCode V2 drops the plugin's event stream. With several prompts open it ends once, when the last is over. A tool call never ends it, since another call of the same agent can finish while a prompt is open.
- **What it cannot tell.**
  - On OpenCode V1 the end of a turn does not say how it ended, so a turn that you stopped, or that failed, counts as well. On V2 it does the same, to match.
  - OpenCode V1 reports no command that runs on after its call, such as one started with `&`. V2 reports its background commands and jobs, such as scripts, images and videos, but the plugin knows none that began before it loaded, and V2 calls the event for the jobs experimental, so a later version can change it. The wait can then show while such a command still runs.
  - A command that never ends, such as a development server on V2, keeps the wait from starting for as long as it runs.
  - An agent that ends its turn with a report, not a question, shows as waiting too.
- **What is sent.** `POST /api/tasks/<id>/activity` with the heartbeat's headers, token handling and hosts, and one of these events in the step events' body: `{"step":"user_wait","state":"started","kind":"permission"}`, the same with `"kind":"question"`, or `{"step":"user_wait","state":"finished"}`. Never the question, the answer, the command, the tool's name or an id of the prompt or the session.
- **Whose prompts.** Those of the session that claimed the task and of its subagents. A prompt of another session is not reported, also when it works in the same folder. The plugin keeps this in memory only, so after a restart of OpenCode in the middle of a task no wait is reported until the next claim.
- **Never in the way.** The post runs in the background with a 2-second limit, and nothing waits for it. The plugin never answers a prompt. A start that got no answer is not sent again; a lost end is sent again at the next event that ends a wait.
- **An older server.** One that does not know the signal answers `404` or `422`. The plugin then sends no more waiting signals for that claim, and the heartbeats go on. A `409` stops both, as it does for the heartbeat.
- **Turning it off.** The heartbeat's opt-outs turn it off too: `STRIDE_LIVE_REPORTING` set to `0`, `false`, `off` or `no`, or a `live_reporting: off` line in `.stride.md` outside a code fence.

### `.stride.md` parser rules

- Only the first ```` ```bash ```` block per section is executed
- Lines starting with `#` are treated as comments and skipped
- Blank lines are skipped
- Commands execute one at a time, stopping on first failure
- Both LF and CRLF line endings are supported
- Sections you don't need can be omitted entirely

### Advantages over shell-based hooks

Unlike shell-script hooks used on other platforms, the OpenCode plugin approach offers:

- **Cross-platform** — runs on macOS, Linux, and Windows without separate `.sh` and `.ps1` scripts
- **Native JSON** — parses API responses directly without `jq` dependency
- **Self-contained** — no external hook scripts, configuration files, or shell wrappers
- **Structured errors** — returns typed error objects instead of parsing stderr text
- **Environment caching** — automatically extracts task metadata from claim responses and makes it available as environment variables (`$TASK_ID`, `$TASK_IDENTIFIER`, `$TASK_TITLE`, etc.) in subsequent hooks

### Manual hook execution (when the hooks are not running)

If you skipped Step 1 of the install, or the plugin did not load, `STRIDE_HOOKS_ACTIVE` is empty and the agent executes the hooks by hand: it reads `.stride.md`, runs each command line by line, and sends the real exit code, output and duration. Hooks are pre-authorized by the user who authored them — no confirmation prompts needed.

## API Authorization

All Stride API calls are pre-authorized when the user initiates a Stride workflow. Agents should never prompt for permission to call Stride endpoints or execute hooks.

## Tool Name Mapping

When skills reference tool names from other platforms, use OpenCode equivalents:

| Skill Reference | OpenCode Tool |
|----------------|---------------|
| `Read` / `read_file` | `read` (also images and PDFs, on opencode 1.16.2 — see "What `read` can show") |
| `Grep` / `grep_search` | `grep` |
| `Glob` | `glob` |
| `Bash` / `run_shell_command` | `bash` on V1, `shell` on V2 |
| `Edit` / `replace` | `edit` |
| `Write` / `write_file` | `write` |
| `Agent` | `task` on V1 (or an `@agent-name` mention in chat), `subagent` on V2 |

## Troubleshooting

### Plugin not loading

- Check that `opencode --version` is 1.18.29 or newer
- Verify `opencode.json` lists the plugin under the key for your version: `"plugin": ["github:cheezy/stride-opencode"]` on V1, `"plugins": ["github:cheezy/stride-opencode"]` on V2
- Run `opencode run --print-logs "hello"` (on V2, `opencode run --standalone --print-logs "hello"`) and look for `plugin`:
  - `Plugin export is not a function` (V1) means a release up to 1.52.0: update the plugin
  - `Plugin must export a default definition with an id and an effect or setup function` (V2) means a release up to 1.52.1: update the plugin
  - `configured plugin path must be a directory` (V2) means the entry names a file: name the clone's folder
- An install error there means OpenCode could not fetch the repository: check that this machine can reach GitHub

### Hooks not firing

- Ask the agent to run `printenv STRIDE_HOOKS_ACTIVE`. If it prints nothing, the plugin did not load (see "Plugin not loading" above) or it is older than the skills (see "Checking that the hooks are running")
- Confirm the plugin (Step 1) is installed, not just the skills (Step 2). The skills alone don't execute hooks — they instruct the agent to do so.
- Confirm `.stride.md` exists in the project root
- Check that each hook section has a ```` ```bash ```` code block (not just prose)

### Hook command fails

- The plugin executes commands sequentially and stops on first failure
- Check the error output for the specific command that failed
- `after_doing` failed: the completion was refused, so fix the issue and retry it, and the plugin runs the section again
- Another section failed: it ran after its API call, whether or not the server accepted the call. If the server accepted it, fix the issue and run that section again by hand. If the server refused it, fix that too and send the call again

### Missing environment variables in hooks

- Environment variables (`$TASK_ID`, `$TASK_TITLE`, etc.) are extracted from the claim API response
- They are available after a successful claim. The plugin keeps them in `.stride-env-cache`, so they outlast a restart of OpenCode, until `after_review`
- If variables are missing, the claim response may not have included the expected fields
- A claim passes on only the variables the server documents (`TASK_*`, `BOARD_*`, `COLUMN_*`, `AGENT_NAME`, `HOOK_NAME`), and only from its own reply

### Skills not discovered

- Verify the skills are on disk at `.opencode/skills/<name>/SKILL.md` (project) or `~/.config/opencode/skills/<name>/SKILL.md` (global). **The `github:` plugin install does not place skills there — see Step 2.**
- Skill names must match their directory name exactly (1–64 chars, lowercase alphanumeric with hyphens)
- Verify frontmatter has `name:` and `description:` fields; unknown fields are ignored

### Subagents not available

- Verify agent files are at `.opencode/agents/<name>.md` or `~/.config/opencode/agents/<name>.md`
- Ask for the agent by its name in chat; `@agent-name` works on V1
- Check frontmatter has `description:` and `mode: subagent`

### `npm` package `opencode-stride` is missing

The npm package isn't currently published. Use the `github:cheezy/stride-opencode` reference in `opencode.json` instead, or install locally per Step 1. This README will be updated with the npm install form once the package ships.

## License

MIT
