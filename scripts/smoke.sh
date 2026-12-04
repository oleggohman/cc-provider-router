#!/usr/bin/env bash
# Live smoke tests for provider-router. These call real providers and cost
# real (small) money; each case runs only when its provider is configured.
#
# Keys are read from the plugin's own env names only:
#   ROUTER_ANTHROPIC_API_KEY  -> anthropic:<id>
#   ZAI_API_KEY               -> zai:<id>
#   OPENAI_API_KEY            -> openai:<id>
#   XAI_API_KEY               -> xai:<id>
#   OPENROUTER_API_KEY        -> openrouter:<vendor>/<model> (key from env only,
#                                never --settings)
#   SMOKE_CUSTOM_URL          -> custom:<name>:<id> (OpenAI-compatible base URL,
#                                e.g. http://host:4000/v1); key, if any, via
#                                ROUTER_CUSTOM_API_KEYS="<name>=<key>"
# Optional: SMOKE_ANTHROPIC_MODEL, SMOKE_ZAI_MODEL (default glm-5.3; glm-5.4
#   also works), SMOKE_OPENAI_MODEL,
#   SMOKE_XAI_MODEL, SMOKE_OPENROUTER_MODEL (default z-ai/glm-4.6),
#   SMOKE_OPENROUTER_PROVIDERS (comma-separated hosts for openrouterProviders,
#   default z-ai), SMOKE_CUSTOM_NAME (default smoke), SMOKE_CUSTOM_MODEL (required with the URL),
#   SMOKE_MAIN_MODEL (main-on-subscription model for the subagent cases and
#   the switch case's middle turn; default: your default model, `haiku` for
#   switch), SMOKE_CASES (space-separated subset of: main turns switch switch-plain sub
#   parallel background errors; default all), SMOKE_ONLY (space-separated
#   provider labels to run, e.g. "zai openrouter custom"), SMOKE_TIMEOUT (seconds per
#   session, default 600), SMOKE_KEEP=1 keeps the output dir.
# Needs claude, jq and timeout (GNU coreutils; gtimeout on macOS via
# `brew install coreutils`). Transcripts are read from
# ${CLAUDE_CONFIG_DIR:-~/.claude}/projects.
#
# Every case asserts: the reply carries the marker, the marker came from a
# real Bash tool run, routed steps were answered in place (the router hands
# the engine the provider's reply: the step carries a router-minted
# `msg_pr_*` id and the provider's model name, with no router prefix), and
# the zero-leak rules: /providers shows shadowLeaks 0 and the curl transport,
# usage lists no model other than the subscription's own plus a zero-cost
# shadow entry, and the transcript has no shadow-model or stub entries and
# names the provider's model on its `msg_pr_*` rows. The error case still
# shows the `[provider-router]` text and has no `msg_pr_*` step. switch-plain
# also asserts `model checks` > 0 in /providers. The local,
# free auto-mode check is scripts/automode-check.sh (npm run automode).
# Never prints key values.

set -uo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"
command -v claude >/dev/null || { echo "claude not found"; exit 2; }
command -v jq >/dev/null || { echo "jq not found"; exit 2; }
if command -v timeout >/dev/null; then TIMEOUT_BIN=timeout
elif command -v gtimeout >/dev/null; then TIMEOUT_BIN=gtimeout
else echo "timeout not found (GNU coreutils; on macOS: brew install coreutils)"; exit 2; fi
CONFIG_DIR="${CLAUDE_CONFIG_DIR:-$HOME/.claude}"

SHADOW=provider-router-shadow
# A router-prefixed model id (route.ts ROUTER_PREFIXES), as a jq regex.
PREFIX_RE='^(anthropic|openai|zai|xai|openrouter|custom)(:|$)'
ANTHROPIC_MODEL="${SMOKE_ANTHROPIC_MODEL:-claude-haiku-5-5}"
ZAI_MODEL="${SMOKE_ZAI_MODEL:-glm-5.3}"
OPENAI_MODEL="${SMOKE_OPENAI_MODEL:-gpt-5-mini}"
XAI_MODEL="${SMOKE_XAI_MODEL:-grok-4.7}"
OPENROUTER_MODEL="${SMOKE_OPENROUTER_MODEL:-z-ai/glm-4.6}"
OPENROUTER_PROVIDERS="${SMOKE_OPENROUTER_PROVIDERS:-z-ai}"
CUSTOM_NAME="${SMOKE_CUSTOM_NAME:-smoke}"
CUSTOM_URL="${SMOKE_CUSTOM_URL:-}"
CUSTOM_MODEL="${SMOKE_CUSTOM_MODEL:-}"
CASES="${SMOKE_CASES:-main turns switch switch-plain sub parallel background errors}"
TIMEOUT="${SMOKE_TIMEOUT:-600}"
POLL=2              # seconds between checks of a session's output
SLASH_WAIT=30       # seconds a slash command may take to answer
PROVIDERS_WAIT=120  # seconds /providers may take to answer

OUT="$(mktemp -d "${TMPDIR:-/tmp}/provider-router-smoke.XXXXXX")"

# The user's settings are never written. Print mode's /model switches "for
# this session only" and does not save the model as the default
# (docs/design-notes.md, "Print mode"). The run only verifies that: `model` in
# the user's settings.json and the file's checksum are read before the first
# session and after the last, and the run exits 3, printing both values or
# checksums, when either differs (so also when another session edits the file
# meanwhile).
USER_SETTINGS="$CONFIG_DIR/settings.json"
# Its JSON value, `absent`, or `unknown` when the file is not a JSON object.
read_model() {
  local v
  [ -e "$1" ] || { echo absent; return; }
  v="$(jq -rs 'if length == 1 and (.[0] | type == "object") then .[0] | (if has("model") then .model | tojson else "absent" end) else error("not one object") end' "$1" 2>/dev/null)" || v=""
  echo "${v:-unknown}"
}
# The whole file's checksum (read only), `absent` without a file.
file_sum() { if [ -e "$1" ]; then shasum <"$1" | cut -d' ' -f1; else echo absent; fi; }
MODEL_BEFORE="$(read_model "$USER_SETTINGS")"
SUM_BEFORE="$(file_sum "$USER_SETTINGS")"
[ "$MODEL_BEFORE" != unknown ] || echo "warning: $USER_SETTINGS is not a JSON object, so \`model\` cannot be read; only the file's checksum is compared after the run" >&2
cleanup() {
  [ -n "${SMOKE_KEEP:-}" ] || rm -rf "$OUT"
  local after sum
  after="$(read_model "$USER_SETTINGS")" sum="$(file_sum "$USER_SETTINGS")"
  if [ "$after" != "$MODEL_BEFORE" ]; then
    echo "!!! \`model\` in $USER_SETTINGS CHANGED during this run: was $MODEL_BEFORE, is now $after. Nothing was written back; set it yourself." >&2
    exit 3
  fi
  if [ "$sum" != "$SUM_BEFORE" ]; then
    echo "!!! $USER_SETTINGS CHANGED during this run (\`model\` is still $after): checksum was $SUM_BEFORE, is now $sum. This script never writes it; look for what did." >&2
    exit 3
  fi
}
trap cleanup EXIT

PASS=0 FAIL=0 SKIP=0
pass() { PASS=$((PASS + 1)); echo "PASS  $1"; }
fail() { FAIL=$((FAIL + 1)); echo "FAIL  $1: $2"; }
skip() { SKIP=$((SKIP + 1)); echo "SKIP  $1: $2"; }
upper() { printf '%s' "$1" | tr a-z A-Z; }

# Configured providers as "label model-id" pairs (model ids prefixed).
PROVIDERS=()
[ -n "${ROUTER_ANTHROPIC_API_KEY:-}" ] && PROVIDERS+=("anthropic anthropic:$ANTHROPIC_MODEL") || skip anthropic "ROUTER_ANTHROPIC_API_KEY not set"
[ -n "${ZAI_API_KEY:-}" ] && PROVIDERS+=("zai zai:$ZAI_MODEL") || skip zai "ZAI_API_KEY not set"
[ -n "${OPENAI_API_KEY:-}" ] && PROVIDERS+=("openai openai:$OPENAI_MODEL") || skip openai "OPENAI_API_KEY not set"
[ -n "${XAI_API_KEY:-}" ] && PROVIDERS+=("xai xai:$XAI_MODEL") || skip xai "XAI_API_KEY not set"
[ -n "${OPENROUTER_API_KEY:-}" ] && PROVIDERS+=("openrouter openrouter:$OPENROUTER_MODEL") || skip openrouter "OPENROUTER_API_KEY not set"
if [ -n "$CUSTOM_URL" ] && [ -n "$CUSTOM_MODEL" ]; then
  PROVIDERS+=("custom custom:$CUSTOM_NAME:$CUSTOM_MODEL")
else
  skip custom "SMOKE_CUSTOM_URL / SMOKE_CUSTOM_MODEL not set"
fi
# SMOKE_ONLY="zai custom" restricts the run to those providers.
if [ -n "${SMOKE_ONLY:-}" ]; then
  kept=()
  for p in ${PROVIDERS[@]+"${PROVIDERS[@]}"}; do
    case " $SMOKE_ONLY " in *" ${p%% *} "*) kept+=("$p") ;; *) skip "${p%% *}" "not in SMOKE_ONLY" ;; esac
  done
  PROVIDERS=(${kept[@]+"${kept[@]}"})
fi
[ ${#PROVIDERS[@]} -gt 0 ] || { echo "no provider configured; nothing to test"; exit 0; }

# Plugin options for a --plugin-dir run (`name@inline` in pluginConfigs).
SETTINGS="$OUT/settings.json"
# Only non-secret options go here: custom endpoints and the OpenRouter host
# filter. Keys are read from the environment.
jq -n --arg e "$CUSTOM_NAME=$CUSTOM_URL" --arg u "$CUSTOM_URL" \
  --arg o "${OPENROUTER_API_KEY:+$OPENROUTER_PROVIDERS}" '
  {} | (if $u != "" then .customEndpoints = [$e] else . end)
     | (if $o != "" then .openrouterProviders = ($o | split(",") | map(gsub("^\\s+|\\s+$"; "")) | map(select(. != ""))) else . end)
  | {pluginConfigs: {"provider-router@inline": {options: .}}}' >"$SETTINGS"

# One subagent definition per provider, from the example agents (body and
# tools), with the model under test and Bash only.
AGENTS="$OUT/agents.json"
example_body() { awk 'BEGIN{n=0} /^---$/{n++; next} n>=2{print}' "$1"; }
for file in examples/agents/*.md; do
  [ -n "$(example_body "$file")" ] || { echo "$file has no body"; exit 2; }
done
{
  echo '{}'
  for p in "${PROVIDERS[@]}"; do
    set -- $p
    file=examples/agents/glm-worker.md
    [ "$1" = anthropic ] && file=examples/agents/platform-opus.md
    [ "$1" = openai ] && file=examples/agents/gpt-worker.md
    jq -n --arg n "smoke-$1" --arg m "$2" --arg b "$(example_body "$file")" \
      '{($n): {description: ("Smoke test worker on " + $m + ". Use only when asked for " + $n + "."), prompt: $b, model: $m, tools: ["Bash"]}}'
  done
} | jq -s 'add' >"$AGENTS"

# All markers of a case appear in the session's results so far.
markers_seen() {
  local f="$1" m; shift
  for m in "$@"; do grep '"type":"result"' "$f" 2>/dev/null | grep -q "$m" || return 1; done
}

results_count() { local c; c="$(grep -c '"type":"result"' "$1" 2>/dev/null)"; echo "${c:-0}"; }

# answered <file> <n> [markers...]: the session has n results, and every
# marker has reached one.
answered() {
  local f="$1" n="$2"; shift 2
  [ "$(results_count "$f")" -ge "$n" ] && markers_seen "$f" "$@"
}

# wait_until <seconds> <command...>: polls the command until it succeeds or
# the time is up.
wait_until() {
  local limit="$1" i=0; shift
  while [ "$i" -lt "$limit" ] && ! "$@"; do sleep "$POLL"; i=$((i + POLL)); done
}

user_turn() { jq -nc --arg c "$1" '{type: "user", message: {role: "user", content: $c}}'; }

# session <name> <markers, space-separated> <turn>... -- [claude args...]: one
# session sending each turn once the previous one has a result (a slash
# command waits at most SLASH_WAIT). After the last turn it also waits until
# every marker has reached a reply (a background subagent's result arrives as
# a later turn), then sends /providers, so the counters are read after all
# routed work; then stdin closes and the session ends.
session() {
  local name="$1" markers="$2"; shift 2
  local turns=()
  while [ $# -gt 0 ] && [ "$1" != -- ]; do turns+=("$1"); shift; done
  [ $# -gt 0 ] && shift
  local raw="$OUT/$name.raw"
  : >"$raw"
  {
    local n=0 t limit last
    for t in "${turns[@]}"; do
      n=$((n + 1))
      user_turn "$t"
      limit="$TIMEOUT"; case "$t" in /*) limit="$SLASH_WAIT" ;; esac
      last=""; [ "$n" -eq "${#turns[@]}" ] && last="$markers"
      wait_until "$limit" answered "$raw" "$n" $last
    done
    user_turn "/providers"
    wait_until "$PROVIDERS_WAIT" grep -q 'shadowLeaks' "$raw"
  } | "$TIMEOUT_BIN" "$TIMEOUT" claude -p --plugin-dir "$ROOT" --settings "$SETTINGS" --agents "$AGENTS" \
    --input-format stream-json --output-format stream-json --verbose \
    --allowedTools Bash,Agent "$@" >"$raw" 2>"$OUT/$name.err"
  grep '^{' "$raw" >"$OUT/$name.jsonl" || true
}

# Model-usage keys allowed besides a subscription main session's own model
# and the zero-cost shadow entry (a regex): none, or the subscription models
# for the switch case. A routed main session adds no usage entry of its own:
# the engine sees only the shadow model, with zero usage.
NO_OTHER_USAGE='^$'
SUBSCRIPTION_USAGE='^claude-'

# check <name> <routed model ids, space-separated> <main is routed: 0|1>
#   <allowed other usage keys (regex)> <markers...>
check() {
  local name="$1" routed="$2" mainRouted="$3" allowUsage="$4"; shift 4
  local f="$OUT/$name.jsonl" err="" m r
  [ -s "$f" ] || { fail "$name" "no output (see stderr: $(head -c 300 "$OUT/$name.err" | tr '\n' ' '))"; return; }
  local reply; reply="$(jq -r 'select(.type=="result") | .result' "$f")"
  local results; results="$(jq -r 'select(.type=="user") | .message.content[]? | select(.type=="tool_result") | (.content | if type=="string" then . else (map(.text? // "") | join(" ")) end)' "$f")"
  case "$reply" in *"[provider-router]"*) err="$err a reply is a [provider-router] error;" ;; esac
  for m in "$@"; do
    case "$reply" in *"$m"*) ;; *) err="$err reply lacks $m;" ;; esac
    case "$results" in *"$m"*) ;; *) err="$err no tool result with $m;" ;; esac
  done
  # Routed steps are answered in place: a msg_pr_* id and the provider's
  # model name (never the prefixed id or the shadow model). Main: at least
  # one such step on the main loop; subagents: one subagent with such a step
  # per routed model id.
  local inplace='select(.type=="assistant" and ((.message.id // "") | startswith("msg_pr_")))'
  local wrongModel; wrongModel="$(jq -r --arg sh "$SHADOW" --arg pre "$PREFIX_RE" "$inplace"' | .message.model // "" | select(. == "" or . == $sh or test($pre))' "$f" | sort -u | tr '\n' ' ')"
  [ -z "$wrongModel" ] || err="$err routed steps name '$wrongModel', not the provider's model;"
  local nroutedIds; nroutedIds="$(printf '%s\n' $routed | sort -u | grep -c .)"
  if [ "$mainRouted" = 1 ]; then
    jq -e "$inplace"' | select(.parent_tool_use_id==null)' "$f" >/dev/null || err="$err main has no step answered in place (msg_pr_* id);"
  else
    local subs; subs="$(jq -r "$inplace"' | .parent_tool_use_id // empty' "$f" | sort -u | grep -c .)"
    [ "$subs" -ge "$nroutedIds" ] || err="$err $subs subagent(s) answered in place, expected $nroutedIds;"
  fi
  local names; names="$(jq -r "$inplace"' | .message.model' "$f" | sort -u | tr '\n' ' ')"
  # Zero leak: counters, transport, usage, transcript.
  local status; status="$(jq -r 'select(.type=="result") | .result' "$f")"
  printf '%s' "$status" | grep -q 'shadowLeaks 0,' || err="$err shadowLeaks not 0 (or /providers missing);"
  printf '%s' "$status" | grep -q 'transport: curl' || err="$err /providers does not show transport: curl;"
  local mainModel; mainModel="$(jq -r 'select(.type=="system" and .subtype=="init") | .model' "$f" | head -1)"
  # A routed main session's own id never appears in usage.
  [ "$mainRouted" = 1 ] && mainModel="$SHADOW"
  local bad; bad="$(jq -r --arg main "$mainModel" --arg sh "$SHADOW" --arg allow "$allowUsage" 'select(.type=="result") | .modelUsage // {} | to_entries[]
      | select(.key != $main and ((.key | test($allow)) | not) and (.key != $sh or (.value.inputTokens + .value.outputTokens + .value.cacheReadInputTokens + .value.cacheCreationInputTokens) > 0 or .value.costUSD > 0)) | .key' "$f" | sort -u | tr '\n' ' ')"
  [ -z "$bad" ] || err="$err unexpected usage entries: $bad;"
  local sid; sid="$(jq -r 'select(.type=="result") | .session_id' "$f" | head -1)"
  local tr; tr="$(ls "$CONFIG_DIR"/projects/*/"$sid".jsonl 2>/dev/null | head -1)"
  if [ -n "$tr" ]; then
    local dirty; dirty="$(cat "$tr" "$(dirname "$tr")/$sid"/subagents/*.jsonl 2>/dev/null \
      | jq -r --arg sh "$SHADOW" 'select(.type=="assistant" and .message.model==$sh) | "shadow-model assistant entry"' | head -1)"
    [ -z "$dirty" ] || err="$err transcript: $dirty;"
    grep -q 'shadow request refused locally' "$tr" && err="$err transcript has a refused-shadow error;"
    # Transcript rows of routed steps: a msg_pr_* id and the provider's model.
    local rows; rows="$(cat "$tr" "$(dirname "$tr")/$sid"/subagents/*.jsonl 2>/dev/null \
      | jq -r --arg sh "$SHADOW" --arg pre "$PREFIX_RE" 'select(.type=="assistant" and ((.message.id // "") | startswith("msg_pr_"))) | .message.model // "" | if . == "" or . == $sh or test($pre) then "bad:" + . else "ok" end' | sort | uniq -c | tr '\n' ' ')"
    case "$rows" in *ok*) ;; *) err="$err transcript has no msg_pr_* row;" ;; esac
    case "$rows" in *bad:*) err="$err transcript msg_pr_* rows name a wrong model: $rows;" ;; esac
  else
    err="$err transcript for session not found;"
  fi
  if [ -z "$err" ]; then pass "$name${names:+ (provider model: ${names% })}"; else fail "$name" "$err"; fi
}

# check_error <name> <expected text>: a step answered locally with a
# [provider-router] error, and the zero-leak counters.
check_error() {
  local name="$1" expect="$2" f="$OUT/$1.jsonl" err=""
  [ -s "$f" ] || { fail "$name" "no output (see stderr: $(head -c 300 "$OUT/$name.err" | tr '\n' ' '))"; return; }
  local reply; reply="$(jq -r 'select(.type=="result") | .result' "$f")"
  case "$reply" in *"[provider-router]"*"$expect"*) ;; *) err="$err reply lacks [provider-router] ... $expect;" ;; esac
  printf '%s' "$reply" | grep -q 'shadowLeaks 0,' || err="$err shadowLeaks not 0 (or /providers missing);"
  # Nothing was answered in place: no provider was called.
  jq -e 'select(.type=="assistant" and ((.message.id // "") | startswith("msg_pr_")))' "$f" >/dev/null && err="$err a step was answered in place (msg_pr_* id);"
  if [ -z "$err" ]; then pass "$name"; else fail "$name" "$err"; fi
}

MAINARGS=()
[ -n "${SMOKE_MAIN_MODEL:-}" ] && MAINARGS=(--model "$SMOKE_MAIN_MODEL")

for c in $CASES; do
  case "$c" in
    main)
      # Main loop routed, one tool round trip.
      for p in "${PROVIDERS[@]}"; do
        set -- $p
        mk="SMOKE_MAIN_$(upper "$1")"
        session "main-$1" "$mk" "Use the Bash tool to run \`echo $mk\` and reply with only its output." -- --model "$2"
        check "main-$1" "$2" 1 "$NO_OTHER_USAGE" "$mk"
      done
      ;;
    turns)
      # Routed main session over two user turns: the second continues the
      # thread across turns.
      for p in "${PROVIDERS[@]}"; do
        set -- $p
        u="$(upper "$1")"
        session "turns-$1" "" \
          "Use the Bash tool to run \`echo SMOKE_T1_$u\` and reply with only its output." \
          "Now use the Bash tool to run \`echo SMOKE_T2_$u\` and reply with only its output." \
          -- --model "$2"
        check "turns-$1" "$2" 1 "$NO_OTHER_USAGE" "SMOKE_T1_$u" "SMOKE_T2_$u"
      done
      ;;
    switch)
      # Routed -> subscription -> routed in one session with /model (a
      # prefixed id needs ANTHROPIC_CUSTOM_MODEL_OPTION). The last routed
      # step continues a thread the router did not see: it is rebuilt from
      # the session history.
      set -- ${PROVIDERS[0]}
      u="$(upper "$1")"
      export ANTHROPIC_CUSTOM_MODEL_OPTION="$2"
      session switch "" \
        "Use the Bash tool to run \`echo SMOKE_SW1_$u\` and reply with only its output." \
        "/model ${SMOKE_MAIN_MODEL:-haiku}" \
        "Use the Bash tool to run \`echo SMOKE_SW2_$u\` and reply with only its output." \
        "/model $2" \
        "Use the Bash tool to run \`echo SMOKE_SW3_$u\` and reply with only its output." \
        -- --model "$2"
      unset ANTHROPIC_CUSTOM_MODEL_OPTION
      check switch "$2" 1 "$SUBSCRIPTION_USAGE" "SMOKE_SW1_$u" "SMOKE_SW2_$u" "SMOKE_SW3_$u"
      ;;
    switch-plain)
      # The switch case without ANTHROPIC_CUSTOM_MODEL_OPTION: a plain
      # `/model <routed id>`, which Claude Code checks with its own 1-token
      # test request when it does not know the id (the router answers it
      # locally). Asserted from the transcript, not screen text: the step
      # that ran SMOKE_SW3 is a router-minted msg_pr_* step, so the switch
      # back to the routed id took effect, and /providers counts at least one
      # check answered with a 200 (`model checks`), so the check was sent and
      # answered, not skipped. Print mode and the check: docs/design-notes.md.
      set -- ${PROVIDERS[0]}
      u="$(upper "$1")"
      unset ANTHROPIC_CUSTOM_MODEL_OPTION
      session switch-plain "" \
        "Use the Bash tool to run \`echo SMOKE_SW1_$u\` and reply with only its output." \
        "/model ${SMOKE_MAIN_MODEL:-haiku}" \
        "Use the Bash tool to run \`echo SMOKE_SW2_$u\` and reply with only its output." \
        "/model $2" \
        "Use the Bash tool to run \`echo SMOKE_SW3_$u\` and reply with only its output." \
        -- --model "$2"
      check switch-plain "$2" 1 "$SUBSCRIPTION_USAGE" "SMOKE_SW1_$u" "SMOKE_SW2_$u" "SMOKE_SW3_$u"
      sw3="$(jq -r --arg m "SMOKE_SW3_$u" 'select(.type=="assistant") | select(any(.message.content[]?; .type=="tool_use" and ((.input.command // "") | contains($m)))) | .message.id' "$OUT/switch-plain.jsonl" | head -1)"
      case "$sw3" in
        msg_pr_*) pass "switch-plain-routed-after-switch" ;;
        *) fail "switch-plain-routed-after-switch" "the step that ran SMOKE_SW3_$u has id '${sw3:-none}', not a msg_pr_* step" ;;
      esac
      checks="$(jq -r 'select(.type=="result") | .result' "$OUT/switch-plain.jsonl" | grep -oE 'model checks [0-9]+' | tail -1)"
      case "$checks" in
        "model checks 0" | "") fail "switch-plain-model-check" "/providers shows '${checks:-no model checks counter}': the router answered no /model check" ;;
        *) pass "switch-plain-model-check ($checks)" ;;
      esac
      ;;
    errors)
      # Errors answered locally, at no cost: an unknown custom endpoint.
      session errors-endpoint "unknown custom endpoint" "Say hi." -- --model "custom:smoke-missing:m"
      check_error errors-endpoint 'unknown custom endpoint "smoke-missing"'
      ;;
    sub)
      # Main on the subscription, one routed subagent per provider.
      for p in "${PROVIDERS[@]}"; do
        set -- $p
        mk="SMOKE_SUB_$(upper "$1")"
        session "sub-$1" "$mk" "Use the Agent tool with subagent_type smoke-$1 and the task: run \`echo $mk\` with Bash and return its output. Then reply with only the output the agent returned." -- ${MAINARGS[@]+"${MAINARGS[@]}"}
        check "sub-$1" "$2" 0 "$NO_OTHER_USAGE" "$mk"
      done
      ;;
    parallel)
      # Two routed subagents at once (two providers, or two instances of one).
      set -- ${PROVIDERS[0]}; a1="$1" m1="$2"
      if [ ${#PROVIDERS[@]} -gt 1 ]; then set -- ${PROVIDERS[1]}; fi
      a2="$1" m2="$2"
      session parallel "SMOKE_PAR_ONE SMOKE_PAR_TWO" "In ONE message, make two Agent tool calls in parallel: subagent_type smoke-$a1 with the task 'run \`echo SMOKE_PAR_ONE\` with Bash and return its output', and subagent_type smoke-$a2 with the task 'run \`echo SMOKE_PAR_TWO\` with Bash and return its output'. When both are done, reply with both outputs on one line." -- ${MAINARGS[@]+"${MAINARGS[@]}"}
      check parallel "$(printf '%s\n' "$m1" "$m2" | sort -u | tr '\n' ' ')" 0 "$NO_OTHER_USAGE" SMOKE_PAR_ONE SMOKE_PAR_TWO
      ;;
    background)
      # Main keeps working on the subscription while a routed subagent runs.
      set -- ${PROVIDERS[0]}
      session background "SMOKE_BG_SUB SMOKE_BG_MAIN" "Start the Agent tool with subagent_type smoke-$1 and run_in_background true, task: 'run \`sleep 5; echo SMOKE_BG_SUB\` with Bash and return its output'. While it runs, use the Bash tool yourself to run \`echo SMOKE_BG_MAIN\`. Then wait for the agent's result and reply with both outputs on one line." -- ${MAINARGS[@]+"${MAINARGS[@]}"}
      check background "$2" 0 "$NO_OTHER_USAGE" SMOKE_BG_SUB SMOKE_BG_MAIN
      # Main's own Bash ran before the subagent finished (in parallel).
      f="$OUT/background.jsonl"
      mainAt="$(jq -s 'to_entries | map(select(.value.type=="assistant" and .value.parent_tool_use_id==null and ([.value.message.content[]? | select(.type=="tool_use" and .name=="Bash")] | length) > 0)) | .[0].key // -1' "$f")"
      subEnd="$(jq -s 'to_entries | map(select(.value.type=="assistant" and .value.parent_tool_use_id!=null)) | .[-1].key // -1' "$f")"
      if [ "$mainAt" -ge 0 ] && [ "$subEnd" -ge 0 ] && [ "$mainAt" -lt "$subEnd" ]; then pass "background-overlap"; else fail "background-overlap" "main Bash at event $mainAt, last subagent step at event $subEnd (no overlap seen)"; fi
      ;;
    *) echo "unknown case: $c"; exit 2 ;;
  esac
done

echo "smoke: $PASS passed, $FAIL failed, $SKIP skipped${SMOKE_KEEP:+ (output in $OUT)}"
[ "$FAIL" -eq 0 ]
