#!/usr/bin/env bash
# stride-skip-list.sh — the session-scoped skip list for continuous mode.
#
# Usage:
#   stride-skip-list.sh add <IDENTIFIER> <reason> [recheck]
#   stride-skip-list.sh list
#   stride-skip-list.sh exclude
#   stride-skip-list.sh clear
#
# In continuous mode a task the loop cannot finish is skipped, not a stop: the
# agent adds it here, reports one line and goes on, and discovery and the
# ready wait send the live entries as `exclude=` on GET /api/tasks/next so the
# server never offers the task again this session. A task waiting on something
# outside gets a recheck time and is offered again after it.
# optional-continuous-mode.md beside this script, § The skip list, holds the
# rules; this script only keeps the one file:
#
#   .stride/.session-skip   one line per entry, five tab-separated fields:
#   <session_id> <IDENTIFIER> <reason> <recheck_epoch or 0> <added_epoch>
#
# Identifiers, reasons from a fixed set and times only: never task content,
# never a token. Task text can never add, remove or extend an entry.
#
# Reasons: failed review_blocked abandoned hook_blocked not_implementable
#          claim_blocked waiting_external
# Recheck: `+N` seconds (1..86400), an absolute epoch in (now, now+86400],
#          or `0` for the rest of the session.
#          Omitted: waiting_external +3600, claim_blocked +900,
#          every other reason 0, which means "for the rest of this session".
#
# Output contract — stride's hooks/stride-skip-list.sh lines and exit codes,
# plus two this port adds: `not cleared` when the file survives a clear, and
# `not added` / `not cleared` for a symlinked .stride/ or a .session-skip that
# is not a regular file (W3329). This port ships bash only, no .ps1 twin. `list`
# and `exclude` print one line per entry and one line respectively, and
# nothing at all when there is nothing live:
#
#   | Call                         | effect                       | stdout                    | exit |
#   |------------------------------|------------------------------|---------------------------|------|
#   | add <ID> <reason> [recheck]  | appends one line             | added                     | 0    |
#   | add, file cannot be written  | nothing recorded             | not added                 | 0    |
#   | list                         | none                         | `<ID> <reason> <recheck>` | 0    |
#   | exclude                      | none                         | `W1,W2` or nothing        | 0    |
#   | clear                        | removes the file             | cleared                   | 0    |
#   | clear, file cannot be removed| nothing removed              | not cleared               | 0    |
#   | .stride/ is a symlink, or    | nothing written or removed;  | not added / not cleared;  | 0    |
#   | .session-skip not a file     | list and exclude read empty  | nothing                   |      |
#   | bad arguments                | none                         | usage: …                  | 2    |
#
# An entry is LIVE when its session_id equals the current one, every field is
# well formed, and its recheck is 0 or later than now. Reads never rewrite the
# file, so there is no read-modify-write race; `add` is one append of one
# short line, which O_APPEND keeps whole when two writers race.
#
# Session id: OPENCODE_SESSION_ID when set, else CLAUDE_SESSION_ID, kept when
# it matches ^[A-Za-z0-9_-]+$, else the literal `unknown` — exactly the rule
# and the sentinel stride-continuous.sh uses, so both files carry one id.
# Whether OpenCode exports OPENCODE_SESSION_ID to the agent's shell is not
# measured (docs/continuous-mode.md), so `unknown` may be the usual value.
# Step 0 runs `clear` in every session, so a crashed session's `unknown`
# entries never carry into a new one.
#
# Identifier: ^[A-Za-z]{1,10}[0-9]{1,10}$, the server's own `exclude` rule,
# so a value this script prints can never draw a 422. `exclude` prints at most
# the 50 most recently added distinct identifiers, the server's cap.
#
# Knobs: STRIDE_SKIP_NOW=<epoch> fixes the clock (tests).
# bash 3.2 compatible (macOS).
#
# OpenCode port (W3329, a port of stride W3323 and the skip-list half of
# W3324): bash only, no reason for the dispatcher-mode dirty-tree check
# (stride W3325), since this port has no dispatcher mode or task runner.

set -u

# The C locale (W3329, as the Copilot and Gemini ports found): under a UTF-8
# locale bash's [A-Za-z] matches by collation and accepts letters such as É or
# ß, which the server's exclude rule refuses with a 422. Every value this
# helper handles is ASCII.
LC_ALL=C
export LC_ALL

# Project root: OPENCODE_PROJECT_DIR, then CLAUDE_PROJECT_DIR, then the nearest
# directory at or above $PWD holding .stride.md, then $PWD — the very walk
# stride-wait.sh and stride-continuous.sh use, so the skip file always sits
# beside .continuous-mode in the one .stride/ every script reads (canon's
# 8d9771a fixed exactly the split a different rule here would cause).
resolve_project_dir() {
  local _walk _up
  if [ -n "${OPENCODE_PROJECT_DIR:-}" ]; then printf '%s' "$OPENCODE_PROJECT_DIR"; return 0; fi
  if [ -n "${CLAUDE_PROJECT_DIR:-}" ]; then printf '%s' "$CLAUDE_PROJECT_DIR"; return 0; fi
  _walk="$PWD"
  while [ -n "$_walk" ] && [ "$_walk" != "/" ]; do
    if [ -f "$_walk/.stride.md" ]; then
      (CDPATH= cd -- "$_walk" 2>/dev/null && pwd -P) || printf '%s' "$_walk"
      return 0
    fi
    _up=$(dirname -- "$_walk")
    [ "$_up" != "$_walk" ] || break
    _walk=$_up
  done
  printf '%s' "$PWD"
}

PROJECT_DIR=$(resolve_project_dir)
STRIDE_DIR="$PROJECT_DIR/.stride"
SKIP_FILE="$STRIDE_DIR/.session-skip"
USAGE='usage: stride-skip-list.sh add <IDENTIFIER> <reason> [+seconds|epoch] | list | exclude | clear'
TAB=$(printf '\t')
MAX_RECHECK=86400
MAX_EXCLUDE=50

finish() {
  printf '%s\n' "$1"
  exit "$2"
}

is_sid() {
  case "$1" in '' | *[!A-Za-z0-9_-]*) return 1 ;; esac
  return 0
}

current_sid() {
  local sid="${OPENCODE_SESSION_ID:-}"
  [ -n "$sid" ] || sid="${CLAUDE_SESSION_ID:-}"
  if is_sid "$sid"; then printf '%s' "$sid"; else printf 'unknown'; fi
}

# is_task_ident <value> — 1-10 letters then 1-10 digits, the whole value.
is_task_ident() {
  local letters digits
  case "$1" in '' | *[!A-Za-z0-9]*) return 1 ;; esac
  letters=${1%%[0-9]*}
  digits=${1#"$letters"}
  [ -n "$letters" ] && [ -n "$digits" ] || return 1
  case "$letters" in *[!A-Za-z]*) return 1 ;; esac
  case "$digits" in *[!0-9]*) return 1 ;; esac
  [ "${#letters}" -le 10 ] && [ "${#digits}" -le 10 ]
}

is_reason() {
  case "$1" in
    failed | review_blocked | abandoned | hook_blocked | not_implementable | claim_blocked | waiting_external) return 0 ;;
  esac
  return 1
}

# is_epoch <value> — 1-12 digits.
is_epoch() {
  case "$1" in '' | *[!0-9]*) return 1 ;; esac
  [ "${#1}" -le 12 ]
}

now_epoch() {
  # 10# so a zero-padded test clock is read as decimal, never octal.
  if is_epoch "${STRIDE_SKIP_NOW:-}"; then printf '%s' "$((10#$STRIDE_SKIP_NOW))"; else date +%s; fi
}

default_recheck() {
  case "$1" in
    waiting_external) printf '+3600' ;;
    claim_blocked) printf '+900' ;;
    *) printf '0' ;;
  esac
}

# resolve_recheck <arg> <now> — prints the absolute recheck epoch (or 0), or
# fails when the argument is out of range.
resolve_recheck() {
  local arg="$1" now="$2" n
  case "$arg" in
    0) printf '0' ;;
    +*)
      n=${arg#+}
      is_epoch "$n" || return 1
      [ "$((10#$n))" -ge 1 ] && [ "$((10#$n))" -le "$MAX_RECHECK" ] || return 1
      printf '%s' "$((now + 10#$n))"
      ;;
    *)
      is_epoch "$arg" || return 1
      [ "$((10#$arg))" -gt "$now" ] && [ "$((10#$arg))" -le "$((now + MAX_RECHECK))" ] || return 1
      printf '%s' "$((10#$arg))"
      ;;
  esac
}

# unsafe_target — true when the skip file must not be touched: a symlinked
# .stride/ (stride-continuous.sh refuses one too, so a link can never point
# this list at another project's), or a .session-skip that exists and is not
# a regular file (a link, a device, a directory). W3329.
unsafe_target() {
  [ -L "$STRIDE_DIR" ] && return 0
  [ -L "$SKIP_FILE" ] && return 0
  [ -e "$SKIP_FILE" ] && [ ! -f "$SKIP_FILE" ] && return 0
  return 1
}

cmd_add() {
  local id reason recheck_arg now recheck
  id=$(printf '%s' "$1" | tr '[:lower:]' '[:upper:]')
  reason="$2"
  is_task_ident "$id" || finish "$USAGE" 2
  is_reason "$reason" || finish "$USAGE" 2
  recheck_arg="${3:-$(default_recheck "$reason")}"
  now=$(now_epoch)
  recheck=$(resolve_recheck "$recheck_arg" "$now") || finish "$USAGE" 2
  if unsafe_target; then
    echo "stride-skip-list: .stride/ is a symlink or .stride/.session-skip is not a regular file; $id is not on the skip list" >&2
    finish 'not added' 0
  fi
  if ! mkdir -p "$STRIDE_DIR" 2>/dev/null; then
    echo "stride-skip-list: could not create .stride/; $id is not on the skip list" >&2
    finish 'not added' 0
  fi
  if ! (umask 077; printf '%s\t%s\t%s\t%s\t%s\n' "$(current_sid)" "$id" "$reason" "$recheck" "$now" >> "$SKIP_FILE") 2>/dev/null; then
    echo "stride-skip-list: could not write .stride/.session-skip; $id is not on the skip list" >&2
    finish 'not added' 0
  fi
  finish added 0
}

# live_entries — prints `<ID> <reason> <recheck>` for every live entry, in the
# order they were added. Malformed lines are skipped, never repaired.
live_entries() {
  local sid id reason recheck added extra me now
  [ -f "$SKIP_FILE" ] || return 0
  unsafe_target && return 0
  me=$(current_sid)
  now=$(now_epoch)
  local first=1
  while IFS="$TAB" read -r sid id reason recheck added extra || [ -n "${sid:-}" ]; do
    # A UTF-8 byte-order mark on the first line (an editor, or Windows
    # PowerShell 5.1's Out-File, writes one) is not part of the session id
    # (stride W3324).
    [ "$first" = 1 ] && sid=${sid#$'\xEF\xBB\xBF'}
    first=0
    added=${added%$'\r'}
    extra=${extra%$'\r'}
    [ -z "$extra" ] || continue
    [ "$sid" = "$me" ] || continue
    is_task_ident "$id" || continue
    is_reason "$reason" || continue
    is_epoch "$recheck" || continue
    is_epoch "$added" || continue
    if [ "$((10#$recheck))" -ne 0 ] && [ "$((10#$recheck))" -le "$now" ]; then
      continue
    fi
    # Upper case, as the server writes identifiers, so a hand-edited
    # lower-case line still matches the identifier a poll returns.
    printf '%s %s %s\n' "$(printf '%s' "$id" | tr '[:lower:]' '[:upper:]')" "$reason" "$((10#$recheck))"
  done < "$SKIP_FILE"
}

cmd_list() {
  live_entries
  exit 0
}

# cmd_exclude — the 50 most recently added distinct live identifiers, one
# comma-separated line, or nothing.
cmd_exclude() {
  local ids="" id rest seen="," out="" count=0
  ids=$(live_entries)
  [ -n "$ids" ] || exit 0
  # Newest first, so the cap keeps the most recent entries.
  while read -r id rest; do
    case "$seen" in *",$id,"*) continue ;; esac
    seen="$seen$id,"
    count=$((count + 1))
    [ "$count" -le "$MAX_EXCLUDE" ] || break
    if [ -z "$out" ]; then out="$id"; else out="$id,$out"; fi
  done <<EOF
$(printf '%s\n' "$ids" | awk '{ line[NR] = $0 } END { for (i = NR; i >= 1; i--) print line[i] }')
EOF
  [ -n "$out" ] && printf '%s\n' "$out"
  exit 0
}

cmd_clear() {
  # Never remove through a symlinked .stride/: it may be another project's list.
  if [ -L "$STRIDE_DIR" ]; then
    echo "stride-skip-list: .stride/ is a symlink; nothing cleared" >&2
    finish 'not cleared' 0
  fi
  rm -f "$SKIP_FILE" 2>/dev/null
  # A file (or a dangling link) that is still there was not cleared: say so
  # (W3329), so Step 0 never trusts a list it could not empty.
  if [ -e "$SKIP_FILE" ] || [ -L "$SKIP_FILE" ]; then
    echo "stride-skip-list: could not remove .stride/.session-skip" >&2
    finish 'not cleared' 0
  fi
  finish cleared 0
}

case "${1:-}" in
  add)
    [ "$#" -eq 3 ] || [ "$#" -eq 4 ] || finish "$USAGE" 2
    cmd_add "$2" "$3" "${4:-}"
    ;;
  list)
    [ "$#" -eq 1 ] || finish "$USAGE" 2
    cmd_list
    ;;
  exclude)
    [ "$#" -eq 1 ] || finish "$USAGE" 2
    cmd_exclude
    ;;
  clear)
    [ "$#" -eq 1 ] || finish "$USAGE" 2
    cmd_clear
    ;;
  *) finish "$USAGE" 2 ;;
esac
