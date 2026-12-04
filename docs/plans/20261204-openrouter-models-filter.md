# `/providers`: filtered OpenRouter models and config editing

## Overview
- `/providers models` lists OpenRouter's whole catalogue (~375 models) even when
  `openrouterProviders` is set, e.g. `only amazon`. The user expects only the
  models of the listed slugs, e.g. `openrouter:anthropic/amazon/nova-pro-v1`.
- Change only the listing: when the filter is `only`, keep the ids whose author
  segment matches a slug. The request path (`provider.only` in
  `openrouterFields`) is unchanged.
- Add `/providers config` (show), `/providers config set <field> <value>` and
  `/providers config unset <field>`, which edit the plugin's own config file
  `${CLAUDE_CONFIG_DIR or HOME/.claude}/provider-router.json` (user request).

## Context (from discovery)
- `hooks/providers-command.ts`: `rows()`, `listOne()` (fetch + `parseIds`),
  `listModels()`, `filterLine()` (already prints `openrouter filter: ...`).
- `hooks/config.ts`: `Config['openrouterFilter']` = `{ kind: 'only', slugs }` |
  `{ kind: 'none' }` | `{ kind: 'undetermined', reason }`. Slugs are already
  trimmed, lowercased, deduped, `zai` → `z-ai`.
- Verified live (2026-12-04): OpenRouter's Anthropic-format
  `GET /api/v1/models` returns ids with a leading `anthropic/` on every model:
  `anthropic/amazon/nova-pro-v1`, `anthropic/z-ai/glm-5.4[1m]`,
  `anthropic/claude-haiku-5.5[1m]`.
- Tests: `hooks/providers-command.test.ts`, `describe('openrouter row')` uses an
  injected list fetch.

## Development Approach
- **testing approach**: TDD (tests first, see them fail)
- work in a git worktree on branch `feat/openrouter-models-filter`
- one commit per task (listing fix, config show, config set/unset, docs)
- complete each task fully before the next; all tests pass before moving on
- tests run sequentially, never in parallel

## Solution Overview
- New pure function `openrouterAuthor(id)` in `providers-command.ts`:
  strip one leading `anthropic/` when the rest still contains `/`; the author is
  the text before the first `/` of what remains, lowercased; an id with no `/`
  has no author (never matches).
  - `anthropic/amazon/nova-pro-v1` → `amazon`
  - `anthropic/claude-haiku-5.5[1m]` → `anthropic`
  - `amazon/nova-pro-v1` (OpenAI-format id, in case the endpoint changes) → `amazon`
- Slug base: the slug before any `/` (quantization part, e.g. `deepinfra/fp8` →
  `deepinfra`).
- In the openrouter row only:
  - no key → `openrouter: skipped (no key)` first, as today (wins over the filter).
  - `kind: 'none'` → full list, unchanged output.
  - `kind: 'only'` → keep ids whose author is in the set of slug bases. Header
    `openrouter: N of M models by author (only a, b)`. Zero matches →
    `openrouter: 0 of M models by author (only a, b)`.
  - `kind: 'undetermined'` → no fetch at all (fail closed, zero network calls
    for that row): `openrouter: not listed (filter undetermined: <reason>)`.
  - every new line goes through `redact(..., secrets)`.
- `openrouterAuthor` is exported for the unit tests.

### `/providers config`
- Dispatch: only the subcommand words (`config`, `set`, `unset`) are matched
  lowercased; the field name is matched case-insensitively against the four
  names; the value is taken verbatim from the original (untrimmed-case) args.
  `providersCommand` must not route `config ...` through its lowercased `a`.
- `config` (show): path and state of the file, then per field the effective
  value and its source (`settings` / `file` / `default`). Only normalized,
  accepted values are shown (slugs after `normalizeProviderSlugs`, endpoint
  URLs through `shownUrl`, windows as parsed); dropped entries are shown as a
  count (`2 entries skipped`), never their text. Never a key; output through
  `redact`. File text is never quoted (as config.ts already does).
- `config set <field> <value>`:
  - `openrouterProviders`: comma- or space-separated slugs → JSON array of
    strings. An empty value is refused (use `unset` for no filter).
  - `customEndpoints`: comma-separated `name=url` → JSON array of strings.
  - `contextWindows`: comma-separated `model=tokens` → JSON array of strings.
  - `autoModeClassifier`: `true` / `false` → boolean; anything else refused.
  - Validation of the new value only, with the same normalizers the config
    load uses (`normalizeProviderSlugs` with the configured keys; the
    `buildConfig` rules for endpoints, credentials-in-URL and windows; export
    small helpers from `config.ts` if needed, no duplicated rules). Any entry
    dropped, or no valid entry left, refuses the write with a reason that
    never quotes the value. Existing unrelated or unknown fields never block.
  - Key safety: a key field name (`KEY_SOURCES[*].field`) or an unknown field
    is refused; any entry containing a configured key, compared
    case-insensitively and as a substring, is refused; the refusal never
    echoes the value.
- `config unset <field>`: removes the field (same field-name rules).
- Writing (fresh, not from cache):
  - path undefined (no CLAUDE_CONFIG_DIR, no HOME) → refused.
  - stat now: ENOENT confirmed by `exists` (the `notFound` rule) → start from
    `{}`; any other stat failure, not a regular file, over
    `CONFIG_FILE_MAX_BYTES`, unreadable, not JSON or not a JSON object →
    refused, nothing written (the user fixes the file by hand).
  - otherwise edit the parsed raw object, keeping every other field (unknown
    ones included), write `JSON.stringify(obj, null, 2) + '\n'` with
    `$.fs.write` (the API doc: "creating it and its directories as needed").
  - a write cut short leaves a bad file, which fails closed (filter
    undetermined, classifier off) until fixed; accepted, documented.
  - after the write: await `file.pending` if a check is in flight, then
    clear the cached `file.mtimeMs` and run `freshConfig`
    (shared pending check, classifier flag, config rebuild), then print the
    new state from that config.
- Override note: for the three list fields, a non-empty settings value wins;
  the reply says so. For `autoModeClassifier` the rule is "on only when no
  source says otherwise": file `true` with settings `false` → stays off;
  file `false` → off whatever settings say. The note and the show's source
  column follow that rule.
- I/O injected (`stat`/`exists`/`read`/`write`) so it is unit-tested without
  the kit; `register.ts` passes top-level wrappers using `$.fs.*`
  (`$` only as `$.noun.call(...)`).
- Other rows unchanged.

## Technical Details
- `listOne` gets an optional `keep?: (id: string) => boolean` and a `note`
  for the header; `listModels` builds them for the openrouter row from
  `cfg.openrouterFilter`. The undetermined case returns before `listWithin`.
- Error text keeps going through `redact` / `localError` / `providerError`.

## What Goes Where
- Implementation Steps: code, tests, README.
- Post-Completion: live check with the user's key.

## Implementation Steps

### Task 1: `openrouterAuthor` and the filtered openrouter listing

**Files:**
- Modify: `hooks/providers-command.ts`
- Modify: `hooks/providers-command.test.ts`

- [x] write failing tests for `openrouterAuthor` (prefixed 3-segment id, prefixed 2-segment Claude id, unprefixed id, id with `[1m]` suffix, id without `/`, upper-case author)
- [x] write failing tests for the listing: `only ['amazon']` keeps only `anthropic/amazon/*` and shows `N of M`; `only ['z-ai']` matches `anthropic/z-ai/glm-5.4[1m]`; slug `deepinfra/fp8` matches author `deepinfra`; zero matches line; `none` lists all with the old header; `undetermined` makes zero fetch calls for openrouter and prints the reason; other rows untouched
- [x] implement `openrouterAuthor` and the filter in `listOne` / `listModels`
- [x] run `claude plugin test .` - must pass

### Task 2: `/providers config` show (read-only)

**Files:**
- Create: `hooks/config-edit.ts`
- Create: `hooks/config-edit.test.ts`
- Modify: `hooks/providers-command.ts` (route `config` from the original args)
- Modify: `hooks/providers-command.test.ts`, `hooks/secrets.test.ts`

- [x] write failing tests: show lists path, state, each field's effective value and source; classifier source in both directions (settings false + file true; file false + settings true)
- [x] write failing tests: a credentialed endpoint URL in the file is not shown (count only); an upper-case key pasted in the file's `openrouterProviders` is not shown (secrets.test.ts)
- [x] implement the show and the dispatch (subcommand lowercased only)
- [x] run `claude plugin test .` - must pass

### Task 3: `/providers config set` / `unset` and wiring

**Files:**
- Modify: `hooks/config-edit.ts`, `hooks/config-edit.test.ts`
- Modify: `hooks/config.ts` (export validation helpers if needed)
- Modify: `hooks/register.ts` (fs wrappers, freshConfig after write)
- Modify: `hooks/providers-command.test.ts`, `hooks/register.test.ts`, `hooks/secrets.test.ts`

- [x] write failing tests: `set openrouterProviders amazon` on a missing file writes `{"openrouterProviders":["amazon"]}`; on an existing file keeps other and unknown fields; `unset` removes the field; mixed-case URL and model id kept verbatim
- [x] write failing tests for refusals with zero writes: path undefined, stat error, not a file, unreadable, not JSON / not an object, key field name, unknown field, entry containing a key (other case, substring) with no echo, invalid slug, URL with credentials, bad tokens, empty `openrouterProviders`, `autoModeClassifier maybe`
- [x] write failing tests: settings-override note for a list field and the classifier rule; after a write with an unchanged stubbed mtime the next show / config reflects the new value; same with a pending file check that resolves only after the write
- [x] write failing test (register level): `set openrouterProviders amazon` then `freshConfig` gives `{ kind: 'only', slugs: ['amazon'] }`; a refused or broken write leaves no `openrouter:` network call
- [x] implement set/unset, the fresh read/write and the wiring
- [x] run `claude plugin test .` - must pass

### Task 4: Verify acceptance criteria
- [x] `claude plugin test .`
- [x] `node --disable-warning=MODULE_TYPELESS_PACKAGE_JSON scripts/curl-integration.mts`
- [x] `npm_config_cache="$TMPDIR/npm-cache" npx -y -p typescript@5.6.3 tsc -p .` (exit 0)
- [x] `claude plugin validate .`
- [x] `hooks/secrets.test.ts` passes, with a filtered-listing and a config case

### Task 5: [Final] Update documentation
- [x] README: `/providers models` and the OpenRouter "Host filter" section say the list is filtered by author segment (the request still uses `provider.only`), with the `anthropic/` prefix note
- [x] README: `/providers config`, `config set`, `config unset` with examples, the settings-wins and classifier rules, refusals, the cut-short-write note
- [x] CLAUDE.md layout: `hooks/config-edit.ts`
- [x] move this plan to `docs/plans/completed/` (moved by orchestrator after review)

## Post-Completion
- Live: `/reload-plugins`, `/providers models` with `openrouterProviders: ["amazon"]`
  shows the 6 `anthropic/amazon/*` models.
- Note for the user: `amazon` as a `provider.only` host slug may not match
  OpenRouter's host name (`amazon-bedrock`); requests may be refused by
  OpenRouter. Out of scope here.
- Out of scope: listed ids carry a leading `anthropic/`, which also makes
  `openrouterFields` disable thinking for every model picked from the list.
  Separate follow-up.
