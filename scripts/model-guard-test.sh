#!/usr/bin/env bash
# Self-test of scripts/lib/model-guard.sh, against settings files in a temp
# directory only (never the user's own). No claude, no network.
#
# usage: scripts/model-guard-test.sh
# Needs jq. Exit 1 on any failed assertion.

set -uo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
GUARD="$ROOT/scripts/lib/model-guard.sh"
command -v jq >/dev/null || { echo "jq not found"; exit 2; }
T="$(mktemp -d "${TMPDIR:-/tmp}/provider-router-guard-test.XXXXXX")"
trap 'rm -rf "$T"' EXIT

PASS=0 FAIL=0
# t <name> <function>: runs one case in a subshell with its own directory
# ($D), settings file ($F) and scratch directory ($W).
t() {
  local name="$1" d="$T/$2"
  mkdir -p "$d/conf" "$d/work"
  if (D="$d/conf" F="$d/conf/settings.json" W="$d/work"; . "$GUARD" 2>/dev/null || { echo "      cannot source $GUARD"; exit 1; }; "$2") >"$d/out" 2>&1; then
    PASS=$((PASS + 1)); echo "PASS  $name"
  else
    FAIL=$((FAIL + 1)); echo "FAIL  $name"; sed 's/^/      /' "$d/out"
  fi
}
eq() { [ "$1" = "$2" ] || { echo "expected: $2"; echo "     got: $1"; exit 1; }; }
json() { jq -cS . "$F"; }
clean() { [ ! -e "$D/.provider-router-model.lock" ] || { echo "lock left"; exit 1; }; [ ! -e "$D/.provider-router-model.backup" ] || { echo "backup left"; exit 1; }; }
OWN="custom:mock:m custom:mock:m2 haiku"
child() { jq --arg m "$1" '.model = $m' "$F" >"$W/child.json" && cat "$W/child.json" >"$F"; }

string_value() {
  echo '{"model":"opus","x":1}' >"$F"
  model_guard_begin "$F" $OWN || exit 1
  [ -s "$D/.provider-router-model.backup" ] || { echo "no backup before the first child"; exit 1; }
  eq "$(jq -cS . "$D/.provider-router-model.backup")" '{"has":true,"model":"opus","own":["custom:mock:m","custom:mock:m2","haiku"]}'
  child custom:mock:m
  model_guard_restore || exit 1
  eq "$(json)" '{"model":"opus","x":1}'
  child custom:mock:m2
  model_guard_end
  eq "$(json)" '{"model":"opus","x":1}'
  clean
}

absent_key() {
  echo '{"x":1}' >"$F"
  model_guard_begin "$F" $OWN || exit 1
  child haiku
  model_guard_end
  eq "$(json)" '{"x":1}'
  clean
}

null_value() {
  echo '{"model":null,"x":1}' >"$F"
  model_guard_begin "$F" $OWN || exit 1
  child custom:mock:m
  model_guard_end
  eq "$(json)" '{"model":null,"x":1}'
  clean
}

number_value() {
  echo '{"model":7}' >"$F"
  model_guard_begin "$F" $OWN || exit 1
  child custom:mock:m
  model_guard_end
  eq "$(json)" '{"model":7}'
}

absent_file() {
  model_guard_begin "$F" $OWN || exit 1
  echo '{"model":"custom:mock:m","y":2}' >"$F"
  model_guard_end
  eq "$(json)" '{"y":2}'
  clean
}

untouched_run() {
  printf '{\n    "model": "opus",\n    "k": "caf\\u00e9"\n}\n' >"$F"
  local before; before="$(cksum <"$F")"
  model_guard_begin "$F" $OWN || exit 1
  model_guard_restore || exit 1
  model_guard_end
  eq "$(cksum <"$F")" "$before"
  clean
}

unparseable_at_begin() {
  local text
  for text in '{"model":"opus",}' '{"model":"opus"' '' '[1]' '"opus"' '{"model":"opus"} {"model":"x"}'; do
    printf '%s' "$text" >"$F"
    model_guard_begin "$F" $OWN
    eq "$?" 2
    eq "$(cat "$F")" "$text"
    clean
    # end without a successful begin touches nothing.
    model_guard_end
    eq "$(cat "$F")" "$text"
  done
}

lock_held() {
  echo '{"model":"opus"}' >"$F"
  model_guard_begin "$F" $OWN || exit 1
  child custom:mock:m
  # A second run (its own process) while the first is alive.
  bash -c '. "$1"; model_guard_begin "$2" custom:mock:m; rc=$?; model_guard_end; exit $rc' _ "$GUARD" "$F"
  eq "$?" 2
  eq "$(json)" '{"model":"custom:mock:m"}'
  [ -d "$D/.provider-router-model.lock" ] || { echo "the second run removed the first run's lock"; exit 1; }
  eq "$(jq -r .model "$D/.provider-router-model.backup")" opus
  model_guard_end
  eq "$(json)" '{"model":"opus"}'
  clean
}

lock_without_pid() {
  echo '{"model":"opus"}' >"$F"
  mkdir "$D/.provider-router-model.lock"
  model_guard_begin "$F" $OWN
  eq "$?" 2
  [ -d "$D/.provider-router-model.lock" ] || { echo "lock removed"; exit 1; }
}

# A dead pid: a child that has already exited.
dead_pid() { bash -c 'echo $$'; }

foreign_value() {
  echo '{"model":"opus"}' >"$F"
  model_guard_begin "$F" $OWN || exit 1
  child custom:mock:m
  # The user switches in another session during the run.
  child sonnet
  model_guard_restore 2>"$W/err"
  eq "$(json)" '{"model":"sonnet"}'
  grep -q 'left as it is' "$W/err" || { echo "no warning"; cat "$W/err"; exit 1; }
  # The warning names the value the run had saved, so it is not lost.
  grep 'left as it is' "$W/err" | grep -q 'was "opus"' || { echo "the warning does not name the saved value"; cat "$W/err"; exit 1; }
  # A later case sets the mock id again: the user's newer choice comes back.
  child custom:mock:m
  model_guard_end
  eq "$(json)" '{"model":"sonnet"}'
  clean
}

foreign_value_at_end() {
  echo '{"model":"opus"}' >"$F"
  model_guard_begin "$F" $OWN || exit 1
  jq 'del(.model)' "$F" >"$W/c" && cat "$W/c" >"$F"
  model_guard_end
  eq "$(json)" '{}'
  clean
}

unparseable_at_restore() {
  echo '{"model":"opus"}' >"$F"
  model_guard_begin "$F" $OWN || exit 1
  printf '{"model":"custom:mock:m"' >"$F"
  model_guard_restore && { echo "restore reported success"; exit 1; }
  model_guard_end
  eq "$(cat "$F")" '{"model":"custom:mock:m"'
  [ ! -e "$D/.provider-router-model.lock" ] || { echo "lock left"; exit 1; }
  eq "$(jq -r .model "$D/.provider-router-model.backup")" opus
  # The next run stops on that backup until the user resolves it.
  echo '{"model":"custom:mock:m"}' >"$F"
  model_guard_begin "$F" $OWN
  eq "$?" 2
  eq "$(json)" '{"model":"custom:mock:m"}'
  MODEL_GUARD_RECOVER=1 model_guard_begin "$F" $OWN || exit 1
  eq "$(json)" '{"model":"opus"}'
  model_guard_end
  clean
}

changed_between_read_and_write() {
  echo '{"model":"opus","other":1}' >"$F"
  model_guard_begin "$F" $OWN || exit 1
  child custom:mock:m
  # Another writer changes another key after the guard read the file.
  _mg_before_write() {
    [ -e "$W/raced" ] && return 0
    : >"$W/raced"
    jq '.other = 2' "$F" >"$W/race.json" && cat "$W/race.json" >"$F"
  }
  model_guard_end
  [ -e "$W/raced" ] || { echo "the hook did not run"; exit 1; }
  eq "$(json)" '{"model":"opus","other":2}'
  clean
}

BACKUP_OPUS='{"has":true,"model":"opus","own":["custom:mock:m"]}'

killed_run() {
  # What a killed run leaves: its lock, its backup and the mock id.
  echo '{"model":"custom:mock:m","x":1}' >"$F"
  mkdir "$D/.provider-router-model.lock"
  dead_pid >"$D/.provider-router-model.lock/pid"
  echo "$BACKUP_OPUS" >"$D/.provider-router-model.backup"
  model_guard_begin "$F" $OWN 2>"$W/err"
  eq "$?" 2
  eq "$(json)" '{"model":"custom:mock:m","x":1}'
  eq "$(cat "$D/.provider-router-model.backup")" "$BACKUP_OPUS"
  [ ! -e "$D/.provider-router-model.lock" ] || { echo "lock left"; exit 1; }
  # The message: the saved value, the current one, the path, the way out.
  grep -q '"opus"' "$W/err" && grep -q '"custom:mock:m"' "$W/err" && grep -qF "$D/.provider-router-model.backup" "$W/err" && grep -q 'MODEL_GUARD_RECOVER=1' "$W/err" || { echo "message incomplete"; cat "$W/err"; exit 1; }
  # end after the refused begin touches nothing.
  model_guard_end
  eq "$(cat "$D/.provider-router-model.backup")" "$BACKUP_OPUS"
  # Still refused the next time, however long after.
  model_guard_begin "$F" $OWN 2>/dev/null
  eq "$?" 2
  eq "$(cat "$D/.provider-router-model.backup")" "$BACKUP_OPUS"
}

killed_run_recover() {
  echo '{"model":"custom:mock:m","x":1}' >"$F"
  echo "$BACKUP_OPUS" >"$D/.provider-router-model.backup"
  MODEL_GUARD_RECOVER=1 model_guard_begin "$F" $OWN || exit 1
  eq "$(json)" '{"model":"opus","x":1}'
  # The backup is now this run's own.
  eq "$(jq -c '[.has, .model, .own]' "$D/.provider-router-model.backup")" '[true,"opus",["custom:mock:m","custom:mock:m2","haiku"]]'
  child haiku
  model_guard_end
  eq "$(json)" '{"model":"opus","x":1}'
  clean
}

killed_run_recover_any_value() {
  # The opt-in is the user's word: it restores whatever the file holds now,
  # and an absent key in the backup removes the key.
  echo '{"model":"sonnet","x":1}' >"$F"
  echo '{"has":false,"model":null,"own":["haiku"]}' >"$D/.provider-router-model.backup"
  MODEL_GUARD_RECOVER=1 model_guard_begin "$F" $OWN || exit 1
  eq "$(json)" '{"x":1}'
  model_guard_end
  clean
}

killed_run_recover_fails() {
  echo '{"model":"custom:mock:m"}' >"$F"
  echo "$BACKUP_OPUS" >"$D/.provider-router-model.backup"
  mv() { return 1; }
  MODEL_GUARD_RECOVER=1 model_guard_begin "$F" $OWN
  eq "$?" 2
  unset -f mv
  eq "$(json)" '{"model":"custom:mock:m"}'
  eq "$(cat "$D/.provider-router-model.backup")" "$BACKUP_OPUS"
}

unreadable_backup() {
  echo '{"model":"opus"}' >"$F"
  printf '{"has":tr' >"$D/.provider-router-model.backup"
  MODEL_GUARD_RECOVER=1 model_guard_begin "$F" $OWN 2>"$W/err"
  eq "$?" 2
  eq "$(cat "$D/.provider-router-model.backup")" '{"has":tr'
  eq "$(json)" '{"model":"opus"}'
  grep -qF "$D/.provider-router-model.backup" "$W/err" || { echo "the message lacks the path"; exit 1; }
}

lock_owner_not_signalable() {
  # kill -0 refused (a sandbox, another user's process) is not "gone".
  echo '{"model":"opus"}' >"$F"
  mkdir "$D/.provider-router-model.lock"
  dead_pid >"$D/.provider-router-model.lock/pid"
  kill() { echo "kill: ($2) - Operation not permitted" >&2; return 1; }
  model_guard_begin "$F" $OWN
  eq "$?" 2
  unset -f kill
  [ -d "$D/.provider-router-model.lock" ] || { echo "the lock was taken over"; exit 1; }
}

cannot_write_beside() {
  mkdir "$D/ro"
  echo '{"model":"opus"}' >"$D/ro/s.json"
  ln -s ro/s.json "$F"
  model_guard_begin "$F" $OWN || exit 1
  echo '{"model":"custom:mock:m"}' >"$D/ro/s.json"
  chmod 555 "$D/ro"
  model_guard_restore 2>"$W/err"
  eq "$?" 1
  chmod 755 "$D/ro"
  eq "$(wc -l <"$W/err" | tr -d ' ')" 1
  grep -q 'cannot write beside' "$W/err" || { echo "wrong message"; cat "$W/err"; exit 1; }
  eq "$(json)" '{"model":"custom:mock:m"}'
  eq "$(ls -A "$D/ro")" s.json
  model_guard_end
  eq "$(json)" '{"model":"opus"}'
  clean
}

short_write_not_renamed() {
  echo '{"model":"opus","keep":1}' >"$F"
  model_guard_begin "$F" $OWN || exit 1
  child custom:mock:m
  # A write cut short that jq reports as success.
  jq() { case "$*" in *'del(.model)'*) printf '{"keep":1,"mod'; return 0 ;; *) command jq "$@" ;; esac; }
  model_guard_restore && { echo "restore reported success"; exit 1; }
  unset -f jq
  eq "$(json)" '{"keep":1,"model":"custom:mock:m"}'
  eq "$(ls -A "$D" | grep -c 'settings.json.provider-router')" 0
  model_guard_end
  eq "$(json)" '{"keep":1,"model":"opus"}'
  clean
}

write_fails() {
  echo '{"model":"opus","keep":{"a":1}}' >"$F"
  model_guard_begin "$F" $OWN || exit 1
  child custom:mock:m
  # A write cut short: an in-place write through cat would empty the file,
  # and the rename fails.
  cat() { : >"$F"; return 1; }
  mv() { return 1; }
  model_guard_restore && { echo "restore reported success"; exit 1; }
  unset -f cat mv
  eq "$(json)" '{"keep":{"a":1},"model":"custom:mock:m"}'
  eq "$(ls -A "$D" | grep -v -e '^settings.json$' -e '^.provider-router-model.lock$' -e '^.provider-router-model.backup$')" ""
  model_guard_end
  eq "$(json)" '{"keep":{"a":1},"model":"opus"}'
  clean
}

mode_of() { stat -c %a "$1" 2>/dev/null || stat -f %Lp "$1"; }

symlink_and_mode() {
  mkdir "$D/dotfiles"
  echo '{"model":"opus"}' >"$D/dotfiles/s.json"
  chmod 600 "$D/dotfiles/s.json"
  ln -s dotfiles/s.json "$F"
  model_guard_begin "$F" $OWN || exit 1
  child custom:mock:m
  model_guard_end
  [ -L "$F" ] || { echo "the symlink was replaced by a file"; exit 1; }
  eq "$(jq -c . "$D/dotfiles/s.json")" '{"model":"opus"}'
  eq "$(mode_of "$D/dotfiles/s.json")" 600
  eq "$(ls -A "$D/dotfiles")" s.json
  clean
}

takeover_race() {
  local n i holders
  for n in 1 2 3 4 5 6 7 8 9 10; do
    echo '{"model":"opus"}' >"$F"
    rm -rf "$D/.provider-router-model.lock" "$D/.provider-router-model.backup" "$W"/held.*
    mkdir "$D/.provider-router-model.lock"
    dead_pid >"$D/.provider-router-model.lock/pid"
    for i in 1 2 3 4; do
      # A holder stays alive until every other run has tried.
      bash -c '. "$1"; model_guard_begin "$2" custom:mock:m 2>/dev/null || exit 0; : >"$3/held.$$"; sleep 1; model_guard_end' _ "$GUARD" "$F" "$W" &
    done
    wait
    holders="$(ls "$W" | grep -c '^held\.')"
    eq "iteration $n: $holders holder(s)" "iteration $n: 1 holder(s)"
  done
  clean
}

t "a string value comes back, other keys kept, backup written before the first child" string_value
t "an absent key stays absent" absent_key
t "null comes back as null, not \"null\"" null_value
t "a number comes back as a number" number_value
t "an absent file: the key a child wrote is removed" absent_file
t "a run that changed nothing leaves the file byte for byte" untouched_run
t "a file that is not a JSON object: begin returns 2, nothing touched" unparseable_at_begin
t "a second run while the first holds the lock returns 2" lock_held
t "a lock without a pid counts as held" lock_without_pid
t "a value someone else set during the run is left, and kept at the end" foreign_value
t "a key someone else removed during the run stays removed" foreign_value_at_end
t "a file unparseable at restore is left; the backup stays for the next run" unparseable_at_restore
t "a change to another key between read and write is kept" changed_between_read_and_write
t "a killed run's backup: begin returns 2 with both values and the path; backup and settings untouched" killed_run
t "MODEL_GUARD_RECOVER=1 restores from a killed run's backup and removes it" killed_run_recover
t "MODEL_GUARD_RECOVER=1 restores over any current value, also an absent key" killed_run_recover_any_value
t "a failed MODEL_GUARD_RECOVER=1 restore returns 2 and keeps the backup" killed_run_recover_fails
t "an unreadable backup is never deleted: begin returns 2" unreadable_backup
t "a lock owner that cannot be signalled is not taken for gone" lock_owner_not_signalable
t "a temp file that cannot be created says so, once" cannot_write_beside
t "new text that is not a JSON object is not renamed over the settings" short_write_not_renamed
t "a write cut short leaves the whole file; nothing is written in place" write_fails
t "a symlinked settings file stays a symlink and keeps its mode" symlink_and_mode
t "four runs taking over one stale lock: exactly one holds it" takeover_race

echo "model-guard: $PASS passed, $FAIL failed"
[ "$FAIL" -eq 0 ]
