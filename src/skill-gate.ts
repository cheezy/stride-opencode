/**
 * skill-gate.ts — TypeScript port of stride 1.10.0's stride-skill-gate.sh.
 *
 * Blocks direct activations of internal Stride sub-skills unless the
 * stride-workflow orchestrator wrote an activation marker at
 * <project>/.stride/.orchestrator_active
 *
 * Marker shape: {"session_id":"<id>","started_at":"<ISO8601-Z>","pid":<int>}
 * Marker is "fresh" if `started_at` is within the last 4 hours.
 *
 * Allow-pass conditions:
 *   - STRIDE_ALLOW_DIRECT=1 set in the environment
 *   - skill is stride-workflow itself (the orchestrator)
 *   - skill is not in the protected sub-skill list (non-Stride or unrelated)
 *   - marker exists, is parseable, and started_at is within 4h of now
 *
 * Block conditions return {decision:"block", reason:string}
 *   - skill is in the protected list AND marker is missing/stale/unparseable
 *   - a skill tool's call names no skill that can be read (W3382), so a host
 *     that moves the name to a new field cannot let every sub-skill through
 */

import { existsSync } from "node:fs";
import { join } from "node:path";
import { readTextFile, strideDirUsable } from "./state-file";

/**
 * Tool names that opencode (or other compatible hosts) may use to activate
 * an agent skill. {@link gateToolCall} lets every other tool through. Add tool
 * names here if opencode introduces new skill-activation tools.
 */
export const SKILL_ACTIVATION_TOOLS: ReadonlyArray<string> = [
  "skill",
  "activate_skill",
  "loadSkill",
  "load_skill",
];

/**
 * Stride sub-skills that the orchestrator dispatches internally. Direct
 * activation from a user prompt is blocked unless the orchestrator marker
 * is present and fresh.
 */
export const PROTECTED_SUB_SKILLS: ReadonlyArray<string> = [
  "stride-claiming-tasks",
  "stride-completing-tasks",
  "stride-creating-tasks",
  "stride-creating-goals",
  "stride-enriching-tasks",
  "stride-subagent-workflow",
];

/** The arguments that can hold a skill's name: `name` on OpenCode V1, `id` on V2, the rest on compatible hosts. */
const SKILL_NAME_FIELDS = ["name", "skill", "skillName", "skill_name", "id"] as const;

const UNREADABLE_SKILL_NAME =
  "Stride could not read which skill this call activates, so it was refused. " +
  "Pass the skill's `name`, or its `id` on OpenCode V2. " +
  "(Set STRIDE_ALLOW_DIRECT=1 to bypass.)";

/** Maximum age of a marker before it is treated as stale (4 hours, in ms). */
export const MARKER_FRESHNESS_MS = 4 * 60 * 60 * 1000;

/** Marker file path relative to the project root. */
export const MARKER_RELATIVE_PATH = ".stride/.orchestrator_active";

export type GateDecision = "allow" | { decision: "block"; reason: string };

export interface GateInput {
  /** The skill name being activated, e.g. "stride-claiming-tasks". May be plugin-namespaced (e.g. "stride:stride-claiming-tasks"). */
  skillName: string;
  /** Absolute path to the project root (where the .stride/ directory lives). */
  projectDir: string;
  /** Environment, used to check STRIDE_ALLOW_DIRECT. Defaults to process.env. */
  env?: NodeJS.ProcessEnv | Record<string, string | undefined>;
  /** Override the current time, in ms since epoch. Used in tests. */
  now?: number;
  /** Override file-existence/read functions for testing. */
  fs?: {
    existsSync: (path: string) => boolean;
    readFileSync: (path: string, encoding: BufferEncoding) => string;
  };
}

interface MarkerContent {
  session_id?: string;
  started_at?: string;
  pid?: number;
}

/**
 * Decide whether a skill activation should be allowed.
 *
 * Pure function: deterministic for fixed inputs and a fixed `now`. The
 * caller is responsible for detecting that the tool call is a skill
 * activation (e.g. checking `input.tool` against {@link SKILL_ACTIVATION_TOOLS})
 * and extracting the skill name from the model-generated arguments.
 */
export function gateSkillActivation(input: GateInput): GateDecision {
  const env = input.env ?? process.env;
  const now = input.now ?? Date.now();
  const fsImpl = input.fs ?? {
    existsSync: (path: string) => strideDirUsable(input.projectDir) && existsSync(path),
    readFileSync: readTextFile,
  };

  // Override: bypass entirely for plugin debugging or scripted CI.
  if (env.STRIDE_ALLOW_DIRECT === "1") {
    return "allow";
  }

  const skillName = (input.skillName ?? "").trim();
  if (!skillName) {
    return "allow";
  }

  // Strip optional plugin prefix for matching.
  const baseName = skillName.replace(/^stride:/, "");

  // Orchestrator itself: always allowed.
  if (baseName === "stride-workflow") {
    return "allow";
  }

  // Non-Stride skill: allowed silently.
  if (!PROTECTED_SUB_SKILLS.includes(baseName)) {
    return "allow";
  }

  // Marker check.
  const markerPath = join(input.projectDir, MARKER_RELATIVE_PATH);

  if (!fsImpl.existsSync(markerPath)) {
    return {
      decision: "block",
      reason:
        `Stride sub-skill '${skillName}' can only be activated from inside ` +
        `stride:stride-workflow. Activate stride:stride-workflow first; the ` +
        `orchestrator will dispatch this skill at the appropriate phase. ` +
        `(Set STRIDE_ALLOW_DIRECT=1 to bypass.)`,
    };
  }

  let markerContent: MarkerContent;
  try {
    const raw = fsImpl.readFileSync(markerPath, "utf8");
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object") {
      return {
        decision: "block",
        reason:
          "Stride orchestrator marker is unparseable (not an object). " +
          "Re-activate stride:stride-workflow to refresh.",
      };
    }
    markerContent = parsed as MarkerContent;
  } catch {
    return {
      decision: "block",
      reason:
        `Stride orchestrator marker at '${markerPath}' is unparseable. ` +
        `Re-activate stride:stride-workflow to refresh.`,
    };
  }

  const startedAt = markerContent.started_at;
  if (!startedAt || typeof startedAt !== "string") {
    return {
      decision: "block",
      reason:
        "Stride orchestrator marker is invalid (missing or empty " +
        "started_at). Re-activate stride:stride-workflow to refresh.",
    };
  }

  const startedMs = Date.parse(startedAt);
  if (Number.isNaN(startedMs)) {
    return {
      decision: "block",
      reason:
        `Stride orchestrator marker has unparseable started_at ` +
        `('${startedAt}'). Re-activate stride:stride-workflow to refresh.`,
    };
  }

  const ageMs = now - startedMs;
  if (ageMs < 0 || ageMs > MARKER_FRESHNESS_MS) {
    const ageSec = Math.floor(ageMs / 1000);
    const maxSec = Math.floor(MARKER_FRESHNESS_MS / 1000);
    return {
      decision: "block",
      reason:
        `Stride orchestrator marker is stale or in the future ` +
        `(age ${ageSec}s; max ${maxSec}s). Re-activate ` +
        `stride:stride-workflow to refresh.`,
    };
  }

  return "allow";
}

/**
 * Given a tool call's name and arguments, decide whether to allow it. Returns
 * "allow" for non-skill-activation tools or skills that aren't in the
 * protected list.
 *
 * Every field that can hold the name is checked, because which one the host
 * uses is not known here: `name` on OpenCode V1, `id` on V2. A call that names
 * two skills is refused when either is refused. A call that names none is
 * refused too: neither host can load a skill from it.
 */
export function gateToolCall(
  toolName: string,
  toolArgs: unknown,
  projectDir: string,
  env: NodeJS.ProcessEnv | Record<string, string | undefined> = process.env,
  now?: number,
): GateDecision {
  if (!SKILL_ACTIVATION_TOOLS.includes(toolName)) {
    return "allow";
  }

  const args = (toolArgs ?? {}) as Record<string, unknown>;
  const names = SKILL_NAME_FIELDS.map((field) => args[field]).filter(
    (value): value is string => typeof value === "string" && value.trim() !== "",
  );
  if (names.length === 0 && env.STRIDE_ALLOW_DIRECT !== "1") {
    return { decision: "block", reason: UNREADABLE_SKILL_NAME };
  }

  for (const skillName of names) {
    const decision = gateSkillActivation({ skillName, projectDir, env, now });
    if (decision !== "allow") return decision;
  }
  return "allow";
}
