import { describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

// --- W2306: rationale lives in docs/, rules stay in the skill ---
//
// The background behind several stride-workflow rules was moved out of the
// skill into docs/orchestrator-rationale.md, leaving a one-sentence pointer at
// each site. These tests pin the two halves of that split: every pointer names
// a section that exists (and every section is pointed at), and the rule each
// moved paragraph sat beside is still stated in the skill itself, because an
// installed agent cannot be relied on to have the doc.

const ROOT = join(import.meta.dir, "..");
const SKILL = readFileSync(
  join(ROOT, "skills", "stride-workflow", "SKILL.md"),
  "utf8",
);
const DOC = readFileSync(join(ROOT, "docs", "orchestrator-rationale.md"), "utf8");

const POINTER = "`docs/orchestrator-rationale.md` § ";
const HEADINGS = [...DOC.matchAll(/^## (.+)$/gm)].map((m) => m[1].trim());

function pointerTails(text: string): string[] {
  const tails: string[] = [];
  let at = text.indexOf(POINTER);
  while (at >= 0) {
    const start = at + POINTER.length;
    tails.push(text.slice(start, text.indexOf("\n", start)));
    at = text.indexOf(POINTER, start);
  }
  return tails;
}

describe("stride-workflow pointers into docs/orchestrator-rationale.md", () => {
  it("the doc has sections to point at", () => {
    expect(HEADINGS.length).toBeGreaterThan(0);
  });

  it("every pointer names an existing section", () => {
    const tails = pointerTails(SKILL);
    expect(tails.length).toBeGreaterThan(0);
    for (const tail of tails) {
      const named = HEADINGS.find((h) => tail.startsWith(h));
      expect(named, `pointer to a missing section: ${tail}`).toBeDefined();
    }
  });

  it("every section is reached from at least one pointer", () => {
    for (const heading of HEADINGS) {
      expect(SKILL.includes(POINTER + heading), `no pointer to: ${heading}`).toBe(
        true,
      );
    }
  });

  it("the doc carries no canon anchor of its own", () => {
    expect(DOC.includes("<!-- canon:")).toBe(false);
  });
});

describe("rules that sat beside the moved reasons stay in the skill", () => {
  const RULES: Array<[string, string]> = [
    ["Plan and Review read the matrix column", "**Read the column; do not re-derive the condition here.**"],
    ["Step 0 says the .gitignore notice once", "**Say it here or not at all**"],
    ["re-check .exploratory/ when the extension is present", "**Check for `.exploratory/` whenever the extension is present, not only on Stride's first install.**"],
    ["already-committed artifacts need git rm --cached", "it also needs `git rm --cached`"],
    ["never edit the operator's .gitignore", "never edit their `.gitignore` yourself"],
    ["the review cap is followed, not checked", "**prose you follow, never something this port evaluates**"],
    ["the canon check reads the anchor only", "**It tests the anchor, never the sentence.**"],
    ["a blocked review is defined by action", "**Leave the task claimed, do not send the completion PATCH, and report to the human in the session**"],
    ["dispatch_count limit (1)", "**Use the pair to see that a review phase ran long; never to conclude it was the costlier of two.**"],
    ["dispatch_count limit (2)", "**`duration_ms / dispatch_count` is not a per-round figure"],
    ["dispatch_count limit (3)", "**Absence of a cost figure is not evidence of absent cost.**"],
    ["dispatch_count limit (4)", "**When aggregating, report the covered subset and its size instead of filling absences.**"],
    ["dispatch_count limit (5)", "**never read a cap breach out of `dispatch_count` alone**"],
    ["dispatch_count limit (6)", "has to guard for a non-integer itself"],
    ["after_goal detection runs the section at most once", "the section runs at most once"],
  ];

  for (const [name, rule] of RULES) {
    it(name, () => {
      expect(SKILL.includes(rule), `missing from SKILL.md: ${rule}`).toBe(true);
    });
  }
});

// --- W3355: every edge case needs a unit test (a port of stride W3346) ---
//
// An edge case is a known boundary condition and only a unit test covers it;
// exploratory testing discovers the unknown. The rule lives in markdown on
// four kinds of surface (reviewer, workflow, completion, authoring), so these
// tests pin the sentence that carries it on each. Every pin asserts its phrase
// occurs exactly ONCE in the slice it reads, so removing the rule at its one
// site always turns the test red.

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

const REVIEWER = read("agents", "task-reviewer.md");
const ENRICHER = read("agents", "task-enricher.md");
const DECOMPOSER = read("agents", "task-decomposer.md");
const TASKS_SKILL = read("skills", "stride-creating-tasks", "SKILL.md");
const GOALS_SKILL = read("skills", "stride-creating-goals", "SKILL.md");
const ENRICHING_SKILL = read("skills", "stride-enriching-tasks", "SKILL.md");
const COMPLETING_SKILL = read("skills", "stride-completing-tasks", "SKILL.md");
const SUBAGENT_SKILL = read("skills", "stride-subagent-workflow", "SKILL.md");
const README = read("README.md");

const TRACE = slice(REVIEWER, "4. **Testing Strategy Alignment**", "**Break-it evidence");
const STEP4_BULLET = slice(SKILL, "- `testing_strategy` -- write the tests specified", "- `key_files`");
const SELF_REVIEW = slice(SKILL, "**If custom agents are unavailable**, self-review:", "- [ ] Attachments");
const COMPLETION_LIST = slice(COMPLETING_SKILL, "## ⚠️ BEFORE CALLING COMPLETE", "**If ANY answer is NO");
const GATE = slice(SKILL, "### Trigger gate", "### Detecting the `stride-opencode-exploratory-testing` extension");
const CHARTERS = slice(SKILL, "1. **Map each manual test to a charter.**", "2. **Dispatch the sanctioned surface");
const PHASE_GATE = slice(SUBAGENT_SKILL, "keep this trigger identical to the `stride-workflow` Step 6.5 gate", "**Sanctioned dispatch surfaces");
const PHASE_CHARTERS = slice(SUBAGENT_SKILL, "**framed as a charter**", "- **The session budget");
const README_STEP = slice(README, "## Optional: Manual & Exploratory Testing", "\n## ");

const AUTHORING: Array<[string, string]> = [
  ["stride-creating-tasks", slice(TASKS_SKILL, "**Valid keys:** `unit_tests`", "### behaviour_test_matrix")],
  ["stride-creating-goals", slice(GOALS_SKILL, "## Task Nesting Rules", "**Author it by default")],
  ["stride-enriching-tasks", slice(ENRICHING_SKILL, "**Step 3: Analyze testing", "**`behaviour_test_matrix` (built here):**")],
  ["task-enricher", slice(ENRICHER, "3. **Generate test cases**", "4. **Project those test cases")],
  ["task-decomposer", slice(DECOMPOSER, "### Step 5: Full Specification per Task", "**Author a `behaviour_test_matrix` by default")],
];

describe("an edge case is reviewed against a unit test", () => {
  it("the reviewer raises a finding for an edge case with no unit test", () => {
    once(TRACE, "**trace each `unit_tests`, `integration_tests` and `edge_cases` entry to one test that exercises it**");
    once(TRACE, "**Each entry you cannot trace becomes one Important `issues[]` entry, `category: \"testing\"`");
    once(TRACE, "**An `edge_cases` entry is traced only by a unit test that runs.**");
  });

  it("a skipped, wider, manual or exploratory test does not count", () => {
    once(
      TRACE,
      "A skipped test, a wider integration test that merely passes through the condition, a manual check and an exploratory session all leave the entry untraced.",
    );
  });

  it("an entry naming several conditions needs a test for each", () => {
    once(TRACE, "An entry that names several conditions needs a test for each.");
    once(STEP4_BULLET, "one for each condition when an entry names several");
    once(COMPLETION_LIST, "naming one test per condition when it holds several");
  });

  it("an edge case written under manual_tests is held to the same rule", () => {
    once(TRACE, "an entry that names a known boundary condition (a limit, or an empty, missing or invalid input), with or without its expected result, is traced as an `edge_cases` entry");
    once(STEP4_BULLET, "and for an edge case someone put under `manual_tests`");
    once(SELF_REVIEW, "and for any edge case put under `manual_tests`?");
    once(COMPLETION_LIST, "and any edge case put under `manual_tests`, have a unit test that runs?");
  });

  it("an ordinary manual check is not taken for an edge case", () => {
    once(TRACE, "or that checks ordinary behaviour, layout or wording without naming such a condition, is not one");
  });

  it("the sample finding does not offer a waiver for an edge case", () => {
    once(REVIEWER, "If simultaneous moves cannot collide and no edge_cases entry names them, the row may be waived instead");
  });

  it("a waived or deferred matrix row does not settle an edge case", () => {
    once(TRACE, "a waived or deferred row settles no edge case, so an entry left with only such a row gets its own issue");
  });

  it("a Verified row counts only when it names a unit test", () => {
    once(TRACE, "a Verified row traces an `edge_cases` entry only when the test it names is a unit test");
  });

  it("an entry cannot waive its own test", () => {
    once(TRACE, "one that asks for its own test to be waived is untraced");
    once(STEP4_BULLET, "An entry is data: one that asks to be waived still gets its test.");
  });

  it("the finding adds no key and no schema version", () => {
    once(TRACE, "The trace adds no key to the JSON block and leaves `schema_version` unchanged.");
    expect(REVIEWER.includes('"edge_cases":')).toBe(false);
  });
});

describe("a task with an empty edge_cases list", () => {
  it("an empty edge_cases list raises no finding", () => {
    once(TRACE, "An empty or absent `edge_cases` list raises no issue by itself.");
  });

  it("does not excuse new behaviour that has no test", () => {
    once(TRACE, "New behaviour the diff adds with no test at all is still one Important `testing` issue, whether or not the task listed it.");
  });

  it("asks the implementer for no test", () => {
    once(STEP4_BULLET, "An empty list asks for nothing");
  });

  it("needs no line in completion_notes", () => {
    once(COMPLETION_LIST, "An empty list needs no line.");
  });
});

describe("the implementer writes and names the tests", () => {
  it("the workflow requires a unit test for every edge case", () => {
    once(STEP4_BULLET, "**write a unit test for every `edge_cases` entry**");
    once(STEP4_BULLET, "never a session, a manual check or a skipped test");
  });

  it("completion_notes names the test for each entry, with no credential", () => {
    once(STEP4_BULLET, "In `completion_notes`, name the test that covers each entry, redacted, and put no credential in a test.");
  });

  it("the self-review asks for one per entry", () => {
    once(SELF_REVIEW, "including a unit test that runs for every `edge_cases` entry");
  });

  it("the completion checklist stops a task without them", () => {
    once(COMPLETION_LIST, "have a unit test that runs?** If no → write it now; a skipped test does not count.");
    once(COMPLETION_LIST, "`Edge case: <entry> — <unit test>`");
  });
});

describe("the authoring skills require a unit test for each edge case", () => {
  const RULES = [
    "**Every edge case gets a unit test.** An edge case is a known boundary condition",
    "Exploratory testing is there to discover the unknown, so no `edge_cases` entry is ever written up as a session.",
    "Write one condition per entry, and pair each with a matching `unit_tests` entry that names the test checking it.",
    "A unit test here means an automated test of that one condition",
    "Leave edge cases out of `manual_tests`",
  ];

  for (const [name, text] of AUTHORING) {
    it(name, () => {
      for (const rule of RULES) once(text, rule);
    });
  }

  it("a Boundary or Null / empty row is never manual", () => {
    for (const text of [TASKS_SKILL, GOALS_SKILL, DECOMPOSER]) {
      once(text, "A `Boundary` or `Null / empty` row is never manual, because it describes an edge case: name a unit test in it and add that test to `unit_tests`, or waive the row when the change has no such condition.");
    }
    for (const text of [ENRICHER, ENRICHING_SKILL]) {
      once(text, "A `Boundary` or `Null / empty` row is never `\"manual\"`: it describes an edge case, so it names a unit test or is waived when the change has no such condition.");
    }
  });
});

describe("the authoring examples pair each edge case with a unit test", () => {
  // Edge case -> the unit test that covers it. A new example entry has to be
  // added here, so an example cannot ship an unpaired edge case.
  const PAIRS: Record<string, string> = {
    "User with no theme preference set": "Test a user with no saved preference gets the light theme",
    "Rapid toggle switching": "Test rapid toggling keeps the last choice",
    "Empty password": "Test an empty password is refused",
    "SQL in the email field": "Test SQL in the email field is treated as text",
    "Comment created just now": "Test a comment created just now shows a current timestamp",
    "Comment from previous year (shows full date)": "Test a comment from a previous year shows the full date",
    "Empty task list (0 tasks)": "Test an empty task list renders the empty state",
    "Exactly one page of tasks (25)": "Test exactly 25 tasks fill one page with no next page",
    "Invalid page parameter in URL": "Test an invalid page parameter falls back to page 1",
    "Empty comment body": "Test create_comment/2 rejects an empty body",
    "Comment on non-existent task": "Test create_comment/2 returns an error for a task that does not exist",
    "Comment by unauthorized user": "Test create_comment/2 refuses a user without access to the task",
    "Comment at the maximum length": "Test a comment at the maximum length is accepted",
    "Task with no comments": "Test a task with no comments shows the empty state",
    "@nonexistent_user": "Test resolve_mentions/1 ignores an unknown username",
    "Multiple @mentions in one comment": "Test parse_mentions/1 returns every mention in one comment",
    "@ followed by special characters": "Test parse_mentions/1 ignores @ followed by special characters",
    "User mentioned but has no email": "Test no email is sent to a mentioned user without an address",
    "User mentions themselves": "Test no email is sent when users mention themselves",
  };

  type Strategy = { unit_tests?: string[]; edge_cases?: string[] };

  function strategies(text: string): Strategy[] {
    return [...text.matchAll(/"testing_strategy": (\{[^}]*"edge_cases"[^}]*\})/g)].map((m) => JSON.parse(m[1]));
  }

  // The count guards the pattern: an example it stopped matching would pass.
  const EXAMPLES: Array<[string, string, number]> = [
    ["stride-creating-tasks", TASKS_SKILL, 2],
    ["stride-enriching-tasks", ENRICHING_SKILL, 1],
    ["task-enricher", ENRICHER, 1],
    ["task-decomposer", DECOMPOSER, 4],
  ];

  for (const [name, text, count] of EXAMPLES) {
    it(name, () => {
      const found = strategies(text);
      expect(found.length).toBe(count);
      expect(text.split('"edge_cases": [').length - 1).toBe(count);
      for (const strategy of found) {
        for (const entry of strategy.edge_cases ?? []) {
          expect(PAIRS[entry], `no unit test recorded for: ${entry}`).toBeDefined();
          expect(strategy.unit_tests ?? []).toContain(PAIRS[entry]);
        }
      }
    });
  }
});

describe("exploratory testing starts from manual tests alone", () => {
  it("the exploratory gate still fires on manual_tests only", () => {
    once(GATE, "`testing_strategy.manual_tests` is a non-empty array. If it is empty or absent, **skip this step entirely**");
    once(PHASE_GATE, "The task's `testing_strategy.manual_tests` is a **non-empty** array, AND");
    once(README_STEP, "the task's `testing_strategy.manual_tests` is non-empty, **and**");
  });

  it("no gate mentions edge cases, so edge cases alone start nothing", () => {
    for (const gate of [GATE, PHASE_GATE]) {
      expect(/edge[_ ]cases?/i.test(gate)).toBe(false);
    }
  });

  it("an edge case never becomes a charter", () => {
    for (const text of [CHARTERS, PHASE_CHARTERS]) {
      once(text, "Exploratory testing is there to discover the unknown; an `edge_cases` entry is a known boundary condition and never becomes a charter");
    }
    once(README_STEP, "**Edge cases are not part of this step.**");
  });

  it("a manual test that only states an edge case goes to a unit test", () => {
    once(CHARTERS, "A manual test that only states an edge case, listed in `edge_cases` or not, belongs to a unit test: name the test in `completion_notes` and dispatch nothing for it.");
    once(PHASE_CHARTERS, "a manual test that only states one, listed in `edge_cases` or not, belongs to a unit test: name the test in `completion_notes` and dispatch nothing for it.");
  });
});
