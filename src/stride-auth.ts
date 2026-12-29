/**
 * (D604, a port of stride D600) The one reader of `.stride_auth.md`. Every request this
 * plugin makes takes its address and its token from here, together, and never
 * from the text of a command or from the environment: a command can name any
 * server, and the token would go there.
 *
 * SECURITY CONTRACT. The token has exactly ONE permitted destination: the value
 * of an `Authorization: Bearer` header. It must never be logged, written to
 * disk, placed in an injected message or an Error, or included in any
 * diagnostic. So this module logs nothing and never throws: whatever it cannot
 * use is "no credentials", and the caller then sends nothing.
 */

import * as path from "node:path";

import { readTextFile } from "./state-file";

export const STRIDE_AUTH_FILE = ".stride_auth.md";

export interface StrideAuth {
  url: string;
  token: string;
}

const API_URL_LABEL = "**API URL:**";

/**
 * A LITERAL substring test, never a regex. The file may also carry a
 * `**Local API Token:**` line, and the production token is the one the fleet
 * uses. `**API Token:**` does not occur inside `**Local API Token:**` — the
 * `**` must be immediately followed by `API` — so the literal selects
 * correctly regardless of which line comes first.
 */
const API_TOKEN_LABEL = "**API Token:**";

/**
 * The whole written address, up to its closing backtick, or to a space or
 * bracket when it has none. It is checked after, never cut at the first odd
 * character: `https://evil.example@www.example.com` cut at the `@` would send
 * the token to evil.example.
 */
const URL_TEXT = /`(https?:\/\/[^`]*)|(https?:\/\/[^`<>)"\s]+)/;
const URL_SHAPE = /^https?:\/\/[A-Za-z0-9._:-]+(\/[A-Za-z0-9._/-]*)?$/;
/** Plain http would show the token to the network, so only this computer. */
const LOOPBACK_HTTP = /^http:\/\/(localhost|127\.0\.0\.1)(:[0-9]+)?(\/[A-Za-z0-9._/-]*)?$/;
/** No CR or LF can reach a header. */
const TOKEN_SHAPE = /^[A-Za-z0-9._~+/=-]+$/;

function usableUrl(url: string): boolean {
  if (!URL_SHAPE.test(url)) return false;
  return url.startsWith("https://") || LOOPBACK_HTTP.test(url);
}

/** The first match on a line carrying `label`, as the shell's `head -n 1`. */
function firstOn(lines: string[], label: string, re: RegExp): string {
  for (const line of lines) {
    const m = line.includes(label) ? re.exec(line) : null;
    if (m) return m[1] ?? m[2] ?? "";
  }
  return "";
}

/**
 * The address (without a trailing slash) and token from `<root>/.stride_auth.md`,
 * or null unless both are there and usable. Never throws.
 */
export function readAuth(root: string): StrideAuth | null {
  let text: string;
  try {
    text = readTextFile(path.join(root, STRIDE_AUTH_FILE));
  } catch {
    return null;
  }
  const lines = text.split("\n");
  const url = firstOn(lines, API_URL_LABEL, URL_TEXT).replace(/\/$/, "");
  const token = firstOn(lines, API_TOKEN_LABEL, /`([^`]+)`/);
  return usableUrl(url) && TOKEN_SHAPE.test(token) ? { url, token } : null;
}
