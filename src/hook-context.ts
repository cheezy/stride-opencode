// What one plugin instance knows and shares between its parts: the project, the
// claimed task's env and the snapshot base. (W3381) One object per instance,
// never module state, so two instances cannot reach each other's task.
//
// `envCache` is REPLACED on a claim, on a rehydrate and after a review. Read it
// from the context where you need it, and never keep it in a variable across an
// await: the variable would go on naming the previous task.
import { readEnvCache } from "./capture";
import type { HeartbeatDeps } from "./heartbeat";
import type { HostOptions } from "./host-call";
import { maybeLiveReport, type SignalActivity } from "./session-signal";
import type { EnvCache } from "./stride-reply";
import { readInstalledVersion, versionText } from "./version-check";

export interface HookContext {
  readonly projectDir: string;
  readonly hookTimeoutsMs: HostOptions["hookTimeoutsMs"];
  readonly killGraceMs: number | undefined;
  envCache: EnvCache;
  // (D142) The trust-guard judgment for the snapshot base is resolved ONCE per
  // task window and memoized. The early after_doing capture (before the section
  // commands run) sees the pre-push origin refs, so it is authoritative for the
  // whole window — a later ## after_doing `git push` moving origin/main must
  // never make a correct base look stale and recompute it to HEAD (empty
  // snapshot). Reset on each before_doing claim (a new task window).
  snapBase: string | undefined;
  snapBaseDone: boolean;
  heartbeatDeps(): HeartbeatDeps;
  fireHeartbeat(activity?: SignalActivity): void;
  loadEnvCacheIfEmpty(): Promise<void>;
}

/**
 * The global fetch, looked up at each call, so that a fetch replaced after the
 * plugin started is the one used.
 */
export const lateFetch = ((...args: Parameters<typeof globalThis.fetch>) =>
  globalThis.fetch(...args)) as typeof globalThis.fetch;

/** Lets a post nobody waits for run on its own, whatever becomes of it. */
export function inBackground(start: () => Promise<unknown> | null): void {
  try {
    const pending = start();
    if (pending) pending.then(undefined, () => {});
  } catch {
    // never fatal
  }
}

// (W3253) The plugin's own version for the heartbeat's `client` field, read
// once. Null leaves `client` out of the body, as stride does.
function clientVersion(heartbeat: HostOptions["heartbeat"]): string | null {
  if (heartbeat && "pluginVersion" in heartbeat) return heartbeat.pluginVersion ?? null;
  try {
    const v = readInstalledVersion();
    return v ? versionText(v) : null;
  } catch {
    return null;
  }
}

export function createContext(options: HostOptions): HookContext {
  const { projectDir, heartbeat } = options;
  const pluginVersion = clientVersion(heartbeat);
  const ctx: HookContext = {
    projectDir,
    hookTimeoutsMs: options.hookTimeoutsMs,
    killGraceMs: options.killGraceMs,
    envCache: {},
    snapBase: undefined,
    snapBaseDone: false,

    heartbeatDeps: () => ({
      root: projectDir,
      env: heartbeat?.env ?? process.env,
      now: heartbeat?.now ?? Date.now,
      fetch: heartbeat?.fetch ?? lateFetch,
      timeoutMs: heartbeat?.timeoutMs,
      pluginVersion,
    }),

    // (W3253, port of stride W3188) Fire one heartbeat if one is due. Never
    // awaited and never throws: a heartbeat must not block, slow or fail a tool
    // call or a hook. It reads nothing from any tool call.
    // (W3265, port of stride W3261) With no claim it sends the session signal
    // instead; `activity` is passed only by the section runner, in-process.
    fireHeartbeat: (activity) => inBackground(() => maybeLiveReport(ctx.heartbeatDeps(), activity)),

    // (W1496) Lazily rehydrate the env cache from disk after a plugin restart.
    // Only fires when the in-memory cache is empty; a populated cache always
    // wins. Mirrors the bash hook's source-the-cache-every-invocation pattern.
    async loadEnvCacheIfEmpty() {
      if (Object.keys(ctx.envCache).length > 0) return;
      ctx.envCache = await readEnvCache(projectDir);
    },
  };
  return ctx;
}
