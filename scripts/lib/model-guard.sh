#!/usr/bin/env bash
# Guard for the user's `model` setting. Sourced by scripts/model-switch-check.sh
# and scripts/smoke.sh; self-test: scripts/model-guard-test.sh.
#
# An interactive `/model <id>` saves <id> as the default `model` in the user's
# settings.json. The guard records the value before the first claude child
# starts and puts it back afterwards:
#
#   model_guard_begin <settings.json> <own value>...
#       returns 2 (start nothing) when the guard cannot be set up
#   model_guard_restore   after a case; the lock is kept
#   model_guard_end       restore, then release the lock; does nothing when
#                         begin did not succeed
#
# <own value>... are the model ids the calling script itself can make claude
# save. Rules:
# - One run at a time: the lock is the directory `.provider-router-model.lock`
#   beside the settings file, holding the owner's pid. begin returns 2 while
#   that process is alive, or cannot be signalled (only "No such process"
#   counts as gone). The lock of a process that is gone is taken over,
#   one run at a time (a second directory, `<lock>.takeover`, held only for
#   the takeover). A lock without a pid, or a takeover directory left by a
#   run killed inside it, counts as held: remove it by hand.
# - The saved value and the own list are written to
#   `.provider-router-model.backup` beside the lock before begin returns, so
#   they outlive a killed run. Only the good end of the run that wrote it
#   removes it. A begin that finds one never restores or deletes it by
#   itself: it returns 2 and prints the saved value, the current one, the
#   file's path and the two ways out: set `model` yourself and delete the
#   file, or run again with MODEL_GUARD_RECOVER=1, which puts the saved value
#   back whatever the file holds now, removes the backup and goes on.
# - A settings file that exists but is not one JSON object (caught mid-write,
#   a comment, a trailing comma) is an error: 2 at begin, and a restore that
#   leaves the file and keeps the backup. It is never read as "no model key".
# - The value is kept as JSON: null, a number and an absent key come back as
#   they were.
# - Only a value from the own list is replaced. Any other value was set by
#   someone else during the run (a `/model` in another session, an edit): it
#   is left, with a warning naming it and the value saved before, and becomes
#   the value to restore from then on. The exception cannot be told apart: a
#   model the user sets during the run that is on the own list (`haiku`, say)
#   is taken for the run's own and replaced by the saved value.
# - The restore is a read-modify-write of the whole file through jq, done only
#   when the value differs. The file is then re-serialized: 2-space indent,
#   jq's own escaping, a re-added `model` key last. The new text is written
#   to a temp file beside the settings file (beside its target when it is a
#   symlink, which stays one; with the file's mode) and renamed over it, so
#   the file is never empty or half written, whatever cuts the run. The
#   rename happens only while the file's checksum is still the one that was
#   read; otherwise the restore starts over. Residual: a writer landing
#   between that check and the rename loses its change; the file gets a new
#   inode; a run killed mid-restore can leave `<settings>.provider-router.<pid>`.

MODEL_GUARD_FILE="" MODEL_GUARD_LOCK="" MODEL_GUARD_BACKUP=""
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

# The file a symlinked settings file points to (the path itself otherwise).
_mg_target() {
  local f="$1" l n=0
  while [ -L "$f" ] && [ "$n" -lt 20 ]; do
    l="$(readlink "$f")"
    case "$l" in /*) f="$l" ;; *) f="$(dirname "$f")/$l" ;; esac
    n=$((n + 1))
  done
  printf '%s\n' "$f"
}

# "model" as text for a message: the JSON value, or `absent`.
_mg_show() { jq -nr --argjson v "$1" 'if $v.has then $v.model | tojson else "absent" end'; }

# Called between the checksum re-check and the rename; the self-test overrides it.
_mg_before_write() { :; }

_mg_lock_pid() {
  local pid=""
  [ -f "$MODEL_GUARD_LOCK/pid" ] && read -r pid <"$MODEL_GUARD_LOCK/pid"
  case "$pid" in '' | *[!0-9]*) pid="" ;; esac
  printf '%s\n' "$pid"
}

# Gone only when the system says there is no such process: a refused signal
# (a sandbox, another user's process) is a live owner.
_mg_gone() {
  case "$(LC_ALL=C kill -0 "$1" 2>&1)" in *"No such process"*) return 0 ;; esac
  return 1
}

_mg_lock() {
  local pid
  if mkdir "$MODEL_GUARD_LOCK" 2>/dev/null; then
    echo "$$" >"$MODEL_GUARD_LOCK/pid"
  else
    pid="$(_mg_lock_pid)"
    if [ -z "$pid" ] || ! _mg_gone "$pid"; then
      _mg_say "another run holds $MODEL_GUARD_LOCK${pid:+ (pid $pid)}; nothing started. Remove that directory if no run is active."
      return 1
    fi
    # The owner is gone. One run at a time may take the lock over: inside the
    # takeover directory the pid is read again, so a lock another run has
    # just taken is never removed.
    mkdir "$MODEL_GUARD_LOCK.takeover" 2>/dev/null || {
      _mg_say "another run is taking over $MODEL_GUARD_LOCK; nothing started. Remove $MODEL_GUARD_LOCK.takeover if no run is active."
      return 1
    }
    pid="$(_mg_lock_pid)"
    if [ -n "$pid" ] && _mg_gone "$pid"; then
      _mg_say "taking over the lock of a run that is gone (pid $pid)"
      rm -rf "$MODEL_GUARD_LOCK"
      mkdir "$MODEL_GUARD_LOCK" 2>/dev/null && echo "$$" >"$MODEL_GUARD_LOCK/pid"
    fi
    rmdir "$MODEL_GUARD_LOCK.takeover" 2>/dev/null
  fi
  [ "$(_mg_lock_pid)" = "$$" ] && return 0
  _mg_say "another run took $MODEL_GUARD_LOCK; nothing started"
  return 1
}

_mg_write_backup() {
  printf '%s\n' "$1" >"$MODEL_GUARD_BACKUP.$$" && mv -f "$MODEL_GUARD_BACKUP.$$" "$MODEL_GUARD_BACKUP" && return 0
  rm -f "$MODEL_GUARD_BACKUP.$$"
  return 1
}

# _mg_put <saved>: puts the saved value back. 0: the file holds it; 3: the
# file holds a value that is not in the own list, left as it is (never with
# `force` in <saved>); 1: the file could not be read or written, or kept
# changing; it is as it was.
_mg_put() {
  local saved="$1" try sum cur target new
  for try in 1 2 3 4 5; do
    sum="$(_mg_sum "$MODEL_GUARD_FILE")"
    cur="$(_mg_read "$MODEL_GUARD_FILE")" || {
      _mg_say "$MODEL_GUARD_FILE is not a JSON object; \`model\` not restored"
      return 1
    }
    jq -ne --argjson s "$saved" --argjson c "$cur" '$s.has == $c.has and (($s.has | not) or $s.model == $c.model)' >/dev/null && return 0
    if ! jq -ne --argjson s "$saved" --argjson c "$cur" '$s.force == true or ($c.has and any($s.own[]; . == $c.model))' >/dev/null; then
      _mg_say "\`model\` is now $(_mg_show "$cur") (was $(_mg_show "$saved") before the run), not a value this run set: left as it is"
      return 3
    fi
    target="$(_mg_target "$MODEL_GUARD_FILE")"
    new="$target.provider-router.$$"
    # cp -p first: the new file gets the settings file's mode. The new text
    # must itself be one JSON object before it replaces anything.
    cp -p "$target" "$new" 2>/dev/null \
      && { jq --argjson s "$saved" 'if $s.has then .model = $s.model else del(.model) end' "$target" >"$new"; } 2>/dev/null \
      && jq -e 'type == "object"' "$new" >/dev/null 2>&1 || {
      rm -f "$new"
      _mg_say "cannot write beside $target; \`model\` not restored"
      return 1
    }
    _mg_before_write
    if [ "$(_mg_sum "$MODEL_GUARD_FILE")" = "$sum" ]; then
      # A rename: the file is the old text or the new one, never between.
      mv -f "$new" "$target" 2>/dev/null && return 0
      rm -f "$new"
      _mg_say "cannot replace $target; \`model\` not restored"
      return 1
    fi
    rm -f "$new"
  done
  _mg_say "$MODEL_GUARD_FILE kept changing; \`model\` not restored"
  return 1
}

# A backup left by an earlier run: never restored or deleted without the
# user's word. 0 only when MODEL_GUARD_RECOVER=1 put its value back.
_mg_leftover() {
  local old cur
  old="$(jq -ce 'select(type == "object" and (.has | type == "boolean") and has("model") and (.own | type == "array"))' "$MODEL_GUARD_BACKUP" 2>/dev/null)" || old=""
  cur="$(_mg_read "$MODEL_GUARD_FILE")" || return 1
  if [ -z "$old" ]; then
    _mg_say "an earlier run left $MODEL_GUARD_BACKUP, which cannot be read; nothing started. Check \`model\` (now $(_mg_show "$cur")) and delete that file."
    return 1
  fi
  if [ "${MODEL_GUARD_RECOVER:-}" = 1 ]; then
    _mg_say "putting back \`model\` $(_mg_show "$old") (now $(_mg_show "$cur")) from $MODEL_GUARD_BACKUP"
    _mg_put "$(jq -nc --argjson o "$old" '$o + {force: true}')" && rm -f "$MODEL_GUARD_BACKUP" && return 0
    return 1
  fi
  _mg_say "an earlier run did not put \`model\` back; nothing started. Saved then: $(_mg_show "$old"); now: $(_mg_show "$cur"); backup: $MODEL_GUARD_BACKUP. Either set \`model\` yourself if needed and delete that file, or run again with MODEL_GUARD_RECOVER=1 to put $(_mg_show "$old") back."
  return 1
}

model_guard_begin() {
  local file="$1" dir cur own
  shift
  dir="$(dirname "$file")"
  MODEL_GUARD_FILE="$file"
  MODEL_GUARD_LOCK="$dir/.provider-router-model.lock" MODEL_GUARD_BACKUP="$dir/.provider-router-model.backup"
  _mg_read "$file" >/dev/null || {
    _mg_say "$file is not a JSON object (unreadable, or being written); nothing started"
    return 2
  }
  mkdir -p "$dir" 2>/dev/null
  _mg_lock || return 2
  MODEL_GUARD_HELD=1
  if [ -e "$MODEL_GUARD_BACKUP" ]; then
    _mg_leftover || { _mg_unlock; return 2; }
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
  else _mg_say "the saved value stays in $MODEL_GUARD_BACKUP; the next run stops there and says how to put it back"; fi
  _mg_unlock
}
