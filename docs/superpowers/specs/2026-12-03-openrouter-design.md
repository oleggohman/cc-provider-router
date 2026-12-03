# OpenRouter provider, with a hosting-provider filter

## Intent

One key for every model: route `openrouter:<vendor>/<model>` ids through
OpenRouter with the user's OpenRouter key. The user can restrict which
hosting providers OpenRouter may send a request to (for example only `zai`,
`openai`, `anthropic`), so requests never go to other hosts.

## Goals

- `openrouter:` prefix, e.g. `openrouter:z-ai/glm-4.6`,
  `openrouter:anthropic/claude-sonnet-4`, `openrouter:openai/gpt-5:free`.
- Key from env `OPENROUTER_API_KEY` or the `/config` field `openrouterApiKey`.
- A provider filter set in the provider configuration, applied to every
  `openrouter:` request.
- Sensible context windows and output limits for the main model families.

## Non-goals

- Per-model filters, OpenRouter fallback model lists, price or latency sorting.
- Fetching limits from OpenRouter's model list at runtime.
- Filtering the `/providers models` listing (can come later).

## Anti-goals

- A filtered request must never reach a host outside the list: OpenRouter's
  `provider.only` guarantees that. `allow_fallbacks: false` is not sent:
  without `order` it limits a request to the single top-ranked host, hurting
  availability for no privacy gain.
- The filter fails closed: when a filter was configured but cannot be
  determined (config file not read yet or unreadable, wrong type, every entry
  invalid), an `openrouter:` request is refused locally and nothing is sent.
- No weakening of the shadow-capture rules; no key outside the transport.

## Approaches

1. **One allow-list for all `openrouter:` models (picked).** Each request
   carries `provider: { only: [...] }`. Simple, matches
   the user's example; a model no allowed host serves fails with OpenRouter's
   own error.
2. Per-model lists: finer, more configuration, not needed with one key.
3. Allow-list on model vendors (id prefix): does not control which host sees
   the data, so it misses the point.

## Design

- Transport: OpenRouter's Anthropic Messages endpoint,
  `https://openrouter.ai/api/v1/messages`, Bearer auth, no translation. A row
  `openrouter` in `ANTHROPIC_ROWS` with no `effort` flag: the effort is sent
  per model by `openrouterFields`, through `complete`'s `extra` argument
  (OpenRouter maps `output_config.effort` onto every reasoning model; see
  Thinking below for `anthropic/*`).
- Setting `openrouterProviders`: a list option in `/config` (plugin.json
  `userConfig`, `multiple: true`) and the same field in
  `provider-router.json`; merge rule as for the other lists (a non-empty
  option wins, else the file's). Empty means no filter (no `provider` field).
- Names (builder's call, stated to the user): `zai` maps to OpenRouter's
  host slug `z-ai`; every other name passes through lowercased and trimmed
  (OpenRouter slugs such as `anthropic`, `openai`, `google-vertex`,
  `deepinfra/fp8`); invalid entries (not `[a-z0-9._/-]+`) warn and are
  dropped. Slugs are checked against a live call before release.
- Thinking (builder's call, from the README rule "no extended thinking on any
  routed model"): for `openrouter:anthropic/*` the request carries
  `thinking: { type: "disabled" }` and no effort, as the direct `anthropic:`
  row sends no effort; replies drop thinking blocks, and Claude rejects a
  tool-use continuation that lost them. Other vendors get the effort.
- `/providers` shows the openrouter row and the active filter.
- Limits: rows for `openrouter:anthropic/claude-*`, `openrouter:z-ai/glm-*`,
  `openrouter:openai/gpt-5*`, `openrouter:x-ai/grok-*`, matching the direct
  providers' rows; anything else uses `contextWindows` / the default.
- The new prefix joins every router-prefix list kept in step: `route.ts`
  (`SIMPLE`, which feeds `ROUTER_PREFIXES`), `shadow.ts` if it lists names,
  and `scripts/probes/check-predicate.py` (`PREFIX`, `ID_IN_TEXT`,
  `PREFIXED_IN_URL`).
- README (keys, filter, limits), smoke case, CLAUDE.md "Adding a provider" kept accurate.

## Left to the builder

Exact limit numbers per family (copy the direct providers' rows), test layout,
and where the `provider` field is added (adapter body vs. row hook), as long as
it is covered by tests with zero real network calls.
