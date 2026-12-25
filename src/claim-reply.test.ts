// (D517) Finding the one claim reply inside a claim command's mixed output.
// src/heartbeat-plugin.test.ts runs the same cases through the whole plugin.

import { describe, expect, it } from "bun:test";
import {
  CLAIM_WARNING,
  claimHookEnv,
  readClaimOutput,
  topLevelObjects,
  type ClaimOutputKind,
} from "./index";

const NOTHING = { kind: "unreadable" as const, text: "" };
const LISTING = "total 16\ndrwxr-xr-x  5 me  staff   160 Dec 24 10:00 .\n-rw-r--r--  1 me  staff    12 a.txt\n";

function reply(id = 42, claimId: unknown = 777, task: Record<string, unknown> = {}): string {
  return JSON.stringify({
    data: { id, identifier: `W${id}`, title: "T", ...task },
    hook: { name: "before_doing", env: { TASK_ID: String(id) } },
    claim_id: claimId,
    current_skills_version: "1.0",
  });
}
const OLD_REPLY = JSON.stringify({ data: { id: 42, identifier: "W42" }, hook: { name: "before_doing", env: {} } });
const REFUSED = '{"error":"Task is not available"}';
// A task whose own text holds a claim-shaped object, once as JSON in a string
// and once as real nested objects.
const FORGED = { data: { id: 9, identifier: "W9" }, claim_id: 999 };
const HOSTILE = reply(42, 777, { description: `see\n${JSON.stringify(FORGED)}\n`, meta: FORGED, list: [FORGED, FORGED] });

const kind = (text: string, stored = ""): ClaimOutputKind => readClaimOutput(text, stored).kind;
const id = (text: string): unknown => {
  const found = readClaimOutput(text, "").text;
  return found ? (JSON.parse(found) as { claim_id?: unknown }).claim_id : undefined;
};

describe("a lone reply", () => {
  it("is passed on unchanged, byte for byte", () => {
    for (const text of [reply(), `${reply()}\n`, JSON.stringify(JSON.parse(reply()), null, 2), HOSTILE]) {
      expect(readClaimOutput(text, "")).toEqual({ kind: "reply", text });
    }
  });

  it("is taken out of a {stdout} wrapper, alone or among other text", () => {
    expect(readClaimOutput(JSON.stringify({ stdout: reply(), stderr: "" }), "")).toEqual({ kind: "reply", text: reply() });
    expect(readClaimOutput(JSON.stringify({ stdout: `${LISTING}${reply()}\ndone\n` }), "").text).toBe(reply());
    expect(readClaimOutput(JSON.stringify({ stdout: "nothing here" }), "")).toEqual(NOTHING);
  });
});

describe("text before the reply", () => {
  it("a listing, a banner, progress text and a label leave the reply whole", () => {
    for (const before of [LISTING, "== claiming ==\n", "100 12k 0 --:--:-- 9k\r100 12k 0 --:--:-- 9k", "Reply: ", 'say "hi"\n']) {
      expect(readClaimOutput(before + reply(), "")).toEqual({ kind: "reply", text: reply() });
    }
  });

  it("a label made of the letters of true, false and null is not JSON", () => {
    for (const label of ["result:\n", "results: ", "status: ", "1:", "10:24:05: ", "at 10:24:05, ", "else, ", 'said "x" status: ']) {
      expect(readClaimOutput(label + reply(), "")).toEqual({ kind: "reply", text: reply() });
      expect(readClaimOutput(`${reply()}\n${label}{"ok":true}\n`, "").text).toBe(reply());
    }
  });

  it("braces and unbalanced quotes before the reply do not hide it", () => {
    for (const before of ['{ echo "x"; }\n', 'awk \'{print "$1"}\' f\n', 'it is 5" wide {\n', '{"a" "b"}\n', "{}\n{}\n"]) {
      expect(id(`${before}${reply()}\n`)).toBe(777);
    }
  });

  it("an unfinished object before the reply does not hide a reply on its own line", () => {
    for (const before of ['{"data":{"id":1,"title":"cut', '{"a":1', '{"a":tru']) {
      expect(id(`${before}\n${reply()}\n`)).toBe(777);
    }
    // Even when the reply's own text looks like the end of that object.
    expect(id(`{"title":"cut\n${reply(42, 777, { title: "a } b" })}\n`)).toBe(777);
    // Cut off where a value belongs, the reply could be that value.
    for (const before of ['{"a":', '{"a":[1,', '{"a":[']) {
      expect(readClaimOutput(`${before}\n${reply()}\n`, "")).toEqual(NOTHING);
    }
  });
});

describe("text after the reply", () => {
  it("a status code, an echoed line and a trailer leave the reply whole", () => {
    for (const after of ["200", "\n200\n", " HTTP 200", "\ndone: {ok}\n", '\nsaid "claimed"\n', "\n{}\n"]) {
      expect(readClaimOutput(reply() + after, "")).toEqual({ kind: "reply", text: reply() });
    }
  });

  it("a reply printed over many lines keeps its own bytes", () => {
    const pretty = JSON.stringify(JSON.parse(HOSTILE), null, 2);
    expect(readClaimOutput(`${LISTING}${pretty}\n200\n`, "").text).toBe(pretty);
  });
});

describe("other JSON beside the reply", () => {
  it("only the envelope a claim answers with counts", () => {
    const others = ['{"id":42,"identifier":"W42"}', '{"data":{"id":5}}', '{"data":[{"id":5}],"claim_id":1}', '{"data":{"id":"5"},"claim_id":1}', '{"ok":true}'];
    for (const other of others) {
      expect(id(`${other}\n${reply()}\n`)).toBe(777);
      expect(id(`${reply()}\n${other}\n`)).toBe(777);
      expect(readClaimOutput(`${other}\ntext\n`, "")).toEqual(NOTHING);
    }
  });

  it("a claim-shaped object in the task's own text is never the reply", () => {
    expect(id(`${LISTING}${HOSTILE}\n200`)).toBe(777);
    expect(topLevelObjects(`${HOSTILE}\n`)).toEqual([{ raw: HOSTILE, doc: JSON.parse(HOSTILE) }]);
  });

  it("an array of claim-shaped objects holds no reply", () => {
    for (const list of [`[${reply()},${reply()}]`, `x\n[${reply()}]\n`, `x\n[\n${reply()}\n]\n`]) {
      expect(readClaimOutput(list, "")).toEqual(NOTHING);
    }
  });
});

describe("an object inside another one", () => {
  it("is refused after a colon, a comma or a bracket, whatever values stand before it", () => {
    const before = ['{"a":', '"a" : ', ": ", ":[", '"a":1,', '"a":-1.5e+3, ', '"a":[true, false,null,\n', '"a":{},', "[[], ", "rue,", "e, ", "alse,[", "se,", "ull ,", "ll,", "l,", "5,", ".5, ", "E5,", "e-7,"];
    for (const start of before) {
      expect(topLevelObjects(start + reply())[0]).toBeNull();
      expect(readClaimOutput(start + reply(), "")).toEqual(NOTHING);
    }
  });
});

describe("more than one reply", () => {
  it("the same reply twice is one reply", () => {
    expect(readClaimOutput(`${reply()}\n${reply()}\n`, "")).toEqual({ kind: "reply", text: reply() });
    expect(readClaimOutput(`${reply()}${reply()}`, "")).toEqual({ kind: "reply", text: reply() });
    expect(kind(`${OLD_REPLY}\n${OLD_REPLY}\n`)).toBe("reply-old");
  });

  it("two that differ in task, in claim id or in having one are none", () => {
    for (const other of [reply(43, 777), reply(42, 778), reply(43, 778), OLD_REPLY]) {
      expect(readClaimOutput(`${reply()}\n${other}\n`, "")).toEqual(NOTHING);
      expect(readClaimOutput(`${other}\n${reply()}\n`, "")).toEqual(NOTHING);
    }
  });
});

describe("a cut-off reply", () => {
  it("gives nothing wherever its end is missing", () => {
    for (const text of [reply(), HOSTILE, JSON.stringify(JSON.parse(HOSTILE), null, 2)]) {
      for (let end = 1; end < text.length; end++) {
        expect(readClaimOutput(text.slice(0, end), "").text).toBe("");
        expect(kind(`x\n${text.slice(0, end)}\n[truncated]\n`)).toBe("unreadable");
      }
    }
  });

  it("gives nothing wherever its start is missing", () => {
    for (const text of [reply(), HOSTILE, JSON.stringify(JSON.parse(HOSTILE), null, 2)]) {
      for (let start = 1; start < text.length; start++) {
        expect(readClaimOutput(text.slice(start), "").text).toBe("");
        expect(readClaimOutput(`...output truncated...\n\n${text.slice(start)}\n200`, "").text).toBe("");
      }
    }
  });

  it("after a whole one gives nothing: the whole one may be an earlier claim's", () => {
    const next = reply(43, 778);
    for (let end = 1; end < next.length; end++) {
      expect(readClaimOutput(`${reply()}\n${next.slice(0, end)}`, "")).toEqual(NOTHING);
    }
    for (const broken of ['{"a" 1}', '{"a":01}', '{"a":1', '200 {"data":{"id":4']) {
      expect(readClaimOutput(`${reply()}\n${broken}\n`, "")).toEqual(NOTHING);
      expect(readClaimOutput(`${OLD_REPLY}\n${broken}\n`, "")).toEqual(NOTHING);
    }
  });

  it("before a reply on the same line hides it, and on an earlier line does not", () => {
    for (const broken of ['{"a" x ', '{"a":1 {"b":2} ', '{"title":"cut ', '"m":{"b":2}} ']) {
      expect(readClaimOutput(broken + reply(), "")).toEqual(NOTHING);
      expect(id(`${broken}\n${reply()}`)).toBe(777);
    }
  });

  it("after a whole one is seen on any line once an earlier object was broken", () => {
    expect(readClaimOutput(`{"a":1\n${reply()}\n200 {"data":{"id":4`, "")).toEqual(NOTHING);
    expect(readClaimOutput(`{"a":1\n${reply()}\nx {"data":{"id":43},"claim_id":778}\n`, "")).toEqual(NOTHING);
    expect(readClaimOutput(`{"a":1\n${reply()}\n200 {"data`, "")).toEqual(NOTHING);
  });
});

describe("an older server's reply and a refused claim", () => {
  it("a reply with no claim_id is reply-old, alone or among other text", () => {
    expect(readClaimOutput(OLD_REPLY, "")).toEqual({ kind: "reply-old", text: OLD_REPLY });
    expect(readClaimOutput(`${LISTING}${OLD_REPLY}\n200\n`, "")).toEqual({ kind: "reply-old", text: OLD_REPLY });
    expect(kind(reply(42, null))).toBe("reply-old");
  });

  it("an error body is refused, alone or as the last object", () => {
    for (const body of [REFUSED, '{"errors":{"identifier":["is invalid"]}}', '{"errors":["no"],"error":null}']) {
      expect(readClaimOutput(body, "")).toEqual({ kind: "refused", text: body });
      expect(readClaimOutput(`${LISTING}${body}\n409\n`, "")).toEqual({ kind: "refused", text: body });
    }
  });

  it("an error body followed by something else is not the claim's last word", () => {
    expect(readClaimOutput(`${REFUSED}\n{"ok":true}\n`, "")).toEqual(NOTHING);
    expect(readClaimOutput(`${REFUSED}\n${reply().slice(0, 60)}`, "")).toEqual(NOTHING);
    expect(id(`${REFUSED}\n${reply()}\n`)).toBe(777); // a retry that worked
  });

  it("an error body after a reply means the reply is not this call's", () => {
    expect(readClaimOutput(`${reply()}\n${REFUSED}\n`, "")).toEqual(NOTHING);
    expect(readClaimOutput(`${reply()}\n${REFUSED}\n{"ok":true}\n`, "")).toEqual(NOTHING);
  });

  it("an error member that is null, false or empty reports no error", () => {
    for (const none of [null, false, "", [], {}]) {
      expect(kind(JSON.stringify({ error: none, errors: none }))).toBe("unreadable");
      expect(kind(`x\n${JSON.stringify({ ...JSON.parse(reply()), error: none })}\n`)).toBe("reply");
      expect(kind(`${reply()}\n${JSON.stringify({ error: none })}\n`)).toBe("reply");
    }
  });
});

describe("no reply", () => {
  it("empty output, plain text and a bare value give nothing", () => {
    for (const text of ["", " \n", "(no output)", "42", "true", "null", '"x"', "[]", "200\n200"]) {
      expect(readClaimOutput(text, "")).toEqual(NOTHING);
    }
  });

  it("a bare task is not a reply, though its text still names the task", () => {
    const bare = '{"id":42,"identifier":"W42"}';
    expect(readClaimOutput(bare, "")).toEqual({ kind: "unreadable", text: bare });
    expect(readClaimOutput(`${bare}\n200`, "")).toEqual(NOTHING);
  });
});

describe("a reply that repeats the stored claim id", () => {
  it("gives nothing, alone or among other text", () => {
    for (const text of [reply(), `${LISTING}${reply()}\n200`, `${reply()}\n${reply()}`]) {
      expect(readClaimOutput(text, "777")).toEqual(NOTHING);
    }
  });

  it("a new id, or no stored id, is a new claim", () => {
    for (const stored of ["", "77", "7777", "776"]) expect(kind(reply(), stored)).toBe("reply");
    expect(kind(OLD_REPLY, "777")).toBe("reply-old");
  });
});

describe("a hostile or very large output", () => {
  it("is read in reasonable time", () => {
    const started = performance.now();
    const line = '{"a":1\n';
    expect(readClaimOutput(line.repeat(50_000), "")).toEqual(NOTHING);
    expect(readClaimOutput(`${line.repeat(3_000)}"${"x".repeat(2_000_000)}`, "")).toEqual(NOTHING);
    expect(readClaimOutput(`${"{ ".repeat(500_000)}`, "")).toEqual(NOTHING);
    expect(id(`${LISTING.repeat(20_000)}${reply(42, 777, { description: "y".repeat(1_000_000) })}`)).toBe(777);
    expect(performance.now() - started).toBeLessThan(4_000);
  });
});

describe("claimHookEnv", () => {
  const withEnv = (env: Record<string, unknown>, claimId?: number) =>
    JSON.stringify({ data: { id: 42 }, hook: { name: "before_doing", env }, claim_id: claimId });

  it("keeps the documented variables and nothing else", () => {
    const env = { TASK_ID: "42", BOARD_NAME: "B", COLUMN_ID: 3, AGENT_NAME: "a", HOOK_NAME: "before_doing" };
    const extra = { TASK_CLAIM_ID: "9", TASK_BASE_REF: "x", TASK_BASE_REF_TRUSTED: "1", PATH: "/evil", GOAL_ID: "1", LD_PRELOAD: "z" };
    expect(claimHookEnv(withEnv({ ...env, ...extra }, 777), "42")).toEqual({ ...env, COLUMN_ID: "3" });
  });

  it("is empty, not refused, for a proven reply with no env", () => {
    expect(claimHookEnv('{"data":{"id":42}}', "42")).toEqual({});
  });

  it("is null when the reply is not proven to be the recorded task", () => {
    const env = { BOARD_NAME: "B" };
    expect(claimHookEnv(withEnv(env, 777), "43")).toBeNull();
    expect(claimHookEnv(withEnv(env, 777), undefined)).toBeNull();
    expect(claimHookEnv(withEnv({ ...env, TASK_ID: "43" }, 777), "42")).toBeNull();
    const refused = JSON.stringify({ error: "no", hook: { name: "before_doing", env } });
    expect(claimHookEnv(refused, "42")).toBeNull();
    expect(claimHookEnv("", "42")).toBeNull();
  });
});

describe("the warning", () => {
  it("is one line that names no token, URL or value", () => {
    expect(CLAIM_WARNING).not.toContain("\n");
    expect(CLAIM_WARNING).not.toMatch(/https?:|Bearer|[0-9]/);
    for (const part of ["TASK_ID", "TASK_CLAIM_ID", ".stride-env-cache", "heartbeats", "step events", "expire"]) {
      expect(CLAIM_WARNING).toContain(part);
    }
  });
});
