# OpenRouter provider (`openrouter:<vendor>/<model>`) with a hosting-provider filter

## Overview
- Adds OpenRouter as a built-in provider: one key for every model, e.g.
  `openrouter:z-ai/glm-4.6`, `openrouter:anthropic/claude-sonnet-4.5`,
  `openrouter:openai/gpt-5`.
- Adds a provider filter, `openrouterProviders` (e.g. `zai, openai, anthropic`),
  in the provider configuration (`/config` and `provider-router.json`): every
  `openrouter:` request carries `provider: { only: [...] }`, so OpenRouter never
  sends it to a host outside the list. The filter fails closed: a filter that
  was configured but cannot be determined refuses the request locally.
- Design (approved): `docs/superpowers/specs/2026-12-03-openrouter-design.md`.

## Context (from discovery)
- OpenRouter's Anthropic Messages endpoint: `POST https://openrouter.ai/api/v1/messages`,
  `Authorization: Bearer <key>`, takes `output_config.effort` (normalized onto
  every reasoning model) and the `provider` routing object. Docs checked 2026-12-03:
  - `only`: "List of provider slugs to allow for this request"; a base slug
    (`google-vertex`) matches all its endpoints; variants look like `deepinfra/fp8`.
  - `allow_fallbacks: false` without `order` serves the request "only by the
    top-ranked provider": not sent.
  - Claude models via OpenRouter may reason by default; `thinking: {type: "disabled"}`
    turns it off (400 only with effort `xhigh`/`max`, which is not sent then).
- Template: the `zai` row in `ANTHROPIC_ROWS` (`hooks/providers/anthropic.ts`),
  dispatched in `providerSend` (`hooks/answer.ts:119-130`). Adapter tests live in
  `hooks/providers/anthropic.test.ts`.
- Places a provider touches: `hooks/route.ts` (`SimpleProvider`, `SIMPLE` →
  `ROUTER_PREFIXES`, `ID_FORMS`); `hooks/config.ts` (`KEY_SOURCES` at :62,
  `KeyedProvider = SimpleProvider` at :28, `envKeys` at :308 with literal
  `$.env.get`, `FILE_FIELDS` :122, `FileValues` :129 and the cast at :177,
  `listSource` :340, `buildConfig`); `.claude-plugin/plugin.json`;
  `hooks/providers-command.ts` (`rows()`, `statusText`); `hooks/limits.ts`;
  `tests/harness.ts:148` (Config builder); `README.md`; `scripts/smoke.sh`.
- Derived automatically from `KEY_SOURCES` / `ROUTER_PREFIXES`: `KEY_FIELDS`
  (config.ts:123), `BLANKED_ENV` (transport.ts:50), the shadow prefix pattern
  (shadow.ts:258).
- Prefix lists kept in step by hand: `scripts/probes/check-predicate.py`
  (`PREFIX`, `ID_IN_TEXT`, `PREFIXED_IN_URL`; self-test flag `--selftest`),
  `scripts/smoke.sh` `PREFIX_RE`, `tests/observer-plugin/hooks/register.ts:25`
  `PREFIXED`.
- `buildRequest` drops `thinking` and `output_config` (request.ts:1-8), so adding
  them after cannot duplicate them; reply thinking blocks are dropped by `parseMessage`.
- Config file states (config.ts): `unread` until first checked, `missing`,
  `loaded`, `error` (keeps the previous good values, if any). The first routed
  step waits at most 1 s for the file (`freshConfig`, register.ts:160-166).
- `OPENROUTER_API_KEY` is not set on this machine: live checks are Post-Completion.

## Development Approach
- **testing approach**: TDD (tests first), as `CLAUDE.md` and the user's rules require
- complete each task fully before moving to the next; small, focused changes
- **CRITICAL: every task MUST include new/updated tests** for code changes in that task, success and error paths
- **CRITICAL: all tests must pass before starting next task**: `npm test`, then
  `npm run typecheck`, then `npm run validate`, sequentially, never in parallel
- **CRITICAL: update this plan file when scope changes during implementation**
- no real network in tests: adapters get an injected `fetch`; refusals assert zero fetch calls
- commit per task (Conventional Commits, no Co-Authored-By line); merge, tag, release only with the user's go-ahead
- work only in the worktree `/Users/oleggohman/Documents/GenAIProjects/TOOLS/cc-provider-router-openrouter` (branch `feat/openrouter`)

## Testing Strategy
- **unit tests**: `claude plugin test .` (beside each changed module) and
  `scripts/curl-integration.mts` (both via `npm test`).
- **secrets**: `hooks/secrets.test.ts` covers an `openrouter:` route and a fake key
  in its `ROUTES` loops and `keyed` config.
- **probes**: `python3 scripts/probes/check-predicate.py --selftest` after changing its regexes.
- **e2e**: none in this project; live smoke is Post-Completion.

## Progress Tracking
- mark completed items with `[x]` immediately when done
- add newly discovered tasks with ➕ prefix; blockers with ⚠️ prefix
- keep plan in sync with actual work done

## Solution Overview
- `openrouter` joins `SimpleProvider`/`SIMPLE` together with its key
  (`KEY_SOURCES.openrouter`), so the type stays exhaustive in one task.
- A row `openrouter: { label: 'openrouter', baseUrl: 'https://openrouter.ai/api', auth: 'bearer' }`
  in `ANTHROPIC_ROWS`, **without** `effort` (the generic effort path is not used
  for it). `complete` gains an optional `extra` body object merged last.
- One pure function `openrouterFields(model, only, effort)` in
  `hooks/providers/anthropic.ts` builds the OpenRouter-specific fields:
  - `provider: { only }` when `only` is non-empty;
  - model starting `anthropic/`: `thinking: { type: 'disabled' }`, no `output_config`;
  - any other model: `output_config: { effort }` for the known effort levels only.
- Config: `Config.openrouterFilter` is one of
  `{ kind: 'none' }` | `{ kind: 'only'; slugs: string[] }` | `{ kind: 'undetermined'; reason: string }`.
  Resolution (`openrouterFilterOf(options, file)` in config.ts):
  1. option `openrouterProviders` non-empty → normalize it; result empty → `undetermined` ("every openrouterProviders entry is invalid").
  2. else file `unread` → `undetermined` ("config file not read yet"); file `error` with no good values → `undetermined` ("config file unreadable").
  3. else file field present: not an array → `undetermined`; normalized empty (and the array was non-empty) → `undetermined`; otherwise `only`. An empty array `[]` → `none`.
  4. else (field absent, file `missing` or `loaded` without it, or no file tracked) → `none`.
  Normalization: trim, lowercase, `zai` → `z-ai`, dedupe, drop entries not matching
  `^[a-z0-9._/-]+$` with the warning `<label> entry <n> skipped: expected a provider slug like z-ai`.
- Dispatch: `providerSend` for `openrouter` refuses with a local error and sends
  nothing when the filter is `undetermined`
  (`openrouter filter undetermined: <reason>; requests are refused until it is resolved`),
  else sends with `extra = openrouterFields(route.model, slugs or [], effort)`.
- `/providers`: an `openrouter` row (key yes/no) and a line
  `openrouter filter: only z-ai, openai` | `openrouter filter: none (any host)` |
  `openrouter filter: undetermined (<reason>), openrouter: requests are refused`.
  `/providers models` lists openrouter through the existing Anthropic-row path.

## Technical Details
- Body for `openrouter:z-ai/glm-4.6`, filter `only [z-ai]`, effort `high`:
  `{ ...builtRequest, model: 'z-ai/glm-4.6', provider: { only: ['z-ai'] }, output_config: { effort: 'high' } }`
- Body for `openrouter:anthropic/claude-sonnet-4.5`, filter `none`, effort `max`:
  `{ ...builtRequest, model: 'anthropic/claude-sonnet-4.5', thinking: { type: 'disabled' } }`
- `:free` / `:nitro` suffixes stay part of the model id.
- Limits rows (prefix match, specific first), copied from the direct rows:
  `openrouter:anthropic/claude-fable` 1000000/128000, `-opus` 200000/32000,
  `-sonnet` and `-haiku` 200000/64000; `openrouter:z-ai/glm-4.5` 128000/32768,
  `openrouter:z-ai/glm` 200000/32768; `openrouter:openai/gpt-5-chat` 128000/16384,
  `openrouter:openai/gpt-5` 400000/128000, `openrouter:openai/gpt-4.1` 1047576/32768,
  `openrouter:openai/gpt-4o` 128000/16384; `openrouter:x-ai/grok-build` 256000/32768,
  `openrouter:x-ai/grok-4.20` and `openrouter:x-ai/grok-4.3` 1000000/32768,
  `openrouter:x-ai/grok-4` 500000/32768.
- File field `"openrouterProviders": ["zai", "openai", "anthropic"]`; `/config`
  field `openrouterProviders` (`type: string, multiple: true, default: []`).

## What Goes Where
- **Implementation Steps**: code, tests, README/CLAUDE.md, smoke case, prefix lists.
- **Post-Completion**: live smoke with a real OpenRouter key, slug check, release.

## Implementation Steps

### Task 1: Add the `openrouter` prefix and its key

**Files:**
- Modify: `hooks/route.ts`, `hooks/route.test.ts`
- Modify: `hooks/config.ts`, `hooks/config.test.ts`
- Modify: `hooks/answer.ts`, `hooks/answer.test.ts`
- Modify: `hooks/shadow.test.ts`
- Modify: `scripts/probes/check-predicate.py`, `scripts/smoke.sh`, `tests/observer-plugin/hooks/register.ts`

- [x] write failing tests in `hooks/route.test.ts`: `openrouter:z-ai/glm-4.6` → `{ provider: 'openrouter', model: 'z-ai/glm-4.6' }`; `openrouter:openai/gpt-5:free` keeps `:free`; `openrouter:` is malformed; `ID_FORMS` names `openrouter:<id>`
- [x] write failing tests in `hooks/config.test.ts`: key from env `OPENROUTER_API_KEY`, from option `openrouterApiKey` (option wins), `missingKeyMessage('openrouter')` names both; `OPENROUTER_API_KEY` is in the transport's blanked env list
- [x] write failing tests: `hooks/answer.test.ts` `providerSend` for an `openrouter:` route returns the missing-key message (zero fetch calls); `hooks/shadow.test.ts` an engine request naming `openrouter:x/y` is refused with zero network
- [x] implement: `'openrouter'` in `SimpleProvider`/`SIMPLE`; `KEY_SOURCES.openrouter` and the literal `$.env.get('OPENROUTER_API_KEY')` in `envKeys`; in `providerSend` an explicit `if (route.provider === 'openrouter') return { ok: false, message: missingKeyMessage('openrouter') }` (replaced in Task 4)
- [x] add `openrouter` to `PREFIX`, `ID_IN_TEXT`, `PREFIXED_IN_URL` in `scripts/probes/check-predicate.py` with a `--selftest` case, to `PREFIX_RE` in `scripts/smoke.sh`, and to `PREFIXED` in `tests/observer-plugin/hooks/register.ts`
- [x] run `npm test`, `npm run typecheck`, `npm run validate`, `python3 scripts/probes/check-predicate.py --selftest` - must pass before Task 2

### Task 2: The `openrouterProviders` filter in config (fails closed)

**Files:**
- Modify: `hooks/config.ts`, `hooks/config.test.ts`
- Modify: `tests/harness.ts` (and any other typed Config literal, e.g. `hooks/errors.test.ts:80`)
- Modify: `.claude-plugin/plugin.json`

- [x] write failing tests for normalization: `[' ZAI ', 'openai', 'anthropic', 'openai']` → `only ['z-ai','openai','anthropic']`; one invalid entry among valid ones warns and is dropped
- [x] write failing tests for resolution: option wins over file; absent everywhere → `none`; file `missing` → `none`; file `loaded` without the field → `none`; file field `[]` → `none`; file field valid → `only`
- [x] write failing tests for the fail-closed cases, each → `undetermined` with a reason: option with every entry invalid; file `unread` (no option); file `error` with no good values; file field not an array (`"zai"`); file field non-empty but every entry invalid; and a bad file after a good one keeps the good values' filter
- [x] write failing tests: file field `[1]` (non-string items only) → `undetermined` (rule 3 uses the raw array length, not `list()`'s filtered one); file field `"zai"` is stored raw by `parseConfigFile` (as `autoModeClassifier` is at config.ts:171-173), not dropped, so it resolves to `undetermined`, never `none`
- [x] implement `Config.openrouterFilter`, `openrouterFilterOf`, normalization, `FILE_FIELDS` entry, widened `FileValues['fields']` and the cast at :177, file-type warning; set it in `buildConfig`; update the header comment's merge notes; add `openrouterFilter: { kind: 'none' }` to `tests/harness.ts` and other typed Config literals
- [x] add `openrouterApiKey` (sensitive) and `openrouterProviders` (string, multiple, default `[]`) to `userConfig` in `.claude-plugin/plugin.json`; add `openrouter:` to its description
- [x] run `npm test`, `npm run typecheck`, `npm run validate` - must pass before Task 3

### Task 3: OpenRouter row and request fields in the Anthropic adapter

**Files:**
- Modify: `hooks/providers/anthropic.ts`, `hooks/providers/anthropic.test.ts`

- [x] write failing tests for `openrouterFields`: non-empty `only` → `provider.only`; empty → no `provider`; `z-ai/glm-4.6` + `high` → `output_config.effort: 'high'`; unknown string or number effort → no `output_config`; `anthropic/claude-sonnet-4.5` + `max` → `thinking: {type:'disabled'}`, no `output_config`
- [x] write failing tests for `complete` with the openrouter row, an injected `fetch` and `extra`: URL `https://openrouter.ai/api/v1/messages`, header `authorization: Bearer <fake>`, `output_config` appears exactly once in the body; a 429 maps to the provider error with the key redacted; without `extra` the zai row behaves as before
- [x] add the `openrouter` row (no `effort` flag), `openrouterFields`, and the optional `extra` argument to `complete` (merged last); update the file header comment
- [x] run `npm test`, `npm run typecheck`, `npm run validate` - must pass before Task 4

### Task 4: Dispatch `openrouter:` routes in `providerSend`

**Files:**
- Modify: `hooks/answer.ts`, `hooks/answer.test.ts`
- Modify: `hooks/secrets.test.ts`

- [x] write failing tests in `hooks/answer.test.ts`: with a key and filter `only [z-ai]` the send posts to `https://openrouter.ai/api/v1/messages` with `provider.only`; filter `none` sends no `provider`; filter `undetermined` returns the local refusal and makes zero fetch calls; no key still returns the missing-key message; a routed model equal to `SHADOW_MODEL` is still refused before any send
- [x] extend `hooks/secrets.test.ts`: an `openrouter:` route in the `ROUTES` loops and a fake key in the `keyed` config; no output contains it
- [x] replace the Task 1 stub with the real branch: key check, `undetermined` refusal, then `anthropicComplete(fetch, request, ANTHROPIC_ROWS.openrouter, key, secrets, undefined, openrouterFields(route.model, slugs, effort))`
- [x] run `npm test`, `npm run typecheck`, `npm run validate` - must pass before Task 5

### Task 5: Built-in limits for OpenRouter model families

**Files:**
- Modify: `hooks/limits.ts`, `hooks/limits.test.ts`

- [x] write failing tests: `windowFor('openrouter:anthropic/claude-sonnet-4.5')` = 200000; `maxOutputTokens('openrouter:z-ai/glm-4.6')` = 32768; `openrouter:z-ai/glm-4.5-air` window 128000; `openrouter:openai/gpt-5-chat` beats `openai/gpt-5`; `openrouter:x-ai/grok-4.20-x` 1000000 beats `grok-4`; unknown `openrouter:moonshotai/kimi-k2` → undefined window and `DEFAULT_MAX_TOKENS`; a `contextWindows` entry overrides a row
- [x] add the rows from Technical Details to `MODEL_LIMITS` (specific before general); update the header comment
- [x] run `npm test`, `npm run typecheck`, `npm run validate` - must pass before Task 6

### Task 6: `/providers` shows OpenRouter and its filter

**Files:**
- Modify: `hooks/providers-command.ts`, `hooks/providers-command.test.ts`

- [x] write failing tests: an `openrouter` row with `https://openrouter.ai/api` and key yes / no (hint `OPENROUTER_API_KEY or /config openrouterApiKey`); the filter line for each of `only`, `none`, `undetermined`; the key never appears
- [x] write a failing test: `/providers models` lists openrouter models from `{ data: [{ id }] }` via the injected list fetch with the Bearer header
- [x] add the row to `rows()` (`anthropic: ANTHROPIC_ROWS.openrouter`) and the filter line to `statusText`
- [x] run `npm test`, `npm run typecheck`, `npm run validate` - must pass before Task 7

### Task 7: Smoke case for OpenRouter

**Files:**
- Modify: `scripts/smoke.sh`

- [x] add a case run only when env `OPENROUTER_API_KEY` is set (`SMOKE_OPENROUTER_MODEL`, default `z-ai/glm-4.6`); the key comes from env only, never `--settings`; pass only `openrouterProviders` (from `SMOKE_OPENROUTER_PROVIDERS`, default `z-ai`) via `--settings`; skipped with a message otherwise; update the header comment and `SMOKE_ONLY` labels
- [x] run `bash -n scripts/smoke.sh`, then `env -u ROUTER_ANTHROPIC_API_KEY -u ZAI_API_KEY -u OPENAI_API_KEY -u XAI_API_KEY -u OPENROUTER_API_KEY -u SMOKE_CUSTOM_URL scripts/smoke.sh` to confirm every case skips cleanly (no network)
- [x] run `npm test` - must pass before Task 8

### Task 8: Verify acceptance criteria
- [x] verify all Overview requirements: prefix, key, filter in `/config` and file, fail-closed cases, effort, thinking rule, limits, `/providers`
- [x] verify edge cases: empty filter, invalid slug, `openrouter:` malformed, missing key, `:free` suffix
- [x] run full test suite: `npm test`, then `npm run typecheck`, then `npm run validate` (npm test: 708 pass, 0 fail; curl-integration passes outside the sandbox; its ps-based argv check fails only inside it, where ps is EPERM)
- [x] run `scripts/automode-check.sh` (mock provider) to confirm the shadow rules still hold
- [x] run `python3 scripts/probes/check-predicate.py --selftest`

### Task 9: [Final] Update documentation
- [x] README: keys table; an OpenRouter section (id form, filter with examples, slug notes, `zai` → `z-ai`, fail-closed behaviour (it applies even with no filter set: while the config file is unread or broken with no earlier good version, `openrouter:` requests are refused), the anthropic/* thinking rule); effort table (README ~381); thinking/effort bullets (~484-503); architecture diagram (~633); live-status table (~661-666, "unit-tested only"); `SMOKE_ONLY` row (~709); limits table
- [x] CLAUDE.md: layout note for `openrouterFields` and the `extra` argument; "Adding a provider"; config file field list in Conventions (add `openrouterProviders` and its fail-closed rule); smoke key list (~208-209)
- [x] move this plan to `docs/plans/completed/` (done by the harness at completion)

## Post-Completion
*Items requiring manual intervention or external systems - no checkboxes, informational only*

**Manual verification**:
- with a real `OPENROUTER_API_KEY`: `SMOKE_ONLY=openrouter scripts/smoke.sh`; a two-turn tool-use continuation on `openrouter:anthropic/claude-sonnet-4.5` and on `openrouter:z-ai/glm-4.6` to confirm the thinking rule.
- confirm the host slugs `z-ai`, `openai`, `anthropic` against OpenRouter model pages; a filter that excludes every host of a model returns OpenRouter's error, shown as the provider error.

**External system updates**:
- release (version bump, tag, GitHub release, marketplace entry, Notion page) only on the user's go-ahead; Trivy after the merge to `main`.
