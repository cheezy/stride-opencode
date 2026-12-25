// The plugin and the helpers the tests import. ./plugin is the entry
// package.json names; the default export stays here too for an opencode.json
// that names src/index.ts by path.
export { default } from "./plugin";
export { StridePlugin } from "./v1";
export {
  coerceOutputText,
  extractCommand,
  extractSessionId,
  extractToolArgs,
  extractToolName,
  hasTextOutput,
  isStrideApiCall,
  responseHasAfterGoal,
} from "./v1";
export { detectHook, taskIdFromCommand } from "./stride-command";
export {
  canonicalBelongsToCompletion,
  claimHookEnv,
  extractEnvFromResponse,
  extractHookEnvFromResponse,
  loopStateFieldsFrom,
  peelPayloadRoot,
  taskDataFrom,
} from "./stride-reply";
export { parseStrideMd, buildCommandList, buildCommandList as filterCommands, type HookName } from "./parser";
export { gateSkillActivation, gateToolCall, SKILL_ACTIVATION_TOOLS, PROTECTED_SUB_SKILLS } from "./skill-gate";
export {
  captureChangedFiles,
  resolveSnapshotBase,
  extractApiBase,
  extractToken,
  resolveStrideApiUrl,
  resolveStrideApiToken,
  putChangedFiles,
  taskSkipsDiffUpload,
  recordDiffUploadState,
  readDiffUploadState,
  markDiffUploadUnresolved,
  writeEnvCache,
  readEnvCache,
  clearEnvCache,
  writeCanonicalResponse,
  readCanonicalResponse,
  getAfterGoalStatus,
  ENV_CACHE_FILE,
  CANONICAL_RESPONSE_FILE,
  LOOP_STATE_FILE,
  clearLoopState,
  writeLoopState,
  loopStateSafe,
  completedAtNow,
  type LoopStateRecord,
  AUTH_FILE,
  TRUNC_MARKER,
  BIN_PLACEHOLDER,
  MAX_LINES,
  type ChangedFile,
  type AfterGoalStatus,
} from "./capture";
export {
  executeHookCommands,
  resolveHookTimeoutMs,
  HOOK_TIMEOUTS_MS,
  KILL_GRACE_MS,
  TIMEOUT_EXIT_CODE,
  type HookResult,
  type CommandOutput,
  type ExecOptions,
} from "./hook-exec";
export {
  writeTaskFile,
  removeTaskFile,
  taskFileStem,
  taskFilePath,
  TASK_FILE_IDENTIFIER,
  TASK_FILE_STRING_ID,
} from "./task-file";
export {
  CLAIM_WARNING,
  readClaimOutput,
  topLevelObjects,
  type ClaimOutput,
  type ClaimOutputKind,
  type TopLevelObject,
} from "./claim-reply";
export {
  downloadAttachments,
  removeAttachments,
  sanitiseAttachmentName,
  ATTACHMENT_FILE_BYTES,
  ATTACHMENT_MAX_FILES,
  ATTACHMENT_TOTAL_BYTES,
  ATTACHMENT_BUDGET_SECONDS,
} from "./attachments";
