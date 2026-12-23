import { describe, expect, it } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

// --- W3317: a task joins an existing goal through parent_goal ---
//
// A port of stride W3313. stride-creating-tasks holds the parent_goal
// contract; the other skills point to it and keep the limits it does not lift
// (no reparenting, no DELETE). Each pin asserts its phrase occurs exactly ONCE
// in the slice it reads, so a rule that is dropped or moved goes red. Contract
// text only: whether the server or an agent follows it is not covered here.

const ROOT = join(import.meta.dir, "..");
const read = (...parts: string[]) => readFileSync(join(ROOT, ...parts), "utf8");

function slice(text: string, start: string, end: string): string {
  const from = text.indexOf(start);
  if (from < 0) throw new Error(`"${start}" not found`);
  const to = text.indexOf(end, from + start.length);
  if (to < 0) throw new Error(`"${end}" not found after "${start}"`);
  return text.slice(from, to);
}

function once(text: string, phrase: string): void {
  expect(text.split(phrase).length - 1, `expected exactly once: ${phrase}`).toBe(1);
}

const TASKS_SKILL = read("skills", "stride-creating-tasks", "SKILL.md");
const GOALS_SKILL = read("skills", "stride-creating-goals", "SKILL.md");
const ENRICHING_SKILL = read("skills", "stride-enriching-tasks", "SKILL.md");
const SUBAGENT_SKILL = read("skills", "stride-subagent-workflow", "SKILL.md");
const WORKFLOW_SKILL = read("skills", "stride-workflow", "SKILL.md");
const DECOMPOSER = read("agents", "task-decomposer.md");

const CONTRACT = slice(TASKS_SKILL, "## Adding a Task to an Existing Goal: `parent_goal`", "\n## ");
const LIMITS = slice(WORKFLOW_SKILL, "## API Notes & Limitations", "\n## ");
const BRANCH_A = slice(WORKFLOW_SKILL, "### Branch A: Goal / Large Undecomposed Task", "\n### ");
const PHASE_0 = slice(SUBAGENT_SKILL, "## Phase 0: Decomposition", "\n## ");

describe("stride-creating-tasks holds the parent_goal contract", () => {
  const RULES: Array<[string, string]> = [
    ["the identifier is sent, resolved on the token's board, and never parent_id", "**Send the identifier, never a database id, and never send `parent_id`.** The server resolves the identifier to a goal on the board your token belongs to."],
    ["only an open goal on the same board", "**The goal must be open and on the same board:** not archived, not Done, and not waiting for its `after_goal` result."],
    ["work and defect only, never on a goal create", "**`work` and `defect` tasks only.** Never send it when creating a goal"],
    ["ignored by the batch endpoint", "`POST /api/tasks/batch` ignores it everywhere."],
    ["it moves no existing task", "**Creation only.** It cannot move an existing task: `PATCH /api/tasks/:id` answers `422`"],
    ["moving an existing task stays a human's job", "To move an existing task to another goal, ask a human to do it in the board UI"],
    ["the assignee is not inherited", "**The goal's assignee is not inherited.**"],
    ["dependent new tasks use the returned identifiers", "send them in dependency order and use the identifier each response returns."],
    ["a refused value creates nothing", "returns `422` under `errors.parent_goal`, and nothing is created."],
    ["the field is not dropped to make the request pass", "Do not drop the field to make the request pass"],
    ["an older server's silent null is checked for", "**Check `parent_id` in the `201` response.**"],
    ["the example uses this port's agent name", '"agent_name": "OpenCode",'],
  ];

  for (const [name, rule] of RULES) {
    it(name, () => once(CONTRACT, rule));
  }

  it("the 422 table has its seven cases", () => {
    expect(CONTRACT.match(/^\| (Is|Matches|Names|Comes) /gm)?.length).toBe(7);
  });

  it("the field table, the checklist and the dependency rule agree with it", () => {
    once(TASKS_SKILL, "| `parent_goal` | string | Identifier of an open goal on this board");
    once(TASKS_SKILL, "or indices for tasks nested in the same goal create");
    once(TASKS_SKILL, "**Rule: Use indices only between tasks nested in the same goal create, identifiers everywhere else**");
  });
});

describe("the other skills point to parent_goal", () => {
  it("creating-goals asks first whether the goal exists", () => {
    once(GOALS_SKILL, "`POST /api/tasks` per task with `parent_goal` set to the goal's identifier, not a new goal");
    once(GOALS_SKILL, "it ignores `parent_goal`");
    once(GOALS_SKILL, "Does the goal already exist? Then stop here");
    once(GOALS_SKILL, "├─ Goal already exists? → POST /api/tasks per task with parent_goal, NOT a new goal");
  });

  it("an enriched task gets the field before it is sent", () => {
    once(ENRICHING_SKILL, "add `parent_goal` with the goal's identifier to the enriched fields before you send them");
  });

  it("decomposing an existing goal, or a task that has one, fills that goal", () => {
    once(PHASE_0, "send one `POST /api/tasks` per child with `parent_goal` set to the goal's identifier, in dependency order, replacing each array index in `dependencies` with the identifier the earlier response returned");
    once(PHASE_0, "A claimed task with a `parent_id` already has a goal, and its children join that goal");
    once(BRANCH_A, "Existing goal (or the task's own): one `parent_goal` create per child (`stride-creating-tasks`), never a goal object, which makes a second goal");
  });

  it("the decomposer is told whether the goal exists, and creates nothing", () => {
    once(PHASE_0, "- Whether the goal already exists (a claimed goal, or a claimed task with a `parent_id`)");
    once(BRANCH_A, "and whether the goal already exists; it returns the child tasks and creates nothing");
    once(DECOMPOSER, "The caller creates only the tasks, one at a time with `parent_goal`, and never sends the goal object");
  });

  it("the decomposer names a task outside its output by identifier", () => {
    once(DECOMPOSER, "Array indices [0, 1, 2] for tasks in this output, existing identifiers for any other task");
    once(DECOMPOSER, "outside this output**, including one already in the existing goal, using its identifier");
  });

  it("every index line in creating-goals says one goal create", () => {
    once(GOALS_SKILL, "Dependencies between tasks nested in one goal create use array indices");
    once(GOALS_SKILL, "Within one goal create, use position indices");
    once(GOALS_SKILL, "**Set dependencies** - Use indices [0, 1, 2] within one goal create");
  });

  it("the decomposer suggests separate goals, and keeps an existing goal whole", () => {
    once(DECOMPOSER, "create separate goals; a goal cannot contain another goal");
    once(DECOMPOSER, "tasks that belong to a goal that already exists all stay in it");
  });

  it("the workflow's flowchart and quick reference card create the children too", () => {
    once(WORKFLOW_SKILL, "Invoke task-decomposer (or manual) --> Create the children (Branch A) --> Claim first child");
    once(WORKFLOW_SKILL, "Invoke task-decomposer (or manual) → Create the children (Branch A) → Claim first child");
  });

  it("creating-goals limits indices to one goal create", () => {
    once(GOALS_SKILL, "When creating tasks nested in the SAME goal create, use array indices");
    once(GOALS_SKILL, "A task added later with `parent_goal` uses identifiers instead");
    once(GOALS_SKILL, "├─ Within one goal create → Use indices [0, 1, 2]");
  });

  it("Phase 0 does not skip a goal of any size, or a large work or defect task", () => {
    once(PHASE_0, "without a 25+ hour estimate, unless the type is `goal`");
    once(PHASE_0, "(already at implementation level), unless it is `large` with no child tasks or has a 25+ hour estimate");
  });
});

describe("the limits parent_goal does not lift are still stated", () => {
  it("the workflow allows joining at creation only", () => {
    once(LIMITS, "**Tasks cannot be reparented, and there is no DELETE endpoint.**");
    once(LIMITS, "A new task can join an open goal at creation: send `parent_goal` (`stride-creating-tasks`), never `parent_id`.");
    once(LIMITS, "To move an existing task between goals or remove it, ask a human to do it in the board UI.");
  });
});

describe("nothing states the old limit", () => {
  const FILES = ["skills", "agents", "commands", "docs"]
    .flatMap((dir) =>
      (readdirSync(join(ROOT, dir), { recursive: true }) as string[])
        .filter((f) => f.endsWith(".md"))
        .map((f) => join(dir, f)),
    )
    .concat("README.md", "AGENTS.md");

  const OLD = [
    "`parent_id` is creation-only",
    "cannot be added to an existing goal",
    "cannot add a task to an existing goal",
    "cannot attach a task to an existing goal",
    "create sub-goals",
    "Use indices for NEW tasks",
  ];

  for (const phrase of OLD) {
    it(`the old text is gone: ${phrase}`, () => {
      const found = FILES.filter((f) => read(f).toLowerCase().includes(phrase.toLowerCase()));
      expect(found).toEqual([]);
    });
  }

  it("no example sends a parent_id key", () => {
    expect(FILES.filter((f) => /"parent_id"\s*:/.test(read(f)))).toEqual([]);
  });
});
