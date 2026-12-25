// The signal that this plugin's hooks are running (W3384). The skills tell an
// agent to run `printenv STRIDE_HOOKS_ACTIVE` before its first claim: a value
// means the plugin runs the .stride.md sections, and nothing means the agent
// must run them itself. A file could not say this, since one left by an earlier
// session would still be there when the plugin failed to load.
//
// ./v1 and ./v2 each set it from the hook that gives a shell command its
// environment, so it exists only in a command OpenCode starts while the hooks
// are registered.
import { readInstalledVersion, versionText, type PackageJsonReader } from "./version-check";

/** The variable's name. The skills, AGENTS.md and SECURITY.md spell it out too. */
export const HOOKS_ACTIVE_ENV = "STRIDE_HOOKS_ACTIVE";

/** Its value: the plugin's version, or "unknown". Never empty, which means that no hook runs. */
export function hooksActiveValue(readPackageJson?: PackageJsonReader): string {
  const version = readInstalledVersion(readPackageJson);
  return version ? versionText(version) : "unknown";
}
