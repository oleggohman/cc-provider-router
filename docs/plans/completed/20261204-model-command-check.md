# `/model <routed id>` works (v0.6.1)

## Overview
In Claude Code 2.1.334, `/model openrouter:amazon/ergo-1.0` fails with
`API error: 400 provider-router: shadow request refused locally · model not
changed`. Before switching, `/model` checks a model it does not know by
sending its own 1-token test request under that id. That request bypasses
`turn.step`, names a router-prefixed id, and rule 2 of `hooks/shadow.ts`
refuses it on purpose, because nothing under a prefixed id may reach the
first-party host.

Fix: recognise exactly that test request and answer it locally. When the
router can route the id, the answer is a 200 JSON message, so `/model`
switches. When it cannot (no key, a model outside `openrouterModels`, an
undetermined filter, an unknown custom endpoint, a malformed id), the answer
is a 400 carrying the router's own reason, so `/model` refuses and says why.
Nothing is ever sent to any host; every other rule 2 refusal stays.

## Context (from discovery)
- Live record (2026-12-04, Claude Code 2.1.334; a throwaway probe mod above
  the router recorded and answered the request locally):
  - engine origin (`next.origin.plugin === 'engine'`), `POST
    https://api.anthropic.com/v1/messages?beta=true`, no
    `x-claude-code-agent-id`;
  - `anthropic-beta` includes `claude-code-side-query-2026-09-29`;
  - body keys exactly `data_flow, max_tokens, messages, metadata, model,
    system`; `max_tokens: 1`; no `tools`, no `stream`, no `thinking`;
  - `messages`: one user message, one text block `"Hi"` (with
    `cache_control`); `system`: two text blocks (billing header, "You are
    Claude Code, ...");
  - answered locally with a 200 JSON message (`content: [{type:'text',
    text:'ok'}]`, `stop_reason: 'end_turn'`, zero usage), `/model` printed
    `Set model to openrouter:amazon/ergo-1.0` and saved it as the default
    (`~/.claude/settings.json` `model`); answered with a 400, `/model` printed
    the 400's message and `model not changed`.
- `hooks/shadow.ts`: `shadowFetch` rule order (header), `namesPrefixed`,
  `isClassifierRequest` (pattern for a strict predicate), `flowMatches`,
  `refuse`, `counters`, `ShadowOptions`.
- `hooks/register.ts`: builds `ShadowOptions` per request; `providerSend`
  (`hooks/answer.ts`) holds every routing precondition (key, custom endpoint,
  host filter, `openrouterModels`, double `anthropic/` wrapper).

## Development Approach
- TDD (project rule): tests first, see them fail.
- Every path needs a test asserting zero network calls (`next` never
  called); this change only ever answers locally.
- Tests run sequentially.

## Solution Overview
- `isModelCheckRequest(e, next, body)` in `shadow.ts`, strict (a near miss
  only falls back to today's refusal, so err strict): engine origin; POST;
  URL exactly `MESSAGES_URL` (rename of `CLASSIFIER_URL`, both predicates
  use it); exactly one `anthropic-beta` header and it carries no
  `auto-mode-classifier-*` token; no agent header; body a plain object with
  required keys `model, max_tokens, messages, system` and optional only
  `data_flow, metadata`; `max_tokens === 1`; `model` a string, not
  `SHADOW_MODEL`, `classifyModel` kind not `unprefixed`; `system` an array
  of text blocks (`{type:'text', text: string, cache_control?}`);
  `messages` exactly one `role: 'user'` message whose content is a string or
  exactly one block with keys within `{type:'text', text, cache_control}`,
  text at most 64 characters; `data_flow` absent or passing `flowMatches`
  unchanged (session ids only; the live record passes).
- Placement: in rule 2, before `refuse()`, only when the loop has no pending
  job (`!p`; with no agent header `p` is the main loop's job, so during a
  pending main step a `/model` check is refused as today). A match gets
  `await opts.modelCheck(model)`:
  - `{ ok: true }` → `modelOk(model)`: status 200, `content-type:
    application/json`, body exactly `{id:'msg_pr_model_check',
    type:'message', role:'assistant', model:<requested id>,
    content:[{type:'text', text:'ok'}], stop_reason:'end_turn',
    stop_sequence:null, usage:{input_tokens:0, output_tokens:0}}`;
    `counters.modelChecks++`.
  - `{ ok: false, message }` → status 400, `x-should-retry: false`,
    `invalid_request_error` with `provider-router: <message>`;
    `counters.shadowRefused++` (as `refuse()` does).
  - `modelCheck` missing, throwing or rejecting → plain `refuse()` (counted
    once). Never `next`.
- `shadowFetchFailed` (`.catch`) is unchanged and never answers a model
  check; a test pins that it refuses the recorded shape.
- `modelCheck($, ...)` in `register.ts`, a top-level function (the `$`
  rule): loads the current config as a routed step does (file re-check
  bounded by `refreshWithin`), then:
  - `classifyModel(model)` is `malformed` → `{ok:false}` with the
    `ID_FORMS` text `turn.step` uses;
  - `providerSend(...)` not ok → its reason;
  - `outboundRefusal(route, baseUrl)` (exported from `answer.ts`) refuses
    → its reason (catches `openrouter:provider-router-shadow`,
    `custom:gw:provider-router-shadow`, a custom URL naming the shadow);
  - else `{ok:true}`.
  Every message is passed through `sanitize`/`redact` with `secretsOf(cfg)`
  before it leaves `modelCheck`. The safety is that `send` is never called:
  `providerSend` only builds a closure and fetches nothing until `send`
  runs; `modelCheck` passes a fetch stub that rejects (never throws
  synchronously) only as a guard against a future change.
- Counter `modelChecks` (answered ok); `/providers` shows it on the shadow
  line.
- Residual (README, CLAUDE.md, as for the classifier): a hook above the
  router could write a request of this shape; it gets only a local 200 or
  400, nothing is sent or billed.

## Implementation Steps

### Task 1: Recognise and answer `/model`'s test request
**Files:**
- Modify: `hooks/shadow.ts`, `hooks/shadow.test.ts`

- [x] test: the recorded shape (fixture in the test) with `modelCheck` ok → the exact 200 body, `modelChecks` 1, `next` never called
- [x] test: `modelCheck` not ok → 400 with the reason and `x-should-retry: false`, `shadowRefused` +1; throwing, rejecting or absent → plain refusal counted once
- [x] test: each single deviation refuses as today with zero network: non-engine origin, non-POST, other URL, two `anthropic-beta` headers, the classifier beta token present, agent header (also while `main` has no job), `max_tokens` 2, `tools` / `stream` / `stop_sequences` / `thinking` / `temperature` present, `system` missing or not text blocks, 2 messages, an assistant message, a non-text block, a block with an extra key, text over 64 chars (block and string forms), shadow model, a pending job for the loop, `data_flow` naming a prefixed id
- [x] test: the recorded shape with an unprefixed model (`claude-opus-5-5`) passes: `next` called once, `modelCheck` never called
- [x] test: `shadowFetchFailed` refuses the recorded shape
- [x] implement `isModelCheckRequest`, `MESSAGES_URL`, the rule-2 branch, `modelOk`; `ShadowOptions.modelCheck?: (model: string) => Promise<{ok: true} | {ok: false; message: string}>`; `modelChecks` in `counters`, `resetShadow` and the `shadowStats` return type; update the header's rule list (placement, `!p`, residual)
- [x] run tests

### Task 2: `modelCheck` from the router's routing rules
**Files:**
- Modify: `hooks/register.ts`, `hooks/register.test.ts`, `hooks/answer.ts` (export `outboundRefusal`), `hooks/secrets.test.ts`, `hooks/providers-command.ts` (counter line), its test

- [x] test (plugin level): the `/model` shape for `openrouter:amazon/ergo-1.0` with a key and `openrouterModels: amazon` → 200; `openrouter:z-ai/glm-5.4` → 400 naming `openrouterModels`; no key → 400 naming the key; undetermined filter → 400; `openrouter:provider-router-shadow`, `custom:gw:provider-router-shadow`, a custom endpoint URL naming the shadow → 400; malformed id → 400 with the `ID_FORMS` text; zero network in all
- [x] test (`secrets.test.ts`): a 400 from a custom-endpoint or filter reason carries no configured key
- [x] implement `modelCheck` (top-level; malformed, `providerSend`, `outboundRefusal`, sanitize/redact), wired into `ShadowOptions` in the `http.fetch` hook's closure as `classifierAllowed` is
- [x] `/providers` shadow line shows `model checks` (`ShadowCounters.modelChecks` optional, read as 0); test
- [x] run tests, curl integration, tsc, validate

### Task 3: Model-switch checks (requested by the user)
**Files:**
- Create: `scripts/model-switch-check.sh`
- Modify: `scripts/smoke.sh`, `package.json` (script entry), `scripts/probes/README.md` (table row)

- [x] `scripts/model-switch-check.sh`, built like `scripts/automode-check.sh`: no provider key, small subscription use (the `haiku` steps); the mock provider (`scripts/probes/mock-provider.py`), the observer beneath the router, `--setting-sources project,local --strict-mcp-config` (so the installed marketplace router is not loaded), print-mode sessions (`claude -p --input-format stream-json --output-format stream-json`, a turn sent once the one before has its result), a temp cwd. The user's settings are never written: print mode's `/model` switches for the session only, and the script only verifies, read-only, that `model` in `~/.claude/settings.json` is the same after the run (exit 3 with both values otherwise). Cases, each asserted: (done: 4 cases pass; routed-to-routed needed no predicate change. Revised after review: the first version drove a pty, where `/model` saves the default, and wrote the setting back; that was dropped for print mode, which needs no write)
  - `switch-in`: start on `haiku`, `/model custom:mock:m` → the output shows ``Set model to `custom:mock:m` for this session only``; the next prompt is answered by the mock (one mock call)
  - `switch-routed`: start on `custom:mock:m`, prompt, `/model custom:mock:m2`, prompt → `Set model to`, the mock logs model `m2`; if the check request's shape differs while the current model is routed (e.g. `data_flow`/`metadata` naming a prefixed id), update the fixture or predicate and add a Task 1 unit test
  - `switch-out-and-back`: start on `custom:mock:m`, prompt, `/model haiku`, one prompt on `haiku` (so `onUnprefixedStep` clears the loop), `/model custom:mock:m`, prompt → the last step is answered by the mock and its request carries the earlier turns (thread rebuilt from history)
  - `refused`: `/model custom:missing:m` → the output shows the router's `unknown custom endpoint` reason and `model not changed`; no mock call
  - every case: the observer saw no request naming a router-prefixed id or the shadow model leave the router; `/providers` shows `shadowLeaks 0`; `model checks` > 0 for `switch-in`, `switch-routed`, `switch-out-and-back`, and for `refused` `model checks 0` with `shadowRefused` >= 1; `model` in `~/.claude/settings.json` is the same after the run as before it (read only; absent stays absent)
- [x] `scripts/smoke.sh`: the same read-only check that `model` is unchanged, once around the whole run (the existing `switch` case runs `/model` too; print mode does not save it); a `switch-plain` case, the `switch` case without `ANTHROPIC_CUSTOM_MODEL_OPTION`, asserted from the transcript (later `msg_pr_*` steps carry the routed model), not screen text. First check whether print mode (`-p --input-format stream-json`) sends the 1-token check at all; record the answer in `docs/design-notes.md`; if it does not, the case adds no coverage and the plan says so instead of counting it (done: read-only check of `model` in a trap; `switch-plain` added with a transcript assertion; print mode DOES send the check, recorded in docs/design-notes.md)
- [x] run `scripts/model-switch-check.sh` and `SMOKE_ONLY=openrouter SMOKE_CASES="switch switch-plain" scripts/smoke.sh` (key from `~/.zshenv`, never printed); record results (done: 4/4 pass; smoke switch, switch-plain and switch-plain-routed-after-switch pass on OpenRouter amazon/ergo-1.0, hosts amazon-bedrock, amazon-nova)

### Task 4: Verify
- [x] full suite, tsc, validate, `scripts/automode-check.sh` (879 tests pass; curl-integration all passed, run outside the sandbox which hides the child process; tsc exit 0; validate passed with the known warnings; automode 4 passed, 0 failed)
- [x] live pty (`--setting-sources project,local`; an interactive `/model` saves the default, so `model` was noted before and set back by hand after): `/model openrouter:amazon/ergo-1.0` switches; one prompt answers through it; `/model openrouter:<another allowed id>` while on the routed id switches (routed-to-routed); `/model openrouter:z-ai/glm-5.4` is refused with the reason (real OpenRouter: ergo-1.0 and nova-micro-v1 (routed-to-routed) switched and answered PONG/PONG2; z-ai/glm-5.4 refused naming openrouterModels, `model not changed`; shadowLeaks 0, observer saw no shadow or prefixed request; `model` setting back at opus)

### Task 5: Docs
- [x] README "Where a prefixed id works": plain `/model <routed id>` works from Claude Code 2.1.334 (the router answers the 1-token check locally, refuses with its reason when the id cannot be routed); `ANTHROPIC_CUSTOM_MODEL_OPTION` stays for older versions; a successful `/model <routed id>` saves it as the default `model` in `~/.claude/settings.json`, so new sessions start routed (go back with `/model sonnet` or by editing the setting); Troubleshooting row
- [x] docs/design-notes.md: the recorded request and why answering locally keeps the fail-closed rule (nothing sent)
- [x] CLAUDE.md shadow paragraph: the model-check exception (local answer only, strict predicate, `!p`, never from `.catch`, the residual)
- [x] `scripts/probes/model-check-probe/` (the throwaway probe mod made reusable: records the `/model` check's shape, answers it locally) plus a `scripts/probes/README.md` row, so the shape can be re-checked after a Claude Code release
- [x] move this plan to `docs/plans/completed/` (orchestrator moves it)

## Post-Completion
- Release v0.6.1: tag, GitHub release, marketplace bump, Notion page.
