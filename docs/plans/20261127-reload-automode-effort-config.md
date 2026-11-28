# Reload recovery, auto mode on 2.1.332, Z.ai effort, own config file

## Overview

Live testing on Claude Code 2.1.332 (agterm session `test`, `zai:glm-5.3`)
found two bugs, and the user asked for three changes:

1. **Reload loses the conversation.** After a plugin options change (any
   `/plugin configure` save) the mod hot-reloads; the next routed step answers
   `the conversation so far is not known to the router`. Root cause (traced):
   after the reload `threads` is empty; a `thread: continue` request's system
   prompt is only the billing header (`systemIsEmpty` true) and it carries no
   tools, so `system` is undefined, `base` is never rebuilt from history and
   `resolveThread` returns `LOST`. Reproduced in `test` and two AssistMe
   sessions.
2. **Auto mode is broken on 2.1.332.** `scripts/automode-check.sh`: 1 of 4.
   Classifier requests carry a new top-level body key `data_flow`
   (observer: `fails: ["key:data_flow"]`), not in `CLASSIFIER_KEYS`
   (`hooks/shadow.ts:273`), so every classifier request is refused.
3. **Effort for `zai:`.** Z.ai's Anthropic-compatible endpoint takes
   `output_config.effort` (GLM-5.4 / 5.3: `low`/`high`/`max`; the server maps
   `medium`→`high`, `xhigh`→`max`, default `max`). Today the Anthropic adapter
   sends no effort.
4. **GLM-5.4** documented next to GLM-5.3 (`zai:glm-5.4` is listed by
   `/providers models`).
5. **Own config file** (user's choice): the non-secret options
   (`customEndpoints`, `contextWindows`, `autoModeClassifier`) are read from a
   hand-editable JSON file of the plugin's own; API keys stay in env /
   keychain; `/plugin configure` stays as an optional source. Investigate
   whether a plugin can supply `/model` picker rows; move them only if
   possible.

## Context (from discovery)

- `hooks/thread.ts`: `Threads`, `resolveThread`, `recordStep`, `dropBase`, `LOST`.
- `hooks/register.ts`: `shadowOptions` (145, from options only), `recoveryFor`
  (267), `onUnprefixedStep` / `onSubagentTurnEnd` (56-71, the memory deletes),
  `routedStep`, `cachedConfig`.
- `hooks/answer.ts`: `providerSend(route, cfg, effort, fetch)` (115, effort
  from `e.effort` already reaches the OpenAI path), the capture-time
  `recordStep` + `dropBase` in `answerShadow` (175-191).
- `hooks/shadow.ts`: `CLASSIFIER_KEYS` (273), rule 3 (353-363),
  `shadowFetchFailed` (376-390).
- `hooks/config.ts`: `loadConfig`, `autoModeClassifierOf`, `knownSwitch`.
- `.claude-plugin/plugin.json`: `userConfig` defaults (`[]`, `[]`, `true`).
- `scripts/probes/check-predicate.py`: Python copy of the predicate.
- Host API (`.claude-plugin/types/claude-code/index.d.ts`): `$.state.get/set`
  (session-held, survives a hot reload, any plugin reads, `state.set` is
  hookable, no delete), `$.fs.read/stat/exists`, `$.settings.read`.

## Development Approach

- **testing approach**: TDD (tests first, see them fail)
- one task at a time; each task's tests pass before the next starts
- CLAUDE.md invariants hold (fail-closed shadow capture, `shadowLeaks` 0,
  zero-network test for any classifier-exception change, `thread.test.ts`
  coverage for thread state, no secrets, `$` only as `$.noun.call(...)` or
  passed to a top-level function)
- the test kit's `$` lacks `env` (and possibly `state`, `fs.stat`): unit tests
  use injected stand-ins (as `history` / `agents` are injected today); a
  plugin-level test only where the kit supports the noun
- `.claude-plugin/types/` is generated on first load and git-ignored: generate
  it in the worktree (`claude plugin validate .`) before the first tsc

## Testing Strategy

- unit tests beside each module, plugin-level tests for wiring
- `scripts/automode-check.sh` 4/4
- live in agterm session `test` with the worktree build (`--plugin-dir`)

## Progress Tracking

- mark `[x]` when done, ➕ for new tasks, ⚠️ for blockers

## Solution Overview

### Reload: a loop store in `$.state`

- Each loop's `{ system, tools }` (what memory already keeps) is mirrored in
  `$.state` under the family key `{ plugin: "provider-router", key: "loops",
  id: <loopKey> }`. Memory stays the primary copy.
- Values: `{ v: 1, system, tools }` or the tombstone `{ v: 1, cleared: true }`.
  Only `v: 1` values with `system` a string or an array of text blocks and
  `tools` an array of objects are used; anything else reads as absent (then
  `LOST`, as today). `state.set` / `state.get` are hookable: the residual
  (a plugin above can rewrite the stored prompt and tools, as it can already
  rewrite `turn.step`) goes in the README.
- Writes: wherever memory's system/tools change — the capture in
  `answerShadow` (`answer.ts`) and `recordStep` — through an injected
  `saveLoop` (a closure calling a top-level `saveLoop($, key, value)`, like
  `history` / `agents`). A tombstone where memory deletes on a model switch
  (`onUnprefixedStep`), written only when needed: memory had an entry for the
  key, or nothing was written for the key since this module load (once per
  key per load, covering the after-reload case), and never when the last
  value written is already a tombstone. On that unprefixed pass-through the
  write is detached (`.catch`, still in the per-key chain), never awaited, so
  `next(e)` is untouched. No other tombstones (subagent entries stay, as in
  memory today; the size-rejection fallback bounds growth). Change detection:
  reference equality against the last written object, JSON-string compare
  only on creates.
- Ordering and timing: writes are serialized per key (one promise chain per
  key in module memory, no `ifVersion`: the plugin is the only writer). The
  chain links the timeout-wrapped promise (`Promise.race` with 2 s), so a hung
  `set` cannot block later writes. Routed-path writes are awaited inside the
  dispatch with that bound and a `.catch`; the capture write in `answerShadow`
  is issued after the SSE answer is handed, so it adds no latency to the
  shadow request. A failed, timed-out or size-rejected write leaves
  memory-only behaviour and never fails a step.
- Reads: `recoveryFor`, when memory has no entry for the loop, reads the
  loop's own key, and for a fork (decided by `$.agent.list()` only, as today)
  the parent's key. A good read hydrates memory
  (`threads.set(key, { system, tools, base: undefined })`). The conversation
  is still rebuilt from `$.session.messages({ as: 'api' })`; anchors start
  empty after a reload, as after any rebuild.
- Why `$.state`: per session (no cross-session leakage, no disk copy of the
  system prompt), survives exactly a hot reload. A resume or restart of
  Claude Code still answers `LOST` (state is not persisted). Rejected:
  rebuilding from `$.prompt.compose()` / `$.tool.list()` — it cannot
  reproduce the effective tools after `tool_addition` / `tool_removal` nor a
  subagent's own prompt. Exposure: the same prompt and tools are already
  readable by any plugin through those calls; no key is ever stored.

### Classifier: allow `data_flow`, shape-checked

- `data_flow` is optional (bodies without it, from older Claude Code, still
  pass). With it, its value must match the shape the probe records; any other
  shape fails the predicate. `check-predicate.py` gets the same rule.

### Effort for `zai:`

- Source: `e.effort` from the `turn.step` event, already passed to
  `providerSend`. `providerSend` passes it into the Anthropic adapter's
  `complete()`, which adds `output_config: { effort }` when the row has
  `effort: true` (zai only) and the value is one of
  `low|medium|high|xhigh|max`; numbers and unknown values send nothing.
  `request.ts` `KEEP` is unchanged. Thinking stays not requested; thinking
  blocks in the reply stay dropped.

### Config file

- Path: `${CLAUDE_CONFIG_DIR or HOME/.claude}/provider-router.json` (literal
  `$.env.get('CLAUDE_CONFIG_DIR')`, `$.env.get('HOME')`).
- Merge rules:
  - lists (`customEndpoints`, `contextWindows`): the options value when it is
    non-empty, else the file's (both run through the existing parsers and the
    credentials-in-URL check);
  - `autoModeClassifier`: on only when no source says otherwise — `false` or
    any invalid value in the options **or** the file turns it off; a file that
    is unreadable or invalid JSON also turns it off;
  - a key field in the file (`*ApiKey`) is ignored with a warning; unknown
    fields are warnings.
- Re-read rules (a file change does not reload the module):
  - checked by `$.fs.stat` `mtimeMs` at each routed step's start, at
    `/providers`, and in the fetch hook before rule 3 evaluates the classifier
    predicate (cached, so one stat per request);
  - missing file: options + env only;
  - bad file at startup: options + env only, classifier off;
  - bad file later: the previous good file values stay, classifier off until
    a good file is read;
  - a re-read re-merges only the file part, keeps env keys
    (`cachedConfig.secrets` users unaffected), and updates `shadowOptions` in
    the same step;
  - the fetch hook: only a request that reaches rule 3 and matches the
    classifier predicate awaits `classifierAllowed()` (an async function over
    the cached merged value plus an mtime-checked refresh, bounded at 1 s); a
    read error or the timeout counts as off; no other engine request stats
    the file; `shadowFetchFailed` stays off-unless-`true`.
- Intended opt-out behaviour through the file: there is no reload, so the
  session flags are not cleared; a switch to `false` refuses the next
  classifier request at once (even with no routed step in between); a switch
  back to `true` grants the exception from the next request on. This differs
  from a `/config` change (which reloads); documented in README and
  `shadow.ts`.
- `/providers` shows `config file: <path> (loaded | missing | error: ...)`.
- CLAUDE.md "Config is read only from register's options and env" is
  updated in the same task.

### `/model` picker rows

- Investigation only unless the host lets a plugin contribute `modelPicker`
  rows; expected: picker rows stay in `~/.claude/settings.json`, documented
  with a `behavesAs` example for effort levels.

## Technical Details

- Contract: `hooks/state-contract.d.ts` (named under `"types"` in
  `plugin.json` if the host requires it) declaring
  `interface PluginState { "provider-router": { loops: StateFamily<LoopValue> } }`,
  `LoopValue = { v: 1; system?: unknown; tools?: unknown[] } | { v: 1; cleared: true }`.
- Config file example:

  ```json
  {
    "customEndpoints": ["litellm=http://localhost:4000/v1"],
    "contextWindows": ["custom:litellm:my-model=128000"],
    "autoModeClassifier": true
  }
  ```

## What Goes Where

- Implementation Steps: code, tests, docs here.
- Post-Completion: user settings cleanup, release, Notion.

## Implementation Steps

### Task 1: Probe and allow the classifier `data_flow` key

**Files:**
- Modify: `hooks/shadow.ts`, `hooks/shadow.test.ts`
- Modify: `scripts/probes/check-predicate.py`
- Create or modify: a probe in `scripts/probes/` recording `data_flow`'s shape (types and key names only)
- Modify: `docs/design-notes.md`

- [x] re-run `scripts/automode-check.sh` with `AUTOMODE_KEEP=1`; confirm `key:data_flow` is the only predicate failure in all three failing cases
- [x] probe and record the `data_flow` shape in design-notes
- [x] failing tests: recorded shape passes; no `data_flow` passes; `data_flow` null, a string, an array with an unknown field, an array over the length limit (set from the probe's recorded maximum with headroom, written into design-notes), one carrying a prefixed model id or `SHADOW_MODEL`, and any other unknown key all fail — zero network calls for each
- [x] implement in `shadow.ts` and `check-predicate.py`
- [x] `claude plugin test .` passes; `scripts/automode-check.sh` 4/4 (or ⚠️ with the new failure's root cause)

### Task 2: Loop store in `$.state`

**Files:**
- Create: `hooks/loop-store.ts`, `hooks/loop-store.test.ts`, `hooks/state-contract.d.ts`
- Modify: `hooks/register.ts`, `hooks/answer.ts`, `hooks/thread.ts`
- Modify: `hooks/register.test.ts`, `hooks/answer.test.ts`, `hooks/thread.test.ts`
- Modify: `.claude-plugin/plugin.json` (if the contract must be named)

- [x] failing tests (recovery): after a simulated reload (empty memory, a stored `{ v: 1, system, tools }`, history with an assistant turn) a continue rebuilds and is sent; no entry → `LOST`; a tombstone → `LOST`; a bad-shape or wrong-`v` value → `LOST`; a fork reads its parent's entry; a listed subagent never takes the main loop's; a good read hydrates memory (second step reads nothing)
- [x] failing tests (writes): the capture in `answerShadow` and `recordStep` write; an unchanged step does not; `onUnprefixedStep` writes a tombstone (unprefixed step then routed continue → `LOST`, with and without a reload); writes for one key land in order; a failing, slow (> 2 s) or size-rejected `set` leaves the step working memory-only; a hung `set` then a second write for the same key still runs after 2 s; repeated unprefixed steps cause at most one `set` per key per module load; a hung tombstone `set` does not delay `next(e)`; the capture write happens after the SSE answer is handed
- [x] implement `loop-store.ts` (top-level `saveLoop($, ...)` / `loadLoop($, ...)`, validation, per-key serialization, timeout) and the contract
- [x] wire the injected `saveLoop` / `loadLoop` into `StepIO` / `FetchSide`, `recoveryFor`, `onUnprefixedStep`, `answerShadow`
- [x] update `LOST`'s text to the causes that remain (resume/restart, no history)
- [x] tests, tsc, `claude plugin validate .` (state keys listed) pass

### Task 3: Pass Claude Code's effort to Z.ai

**Files:**
- Modify: `hooks/answer.ts`, `hooks/providers/anthropic.ts`
- Modify: `hooks/answer.test.ts`, `hooks/providers/anthropic.test.ts`

- [x] failing tests: zai with `e.effort` in `low..max` sends `output_config: { effort }`; no effort, a number or an unknown string sends none; `anthropic:` sends none
- [x] implement the `effort` row flag and pass `effort` from `providerSend` into `complete()`
- [x] tests pass

### Task 4: GLM-5.4 limits and examples

**Files:**
- Modify: `hooks/limits.ts`, `hooks/limits.test.ts` (only if GLM-5.4's numbers differ from `zai:glm*`)
- Modify: `examples/agents/glm-worker.md`, `scripts/smoke.sh` (comment)

- [x] verify GLM-5.4's window and output limit on docs.z.ai; failing test for `zai:glm-5.4` (docs.z.ai/guides/llm/glm-5.4: 1M / 128K, the same as glm-5.3's page; the 1M window is opt-in via `glm-5.4[1m]` per docs.z.ai/devpack/latest-model; pin test passes at once, the prefix row already covers it)
- [x] implement only what the numbers require (no table change: 5.4 stays on the `zai:glm` row with 5.3; comments in `glm-worker.md` and `smoke.sh`)
- [x] tests pass

### Task 5: Options from the plugin's own JSON file

**Files:**
- Modify: `hooks/config.ts`, `hooks/config.test.ts`
- Modify: `hooks/register.ts`, `hooks/shadow.ts` (rule 3 awaits the merged value), `hooks/providers-command.ts`
- Modify: `hooks/register.test.ts`, `hooks/shadow.test.ts`, `hooks/providers-command.test.ts`, `hooks/secrets.test.ts`
- Modify: `CLAUDE.md` (config sources rule), `hooks/config.ts` header

- [x] failing tests (merge matrix): file only; options only; options non-empty list wins; options default `[]` + file list → file; options default `true` + file `false` → off; file `true` + options `false` → off; invalid value in either → off; key field in file → ignored + warning; unknown field → warning; credentials in a file URL → skipped + warning; file over 4 MiB → error
- [x] failing tests (re-read): changed `mtimeMs` re-read at a routed step, at `/providers` and before the classifier predicate; unchanged not re-read; missing → options + env; bad at startup → classifier off; bad later → previous good values + classifier off; env keys kept across a re-read
- [x] failing tests (fail closed, zero network): file `false` with no step seen → classifier request refused; file changed to `false` mid-session → next classifier request refused with no routed step between; unreadable file → refused
- [x] implement (`loadConfig` file part, top-level `reloadFileIfChanged($, ...)`, mutable `shadowOptions`, rule 3 await) (`loadEnv` + `buildConfig` split so a re-read keeps the env part; `refreshWithin` bounds every check at 1 s and shares one in-flight check; a never-checked file counts as off)
- [x] `/providers` config-file line; no key in any new output (`secrets.test.ts`)
- [x] update CLAUDE.md config rule; tests, tsc, validate pass

### Task 6: Investigate `/model` picker rows from a plugin

**Files:**
- Modify: `docs/design-notes.md`, `README.md`

- [x] check the host API for a way to contribute `modelPicker` rows (none: no picker API; a `settings.read` hook answer reaches the merge, but `/model` reads `modelPicker` from the files; probed live)
- [x] none: document that picker rows stay in `~/.claude/settings.json` with a `behavesAs` example; one: add a ➕ task before implementing

### Task 7: Verify acceptance criteria

- [x] `claude plugin test .` and `scripts/curl-integration.mts` (outside the sandbox) pass (645 pass, 0 fail; curl-integration: all passed)
- [x] tsc exit 0; `claude plugin validate .` passes (passed with warnings)
- [x] `scripts/automode-check.sh` 4/4 (4 passed, 0 failed; 6 classifier requests sent)
- [x] live with the worktree build (HEAD copy via `--plugin-dir`, own pty via `drive-pty.py`, `custom:mock:m`, auto mode): a hot reload (plugin-dir watch, `reloaded in 8.5ms`) then a prompt answers (MOCK-TEXT, 6 messages sent; `main` gives "not known to the router"); a general-purpose subagent in auto mode runs (classifier `outcome=ok`, "pong" finished); `/providers` shows `config file: ... (missing)`, classifier passed 1, `shadowLeaks 0`. Z.ai and effort reaching Z.ai (skipped - the Z.ai key is stored only under `provider-router@oleggohman-cc-things`; the `--plugin-dir` build is `provider-router@inline` with no options, and the key cannot reach it without copying the secret; effort covered by `answer.test.ts` / `anthropic.test.ts` only)

### Task 8: [Final] Update documentation

- [x] README: config file (primary place for options), GLM-5.4, effort on `zai:`, reload behaviour and its residuals, picker rows
- [x] CLAUDE.md: loop store, classifier `data_flow`
- [x] design-notes: `data_flow` shape, reload recovery
- [x] move this plan to `docs/plans/completed/` (left to the orchestrator)

## Post-Completion

- remove the test entry `contextWindows: "zai:probe-model=100000"` from the user's `~/.claude/settings.json` `pluginConfigs` (added while reproducing bug 1)
- release (version bump, tag), marketplace bump, Notion page update
- Trivy after the merge to `main`
