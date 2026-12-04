#!/usr/bin/env bash
# Local /model switch check: provider-router in an interactive session
# (driven through a pty) switching models with `/model`, against the local
# mock provider (scripts/probes/mock-provider.py), with the fetch observer
# (tests/observer-plugin) loaded beneath the router.
#
# usage: scripts/model-switch-check.sh            (npm run switchcheck)
#
# Claude Code checks a model it does not know by sending its own 1-token test
# request under that id before `/model` switches; the router answers it
# locally (200 when it can route the id, 400 with its reason otherwise).
#
# Cases (each one interactive `claude` in its own temp directory):
#   switch-in            start on haiku, `/model custom:mock:m`, one prompt: the
#                        screen says `Set model to custom:mock:m`, the mock
#                        answers the prompt
#   switch-routed        start on custom:mock:m, prompt, `/model custom:mock:m2`,
#                        prompt: the mock logs model m, then m2
#   switch-out-and-back  routed, prompt, `/model haiku`, a haiku prompt,
#                        `/model custom:mock:m`, prompt: the last mock request
#                        carries the earlier turns (thread rebuilt from history)
#   refused              start on haiku, `/model custom:missing:m`: the screen
#                        shows the router's `unknown custom endpoint` reason and
#                        `model not changed`; the mock sees nothing
# Every case also asserts, from the observer's record, that no request names
# the shadow model or a router-prefixed id, and from `/providers` that
# shadowLeaks is 0 and `model checks` is > 0 (0 for `refused`, which has
# shadowRefused >= 1).
#
# `/model` saves the new model as the default in ~/.claude/settings.json
# (`model`). The value is read before the run and put back after every case,
# also when the script fails (an absent key stays absent), by
# scripts/lib/model-guard.sh; its header has the rules: one run at a time (a
# lock beside the settings file, shared with scripts/smoke.sh; exit 2 when it
# is held or the settings file is not a JSON object), a backup file that
# outlives a killed run, only a value this script set is replaced, and what
# the rewrite does to the file's formatting. Plugin options go through
# --settings.
#
# Cost: no provider key is used (the provider is the local mock). The signed-in
# subscription pays for the few small `haiku` steps (a start model and one
# prompt in switch-out-and-back).
#
# Timing: the steps are typed on a fixed clock (20 s to the first prompt, 12 s
# per step, 6 s for the "Switch model?" dialog), so on a slow machine or
# network input can land in the wrong place and a case fails. SWITCH_SLOW=<n>
# (a whole number, default 1) multiplies every wait.
#
# Environment: SWITCH_KEEP=1 keeps the temp directory, SWITCH_CASES (subset,
# default all), SWITCH_SLOW. Needs claude, jq, python3 and curl. Exit 1 on any
# failed assertion, 2 when the run could not start.

set -uo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
for c in claude jq python3 curl; do command -v "$c" >/dev/null || { echo "$c not found"; exit 2; }; done
OBSERVER_DIR="$("$ROOT/scripts/observer-plugin.sh")" || { echo "cannot prepare the fetch observer"; exit 2; }

SHADOW=provider-router-shadow
CASES="${SWITCH_CASES:-switch-in switch-routed switch-out-and-back refused}"
PREDICATE="$ROOT/scripts/probes/check-predicate.py"
DRIVER="$ROOT/scripts/probes/drive-pty.py"
SETTINGS_FILE="${CLAUDE_CONFIG_DIR:-$HOME/.claude}/settings.json"
SLOW="${SWITCH_SLOW:-1}"
case "$SLOW" in '' | *[!0-9]* | 0*) echo "SWITCH_SLOW must be a whole number >= 1"; exit 2 ;; esac
. "$ROOT/scripts/lib/model-guard.sh"
WORK="$(mktemp -d "${TMPDIR:-/tmp}/provider-router-switch.XXXXXX")"
MOCK_LOG="$WORK/mock.jsonl"
: >"$MOCK_LOG"
MOCK_PID=""

# gone <pattern> <half seconds>: 0 once no process's command line matches,
# 1 when the time is up.
gone() {
  local i=0
  while pgrep -f "$1" >/dev/null; do
    [ "$i" -lt "$2" ] || return 1
    sleep 0.5
    i=$((i + 1))
  done
}
# reap <pattern> <seconds>: waits that long for the matching processes to
# exit, then SIGTERM, then SIGKILL (5 s each); 1 if one is still there.
reap() {
  gone "$1" "$(($2 * 2))" && return 0
  pkill -TERM -f "$1" 2>/dev/null
  gone "$1" 10 && return 0
  pkill -KILL -f "$1" 2>/dev/null
  gone "$1" 10
}
# Waits for the case's claude child (found by its --settings path) to exit.
wait_child() { reap "$1" 15 || echo "a claude child of $1 is still running" >&2; }
cleanup() {
  [ -n "$MOCK_PID" ] && { kill "$MOCK_PID" 2>/dev/null; wait "$MOCK_PID" 2>/dev/null; }
  # The setting goes back only once no child is left to write it.
  reap "$WORK/" 0 || echo "a process under $WORK is still running" >&2
  model_guard_end
  [ -n "${SWITCH_KEEP:-}" ] || rm -rf "$WORK"
}
trap cleanup EXIT

# The user's `model` setting: saved before the first child, put back by
# model_guard_restore. The own values are the ids the cases switch to.
model_guard_begin "$SETTINGS_FILE" "$WORK" custom:mock:m custom:mock:m2 haiku || exit 2

PORT="$(python3 -c 'import socket; s=socket.socket(); s.bind(("127.0.0.1", 0)); print(s.getsockname()[1]); s.close()')"
HOST="127.0.0.1:$PORT"
python3 "$ROOT/scripts/probes/mock-provider.py" "$PORT" "$MOCK_LOG" "$WORK/outside" >"$WORK/mock.out" 2>&1 &
MOCK_PID=$!
for _ in $(seq 1 50); do (exec 3<>"/dev/tcp/127.0.0.1/$PORT") 2>/dev/null && break; sleep 0.1; done
(exec 3<>"/dev/tcp/127.0.0.1/$PORT") 2>/dev/null || { echo "mock provider did not start"; exit 2; }

PASS=0 FAIL=0
ERR=""
bad() { ERR="$ERR
      - $1"; }
note() { echo "      $1"; }
verdict() {
  if [ -z "$ERR" ]; then PASS=$((PASS + 1)); echo "PASS  $1"; else FAIL=$((FAIL + 1)); echo "FAIL  $1:$ERR"; fi
  ERR=""
}

# Interactive step builder: `say` types a line and presses enter, then lets
# the clock advance by <wait> seconds.
STEPS=() T=0
begin() { STEPS=("$((8 * SLOW)):down" "$((8 * SLOW + 1)):enter"); T=$((20 * SLOW)); }
say() { # <text> <wait seconds>
  STEPS+=("$T:text:$1"); STEPS+=("$((T + 1)):enter"); T=$((T + 1 + $2 * SLOW))
}

# A switch with history can ask "Switch model?" (the prompt cache is lost);
# Enter takes the default, "Yes". With no dialog an empty Enter does nothing.
confirm_switch() { STEPS+=("$T:enter"); T=$((T + 6 * SLOW)); }

# run_case <name> <start model>: runs the steps in STEPS (then /providers)
# and collects the screen, the mock's lines and the observer's record.
run_case() {
  local name="$1" model="$2" dir="$WORK/$1"
  mkdir -p "$dir/cwd"
  jq -n --arg e "mock=http://$HOST/v1" --arg log "$dir/observer.jsonl" \
    '{pluginConfigs: {"provider-router@inline": {options: {customEndpoints: [$e]}}, "fetch-observer@inline": {options: {logFile: $log}}}}' >"$dir/settings.json"
  say "/providers" 12
  local before; before="$(wc -l <"$MOCK_LOG")"
  python3 "$DRIVER" run "$dir/cwd" "$dir/screen.raw" "$((T + 3))" "${STEPS[@]}" -- \
    --plugin-dir "$ROOT" --plugin-dir "$OBSERVER_DIR" --settings "$dir/settings.json" \
    --setting-sources project,local --strict-mcp-config --model "$model" --debug-file "$dir/debug.log" >/dev/null 2>&1
  wait_child "$dir/settings.json"
  model_guard_restore
  tail -n +"$((before + 1))" "$MOCK_LOG" >"$dir/mock.jsonl"
  # The screen as one line: colour codes dropped, other control sequences
  # turned into a space (drive-pty.py show also drops repeated lines, which
  # would eat repeated words and numbers).
  python3 -I -c 'import re, sys
t = open(sys.argv[1], "rb").read().decode("utf-8", "replace")
t = re.sub(r"\x1b\[[0-9;:?<>=]*m", "", t)
t = re.sub(r"\x1b\[[0-9;?<>=]*[A-Za-z]|\x1b\][^\x07]*\x07|\x1b[()][A-Z0-9]|\x1b[=>]", " ", t)
print(re.sub(r"\s+", " ", t))' "$dir/screen.raw" >"$dir/screen.txt"
  [ -f "$dir/observer.jsonl" ] || : >"$dir/observer.jsonl"
  python3 "$PREDICATE" --observer --provider-host "$HOST" "$dir/observer.jsonl" >"$dir/observer-kinds.jsonl" 2>"$dir/observer-schema.txt"
  echo $? >"$dir/schema-exit"
}

screen_has() { grep -qF -- "$2" "$WORK/$1/screen.txt"; }
mock_models() { jq -r 'select(.path) | .model' "$WORK/$1/mock.jsonl" | tr '\n' ' '; }
mock_calls() { jq -s '[.[] | select(.path)] | length' "$WORK/$1/mock.jsonl"; }

# Assertions every case shares.
common() { # <name> <expect model checks: pos|zero>
  local dir="$WORK/$1"
  [ -s "$dir/screen.raw" ] || bad "no screen record"
  [ "$(cat "$dir/schema-exit")" = 0 ] || bad "observer record fails the schema: $(head -c 300 "$dir/observer-schema.txt" | tr '\n' ' ')"
  local leaks; leaks="$(jq -c 'select(.names_shadow or .prefixed) | {seq, kind, url, model}' "$dir/observer-kinds.jsonl" | head -3)"
  [ -z "$leaks" ] || bad "observer saw a request naming the shadow model or a prefixed id: $leaks"
  local wrong; wrong="$(jq -c --arg sh "$SHADOW" 'select(.path) | select((.path | contains($sh)) or ((.model // "") | contains($sh)) or ((.model // "") | contains(":"))) | {path, model}' "$dir/mock.jsonl" | head -3)"
  [ -z "$wrong" ] || bad "mock saw a request naming the shadow model or a prefixed id: $wrong"
  local line; line="$(grep -oE 'shadow: shadowLeaks [0-9]+, shadowRefused [0-9]+, model checks [0-9]+' "$dir/screen.txt" | tail -1)"
  if [ -z "$line" ]; then bad "/providers shadow line not on the screen"; return; fi
  local leak refused checks
  leak="$(sed -E 's/.*shadowLeaks ([0-9]+),.*/\1/' <<<"$line")"
  refused="$(sed -E 's/.*shadowRefused ([0-9]+),.*/\1/' <<<"$line")"
  checks="$(sed -E 's/.*model checks ([0-9]+)$/\1/' <<<"$line")"
  [ "$leak" = 0 ] || bad "shadowLeaks is $leak"
  case "$2" in
    pos) [ "$checks" -gt 0 ] || bad "model checks is 0: the router answered no /model check" ;;
    zero) [ "$checks" = 0 ] && [ "$refused" -ge 1 ] || bad "expected model checks 0 and shadowRefused >= 1, got: $line" ;;
  esac
  note "screen: $line; mock calls $(mock_calls "$1") (models: $(mock_models "$1"))"
}

case_switch_in() {
  local name=switch-in dir="$WORK/switch-in"
  echo "case  $name"
  begin
  say "/model custom:mock:m" 12
  say "say hi" 12
  run_case "$name" haiku
  common "$name" pos
  screen_has "$name" "Set model to custom:mock:m" && note "screen: Set model to custom:mock:m" || bad "screen lacks 'Set model to custom:mock:m'"
  [ "$(mock_calls "$name")" = 1 ] && [ "$(mock_models "$name")" = "m " ] || bad "expected one mock call with model m, got: $(mock_calls "$name") ($(mock_models "$name"))"
  screen_has "$name" "MOCK-DONE" && note "screen: MOCK-DONE (the mock's answer)" || bad "screen lacks the mock's MOCK-DONE"
  verdict "$name"
}

case_switch_routed() {
  local name=switch-routed dir="$WORK/switch-routed"
  echo "case  $name"
  begin
  say "say hi" 12
  say "/model custom:mock:m2" 12
  say "say hi again" 12
  run_case "$name" custom:mock:m
  common "$name" pos
  screen_has "$name" "Set model to custom:mock:m2" && note "screen: Set model to custom:mock:m2" || bad "screen lacks 'Set model to custom:mock:m2'"
  [ "$(mock_models "$name")" = "m m2 " ] || bad "expected mock models 'm m2', got: '$(mock_models "$name")'"
  verdict "$name"
}

case_switch_out_and_back() {
  local name=switch-out-and-back dir="$WORK/switch-out-and-back"
  echo "case  $name"
  begin
  say "scenario=text go" 12
  say "/model haiku" 6
  confirm_switch
  # The prompt must not hold the answer: the screen echoes what is typed.
  say "Reply with exactly two words joined by a dash and nothing else: HAIKU and OK" 20
  say "/model custom:mock:m" 6
  confirm_switch
  say "and now the last question" 12
  run_case "$name" custom:mock:m
  common "$name" pos
  screen_has "$name" "Set model to custom:mock:m" && note "screen: Set model to custom:mock:m" || bad "screen lacks 'Set model to custom:mock:m'"
  [ "$(mock_calls "$name")" = 2 ] && [ "$(mock_models "$name")" = "m m " ] || bad "expected two mock calls with model m, got: $(mock_calls "$name") ($(mock_models "$name"))"
  local first last
  first="$(jq -r 'select(.path) | .n_messages' "$dir/mock.jsonl" | head -1)"
  last="$(jq -r 'select(.path) | .n_messages' "$dir/mock.jsonl" | tail -1)"
  # The first call holds a system message and the prompt; the last one also
  # the earlier turns, rebuilt from the session history.
  [ -n "$last" ] && [ "$last" -ge 4 ] && [ "$last" -gt "${first:-0}" ] && note "the last mock request carries the earlier turns ($first -> $last messages)" || bad "the last mock request lacks the earlier turns ($first -> $last messages)"
  screen_has "$name" "HAIKU-OK" && note "screen: HAIKU-OK (the haiku step's answer; the prompt does not hold it)" || bad "screen lacks the haiku answer HAIKU-OK"
  verdict "$name"
}

case_refused() {
  local name=refused dir="$WORK/refused"
  echo "case  $name"
  begin
  say "/model custom:missing:m" 12
  run_case "$name" haiku
  common "$name" zero
  screen_has "$name" "unknown custom endpoint" && note "screen: unknown custom endpoint" || bad "screen lacks the router's 'unknown custom endpoint' reason"
  screen_has "$name" "model not changed" && note "screen: model not changed" || bad "screen lacks 'model not changed'"
  screen_has "$name" "Set model to custom:missing:m" && bad "the switch to custom:missing:m happened"
  [ "$(mock_calls "$name")" = 0 ] || bad "the mock saw $(mock_calls "$name") call(s)"
  verdict "$name"
}

for c in $CASES; do
  case "$c" in
    switch-in) case_switch_in ;;
    switch-routed) case_switch_routed ;;
    switch-out-and-back) case_switch_out_and_back ;;
    refused) case_refused ;;
    *) echo "unknown case: $c"; exit 2 ;;
  esac
done

echo "model-switch: $PASS passed, $FAIL failed${SWITCH_KEEP:+ (output in $WORK)}"
[ "$FAIL" -eq 0 ]
