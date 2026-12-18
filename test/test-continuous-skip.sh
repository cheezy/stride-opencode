#!/usr/bin/env bash
# test-continuous-skip.sh — tests for stride-skip-list.sh and the skip list in
# stride-wait.sh (W3329, a port of stride W3323 and W3324).
#
# Each helper case runs the helper in a fresh temp project and asserts its
# stdout, its exit code and what it left in .stride/.session-skip. This port
# ships bash only, so there is no PowerShell twin to hold to the contract. The
# clock is fixed with STRIDE_SKIP_NOW wherever a case depends on it. The wait
# cases run stride-wait.sh against a PATH-shim curl, the one
# test-stride-wait.sh uses, so the exclude= the script sends is visible.
#
# Run: bash test/test-continuous-skip.sh   (also run by src/continuous-mode.test.ts)

set -uo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
SKILL_DIR="$SCRIPT_DIR/../skills/stride-workflow"
SKIP_SH="$SKILL_DIR/stride-skip-list.sh"
WAIT="$SKILL_DIR/stride-wait.sh"
CONT_SH="$SKILL_DIR/stride-continuous.sh"
CONT_DOC="$SKILL_DIR/optional-continuous-mode.md"
SKILL_DOC="$SKILL_DIR/SKILL.md"

if [ ! -x "$SKIP_SH" ]; then
  echo "FATAL: $SKIP_SH is not executable" >&2
  exit 1
fi

# Hermetic: nothing inherited may steer the script under test.
unset CLAUDE_SESSION_ID CLAUDE_PROJECT_DIR OPENCODE_SESSION_ID OPENCODE_PROJECT_DIR STRIDE_SKIP_NOW STRIDE_CONTINUOUS \
  STRIDE_WAIT_WINDOW_S STRIDE_WAIT_INTERVAL_S STRIDE_WAIT_JITTER_S STRIDE_WAIT_MAX_TIME_S \
  STRIDE_WAIT_LONG_POLL_S STRIDE_WAIT_NO_JQ

PASS=0
FAIL=0
RED=$(printf '\033[31m')
GREEN=$(printf '\033[32m')
RESET=$(printf '\033[0m')

pass() { echo "${GREEN}PASS${RESET} $1"; PASS=$((PASS+1)); }
fail() { echo "${RED}FAIL${RESET} $1"; FAIL=$((FAIL+1)); }

assert_eq() {
  local label="$1" expected="$2" actual="$3"
  if [ "$expected" = "$actual" ]; then
    pass "$label ($actual)"
  else
    fail "$label (expected '$expected', got '$actual')"
  fi
}

assert_true() {
  local label="$1"; shift
  if "$@"; then pass "$label"; else fail "$label"; fi
}

TMP_ROOT=$(mktemp -d "${TMPDIR:-/tmp}/test-continuous-skip.XXXXXX")
trap 'rm -rf "$TMP_ROOT"' EXIT

USAGE='usage: stride-skip-list.sh add <IDENTIFIER> <reason> [+seconds|epoch] | list | exclude | clear'
NOW=1800000000
TAB=$(printf '\t')

new_project() {
  PROJ=$(mktemp -d "$TMP_ROOT/proj.XXXXXX")
  SKIPF="$PROJ/.stride/.session-skip"
}

# run_skip <session-id|-> <args...> — runs the implementation under test with
# the clock at $NOW (or $T_NOW); sets OUT and RC.
run_skip() {
  local sid="$1"; shift
  local envs=(OPENCODE_PROJECT_DIR="$PROJ" STRIDE_SKIP_NOW="${T_NOW:-$NOW}")
  [ "$sid" = "-" ] || envs+=(OPENCODE_SESSION_ID="$sid")
  OUT=$(env "${envs[@]}" bash "$SKIP_SH" "$@" 2>/dev/null)
  RC=$?
}

# line <sid> <ID> <reason> <recheck> <added> — one hand-written entry.
line() { printf '%s\t%s\t%s\t%s\t%s\n' "$@" >> "$SKIPF"; }

run_suite() {
  local tag="$IMPL"

  # --- "add records identifier, reason and recheck time" -------------------
  new_project
  run_skip sess-A add W21 failed
  assert_eq "[$tag] add records identifier, reason and recheck time: stdout" "added" "$OUT"
  assert_eq "[$tag] add: exit" 0 "$RC"
  assert_eq "[$tag] add: one five-field line" "sess-A${TAB}W21${TAB}failed${TAB}0${TAB}$NOW" "$(cat "$SKIPF")"
  assert_eq "[$tag] add: list shows it" "W21 failed 0" "$(run_skip sess-A list; printf '%s' "$OUT")"
  run_skip sess-A add W22 hook_blocked +600
  assert_eq "[$tag] add: +600 is stored as now+600" "W22 hook_blocked $((NOW + 600))" "$(run_skip sess-A list; printf '%s' "$OUT" | tail -n 1)"
  run_skip sess-A add W23 waiting_external
  assert_eq "[$tag] add: waiting_external defaults to +3600" "W23 waiting_external $((NOW + 3600))" "$(run_skip sess-A list; printf '%s' "$OUT" | tail -n 1)"
  run_skip sess-A add W24 claim_blocked
  assert_eq "[$tag] add: claim_blocked defaults to +900" "W24 claim_blocked $((NOW + 900))" "$(run_skip sess-A list; printf '%s' "$OUT" | tail -n 1)"
  run_skip sess-A add w25 review_blocked "$((NOW + 100))"
  assert_eq "[$tag] add: lower case is stored upper case, an absolute epoch kept" "W25 review_blocked $((NOW + 100))" "$(run_skip sess-A list; printf '%s' "$OUT" | tail -n 1)"
  run_skip sess-A add W26 waiting_external 0
  assert_eq "[$tag] add: an explicit 0 recheck is kept for the rest of the session" "W26 waiting_external 0" "$(run_skip sess-A list; printf '%s' "$OUT" | tail -n 1)"
  if [ "$IMPL" = sh ]; then
    assert_eq "[$tag] add: the file is private" "600" "$(stat -f '%Lp' "$SKIPF" 2>/dev/null || stat -c '%a' "$SKIPF")"
  fi
  local before bad
  before=$(cat "$SKIPF")
  for bad in "W2;rm" "W1&x=1" "W1,W2" "W" "123" "W12345678901" "ABCDEFGHIJK1" "W 1" ""; do
    run_skip sess-A add "$bad" failed
    assert_eq "[$tag] add refuses identifier <$bad>" "$USAGE|2" "$OUT|$RC"
  done
  # Non-ASCII letters under a UTF-8 locale: the C locale inside the helper
  # refuses them, as the server's exclude rule would (Copilot/Gemini fix).
  for bad in "W$(printf '\xC3\x9F')9" "$(printf '\xC3\x89')1" "$(printf '\xEF\xBC\xB7')1" "W$(printf '\xC4\xB1')1" "$(printf '\xC5\xBF')1"; do
    OUT=$(env LC_ALL=en_US.UTF-8 OPENCODE_PROJECT_DIR="$PROJ" OPENCODE_SESSION_ID=sess-A STRIDE_SKIP_NOW="$NOW" bash "$SKIP_SH" add "$bad" failed 2>/dev/null)
    RC=$?
    assert_eq "[$tag] add refuses a non-ASCII identifier under a UTF-8 locale" "$USAGE|2" "$OUT|$RC"
  done
  for bad in "pwned" "FAILED" "dirty_tree" "fai$(printf '\xC2\xAD')led" ""; do
    run_skip sess-A add W30 "$bad"
    assert_eq "[$tag] add refuses reason <$bad>" "$USAGE|2" "$OUT|$RC"
  done
  for bad in "+0" "+abc" "+86401" "-5" "$((NOW - 1))" "$NOW" "$((NOW + 86401))" "soon" "0$(printf '\xC2\xAD')"; do
    run_skip sess-A add W30 failed "$bad"
    assert_eq "[$tag] add refuses recheck <$bad>" "$USAGE|2" "$OUT|$RC"
  done
  run_skip sess-A add W30
  assert_eq "[$tag] add refuses too few arguments" "$USAGE|2" "$OUT|$RC"
  run_skip sess-A add W30 failed +5 extra
  assert_eq "[$tag] add refuses too many arguments" "$USAGE|2" "$OUT|$RC"
  for bad in "" "bogus" "list x" "exclude x" "clear x"; do
    # shellcheck disable=SC2086
    run_skip sess-A $bad
    assert_eq "[$tag] bad arguments <$bad>" "$USAGE|2" "$OUT|$RC"
  done
  assert_eq "[$tag] refused calls leave the file unchanged" "$before" "$(cat "$SKIPF")"

  # --- without OPENCODE_PROJECT_DIR the helper finds the root by .stride.md -----
  new_project
  : > "$PROJ/.stride.md"
  mkdir -p "$PROJ/nested/deeper"
  (cd "$PROJ/nested/deeper" && env OPENCODE_SESSION_ID=sess-A STRIDE_SKIP_NOW="$NOW" bash "$SKIP_SH" add W21 failed >/dev/null 2>&1)
  assert_eq "[$tag] from a nested directory the entry lands at the .stride.md root" "W21" "$(cut -f2 "$SKIPF" 2>/dev/null)"
  assert_true "[$tag] from a nested directory no second skip file is written" test ! -e "$PROJ/nested/deeper/.stride"
  # The helper and stride-continuous.sh share one .stride/ from the same cwd.
  (cd "$PROJ/nested/deeper" && env OPENCODE_SESSION_ID=sess-A bash "$CONT_SH" on words >/dev/null 2>&1)
  assert_true "[$tag] the helper and stride-continuous.sh write the same .stride/" test -f "$PROJ/.stride/.continuous-mode"
  assert_true "[$tag] the skip file sits beside .continuous-mode" test -f "$PROJ/.stride/.session-skip"
  assert_true "[$tag] both files carry one session id" grep -q '"session_id":"sess-A"' "$PROJ/.stride/.continuous-mode"
  # Under a UTF-8 locale an accented session id is refused by both scripts
  # alike, so the mode file and the skip list carry the same id (W3329).
  new_project
  : > "$PROJ/.stride.md"
  ACC="s$(printf '\xC3\xA9')sA"
  env LC_ALL=en_US.UTF-8 OPENCODE_PROJECT_DIR="$PROJ" OPENCODE_SESSION_ID="$ACC" bash "$CONT_SH" on words >/dev/null 2>&1
  env LC_ALL=en_US.UTF-8 OPENCODE_PROJECT_DIR="$PROJ" OPENCODE_SESSION_ID="$ACC" STRIDE_SKIP_NOW="$NOW" bash "$SKIP_SH" add W21 failed >/dev/null 2>&1
  assert_true "[$tag] an accented session id is never written to the mode file under UTF-8" \
    sh -c '! grep -q "$2" "$1"' _ "$PROJ/.stride/.continuous-mode" "$ACC"
  assert_eq "[$tag] an accented session id: the skip list records unknown, as the mode file does" \
    "unknown" "$(cut -f1 "$SKIPF")"
  assert_true "[$tag] stride-continuous.sh runs in the C locale" grep -qx 'LC_ALL=C' "$CONT_SH"
  # OPENCODE_PROJECT_DIR outranks CLAUDE_PROJECT_DIR, which is the fallback.
  local other
  other=$(mktemp -d "$TMP_ROOT/other.XXXXXX")
  new_project
  env OPENCODE_PROJECT_DIR="$PROJ" CLAUDE_PROJECT_DIR="$other" OPENCODE_SESSION_ID=sess-A STRIDE_SKIP_NOW="$NOW" bash "$SKIP_SH" add W41 failed >/dev/null 2>&1
  assert_true "[$tag] OPENCODE_PROJECT_DIR wins over CLAUDE_PROJECT_DIR" test -f "$SKIPF"
  assert_true "[$tag] OPENCODE_PROJECT_DIR wins: nothing in CLAUDE_PROJECT_DIR" test ! -e "$other/.stride"
  env CLAUDE_PROJECT_DIR="$other" OPENCODE_SESSION_ID=sess-A STRIDE_SKIP_NOW="$NOW" bash "$SKIP_SH" add W42 failed >/dev/null 2>&1
  assert_eq "[$tag] CLAUDE_PROJECT_DIR is the fallback root" "W42" "$(cut -f2 "$other/.stride/.session-skip" 2>/dev/null)"

  # Canon's symlinked-directory case is not ported: this port resolves the root
  # with the same logical .stride.md walk stride-wait.sh and stride-continuous.sh
  # use (this port has no Stop gate), so all three agree on one .stride/.

  # --- a zero-padded test clock is decimal, never octal ---------------------
  new_project
  (cd "$PROJ" && env OPENCODE_PROJECT_DIR="$PROJ" OPENCODE_SESSION_ID=sess-A STRIDE_SKIP_NOW=01000000000 bash "$SKIP_SH" add W31 claim_blocked >/dev/null 2>&1)
  assert_eq "[$tag] a zero-padded clock gives a decimal recheck" "1000000900" "$(cut -f4 "$SKIPF" 2>/dev/null)"

  # --- a hand-edited lower-case line is listed in upper case ----------------
  new_project
  mkdir -p "$PROJ/.stride"
  printf 'sess-A\tw21\tfailed\t0\t%s\n' "$NOW" > "$SKIPF"
  run_skip sess-A exclude
  assert_eq "[$tag] exclude prints a lower-case entry in upper case" "W21" "$OUT"

  # --- add reports a failed write as "not added", never as an error ---------
  new_project
  : > "$PROJ/.stride"
  run_skip sess-A add W21 failed
  assert_eq "[$tag] add cannot create .stride/: not added" "not added|0" "$OUT|$RC"
  assert_true "[$tag] add cannot create .stride/: nothing written" test -f "$PROJ/.stride"
  new_project
  mkdir -p "$SKIPF"
  run_skip sess-A add W21 failed
  assert_eq "[$tag] add cannot append to the skip file: not added" "not added|0" "$OUT|$RC"
  assert_true "[$tag] add cannot append: the path is left as it was" test -d "$SKIPF"

  # --- "an entry past its recheck time is dropped" -------------------------
  new_project
  mkdir -p "$PROJ/.stride"
  line sess-A W1 waiting_external $((NOW - 10)) $((NOW - 100))
  line sess-A W2 waiting_external "$NOW" $((NOW - 100))
  line sess-A W3 waiting_external $((NOW + 1)) $((NOW - 100))
  run_skip sess-A exclude
  assert_eq "[$tag] an entry past its recheck time is dropped (recheck == now counts as past)" "W3" "$OUT"
  T_NOW=$((NOW + 1)) run_skip sess-A exclude
  assert_eq "[$tag] the same entry is offered again once its time passes" "" "$OUT"
  assert_eq "[$tag] reads never rewrite the file" 3 "$(wc -l < "$SKIPF" | tr -d ' ')"

  # --- "a malformed line or a non-identifier is ignored" -------------------
  new_project
  mkdir -p "$PROJ/.stride"
  {
    printf 'sess-A\tW1\tfailed\t0\n'
    printf 'sess-A\tW2\tfailed\t0\t%s\textra\n' "$NOW"
    printf '\n'
    printf 'sess-A\tW\tfailed\t0\t%s\n' "$NOW"
    printf 'sess-A\t123\tfailed\t0\t%s\n' "$NOW"
    printf 'sess-A\tW12345678901\tfailed\t0\t%s\n' "$NOW"
    printf 'sess-A\tABCDEFGHIJK1\tfailed\t0\t%s\n' "$NOW"
    printf 'sess-A\tW1;x\tfailed\t0\t%s\n' "$NOW"
    printf 'sess-A\tW1&x=1\tfailed\t0\t%s\n' "$NOW"
    printf 'sess-A\tW3\tpwned\t0\t%s\n' "$NOW"
    printf 'sess-A\tW4\tfailed\tabc\t%s\n' "$NOW"
    printf 'sess-A\tW5\tfailed\t0\t\n'
    printf 'sess-A\tW6\tfailed\t1234567890123\t%s\n' "$NOW"
    printf 'garbage line with no tabs\n'
    printf 'sess-A\tW7\tfailed\t0\t%s\r\n' "$NOW"
    printf 'sess-A\tW8\tabandoned\t0\t%s' "$NOW"
  } > "$SKIPF"
  run_skip sess-A exclude
  assert_eq "[$tag] a malformed line or a non-identifier is ignored" "W7,W8" "$OUT"
  assert_eq "[$tag] malformed lines: exit" 0 "$RC"
  run_skip sess-A list
  assert_eq "[$tag] malformed lines: list shows only the valid entries" "W7 failed 0|W8 abandoned 0" "$(printf '%s' "$OUT" | tr '\n' '|')"
  new_project
  mkdir -p "$PROJ/.stride"
  line sess-A "W$(printf '\xC3\x9F')9" failed 0 "$NOW"
  line sess-A W9 failed 0 "$NOW"
  OUT=$(env LC_ALL=en_US.UTF-8 OPENCODE_PROJECT_DIR="$PROJ" OPENCODE_SESSION_ID=sess-A STRIDE_SKIP_NOW="$NOW" bash "$SKIP_SH" exclude 2>/dev/null)
  assert_eq "[$tag] a non-ASCII identifier in the file is never excluded, even under a UTF-8 locale" "W9" "$OUT"

  # --- "a missing or empty skip file prints nothing" -----------------------
  new_project
  run_skip sess-A list
  assert_eq "[$tag] a missing or empty skip file prints nothing (list, no .stride/)" "|0" "$OUT|$RC"
  run_skip sess-A exclude
  assert_eq "[$tag] missing file: exclude prints nothing" "|0" "$OUT|$RC"
  run_skip sess-A clear
  assert_eq "[$tag] missing file: clear still prints cleared" "cleared|0" "$OUT|$RC"
  mkdir -p "$PROJ/.stride"; : > "$SKIPF"
  run_skip sess-A list
  assert_eq "[$tag] empty file: list prints nothing" "|0" "$OUT|$RC"
  run_skip sess-A exclude
  assert_eq "[$tag] empty file: exclude prints nothing" "|0" "$OUT|$RC"

  # --- "two adds at once keep both entries" --------------------------------
  new_project
  run_skip sess-A add W1 failed &
  run_skip sess-A add W2 failed &
  wait
  run_skip sess-A exclude
  assert_eq "[$tag] two adds at once keep both entries" "2" "$(printf '%s' "$OUT" | tr ',' '\n' | grep -c .)"
  if [ "$IMPL" = sh ]; then
    local i
    for i in $(seq 1 20); do run_skip sess-A add "C$i" failed & done
    wait
    assert_eq "[$tag] twenty adds at once keep twenty whole lines" 22 "$(grep -c "^sess-A${TAB}[A-Z]*[0-9]*${TAB}failed${TAB}0${TAB}[0-9]*\$" "$SKIPF")"
  fi

  # --- "a new session starts with an empty skip list" ----------------------
  new_project
  run_skip sess-A add W1 failed
  run_skip sess-B list
  assert_eq "[$tag] a new session starts with an empty skip list (another session)" "" "$OUT"
  run_skip - list
  assert_eq "[$tag] an unset session id does not read another session's entries" "" "$OUT"
  run_skip - add W2 failed
  run_skip - exclude
  assert_eq "[$tag] two unknown sessions match, which is why Step 0 clears" "W2" "$OUT"
  run_skip sess-A clear
  assert_eq "[$tag] clear: stdout" "cleared" "$OUT"
  assert_true "[$tag] clear removes the file" test ! -e "$SKIPF"
  run_skip sess-A list
  assert_eq "[$tag] after clear the same session's list is empty" "" "$OUT"
  if [ "$(id -u)" != 0 ]; then
    run_skip sess-A add W3 failed
    chmod 500 "$PROJ/.stride"
    run_skip sess-A clear
    chmod 700 "$PROJ/.stride"
    assert_eq "[$tag] clear that cannot remove the file says not cleared" "not cleared|0" "$OUT|$RC"
    assert_true "[$tag] not cleared: the file is still there" test -f "$SKIPF"
  fi
  new_project
  mkdir -p "$SKIPF"
  run_skip sess-A clear
  assert_eq "[$tag] clear on a directory says not cleared" "not cleared|0" "$OUT|$RC"
  assert_true "[$tag] clear on a directory leaves it in place" test -d "$SKIPF"
  # A symlinked .stride/ is refused, as stride-continuous.sh refuses one
  # (W3329 exploratory finding): nothing written or cleared through the link.
  new_project
  OTHER=$(mktemp -d "$TMP_ROOT/other.XXXXXX")
  ln -s "$OTHER" "$PROJ/.stride"
  run_skip sess-A add W21 failed
  assert_eq "[$tag] add through a symlinked .stride/ says not added" "not added|0" "$OUT|$RC"
  assert_true "[$tag] symlinked .stride/: nothing written through the link" test ! -e "$OTHER/.session-skip"
  printf 'sess-A\tW21\tfailed\t0\t%s\n' "$NOW" > "$OTHER/.session-skip"
  run_skip sess-A exclude
  assert_eq "[$tag] symlinked .stride/: exclude reads empty" "" "$OUT"
  run_skip sess-A clear
  assert_eq "[$tag] clear through a symlinked .stride/ says not cleared" "not cleared|0" "$OUT|$RC"
  assert_true "[$tag] symlinked .stride/: the other list survives" test -f "$OTHER/.session-skip"
  # A .session-skip that is a link (even to /dev/null) is never written.
  new_project
  mkdir -p "$PROJ/.stride"
  ln -s /dev/null "$SKIPF"
  run_skip sess-A add W21 failed
  assert_eq "[$tag] add with .session-skip linked to /dev/null says not added" "not added|0" "$OUT|$RC"
  run_skip sess-A clear
  assert_eq "[$tag] clear removes a linked .session-skip" "cleared|0" "$OUT|$RC"
  assert_true "[$tag] the link is gone after clear" test ! -L "$SKIPF"
  new_project
  mkdir -p "$PROJ/.stride"
  OTHER=$(mktemp -d "$TMP_ROOT/other.XXXXXX")
  printf 'sess-A\tW21\tfailed\t0\t%s\n' "$NOW" > "$OTHER/list"
  ln -s "$OTHER/list" "$SKIPF"
  run_skip sess-A exclude
  assert_eq "[$tag] a linked .session-skip reads empty" "" "$OUT"
  run_skip sess-A add W22 failed
  assert_eq "[$tag] add with a linked .session-skip says not added" "not added|0" "$OUT|$RC"
  assert_eq "[$tag] the link target is untouched" "1" "$(wc -l < "$OTHER/list" | tr -d ' ')"
  # A dangling link that cannot be removed is not cleared.
  if [ "$(id -u)" != 0 ]; then
    new_project
    mkdir -p "$PROJ/.stride"
    ln -s "$PROJ/missing" "$SKIPF"
    chmod 500 "$PROJ/.stride"
    run_skip sess-A clear
    chmod 700 "$PROJ/.stride"
    assert_eq "[$tag] clear with a dangling link it cannot remove says not cleared" "not cleared|0" "$OUT|$RC"
  fi
  assert_true "[$tag] Step 0 of continuous mode clears the skip list" \
    grep -q 'stride-skip-list.sh" clear' "$CONT_DOC"

  # --- "exclude prints a comma list of live entries" -----------------------
  new_project
  run_skip sess-A add W3 failed
  run_skip sess-A add W1 abandoned
  run_skip sess-A add W3 hook_blocked
  T_NOW=$((NOW - 100)) run_skip sess-A add W9 waiting_external +50
  run_skip sess-A exclude
  assert_eq "[$tag] exclude prints a comma list of live entries" "W1,W3" "$OUT"
  assert_true "[$tag] exclude: one line of identifiers and commas" \
    sh -c "printf '%s\n' '$OUT' | grep -qE '^[A-Z]{1,10}[0-9]{1,10}(,[A-Z]{1,10}[0-9]{1,10})*\$'"
  # --- the OpenCode session-id chain (W3329) ---------------------------------
  new_project
  env OPENCODE_PROJECT_DIR="$PROJ" STRIDE_SKIP_NOW="$NOW" OPENCODE_SESSION_ID=sess-X CLAUDE_SESSION_ID=sess-Y \
    bash "$SKIP_SH" add W51 failed >/dev/null 2>&1
  assert_eq "[$tag] OPENCODE_SESSION_ID wins over CLAUDE_SESSION_ID" "sess-X" "$(cut -f1 "$SKIPF" 2>/dev/null)"
  new_project
  env OPENCODE_PROJECT_DIR="$PROJ" STRIDE_SKIP_NOW="$NOW" CLAUDE_SESSION_ID=sess-Y \
    bash "$SKIP_SH" add W52 failed >/dev/null 2>&1
  assert_eq "[$tag] CLAUDE_SESSION_ID is the fallback" "sess-Y" "$(cut -f1 "$SKIPF" 2>/dev/null)"
  OUT=$(env OPENCODE_PROJECT_DIR="$PROJ" STRIDE_SKIP_NOW="$NOW" OPENCODE_SESSION_ID=sess-Y bash "$SKIP_SH" exclude 2>/dev/null)
  assert_eq "[$tag] the same id read through OPENCODE_SESSION_ID matches" "W52" "$OUT"
  new_project
  env OPENCODE_PROJECT_DIR="$PROJ" STRIDE_SKIP_NOW="$NOW" OPENCODE_SESSION_ID='bad id;x' \
    bash "$SKIP_SH" add W53 failed >/dev/null 2>&1
  assert_eq "[$tag] an invalid session id is stored as unknown" "unknown" "$(cut -f1 "$SKIPF" 2>/dev/null)"

  # --- a UTF-8 byte-order mark on the first line (stride W3324) -------------
  # A file edited on Windows can carry one; the reader must read past it.
  new_project
  mkdir -p "$PROJ/.stride"
  printf '\xEF\xBB\xBF' > "$SKIPF"
  line sess-A W300 failed 0 "$NOW"
  line sess-A W301 failed 0 "$NOW"
  run_skip sess-A exclude
  assert_eq "[$tag] a byte-order mark on the first line is not part of the session id" "W300,W301" "$OUT"
  # An ignorable character in the session id or the reason is a different
  # value: the comparison is byte for byte.
  new_project
  mkdir -p "$PROJ/.stride"
  line "sess-A$(printf '\xE2\x80\x8B')" W310 failed 0 "$NOW"
  line sess-A W311 "fai$(printf '\xC2\xAD')led" 0 "$NOW"
  line sess-A W312 failed 0 "$NOW"
  run_skip sess-A exclude
  assert_eq "[$tag] an ignorable character in the session id or reason is not a match" "W312" "$OUT"
  if [ "$IMPL" = sh ]; then
    new_project
    for i in $(seq 1 55); do run_skip sess-A add "K$i" failed; done
    run_skip sess-A exclude
    assert_eq "[$tag] exclude caps at the server's 50" 50 "$(printf '%s' "$OUT" | tr ',' '\n' | grep -c .)"
    assert_true "[$tag] the cap keeps the most recent entries" sh -c "printf '%s' '$OUT' | grep -q '^K6,K7,.*,K55\$'"
  fi
}

IMPL=sh run_suite

# --- the README and the mode doc name the same dispositions -----------------
README_DOC="$SCRIPT_DIR/../README.md"
assert_true "the helper runs in the C locale" grep -qx 'LC_ALL=C' "$SKIP_SH"
assert_true "the helper ships executable" test -x "$SKIP_SH"
assert_true "the skill's resolver requires stride-skip-list.sh" grep -q '\[ -f "$d/stride-skip-list.sh" \]' "$CONT_DOC"
assert_true "optional-continuous-mode.md: a failed add stops the loop" \
  grep -qF 'If it prints `not added`, the task is not excluded' "$CONT_DOC"
assert_true "optional-continuous-mode.md: a failed stash stops the loop" \
  grep -qF 'If a stash fails, or a tree still has changes, stop rather than go on' "$CONT_DOC"
assert_true "optional-continuous-mode.md: a failed clear turns the mode off" \
  grep -qF 'If it prints `not cleared`, an earlier session' "$CONT_DOC"
assert_true "optional-continuous-mode.md never names a hooks/ helper path (this port ships it in the skill)" \
  sh -c '! grep -q "hooks/stride-skip-list" "$1"' _ "$CONT_DOC"
assert_true "SKILL.md Step 1 adds exclude= in continuous mode" grep -qF 'Continuous mode adds `&exclude=` the skip list' "$SKILL_DOC"
assert_true "SKILL.md Step 0 clears the skip list" grep -qF 'stride-skip-list.sh clear` in every session' "$SKILL_DOC"
readme_para=$(grep '^- \*\*When a task cannot be finished\.\*\*' "$README_DOC")
cont_table=$(sed -n '/^#### A task the loop cannot finish/,/^### /p' "$CONT_DOC")
for d in failed review_blocked abandoned hook_blocked not_implementable claim_blocked waiting_external; do
  assert_true "README names the skip disposition <$d>" sh -c 'printf "%s" "$1" | grep -q "\`$2\`"' _ "$readme_para" "$d"
  assert_true "optional-continuous-mode.md skips <$d> (its Reason column)" sh -c 'printf "%s" "$1" | grep -q "| \`$2\` | "' _ "$cont_table" "$d"
done
assert_true "optional-continuous-mode.md never names the dispatcher-only dirty_tree reason" \
  sh -c '! grep -q dirty_tree "$1"' _ "$CONT_DOC"

# --- the wait script and the skip list (W3329) --------------------------------
FAKE_TOKEN='FAKE_skip_wait_token_123'
new_wait_project() {
  PROJ=$(mktemp -d "$TMP_ROOT/wproj.XXXXXX")
  STUB=$(mktemp -d "$TMP_ROOT/stub.XXXXXX")
  SKIPF="$PROJ/.stride/.session-skip"
  mkdir -p "$PROJ/.stride"
  {
    echo '# Stride API Authentication'
    echo '- **API URL:** `https://stride.test`'
    echo "- **API Token:** \`$FAKE_TOKEN\`"
  } > "$PROJ/.stride_auth.md"
  : > "$STUB/responses"
  cat > "$STUB/curl" <<'STUBEOF'
#!/usr/bin/env bash
d="$(cd "$(dirname "$0")" && pwd)"
if [ "${1:-}" = "--version" ]; then echo "curl 8.7.1 (stub)"; exit 0; fi
out=""; hdr=""; prev=""; url=""
for a in "$@"; do
  [ "$prev" = "-o" ] && out="$a"
  [ "$prev" = "-D" ] && hdr="$a"
  prev="$a"; url="$a"
done
printf '%s\n' "$*" >> "$d/args"
cat >> "$d/stdin"
n=$(cat "$d/n" 2>/dev/null || echo 0); n=$((n+1)); echo "$n" > "$d/n"
line=$(sed -n "${n}p" "$d/responses")
[ -n "$line" ] || line=$(tail -n 1 "$d/responses")
case "$line" in rc=*) exit "${line#rc=}" ;; esac
# A leading `+` is a long-polling server: it sends `x-stride-wait: 1` and holds
# the request for the wait= it was asked for. A leading `!` sends the header
# but answers at once (a server or proxy that never holds the request). A
# leading `~` holds the request for wait= but sends no header (a slow server or
# proxy that is not long-polling). A leading `*` holds and sends the header as a
# folded list, `x-stride-wait: 1, 1`.
lp=""; hv="x-stride-wait: 1"
case "$line" in
  +*) lp=hold; line="${line#+}" ;;
  '!'*) lp=instant; line="${line#!}" ;;
  '~'*) lp=hold; hv=""; line="${line#\~}" ;;
  '*'*) lp=hold; hv="x-stride-wait: 1, 1"; line="${line#\*}" ;;
esac
if [ -n "$lp" ]; then
  if [ -n "$hdr" ] && [ -n "$hv" ]; then
    printf 'HTTP/1.1 200 OK\r\n%s\r\n\r\n' "$hv" > "$hdr"
  elif [ -n "$hdr" ]; then
    printf 'HTTP/1.1 200 OK\r\ncontent-type: application/json\r\n\r\n' > "$hdr"
  fi
  w=$(printf '%s' "$url" | sed -n 's/.*[?&]wait=\([0-9]*\).*/\1/p')
  [ "$lp" = hold ] && [ -n "$w" ] && sleep "$w"
elif [ -n "$hdr" ]; then
  printf 'HTTP/1.1 200 OK\r\ncontent-type: application/json\r\n\r\n' > "$hdr"
fi
code="${line%% *}"
body=""
[ "$code" = "$line" ] || body="${line#* }"
[ -n "$out" ] && printf '%s' "$body" > "$out"
printf '%s' "$code" >&2
exit 0
STUBEOF
  chmod +x "$STUB/curl"
}
respond() { printf '%s\n' "$@" > "$STUB/responses"; }
# run_wait <session-id> — the ready wait with short knobs; sets OUT, RC, CALLS.
run_wait() {
  OUT=$(PATH="$STUB:$PATH" OPENCODE_PROJECT_DIR="$PROJ" OPENCODE_SESSION_ID="$1" \
    STRIDE_SKIP_NOW="${T_NOW:-}" STRIDE_WAIT_INTERVAL_S=1 STRIDE_WAIT_JITTER_S=0 \
    STRIDE_WAIT_WINDOW_S="${T_WINDOW:-4}" STRIDE_WAIT_LONG_POLL_S=0 \
    bash "$WAIT" ready 2>"$STUB/stderr")
  RC=$?
  CALLS=$(cat "$STUB/n" 2>/dev/null || echo 0)
}
wait_skip() {   # <session-id> <ID> <reason> [recheck] — through the helper
  OPENCODE_PROJECT_DIR="$PROJ" OPENCODE_SESSION_ID="$1" STRIDE_SKIP_NOW="${T_NOW:-}" \
    bash "$SKIP_SH" add "$2" "$3" ${4:+"$4"} 2>/dev/null
}
args_have_exclude() { grep -q 'exclude=' "$STUB/args" 2>/dev/null; }

# "the wait script sends exclude from the skip list"
new_wait_project
wait_skip sess-A W21 failed > /dev/null
wait_skip sess-A W30 hook_blocked > /dev/null
respond '200 {"data":{"identifier":"W42","type":"work"}}'
run_wait sess-A
assert_eq "the wait script sends exclude from the skip list: stdout" "W42|0" "$OUT|$RC"
assert_true "the wait script sends exclude from the skip list: exclude=W21,W30 on the request" \
  grep -q 'api/tasks/next?response_view=slim&exclude=W21,W30' "$STUB/args"
assert_true "the wait script sends exclude from the skip list: the token is never in argv" \
  sh -c '! grep -q "$1" "$2"' _ "$FAKE_TOKEN" "$STUB/args"
# With the long poll on, exclude= follows wait=.
new_wait_project
wait_skip sess-A W21 failed > /dev/null
respond '200 {"data":{"identifier":"W42","type":"work"}}'
OUT=$(PATH="$STUB:$PATH" OPENCODE_PROJECT_DIR="$PROJ" OPENCODE_SESSION_ID=sess-A \
  STRIDE_WAIT_INTERVAL_S=1 STRIDE_WAIT_JITTER_S=0 STRIDE_WAIT_WINDOW_S=4 STRIDE_WAIT_LONG_POLL_S=2 \
  bash "$WAIT" ready 2>/dev/null)
assert_eq "the wait script sends exclude from the skip list (long poll): stdout" "W42" "$OUT"
assert_true "the wait script sends exclude from the skip list (long poll): after wait=" \
  grep -qE 'api/tasks/next\?response_view=slim&wait=[0-9]+&exclude=W21( |$)' "$STUB/args"

# "an empty skip list sends no exclude"
new_wait_project
respond '200 {"data":{"identifier":"W42","type":"work"}}'
run_wait sess-A
assert_eq "an empty skip list sends no exclude (no file): stdout" "W42" "$OUT"
assert_true "an empty skip list sends no exclude (no file)" sh -c '! grep -q exclude= "$1"' _ "$STUB/args"
new_wait_project
wait_skip sess-B W21 failed > /dev/null
respond '200 {"data":{"identifier":"W21","type":"work"}}'
run_wait sess-A
assert_eq "an empty skip list sends no exclude (only another session's entries): stdout" "W21" "$OUT"
assert_true "an empty skip list sends no exclude (only another session's entries)" sh -c '! grep -q exclude= "$1"' _ "$STUB/args"
new_wait_project
T_NOW=$((NOW - 100)) wait_skip sess-A W21 waiting_external +50 > /dev/null
respond '200 {"data":{"identifier":"W21","type":"work"}}'
T_NOW=$NOW run_wait sess-A
assert_eq "recheck time passes: the task is offered again" "W21|0" "$OUT|$RC"
assert_true "recheck time passes: no exclude is sent" sh -c '! grep -q exclude= "$1"' _ "$STUB/args"

# "a failed task is skipped and the loop goes on"
new_wait_project
assert_eq "a failed task is skipped and the loop goes on: add" "added" "$(wait_skip sess-A W21 failed)"
respond '200 {"data":{"identifier":"W21","type":"work"}}' '200 {"data":{"identifier":"W22","type":"work"}}'
T_WINDOW=10 run_wait sess-A
assert_eq "a failed task is skipped and the loop goes on: the next task is offered" "W22|0" "$OUT|$RC"
assert_eq "a failed task is skipped and the loop goes on: two polls" "2" "$CALLS"

# Every Ready task skipped: the wait ends as an empty queue, never naming one.
new_wait_project
wait_skip sess-A W21 failed > /dev/null
respond '200 {"data":{"identifier":"W21","type":"work"}}'
T_WINDOW=3 run_wait sess-A
assert_eq "every Ready task skipped: the wait ends with no task" "no task yet|0" "$OUT|$RC"

# A server that refuses exclude= (422): the wait polls on without it.
new_wait_project
wait_skip sess-A W21 failed > /dev/null
respond '422 {"error":"bad exclude"}' '200 {"data":{"identifier":"W42","type":"work"}}'
T_WINDOW=10 run_wait sess-A
assert_eq "a 422 to exclude= drops it and the wait goes on" "W42|0" "$OUT|$RC"
assert_eq "a 422 to exclude=: the second request has no exclude=" "0" \
  "$(sed -n 2p "$STUB/args" | grep -c 'exclude=')"
assert_true "a 422 to exclude=: the wait says so on stderr" grep -q 'refused exclude' "$STUB/stderr"
# A 422 with no exclude= sent is still an error.
new_wait_project
respond '422 {"error":"bad"}'
run_wait sess-A
assert_eq "a 422 with no exclude= sent is an error" "error (422)|5" "$OUT|$RC"

# A skipped entry past the 50-identifier cap is still never printed.
new_wait_project
for i in $(seq 1 55); do wait_skip sess-A "K$i" failed > /dev/null; done
respond '200 {"data":{"identifier":"K1","type":"work"}}'
T_WINDOW=3 run_wait sess-A
assert_eq "a skipped task beyond exclude='s cap of 50 is never printed" "no task yet|0" "$OUT|$RC"
assert_true "beyond the cap: exclude= carries the 50 most recent" grep -q 'exclude=K6,K7,' "$STUB/args"
# A lower-case identifier from the server still matches a skipped one.
new_wait_project
wait_skip sess-A W21 failed > /dev/null
respond '422 {"error":"bad exclude"}' '200 {"data":{"identifier":"w21","type":"work"}}'
T_WINDOW=3 run_wait sess-A
assert_eq "a lower-case identifier the server returns still matches a skipped one" "no task yet|0" "$OUT|$RC"
# A stray value in exclude never reaches the URL: the guard empties it.
new_wait_project
wait_skip sess-A W21 failed > /dev/null
respond '200 {"data":{"identifier":"W42","type":"work"}}'
WRAP=$(mktemp -d "$TMP_ROOT/wrap.XXXXXX")
cp "$WAIT" "$WRAP/stride-wait.sh"
printf '#!/usr/bin/env bash\necho "W1&x=1"\n' > "$WRAP/stride-skip-list.sh"
OUT=$(PATH="$STUB:$PATH" OPENCODE_PROJECT_DIR="$PROJ" OPENCODE_SESSION_ID=sess-A \
  STRIDE_WAIT_INTERVAL_S=1 STRIDE_WAIT_JITTER_S=0 STRIDE_WAIT_WINDOW_S=3 STRIDE_WAIT_LONG_POLL_S=0 \
  bash "$WRAP/stride-wait.sh" ready 2>/dev/null)
assert_eq "a helper line that is not identifiers and commas: stdout" "W42" "$OUT"
assert_true "a helper line that is not identifiers and commas never reaches the URL" \
  sh -c '! grep -q exclude= "$1"' _ "$STUB/args"

# A slow skip-list helper never reads as a server hold: the hold is timed from
# the request, so an instant answer keeps the interval (W3329 exploratory).
new_wait_project
respond '!404 {"error":"none"}'
WRAP=$(mktemp -d "$TMP_ROOT/wrap.XXXXXX")
cp "$WAIT" "$WRAP/stride-wait.sh"
printf '#!/usr/bin/env bash\nsleep 2\necho W1\n' > "$WRAP/stride-skip-list.sh"
: > "$SKIPF"
OUT=$(PATH="$STUB:$PATH" OPENCODE_PROJECT_DIR="$PROJ" OPENCODE_SESSION_ID=sess-A \
  STRIDE_WAIT_INTERVAL_S=5 STRIDE_WAIT_JITTER_S=0 STRIDE_WAIT_WINDOW_S=5 STRIDE_WAIT_LONG_POLL_S=2 \
  bash "$WRAP/stride-wait.sh" ready 2>/dev/null)
assert_eq "a slow helper is not a hold: stdout" "no task yet" "$OUT"
# Two polls: the first, the interval sleep to the window's end, and the last.
# Timed from before the helper, the 2 s helper read as a hold and re-polled at
# once: three polls or more.
assert_eq "a slow helper is not a hold: the interval is kept" "2" "$(cat "$STUB/n" 2>/dev/null)"

echo
echo "test-continuous-skip.sh: $PASS passed, $FAIL failed"
[ "$FAIL" -eq 0 ]
