#!/usr/bin/env bash
# Guard for the user's `model` setting. Sourced by scripts/model-switch-check.sh
# and scripts/smoke.sh; self-test: scripts/model-guard-test.sh.
#
# An interactive `/model <id>` saves <id> as the default `model` in the user's
# settings.json. The guard records the value before the first claude child
# starts and puts it back afterwards:
#
#   model_guard_begin <settings.json> <scratch dir> <own value>...
#       returns 2 (start nothing) when the guard cannot be set up
#   model_guard_restore   after a case; the lock is kept
#   model_guard_end       restore, then release the lock; does nothing when
#                         begin did not succeed
#
# <own value>... are the model ids the calling script itself can make claude
# save. Rules:
# - One run at a time: the lock is the directory `.provider-router-model.lock`
#   beside the settings file, holding the owner's pid. begin returns 2 while
#   that process is alive; the lock of a process that is gone is taken over.
# - The saved value and the own list are written to
#   `.provider-router-model.backup` beside the lock before begin returns, so
#   they outlive a killed run: the next begin restores from that file first.
#   It is removed after a good restore.
# - A settings file that exists but is not one JSON object (caught mid-write,
#   a comment, a trailing comma) is an error: 2 at begin, and a restore that
#   leaves the file and keeps the backup. It is never read as "no model key".
# - The value is kept as JSON: null, a number and an absent key come back as
#   they were.
# - Only a value from the own list is replaced. Any other value was set by
#   someone else during the run (a `/model` in another session, an edit): it
#   is left, with a warning, and becomes the value to restore from then on.
# - The restore is a read-modify-write of the whole file through jq, done only
#   when the value differs. The file is then re-serialized: 2-space indent,
#   jq's own escaping, a re-added `model` key last. It is written in place
#   with cat (the inode, the mode and a symlinked file are kept), and only
#   while the file's checksum is still the one that was read; otherwise the
#   restore starts over. A writer landing between that check and the write
#   can still lose its change.

MODEL_GUARD_FILE="" MODEL_GUARD_TMP="" MODEL_GUARD_LOCK="" MODEL_GUARD_BACKUP=""
MODEL_GUARD_HELD=0
# {"has": bool, "model": <the value>, "own": [ids]}
MODEL_GUARD_SAVED=""

_mg_say() { echo "model-guard: $*" >&2; }

# Prints {"has": bool, "model": <value>} for a settings file; an absent file
# has no key. Fails when the file is not exactly one JSON object.
_mg_read() {
  if [ ! -e "$1" ]; then echo '{"has":false,"model":null}'; return 0; fi
  jq -ces 'if length == 1 and (.[0] | type == "object") then .[0] | {has: has("model"), model: .model} else error("not one object") end' "$1" 2>/dev/null
}

_mg_sum() { if [ -e "$1" ]; then cksum <"$1"; else echo absent; fi; }

# Called between the checksum re-check and the write; the self-test overrides it.
_mg_before_write() { :; }

_mg_lock() {
  local pid try
  for try in 1 2; do
    if mkdir "$MODEL_GUARD_LOCK" 2>/dev/null; then
      echo "$$" >"$MODEL_GUARD_LOCK/pid"
      return 0
    fi
    pid="$(cat "$MODEL_GUARD_LOCK/pid" 2>/dev/null)"
    case "$pid" in '' | *[!0-9]*) pid="" ;; esac
    if [ -z "$pid" ] || kill -0 "$pid" 2>/dev/null; then
      _mg_say "another run holds $MODEL_GUARD_LOCK${pid:+ (pid $pid)}; nothing started. Remove that directory if no run is active."
      return 1
    fi
    _mg_say "taking over the lock of a run that is gone (pid $pid)"
    rm -rf "$MODEL_GUARD_LOCK"
  done
  _mg_say "cannot take $MODEL_GUARD_LOCK; nothing started"
  return 1
}

_mg_write_backup() {
  printf '%s\n' "$1" >"$MODEL_GUARD_BACKUP.$$" && mv -f "$MODEL_GUARD_BACKUP.$$" "$MODEL_GUARD_BACKUP"
}

# _mg_put <saved>: puts the saved value back. 0: the file holds it; 3: the
# file holds a value that is not in the own list, left as it is; 1: the file
# could not be read or kept changing, nothing written.
_mg_put() {
  local saved="$1" try sum cur tmp="$MODEL_GUARD_TMP/model-guard-restore.json"
  for try in 1 2 3 4 5; do
    sum="$(_mg_sum "$MODEL_GUARD_FILE")"
    cur="$(_mg_read "$MODEL_GUARD_FILE")" || {
      _mg_say "$MODEL_GUARD_FILE is not a JSON object; \`model\` not restored"
      return 1
    }
    jq -ne --argjson s "$saved" --argjson c "$cur" '$s.has == $c.has and (($s.has | not) or $s.model == $c.model)' >/dev/null && return 0
    if ! jq -ne --argjson s "$saved" --argjson c "$cur" '$c.has and any($s.own[]; . == $c.model)' >/dev/null; then
      _mg_say "\`model\` is now $(jq -nc --argjson c "$cur" 'if $c.has then $c.model else "absent" end'), not a value this run set: left as it is"
      return 3
    fi
    jq --argjson s "$saved" 'if $s.has then .model = $s.model else del(.model) end' "$MODEL_GUARD_FILE" >"$tmp" 2>/dev/null && [ -s "$tmp" ] || continue
    _mg_before_write
    [ "$(_mg_sum "$MODEL_GUARD_FILE")" = "$sum" ] || continue
    # cat keeps the file's inode and mode.
    cat "$tmp" >"$MODEL_GUARD_FILE" && return 0
  done
  _mg_say "$MODEL_GUARD_FILE kept changing; \`model\` not restored"
  return 1
}

model_guard_begin() {
  local file="$1" tmp="$2" dir cur old own
  shift 2
  dir="$(dirname "$file")"
  MODEL_GUARD_FILE="$file" MODEL_GUARD_TMP="$tmp"
  MODEL_GUARD_LOCK="$dir/.provider-router-model.lock" MODEL_GUARD_BACKUP="$dir/.provider-router-model.backup"
  _mg_read "$file" >/dev/null || {
    _mg_say "$file is not a JSON object (unreadable, or being written); nothing started"
    return 2
  }
  mkdir -p "$dir" 2>/dev/null
  _mg_lock || return 2
  MODEL_GUARD_HELD=1
  if [ -e "$MODEL_GUARD_BACKUP" ]; then
    old="$(jq -ce 'select(type == "object" and (.has | type == "boolean") and has("model") and (.own | type == "array"))' "$MODEL_GUARD_BACKUP" 2>/dev/null)"
    if [ -n "$old" ]; then
      _mg_say "an earlier run did not restore \`model\`; restoring it from $MODEL_GUARD_BACKUP"
      _mg_put "$old"
      [ $? -ne 1 ] || { _mg_unlock; return 2; }
    else
      _mg_say "ignoring an unreadable $MODEL_GUARD_BACKUP"
    fi
    rm -f "$MODEL_GUARD_BACKUP"
  fi
  cur="$(_mg_read "$file")" || {
    _mg_say "$file is not a JSON object; nothing started"
    _mg_unlock
    return 2
  }
  own="$(jq -nc '$ARGS.positional' --args "$@")"
  MODEL_GUARD_SAVED="$(jq -nc --argjson c "$cur" --argjson o "$own" '$c + {own: $o}')"
  [ -n "$MODEL_GUARD_SAVED" ] && _mg_write_backup "$MODEL_GUARD_SAVED" || {
    _mg_say "cannot write $MODEL_GUARD_BACKUP; nothing started"
    _mg_unlock
    return 2
  }
}

_mg_unlock() {
  rm -rf "$MODEL_GUARD_LOCK"
  MODEL_GUARD_HELD=0
}

model_guard_restore() {
  [ "$MODEL_GUARD_HELD" = 1 ] || return 0
  local rc cur
  _mg_put "$MODEL_GUARD_SAVED"
  rc=$?
  [ "$rc" = 3 ] || return "$rc"
  # Someone else's value: from now on that is the one to put back.
  cur="$(_mg_read "$MODEL_GUARD_FILE")" || return 1
  MODEL_GUARD_SAVED="$(jq -nc --argjson c "$cur" --argjson s "$MODEL_GUARD_SAVED" '$c + {own: $s.own}')"
  _mg_write_backup "$MODEL_GUARD_SAVED"
}

model_guard_end() {
  [ "$MODEL_GUARD_HELD" = 1 ] || return 0
  if model_guard_restore; then rm -f "$MODEL_GUARD_BACKUP"
  else _mg_say "the saved value stays in $MODEL_GUARD_BACKUP; the next run restores it"; fi
  _mg_unlock
}
