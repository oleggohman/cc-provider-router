#!/usr/bin/env bash
# Local /model switch check: provider-router switching models with `/model`
# in print-mode sessions (`claude -p --input-format stream-json`), against the
# local mock provider (scripts/probes/mock-provider.py), with the fetch
# observer (tests/observer-plugin) loaded beneath the router.
#
# usage: scripts/model-switch-check.sh            (npm run switchcheck)
#
# Claude Code checks a model it does not know by sending its own 1-token test
# request under that id before `/model` switches; the router answers it
# locally (200 when it can route the id, 400 with its reason otherwise).
# Print mode sends the same request as the interactive session
# (docs/design-notes.md, "Print mode").
#
# Cases (each one `claude -p` session in its own temp directory; a turn is
# sent once the one before it has its result):
#   switch-in            start on haiku, `/model custom:mock:m`, one prompt: the
#                        output says "Set model to `custom:mock:m` for this
#                        session only", the mock answers the prompt
#   switch-routed        start on custom:mock:m, prompt, `/model custom:mock:m2`,
#                        prompt: the mock logs model m, then m2
#   switch-out-and-back  routed, prompt, `/model haiku`, a haiku prompt,
#                        `/model custom:mock:m`, prompt: the last mock request
#                        carries the earlier turns (thread rebuilt from history)
#   refused              start on haiku, `/model custom:missing:m`: the output
#                        shows the router's `unknown custom endpoint` reason and
#                        `model not changed`; the mock sees nothing
# Every case also asserts, from the observer's record, that no request names
# the shadow model or a router-prefixed id, and from `/providers` that
# shadowLeaks is 0 and `model checks` is > 0 (0 for `refused`, which has
# shadowRefused >= 1).
#
# The user's settings are never written. In print mode `/model` switches "for
# this session only" and does not save the model as the default (an
# interactive `/model` does). The script only verifies that: it reads `model`
# in ~/.claude/settings.json and the file's checksum before the first session
# and after the last, and exits 3, printing both values or checksums, when
# either differs (so also when another session edits the file meanwhile). Plugin options go through
# --settings.
#
# Cost: no provider key is used (the provider is the local mock). The signed-in
# subscription pays for the few small `haiku` steps (a start model and one
# prompt in switch-out-and-back).
#
# Environment: SWITCH_KEEP=1 keeps the temp directory, SWITCH_CASES (subset,
# default all), SWITCH_LIMIT (seconds per session, default 300). Needs claude,
# jq, python3, curl and timeout (gtimeout on macOS without GNU coreutils).
# Exit 1 on any failed assertion, 3 when `model` or the settings file changed.

set -uo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
for c in claude jq python3 curl; do command -v "$c" >/dev/null || { echo "$c not found"; exit 2; }; done
if command -v timeout >/dev/null; then TIMEOUT_BIN=timeout
elif command -v gtimeout >/dev/null; then TIMEOUT_BIN=gtimeout
else echo "timeout not found (GNU coreutils; on macOS: brew install coreutils)"; exit 2; fi
OBSERVER_DIR="$("$ROOT/scripts/observer-plugin.sh")" || { echo "cannot prepare the fetch observer"; exit 2; }

SHADOW=provider-router-shadow
CASES="${SWITCH_CASES:-switch-in switch-routed switch-out-and-back refused}"
LIMIT="${SWITCH_LIMIT:-300}"
STEP_WAIT=120   # seconds a prompt may take to get its result
SLASH_WAIT=30   # seconds a slash command may take to answer
PREDICATE="$ROOT/scripts/probes/check-predicate.py"
SETTINGS_FILE="${CLAUDE_CONFIG_DIR:-$HOME/.claude}/settings.json"
WORK="$(mktemp -d "${TMPDIR:-/tmp}/provider-router-switch.XXXXXX")"
MOCK_LOG="$WORK/mock.jsonl"
: >"$MOCK_LOG"
MOCK_PID=""

# `model` in the user's settings, read only: its JSON value, `absent`, or
# `unknown` when the file is not a JSON object.
read_model() {
  local v
  [ -e "$1" ] || { echo absent; return; }
  v="$(jq -rs 'if length == 1 and (.[0] | type == "object") then .[0] | (if has("model") then .model | tojson else "absent" end) else error("not one object") end' "$1" 2>/dev/null)" || v=""
  echo "${v:-unknown}"
}
# The whole file's checksum (read only), `absent` without a file.
file_sum() { if [ -e "$1" ]; then shasum <"$1" | cut -d' ' -f1; else echo absent; fi; }
MODEL_BEFORE="$(read_model "$SETTINGS_FILE")"
SUM_BEFORE="$(file_sum "$SETTINGS_FILE")"
[ "$MODEL_BEFORE" != unknown ] || echo "warning: $SETTINGS_FILE is not a JSON object, so \`model\` cannot be read; only the file's checksum is compared after the run" >&2
cleanup() {
  [ -n "$MOCK_PID" ] && { kill "$MOCK_PID" 2>/dev/null; wait "$MOCK_PID" 2>/dev/null; }
  pkill -f "$WORK/" 2>/dev/null
  [ -n "${SWITCH_KEEP:-}" ] || rm -rf "$WORK"
  local after sum
  after="$(read_model "$SETTINGS_FILE")" sum="$(file_sum "$SETTINGS_FILE")"
  if [ "$after" != "$MODEL_BEFORE" ]; then
    echo "!!! \`model\` in $SETTINGS_FILE CHANGED during this run: was $MODEL_BEFORE, is now $after. Nothing was written back; set it yourself." >&2
    exit 3
  fi
  if [ "$sum" != "$SUM_BEFORE" ]; then
    echo "!!! $SETTINGS_FILE CHANGED during this run (\`model\` is still $after): checksum was $SUM_BEFORE, is now $sum. This script never writes it; look for what did." >&2
    exit 3
  fi
}
trap cleanup EXIT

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

user_turn() { jq -nc --arg c "$1" '{type: "user", message: {role: "user", content: $c}}'; }
# Lines of the output so far that end a turn: a result event, or what `/model`
# prints.
turn_marks() { local c; c="$(grep -cE '"type":"result"|Set model to|model not changed' "$1" 2>/dev/null)"; echo "${c:-0}"; }

# run_case <name> <start model> <turn>...: one session sending each turn once
# the one before it is answered, then /providers; collects the output, the
# mock's lines and the observer's record.
run_case() {
  local name="$1" model="$2" dir="$WORK/$1"; shift 2
  mkdir -p "$dir/cwd"
  jq -n --arg e "mock=http://$HOST/v1" --arg log "$dir/observer.jsonl" \
    '{pluginConfigs: {"provider-router@inline": {options: {customEndpoints: [$e]}}, "fetch-observer@inline": {options: {logFile: $log}}}}' >"$dir/settings.json"
  local before; before="$(wc -l <"$MOCK_LOG")"
  local raw="$dir/out.raw"
  : >"$raw"
  rm -f "$dir/exit"
  # The feeder stops as soon as claude is gone: its exit file is there, or a
  # turn can no longer be written.
  (cd "$dir/cwd" && {
    local t limit marks i
    for t in "$@" /providers; do
      [ ! -e "$dir/exit" ] || break
      marks="$(turn_marks "$raw")"
      user_turn "$t" || break
      limit="$STEP_WAIT"; case "$t" in /*) limit="$SLASH_WAIT" ;; esac
      i=0
      while [ "$i" -lt "$limit" ] && [ ! -e "$dir/exit" ] && [ "$(turn_marks "$raw")" -le "$marks" ]; do sleep 1; i=$((i + 1)); done
      sleep 1
    done
    i=0
    while [ "$i" -lt "$SLASH_WAIT" ] && [ ! -e "$dir/exit" ] && ! grep -q 'shadowLeaks' "$raw"; do sleep 1; i=$((i + 1)); done
  } | { "$TIMEOUT_BIN" "$LIMIT" claude -p --plugin-dir "$ROOT" --plugin-dir "$OBSERVER_DIR" --settings "$dir/settings.json" \
    --setting-sources project,local --strict-mcp-config --model "$model" \
    --input-format stream-json --output-format stream-json --verbose --debug-file "$dir/debug.log" >"$raw" 2>"$dir/err.txt"; echo $? >"$dir/exit"; })
  grep '^{' "$raw" >"$dir/out.jsonl" || true
  tail -n +"$((before + 1))" "$MOCK_LOG" >"$dir/mock.jsonl"
  [ -f "$dir/observer.jsonl" ] || : >"$dir/observer.jsonl"
  python3 "$PREDICATE" --observer --provider-host "$HOST" "$dir/observer.jsonl" >"$dir/observer-kinds.jsonl" 2>"$dir/observer-schema.txt"
  echo $? >"$dir/schema-exit"
}

# The session's output holds the text (user turns are not echoed in it).
out_has() { grep -qF -- "$2" "$WORK/$1/out.jsonl"; }
# What print mode's `/model <id>` prints on a switch: the id in backticks, and
# that the model is not saved as the default.
set_to() { printf 'Set model to `%s` for this session only' "$1"; }
mock_models() { jq -r 'select(.path) | .model' "$WORK/$1/mock.jsonl" | tr '\n' ' '; }
mock_calls() { jq -s '[.[] | select(.path)] | length' "$WORK/$1/mock.jsonl"; }

# Assertions every case shares.
common() { # <name> <expect model checks: pos|zero>
  local dir="$WORK/$1"
  local rc; rc="$(cat "$dir/exit")"
  [ "$rc" = 0 ] || bad "claude exited $rc$([ "$rc" = 124 ] && echo ' (timed out)'): $(head -c 300 "$dir/err.txt" | tr '\n' ' ')"
  [ -s "$dir/out.jsonl" ] || bad "no output"
  [ "$(cat "$dir/schema-exit")" = 0 ] || bad "observer record fails the schema: $(head -c 300 "$dir/observer-schema.txt" | tr '\n' ' ')"
  local leaks; leaks="$(jq -c 'select(.names_shadow or .prefixed) | {seq, kind, url, model}' "$dir/observer-kinds.jsonl" | head -3)"
  [ -z "$leaks" ] || bad "observer saw a request naming the shadow model or a prefixed id: $leaks"
  local wrong; wrong="$(jq -c --arg sh "$SHADOW" 'select(.path) | select((.path | contains($sh)) or ((.model // "") | contains($sh)) or ((.model // "") | contains(":"))) | {path, model}' "$dir/mock.jsonl" | head -3)"
  [ -z "$wrong" ] || bad "mock saw a request naming the shadow model or a prefixed id: $wrong"
  local line; line="$(jq -r 'select(.type=="result") | .result // ""' "$dir/out.jsonl" 2>/dev/null | grep -oE 'shadow: shadowLeaks [0-9]+, shadowRefused [0-9]+, model checks [0-9]+' | tail -1)"
  if [ -z "$line" ]; then bad "/providers shadow line not in the output"; return; fi
  local leak refused checks
  leak="$(sed -E 's/.*shadowLeaks ([0-9]+),.*/\1/' <<<"$line")"
  refused="$(sed -E 's/.*shadowRefused ([0-9]+),.*/\1/' <<<"$line")"
  checks="$(sed -E 's/.*model checks ([0-9]+)$/\1/' <<<"$line")"
  [ "$leak" = 0 ] || bad "shadowLeaks is $leak"
  case "$2" in
    pos) [ "$checks" -gt 0 ] || bad "model checks is 0: the router answered no /model check" ;;
    zero) [ "$checks" = 0 ] && [ "$refused" -ge 1 ] || bad "expected model checks 0 and shadowRefused >= 1, got: $line" ;;
  esac
  note "/providers: $line; mock calls $(mock_calls "$1") (models: $(mock_models "$1"))"
}

case_switch_in() {
  local name=switch-in
  echo "case  $name"
  run_case "$name" haiku "/model custom:mock:m" "say hi"
  common "$name" pos
  out_has "$name" "$(set_to custom:mock:m)" && note "output: $(set_to custom:mock:m)" || bad "output lacks '$(set_to custom:mock:m)'"
  [ "$(mock_calls "$name")" = 1 ] && [ "$(mock_models "$name")" = "m " ] || bad "expected one mock call with model m, got: $(mock_calls "$name") ($(mock_models "$name"))"
  out_has "$name" "MOCK-DONE" && note "output: MOCK-DONE (the mock's answer)" || bad "output lacks the mock's MOCK-DONE"
  verdict "$name"
}

case_switch_routed() {
  local name=switch-routed
  echo "case  $name"
  run_case "$name" custom:mock:m "say hi" "/model custom:mock:m2" "say hi again"
  common "$name" pos
  out_has "$name" "$(set_to custom:mock:m2)" && note "output: $(set_to custom:mock:m2)" || bad "output lacks '$(set_to custom:mock:m2)'"
  [ "$(mock_models "$name")" = "m m2 " ] || bad "expected mock models 'm m2', got: '$(mock_models "$name")'"
  verdict "$name"
}

case_switch_out_and_back() {
  local name=switch-out-and-back dir="$WORK/switch-out-and-back"
  echo "case  $name"
  # The haiku prompt does not hold its answer.
  run_case "$name" custom:mock:m "scenario=text go" "/model haiku" \
    "Reply with exactly two words joined by a dash and nothing else: HAIKU and OK" \
    "/model custom:mock:m" "and now the last question"
  common "$name" pos
  out_has "$name" "$(set_to custom:mock:m)" && note "output: $(set_to custom:mock:m)" || bad "output lacks '$(set_to custom:mock:m)'"
  [ "$(mock_calls "$name")" = 2 ] && [ "$(mock_models "$name")" = "m m " ] || bad "expected two mock calls with model m, got: $(mock_calls "$name") ($(mock_models "$name"))"
  local first last
  first="$(jq -r 'select(.path) | .n_messages' "$dir/mock.jsonl" | head -1)"
  last="$(jq -r 'select(.path) | .n_messages' "$dir/mock.jsonl" | tail -1)"
  # The first call holds a system message and the prompt; the last one also
  # the earlier turns, rebuilt from the session history: the first exchange
  # and the haiku one, so at least four messages more.
  [ -n "$first" ] && [ -n "$last" ] && [ "$last" -ge "$((first + 4))" ] && note "the last mock request carries the earlier turns ($first -> $last messages)" || bad "the last mock request lacks the earlier turns ($first -> $last messages)"
  # The haiku step: an assistant message of a haiku model with the answer.
  local haiku; haiku="$(jq -r 'select(.type=="assistant" and ((.message.model // "") | test("haiku"))) | .message.content[]? | select(.type=="text") | .text' "$dir/out.jsonl" 2>/dev/null | tr '\n' ' ')"
  case "$haiku" in *HAIKU-OK*) note "a haiku step answered HAIKU-OK" ;; *) bad "no haiku step answered HAIKU-OK (haiku text: '${haiku:0:120}')" ;; esac
  verdict "$name"
}

case_refused() {
  local name=refused
  echo "case  $name"
  run_case "$name" haiku "/model custom:missing:m"
  common "$name" zero
  out_has "$name" "unknown custom endpoint" && note "output: unknown custom endpoint" || bad "output lacks the router's 'unknown custom endpoint' reason"
  out_has "$name" "model not changed" && note "output: model not changed" || bad "output lacks 'model not changed'"
  out_has "$name" "Set model to" && bad "a switch happened"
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

echo "model-switch: $PASS passed, $FAIL failed${SWITCH_KEEP:+ (output in $WORK)}; \`model\` setting before the run: $MODEL_BEFORE"
[ "$FAIL" -eq 0 ]
