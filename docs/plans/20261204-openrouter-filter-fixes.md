# OpenRouter filter fixes (v0.6.0)

## Overview
Three user-visible defects in the v0.5.0 OpenRouter support, plus one found while
diagnosing them:

1. **More than one value does not work.** `/plugin config` stores a `multiple`
   string field as one plain string (the user's settings hold
   `openrouterProviders: "amazon"`, `contextWindows: "probe-model=100000"`).
   `openrouterFilterOf` wraps a string as a single entry, so
   `"amazon, amazon-bedrock"` is one invalid slug: the filter becomes
   `undetermined` and every `openrouter:` request is refused. `list()` in
   `config.ts` drops a string entirely, so a `contextWindows` /
   `customEndpoints` string from settings is silently ignored.
2. **`/providers models` prints wrapped ids, not OpenRouter's real ids.** The
   Anthropic-format list prefixes ids with `anthropic/` and suffixes 1M models
   with `[1m]` (`anthropic/amazon/ergo-1.0[1m]`); the real id is
   `amazon/ergo-1.0`. OpenRouter accepts the wrapped form, but a copied id turns
   thinking off (`openrouterFields`: it starts with `anthropic/`) and would not
   match a model allow-list.
3. **One setting does two unrelated jobs.** `openrouterProviders` narrows the
   listing by model *author* and is sent as `provider.only` (*hosting*
   companies). OpenRouter has no host `amazon` (its hosts are
   `amazon-bedrock`, `amazon-nova`; 126 hosts in `/api/v1/providers`), so
   `only: ["amazon"]` lists Amazon models and then fails every request.

Fix: split multi-value strings everywhere; list real ids; add a separate
`openrouterModels` setting (which models are listed and allowed);
`openrouterProviders` becomes a host filter only, with a warning in
`/providers models` for a slug that is not an OpenRouter host.

## Context (from discovery)
- `hooks/config.ts`: `list()` (L120), `listSource`, `normalizeProviderSlugs`,
  `openrouterFilterOf` (fails closed, rules in header), `withFileUnchecked`,
  `FILE_FIELDS`, `parseConfigFile`, `buildConfig`.
- `hooks/providers-command.ts`: `parseIds`, `openrouterAuthor`,
  `openrouterListFilter`, `listOne`, `listModels`, `filterLine`.
- `hooks/answer.ts` L127-135: request-side guard (undetermined → refuse) and
  `openrouterFields(route.model, slugs, effort)`.
- `hooks/providers/anthropic.ts` `openrouterFields`: `anthropic/*` → thinking disabled.
- `hooks/config-edit.ts`: `CONFIG_FIELDS`, set/unset value parsing (L170-185),
  show lines; `.claude-plugin/plugin.json` userConfig.
- `hooks/route.ts`: model-id prefix parsing.
- Verified live (2026-12-04): Anthropic-format list (375 ids) normalized by
  "strip one leading `anthropic/` when the rest still has `/`, strip trailing
  `[1m]`" equals a subset of the OpenAI-format list (468 ids; the extra 93 are
  `:batch` variants). `amazon/ergo-1.0` is hosted by `amazon-bedrock` among 10 hosts.
- Live requests to `https://openrouter.ai/api/v1/messages` (2026-12-04):
  `amazon/ergo-1.0` → 200; `anthropic/amazon/ergo-1.0[1m]` → 200 (answered as
  `amazon/ergo-1.0`); `provider.only: ["amazon"]` → 404 "No allowed providers
  are available for the selected model"; `["amazon-bedrock","amazon-nova"]` →
  200; `["amazon","amazon-bedrock"]` → 200 (an unknown slug is ignored when
  another matches). So the wrapped id works but turns thinking off
  (`openrouterFields`), and a host filter of only `amazon` fails every request.

## Development Approach
- **testing approach**: TDD (project rule): write the test, see it fail, implement.
- complete each task fully before moving to the next; small focused changes.
- **CRITICAL: every task MUST include new/updated tests**, success and error paths.
- **CRITICAL: all tests must pass before starting next task.**
- **CRITICAL: update this plan file when scope changes during implementation.**
- Tests run sequentially, never in parallel.
- Every change on a fail-closed path (filter, model allow-list) needs a test
  asserting zero network calls (CLAUDE.md).

## Testing Strategy
- unit tests beside each module (`*.test.ts`), run with `claude plugin test .`.
- `npm test` (unit + `scripts/curl-integration.mts`), tsc, `claude plugin validate .`.
- `scripts/automode-check.sh` (mock provider, auto mode unaffected).
- Live check (no key needed): the real OpenRouter `/api/v1/models` (Anthropic
  format) and `/api/v1/providers` fed through `listModels` via a probe script;
  output must show `openrouter:amazon/ergo-1.0`, no `anthropic/<non-anthropic author>/`,
  and `[1m]` only on `anthropic/claude-*` ids.
- Live `--plugin-dir` session test of `/providers config` and `/providers models`.

## Progress Tracking
- mark completed items with `[x]` immediately; ➕ for new tasks; ⚠️ for blockers.

## Solution Overview
- Slug fields (`openrouterProviders`, `openrouterModels`): an array → each
  string entry split, a string → split, on commas and whitespace, for options
  and file values alike, so `["a,b"]`, `"a, b"` and `["a","b"]` mean the same.
  The other two fields: see Splitting rules.
- `openrouterModels`: entries are an author (`amazon`) or an exact model id
  (`amazon/ergo-1.0`), lowercased, validated by
  `^[a-z0-9._-]{1,64}(/[a-z0-9._:-]{1,128})?$`. Same resolution and
  fail-closed rules as `openrouterProviders` (generic resolver taking the field
  name), stored as `cfg.openrouterModels: OpenRouterFilter`-shaped
  `{kind:'none'} | {kind:'only', entries} | {kind:'undetermined', reason}`.
  `withFileUnchecked` makes both undetermined unless the option decides.
- Request guard (`answer.ts`): after the host-filter check, an `undetermined`
  model filter refuses; an `only` filter refuses a model that matches no entry.
  Refusals happen before anything is sent.
- Listing: ids normalized by `openrouterListId`, which reuses the
  `openrouterAuthor` wrapper rule: strip one leading `anthropic/` only when the
  rest still has `/` (a non-Anthropic author), and only then also a trailing
  `[1m]`.
  Anthropic's own models (`anthropic/claude-*[1m]`) are listed unchanged, since
  `[1m]` may select the 1M variant there. Deduped; narrowed by
  `openrouterModels` (not by hosts any more). Header:
  `openrouter: N of M models (models: amazon)`. When a host filter is set,
  `/providers models` also fetches `https://openrouter.ai/api/v1/providers`
  (public, no key sent) and prints `openrouter: warning: not an OpenRouter
  host: amazon (hosts look like amazon-bedrock)` for each unknown slug base
  (part before `/`); a failed fetch prints nothing extra.
- Route compatibility: in `providerSend`'s openrouter branch only, once,
  `openrouterListId(route.model)` gives the id used for the allow check, the
  `openrouterFields` thinking decision and the body's `model`;
  `openrouter:anthropic/amazon/ergo-1.0[1m]` is sent as `amazon/ergo-1.0`
  (OpenRouter accepts both; the point is the thinking decision and the allow
  check), `openrouter:anthropic/claude-haiku-5.5[1m]` is unchanged.
  `route.ts`, `event.model`, limits, `contextWindows` lookups and loop keys keep
  the id the user typed.
- Splitting rules (fail closed): a non-blank value that yields no entry after
  splitting is `undetermined` for both filters (option string, array entry or
  file entry). Slug fields split on commas and whitespace. `contextWindows`
  (never a URL) splits a settings string on every comma and newline.
  `customEndpoints` splits only a **settings string**, on newlines and on a
  comma followed by `name=` with the `NAME_RE` class
  (`/,\s*(?=[A-Za-z0-9_-]+=)/`). Array and file entries of both stay whole, so a
  comma inside a URL path survives.
- Stale settings strings: a settings string that used to be ignored now counts.
  When both settings and the file hold a non-empty `customEndpoints` /
  `contextWindows`, a warning names both sources (settings wins, as for lists);
  `/providers config` shows `[settings]`; README upgrade note.
- `withFileUnchecked` decides each filter on its own: each becomes
  `undetermined` unless its own option decides it.
- Upgrade line: in `/providers models`, when a host filter is set and
  `openrouterModels` is not, one line says the host filter no longer narrows
  the list and points to `openrouterModels`.
- Listing under an `undetermined` host or model filter: nothing fetched (kept
  as today, matching the request side).
- Host warning fetch: through the injected `ListFetch`, `headers: {}`, bounded
  by `raceCall` / `LIST_TIMEOUT_MS`, concurrent with the lists, at most once;
  only the user's own slug is printed, plus up to 3 hint slugs from the
  response that start with the unknown base and match `SLUG_RE` (else no hint).
- `/providers config`: shows and sets `openrouterModels`; `set` accepts
  comma/space lists for both filters.

## Technical Details
- `Config.openrouterModels` added; `FILE_FIELDS`, `FileValues.fields`,
  `parseConfigFile` warnings, `CONFIG_FIELDS`, plugin.json userConfig
  (`type: string, multiple: true`, title "OpenRouter models").
- Matching: `id === entry || id.startsWith(entry + '/')` when entry has no `/`
  (author); exact match otherwise; both sides lowercased.
- plugin.json `openrouterProviders` description updated: hosting companies
  (`amazon-bedrock`, `z-ai`), not model makers.

## What Goes Where
- Implementation Steps: code, tests, docs in this repo.
- Post-Completion: release, marketplace bump, Notion page, user updates plugin.

## Implementation Steps

### Task 1: Split multi-value settings
**Files:**
- Modify: `hooks/config.ts`
- Modify: `hooks/config.test.ts`

- [x] test: option string `"amazon, amazon-bedrock"`, array `["a,b"]`, file list `["a b"]` → `only [amazon, amazon-bedrock]`; blank string → none; `" , "` → undetermined
- [x] test: `contextWindows: "probe-model=100000"` string and `customEndpoints: "a=https://x/v1, b=https://y/v1"` are used
- [x] implement `splitList` and use it in `list()` / `openrouterFilterOf`
- [x] test: a key pasted inside a comma list is still dropped without quoting it
- [x] test: `" , "` as option, array entry and file entry stays undetermined; request refused with zero network
- [x] test: a comma inside a URL path survives as a settings string and as a file entry
- [x] test: settings string + file list → settings value plus a warning naming both sources
- [x] test: `contextWindows: "a=1, openrouter:amazon/ergo-1.0=1000000, zai:glm-5.4[1m]=1000000"` gives three entries
- [x] run tests - must pass before next task

### Task 2: List real OpenRouter ids
**Files:**
- Modify: `hooks/providers-command.ts`
- Modify: `hooks/providers-command.test.ts`

- [x] test: `openrouterListId` maps `anthropic/amazon/ergo-1.0[1m]` → `amazon/ergo-1.0`, `anthropic/claude-haiku-5.5[1m]` unchanged, plain ids unchanged; duplicates after normalization listed once
- [x] implement `openrouterListId` on top of the `openrouterAuthor` wrapper rule; apply in `listOne` for the openrouter row only; remove author-based host filtering
- [x] test: an undetermined host filter still lists nothing and fetches nothing
- [x] test: listing with a host filter set no longer narrows by author
- [x] run tests - must pass before next task

### Task 3: `openrouterModels` setting (config + request guard)
**Files:**
- Modify: `hooks/config.ts`, `hooks/config.test.ts`
- Modify: `hooks/answer.ts`, `hooks/answer.test.ts`
- Modify: `.claude-plugin/plugin.json`
- Modify: `hooks/register.test.ts` (plugin-level zero network)

- [x] test: resolution mirrors `openrouterProviders` (option wins, file, missing → none, bad/unread/timed-out file → undetermined, invalid entries)
- [x] implement generic resolver + `Config.openrouterModels`, `FILE_FIELDS`, `withFileUnchecked`
- [x] test: request for a model outside `only` is refused with zero network calls; undetermined refuses with zero network; matching author and exact id are sent
- [x] test: `withFileUnchecked` mixed sources (host filter from settings + models from a timed-out file, and the reverse) → the file-sourced one undetermined, zero network
- [x] implement the guard in `answer.ts`
- [x] add userConfig field; update `openrouterProviders` description
- [x] run tests - must pass before next task

### Task 4: Route compatibility for v0.5.0 listed ids
**Files:**
- Modify: `hooks/answer.ts`, `hooks/answer.test.ts`

- [x] test: `openrouter:anthropic/amazon/ergo-1.0[1m]` sends body `model` `amazon/ergo-1.0`, the allow check and thinking decision use it; `anthropic/claude-haiku-5.5[1m]` unchanged; limits/`contextWindows` still key on the typed id
- [x] implement in `providerSend`'s openrouter branch only
- [x] run tests - must pass before next task

### Task 5: Listing narrowed by models, host warning
**Files:**
- Modify: `hooks/providers-command.ts`, `hooks/providers-command.test.ts`

- [x] test: `openrouterModels: amazon` shows only `openrouter:amazon/...` with header `N of M models (models: amazon)`; undetermined → not listed, no fetch
- [x] test: host filter `amazon` with a providers list lacking it prints the warning with hints `amazon-bedrock, amazon-nova`; `amazon-bedrock` prints none; fetch failure or timeout prints nothing extra; init has no auth header, URL no key, called at most once; nothing else from the body printed
- [x] test: host filter set, `openrouterModels` unset → the "no longer narrows the list" line
- [x] implement
- [x] run tests - must pass before next task

### Task 6: `/providers config` for both filters
**Files:**
- Modify: `hooks/config-edit.ts`, `hooks/config-edit.test.ts`, `hooks/providers-command.ts` (`filterLine`)

- [x] test: "settings wins" note for `openrouterModels`
- [x] test: show prints `openrouterModels` with source; `set openrouterModels amazon, meta-llama` writes a normalized list; invalid entry refused without echo; `unset` works
- [x] test: `set openrouterProviders amazon-bedrock amazon-nova` writes two slugs
- [x] implement: generalize `filterSource(view, field)`, `overrideNote` and `valueOf` for `openrouterModels`; `filterLine` says "hosts" and gains a models line
- [x] run tests - must pass before next task

### Task 7: Verify acceptance criteria
- [x] `npm test` (unit + curl integration), tsc exit 0, `claude plugin validate .`
- [x] `scripts/automode-check.sh`
- [x] live probe: real OpenRouter lists through `listModels` (no key): shows `openrouter:amazon/ergo-1.0`, no `anthropic/<non-anthropic author>/`, `[1m]` only on `anthropic/claude-*`; host warning for `amazon`
- [x] live paid request through the new code: `SMOKE_ONLY=openrouter SMOKE_OPENROUTER_MODEL=amazon/ergo-1.0 SMOKE_OPENROUTER_PROVIDERS=amazon-bedrock,amazon-nova scripts/smoke.sh` with the key from `~/.zshenv` (never printed)
- [x] live `claude -p --plugin-dir <worktree>` run of `/providers config` and `/providers models` with settings `openrouterProviders: "amazon-bedrock, amazon-nova"`, `openrouterModels: "amazon"`
- [x] `hooks/secrets.test.ts` passes (no key in any new output)
- [x] results: 823 unit pass, curl-integration pass, tsc 0, validate pass, automode 4/4; live list 6 of 282 (models: amazon), host warning + upgrade line for `amazon`, providers fetch without auth header, key never in output; smoke 7/8 then switch re-run PASS (first switch failure: the model skipped the tool call on step 1, same request the main case passed); live -p: z-ai/glm-5.4 refused locally, amazon/ergo-1.0 and the v0.5.0 listed id answered

### Task 8: [Final] Update documentation
- [x] README: OpenRouter section (hosts vs models, multi-value, listed ids), `/providers config` fields; upgrade notes (stale settings strings now count, host filter no longer narrows the list); exact entries do not match `:free`-style variants; `openrouter/auto` allowed only with author `openrouter`; 1M non-Anthropic models need a `contextWindows` entry for the router's window
- [x] CLAUDE.md config paragraph: `openrouterModels` fails closed like the host filter
- [x] move this plan to `docs/plans/completed/` (done by orchestrator)

### Task 9: Review fixes
- [x] an id still wrapped in `anthropic/` after `openrouterListId` is refused before the allow check (zero network calls); one wrapper only is ever removed
- [x] `settingsList` (config-edit) counts a settings string of `customEndpoints` / `contextWindows` like config.ts `listSource`
- [x] `modelAllowed`: an exact entry and the id compare without a trailing `[1m]`; the entry pattern is `^[a-z0-9._-]{1,64}(/[a-z0-9._:-]{1,128}(\[1m\])?)?$`
- [x] `hostWarnings`: a host list with no slug prints no warning
- [x] `splitList` `endpoints`: no split at a comma after a `?` or `#` in the same entry

## Post-Completion
- Release v0.6.0 (tag, GitHub release), marketplace bump, Notion page.
- User: `/plugin marketplace update`, `/plugin update`, restart; set
  `openrouterProviders` to hosts (`amazon-bedrock`) and `openrouterModels` to `amazon`.
