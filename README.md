# Provider Router for Claude Code

Run OpenAI, Z.ai (GLM), xAI (Grok), OpenRouter, the Anthropic Platform API or any
OpenAI-compatible server inside Claude Code, next to your Claude subscription.

Provider Router is a Claude Code plugin. It routes each model request by the
prefix of its model id:

| Model id | Goes to |
|---|---|
| `zai:glm-5.3` | Z.ai, with your Z.ai key |
| `openai:gpt-5` | OpenAI, with your OpenAI key |
| `xai:grok-4.7` | xAI, with your xAI key |
| `openrouter:z-ai/glm-4.6` | OpenRouter, with your OpenRouter key |
| `anthropic:claude-opus-4-6` | Anthropic Platform API, with a Platform key |
| `custom:<name>:<model>` | an OpenAI-compatible endpoint you add (LiteLLM, vLLM, Ollama, ...) |
| `opus`, `sonnet`, `haiku`, anything unprefixed | your Claude subscription, untouched |

What you get:

- **Mix models in one session.** The main session stays on Claude while
  subagents work on GLM, GPT or Grok, in parallel or in the background.
- **Unmodified Claude Code.** No fork, no proxy server, no
  `ANTHROPIC_BASE_URL` tricks. Tools, permissions, hooks, subagents and the
  transcript work as usual; only the model call moves.
- **Your keys, your bills.** A routed call is paid with the provider key you
  configured, never with your Claude sign-in.
- **Auto mode works** with routed models (see [Auto mode](#auto-mode)).

## Contents

- [Quick start](#quick-start)
- [Configuration](#configuration)
- [Using routed models](#using-routed-models)
- [Auto mode](#auto-mode)
- [The `/providers` command](#the-providers-command)
- [Limits](#limits)
- [Troubleshooting](#troubleshooting)
- [Security](#security)
- [How it works](#how-it-works)
- [Verified status](#verified-status)
- [Development](#development)

## Quick start

1. **Install** (Claude Code 2.1.323 or later):

   ```
   /plugin marketplace add oleggohman/cc-things
   /plugin install provider-router@oleggohman-cc-things
   ```

2. **Add a key.** Either open the plugin's settings screen:

   ```
   /plugin configure provider-router@oleggohman-cc-things
   ```

   or export it in the shell you start Claude Code from:

   ```bash
   export ZAI_API_KEY=...                     # zai:<model>
   export OPENAI_API_KEY=sk-...               # openai:<model>
   export XAI_API_KEY=...                     # xai:<model> (Grok)
   export OPENROUTER_API_KEY=sk-or-...        # openrouter:<vendor>/<model>
   export ROUTER_ANTHROPIC_API_KEY=sk-ant-... # anthropic:<model>
   ```

3. **Start on a routed model:**

   ```bash
   claude --model zai:glm-5.3
   ```

   Claude Code prints `doesn't recognize the model "zai:glm-5.3", so it
   assumes a context window of 1m tokens`. That is expected: the router
   handles the window itself (see [Context windows](#context-windows)).

4. **Check** what the router sees:

   ```
   /providers
   ```

Plain `claude` keeps the session on your subscription; give routed work to
subagents instead (see [Subagents](#subagents-on-another-provider)).

**Try it without installing:**

```bash
git clone https://github.com/oleggohman/cc-provider-router
claude --plugin-dir ./cc-provider-router --model zai:glm-5.3
```

## Configuration

You need a key for each provider you use: an env variable or the settings
screen. Everything else is optional and goes best in the router's
[config file](#config-file); timeouts and output limits have fixed defaults
(see [Limits](#limits)).

### Settings screen

```
/plugin configure provider-router@oleggohman-cc-things
```

opens every option of the plugin (`/config` shows the same options):

| Field | What it is |
|---|---|
| OpenAI API key (`openaiApiKey`) | key for `openai:` models |
| Anthropic Platform API key (`anthropicApiKey`) | key for `anthropic:` models |
| Z.ai API key (`zaiApiKey`) | key for `zai:` models |
| xAI API key (`xaiApiKey`) | key for `xai:` models (Grok) |
| OpenRouter API key (`openrouterApiKey`) | key for `openrouter:` models |
| OpenRouter hosting providers (`openrouterProviders`) | hosting companies OpenRouter may use, see [OpenRouter](#openrouter) |
| OpenRouter models (`openrouterModels`) | model makers or exact ids that are listed and allowed, see [OpenRouter](#openrouter) |
| Custom endpoints (`customEndpoints`) | `name=url` entries, see [Custom endpoints](#custom-endpoints) |
| Context windows (`contextWindows`) | `model=tokens` entries, see [Context windows](#context-windows) |
| Auto mode classifier (`autoModeClassifier`) | on by default, see [Auto mode](#auto-mode) |

Keys entered here are kept in Claude Code's secure storage. The last three
fields (and `openrouterProviders`, `openrouterModels`) can also live in the [config file](#config-file); a list set here
(not empty) wins over the file's. A change applies at once: it reloads the
plugin, and a routed conversation carries on (see
[Conversation history](#limits)). If a field is missing, the session still
runs an older plugin version: run `/plugin update`, then reload plugins or
restart Claude Code.

### API keys

Each key comes from an env variable or from the settings screen; the
settings screen wins when both are set.

| Prefix | Provider | Env variable | Settings field |
|---|---|---|---|
| `anthropic:` | Anthropic Platform (`https://api.anthropic.com`) | `ROUTER_ANTHROPIC_API_KEY` | `anthropicApiKey` |
| `openai:` | OpenAI Platform (`https://api.openai.com/v1`) | `OPENAI_API_KEY` | `openaiApiKey` |
| `zai:` | Z.ai, Anthropic-compatible endpoint (`https://api.z.ai/api/anthropic`) | `ZAI_API_KEY` | `zaiApiKey` |
| `xai:` | xAI, Chat Completions (`https://api.x.ai/v1`) | `XAI_API_KEY` | `xaiApiKey` |
| `openrouter:` | OpenRouter, Anthropic-compatible endpoint (`https://openrouter.ai/api`) | `OPENROUTER_API_KEY` | `openrouterApiKey` |
| `custom:<name>:` | an OpenAI-compatible endpoint you add | `ROUTER_CUSTOM_API_KEYS` | none (env only) |

Env variables are read when Claude Code starts; after changing one, restart
Claude Code.

**Why not `ANTHROPIC_API_KEY`?** When it is set, Claude Code itself uses it
for every request instead of your subscription. The router's own variable,
`ROUTER_ANTHROPIC_API_KEY`, is used only for `anthropic:` models.

### Config file

The non-secret options go in a JSON file of the router's own,
`~/.claude/provider-router.json` (or `$CLAUDE_CONFIG_DIR/provider-router.json`
when `CLAUDE_CONFIG_DIR` is set):

```json
{
  "customEndpoints": ["litellm=http://localhost:4000/v1", "zaioa=https://api.z.ai/api/paas/v4"],
  "contextWindows": ["custom:litellm:my-model=128000"],
  "autoModeClassifier": true,
  "openrouterProviders": ["amazon-bedrock"],
  "openrouterModels": ["amazon"]
}
```

Every field is optional; a missing file is fine. Keys never go here: a key
field (`zaiApiKey` and the like) is ignored with a warning, and keys come
only from env variables or the settings screen. Unknown fields are warnings.

How the file and the settings screen (or a [settings file](#in-a-settings-file))
combine:

| Option | Used value |
|---|---|
| `customEndpoints`, `contextWindows` | the settings list or string when it is not empty, else the file's; when both hold entries, the settings win and a warning says the file's are ignored |
| `openrouterProviders`, `openrouterModels` | the settings list when it is not empty, else the file's; a list with no valid entry does not fall back, it refuses `openrouter:` requests (fails closed, see [OpenRouter](#openrouter)) |
| `autoModeClassifier` | on only when no source says otherwise: `false` (or an invalid value) in the settings or the file turns it off, and so does a file that cannot be read or is not valid JSON |

The file is re-read when it changes, without a restart or reload: the router
checks its modification time at each routed step, at `/providers` and before
it lets an auto-mode classifier request through. A file that turns bad later
keeps its last good values, with the classifier off and `openrouter:`
requests refused (see [OpenRouter](#openrouter)) until it is fixed.
`/providers` shows the file's path and state on its `config file:` line
(`loaded`, `missing` or `error: ...`).

### OpenRouter

`openrouter:<vendor>/<model>` sends a model to OpenRouter's Anthropic-compatible
endpoint (`https://openrouter.ai/api`) with your OpenRouter key. Examples:
`openrouter:z-ai/glm-4.6`, `openrouter:openai/gpt-5`,
`openrouter:anthropic/claude-sonnet-4.5`. Copy the id from the model's page
on OpenRouter. This is a built-in provider, not the `custom:openrouter`
entry shown under [Custom endpoints](#custom-endpoints), which uses
Chat Completions.

OpenRouter is live-verified with `amazon/ergo-1.0` (see
[Verified status](#verified-status)).

Two filters, set in the settings screen or in the [config file](#config-file):

```json
{ "openrouterProviders": ["amazon-bedrock"], "openrouterModels": ["amazon"] }
```

- `openrouterProviders` = **hosts**: the hosting companies OpenRouter may send
  a request to (`amazon-bedrock`, `z-ai`, `deepinfra/fp8`). The router sends
  them as `provider.only`. It does not change `/providers models`.
- `openrouterModels` = **models**: model makers (`amazon`, `z-ai`) or exact
  ids (`amazon/ergo-1.0`). It narrows `/providers models` and is enforced on
  every request: a model outside it is refused before anything is sent
  (`openrouter model <id> is not in openrouterModels; request refused`).
- A maker and its hosts differ. Amazon's models are hosted under
  `amazon-bedrock` or `amazon-nova`; `amazon` is not a host. For Amazon models
  set `openrouterProviders: amazon-bedrock` (or `amazon-nova`) and
  `openrouterModels: amazon`.
- An author entry (`amazon`) allows all that maker's models. An entry with a
  `/` allows exactly that id: `amazon/ergo-1.0` does not match
  `amazon/ergo-1.0:free` or other `:free`-style variants; list those
  by their own id. `openrouter/auto` is allowed only with the maker
  `openrouter`. A trailing `[1m]` is the exception: the entry
  `anthropic/claude-haiku-5.5` also allows `anthropic/claude-haiku-5.5[1m]`,
  and the entry may be written with `[1m]` (it then allows both forms too).
- Several values, in `/plugin config` and in the file: `a, b` or `a b` (commas
  or spaces) are split into entries. In the file a list item may hold them
  too.
- Entries are trimmed, lowercased and deduplicated. Host slugs are letters,
  digits, `.`, `_`, `-`, `/`, at most 64 characters; `zai` is an alias for
  `z-ai`. A model entry is a maker or `maker/id` (an id may hold `:`). An
  invalid entry is skipped with a warning. So is an entry equal to one of your
  configured keys: a key pasted here by mistake is never sent or shown.
- No filter (field absent, or `[]`): any host, any model.
- **Both filters fail closed.** If a filter is set but cannot be determined,
  every `openrouter:` request is refused and nothing is sent. That covers a
  settings value that is not a list or has no valid entry, a file field that
  is not a list or has no valid entry, and a config file that is bad or
  unreadable. It also covers the case where no filter is set at all while the
  config file has not been read yet or is broken, because the file might hold
  a filter. An earlier good version of a broken file does not count (unlike
  the other lists, which keep their last good values). The same goes for a
  step whose check of the file did not finish within 1 s (`config file check
  timed out`): the filter read earlier is not trusted. The refusals read
  `openrouter filter undetermined: <reason>; requests are refused until it is
  resolved` and `openrouter models filter undetermined: <reason>; requests are
  refused until it is resolved`. Fix the file (no restart needed) and the next
  request goes through.
- **A missing file means no filter.** Deleting the config file removes the
  filters it held: `openrouter:` requests then go to any host and any model,
  unless the settings set one. Missing means the file is not there; a file
  that cannot be checked (a permission or I/O error) counts as unreadable.
- **Listed ids.** `/providers models` shows OpenRouter's real ids, for
  example `openrouter:amazon/ergo-1.0`. The old v0.5.0 ids
  (`openrouter:anthropic/amazon/ergo-1.0[1m]`) still work: the router turns
  them into the real id before the allow check and the send. Anthropic's own
  ids (`anthropic/claude-*`) are unchanged. An id wrapped more than once
  (`openrouter:anthropic/anthropic/amazon/ergo-1.0`) is refused and nothing is
  sent.
- **1M models.** A non-Anthropic 1M-window model needs a `contextWindows`
  entry (`openrouter:<id>=1000000`), or the router counts its family's
  window; see [Context windows](#context-windows).
- `/providers` shows both filters, see
  [The `/providers` command](#the-providers-command).
- Edit the fields with [`/providers config`](#providers-config).

**Thinking and effort.** `anthropic/*` models via OpenRouter run with thinking
disabled and no effort (they may reason by default otherwise). For any other
model the chosen effort is sent as `output_config.effort` when it is
`low`, `medium`, `high`, `xhigh` or `max`.

### Custom endpoints

A custom endpoint is any server that speaks the OpenAI Chat Completions API:
LiteLLM, vLLM, Ollama, a company gateway, or Z.ai's own
OpenAI-compatible API. Add one `name=url` entry per endpoint to
`customEndpoints`, then use `custom:<name>:<model>`. The URL is the base that
`/chat/completions` and `/models` are appended to.

| `customEndpoints` entry | Model id to use |
|---|---|
| `zaioa=https://api.z.ai/api/paas/v4` | `custom:zaioa:glm-5.3` (Z.ai OpenAI-compatible, pay as you go) |
| `zaicoding=https://api.z.ai/api/coding/paas/v4` | `custom:zaicoding:glm-5.3` (Z.ai Coding Plan) |
| `litellm=http://localhost:4000/v1` | `custom:litellm:<a model from your LiteLLM config>` |
| `ollama=http://localhost:11434/v1` | `custom:ollama:qwen3:32b` |
| `openrouter=https://openrouter.ai/api/v1` | `custom:openrouter:deepseek/deepseek-chat` |

Names may use letters, digits, `-` and `_`. Keys for custom endpoints come
from one env variable of comma-separated `name=key` pairs. An endpoint
without a key is called without an `Authorization` header, which is fine for
a local server:

```bash
export ROUTER_CUSTOM_API_KEYS="litellm=sk-...,zaioa=..."
```

Never put credentials in the URL (`https://user:pass@...`); such an entry is
skipped with a warning.

### Context windows

Claude Code assumes a 1M-token window for model ids it does not know, so on
its own it would compact a routed conversation too late. The router knows
these families, matched by id prefix (dated and newer ids such as
`openai:gpt-5.1` are covered):

| Models | Window |
|---|---|
| `openai:gpt-5*` | 400K (`gpt-5-chat*`: 128K) |
| `openai:gpt-4.1*` | ~1M |
| `openai:gpt-4o*` | 128K |
| `openai:o1*`, `o3*`, `o4-mini*` | 200K (`o1-mini`: 128K) |
| `anthropic:claude-opus*`, `claude-sonnet*`, `claude-haiku*` | 200K |
| `zai:glm*` (`glm-5.3`, `glm-5.4`, ...) | 200K (`glm-4.5*`: 128K) |
| `xai:grok-4*` | 500K (`grok-4.20*`, `grok-4.3*`: 1M) |
| `xai:grok-build*` | 256K |
| `openrouter:<vendor>/...` | the same families as above: `anthropic/claude-*`, `z-ai/glm*` (`glm-4.5*`: 128K), `openai/gpt-*`, `openai/o1*`, `o3*`, `o4-mini*`, `x-ai/grok-*` |

Z.ai offers GLM-5.4 with a 1M window only when asked for through the `[1m]`
suffix (`zai:glm-5.4[1m]`); the router still counts 200K for that id unless
you add a `contextWindows` entry for it (`zai:glm-5.4[1m]=1000000`).

The router compacts a routed main session after a turn that used 85% of the
input room: the window less the model's output limit, which every request
reserves. So `openai:gpt-5` compacts at about 231K input tokens, not 340K.
Automatic compaction needs an interactive session; under `claude -p` a
context-length error ends the step.

`custom:` models and anything else not listed need a `contextWindows` entry
with the full prefixed id (matched exactly):

```
custom:ollama:qwen3:32b=32768
openai:gpt-5.1=400000
```

The router does not compact **subagents**. Set `autoCompactWindow` in a
routed agent's definition to a value under the model's real window. Claude
Code accepts only 100000 to 1000000 there, so a subagent on a smaller model
(such as the 32K example above) cannot be covered: keep its tasks small.

### In a settings file

The [config file](#config-file) is the simpler place. The same options can
also go in a Claude Code settings file (`~/.claude/settings.json`, or
`.claude/settings.json` in a project), under the plugin's id; there they act
like the settings screen (a list set here wins over the config file's):

```json
{
  "pluginConfigs": {
    "provider-router@oleggohman-cc-things": {
      "options": {
        "customEndpoints": ["litellm=http://localhost:4000/v1", "zaioa=https://api.z.ai/api/paas/v4"],
        "contextWindows": ["custom:litellm:my-model=128000"]
      }
    }
  }
}
```

With `--plugin-dir` (and in `claude -p` scripts) the id is
`provider-router@inline`; pass the file with `--settings`:

```bash
cat > router-settings.json <<'EOF'
{ "pluginConfigs": { "provider-router@inline": { "options": {
    "customEndpoints": ["ollama=http://localhost:11434/v1"] } } } }
EOF
claude --plugin-dir ./cc-provider-router --settings router-settings.json
```

Keep API keys in env variables or the settings screen, not in settings files.
With `--plugin-dir` the config file works the same, with no `--settings`
needed.

### Adding or removing a provider

**Add:** set its key (env variable or settings field); a custom endpoint
also needs its `customEndpoints` entry (in the config file, or the settings
screen). Check `/providers`: the provider's line ends in `key: yes`, and
`/providers models` lists its models.

**Remove:** clear the settings field and unset the env variable (also in
your shell profile). For a custom endpoint, remove its `customEndpoints`
entry (from the config file and the settings screen) and its pair in
`ROUTER_CUSTOM_API_KEYS`. `/providers` then shows `key: no`, and a step on
that prefix answers a visible `[provider-router]` error
(`no API key for ...` or `unknown custom endpoint "..."`). Nothing is sent
anywhere.

Config file and settings changes apply at once, env changes at the next
start. Unprefixed models are never affected.

A settings change mid-session reloads the plugin; a routed conversation
carries on after it. A config file change does not reload anything.

### Invalid entries

A malformed entry (a `customEndpoints` entry without `=`, a URL with
credentials), in the settings or the config file, is skipped and shown as a
warning in `/providers`; the session keeps working.

## Using routed models

### Model ids

```
anthropic:<model>         anthropic:claude-opus-4-6
openai:<model>            openai:gpt-5
zai:<model>               zai:glm-5.3, zai:glm-5.4
xai:<model>               xai:grok-4.7
openrouter:<vendor>/<model>  openrouter:z-ai/glm-4.6, openrouter:openai/gpt-5
custom:<name>:<model>     custom:litellm:my-model, custom:ollama:qwen3:32b
anything else             your Claude subscription, untouched
```

`<model>` goes to the provider as is and may contain `/` and `:`. A router
prefix with nothing usable after it (`openai:`, `custom:gw`) is answered with
a `[provider-router]` error, never sent to your subscription.
`/providers models` lists every configured provider's models, already
prefixed and ready to copy.

### Where a prefixed id works

`--model`, the `model` setting in a settings file and an agent's `model:`
field take any prefixed id.

`/model <routed id>` works from Claude Code 2.1.334:

```
/model zai:glm-5.3      # routed
/model sonnet           # back to the subscription
```

Before it switches, `/model` checks an id it does not know by sending its own
1-token test request under that id. The router answers that request itself,
locally: nothing is sent to any host and nothing is billed. It accepts the id
when it could route it, and refuses with its own reason when it cannot: no
key, a model outside `openrouterModels`, an undetermined filter, an unknown
custom endpoint or a malformed id (see [Troubleshooting](#troubleshooting)).

A successful interactive `/model <routed id>` saves the id as the default
`model` in `~/.claude/settings.json`, so new sessions start routed. Go back
with `/model sonnet` or edit that setting. In print mode (`-p`) the switch
holds for that session only.

Older Claude Code versions reject the id (`Model 'zai:glm-5.3' not found`),
because `/model` checks typed ids against Anthropic's list. There, name one
routed model in `ANTHROPIC_CUSTOM_MODEL_OPTION` when you start Claude Code;
`/model` then accepts it:

```bash
ANTHROPIC_CUSTOM_MODEL_OPTION=zai:glm-5.3 claude
```

### Routed models in the `/model` picker

To pick routed models from the `/model` list, add `modelPicker` rows to
`~/.claude/settings.json` (or managed settings, or a `--settings` file).
Claude Code reads `modelPicker` only from those; it ignores it in project
and local settings, and uses the whole list from the highest file that sets
it (lists are never merged).

The plugin cannot add these rows for you: no plugin API contributes picker
rows, and the picker reads the settings files themselves, not what a plugin
hook answers (see [design notes](docs/design-notes.md#model-picker-rows-claude-code-21332-2026-11-27)).

```json
{
  "modelPicker": {
    "options": [
      { "model": "zai:glm-5.3", "label": "GLM 5.3", "description": "Z.ai via provider-router" },
      { "model": "zai:glm-5.3-flash", "label": "GLM 5.3 Flash" },
      { "model": "zai:glm-5.4", "label": "GLM 5.4", "description": "Z.ai via provider-router", "behavesAs": "claude-sonnet-5-5" },
      { "model": "anthropic:claude-fable-5-2", "label": "Fable 5.2 (Platform API)" },
      { "model": "openai:gpt-5", "label": "GPT-5", "description": "OpenAI via provider-router" }
    ]
  }
}
```

`behavesAs` (Claude Code 2.1.257 or later) names a model Claude Code knows;
the row then gets that model's capabilities and effort levels, so the
picker's effort control (←/→) works for it. The id sent stays the row's
`model`. The chosen effort reaches only:

| Provider | Sent as |
|---|---|
| `zai:` | `output_config.effort` (Z.ai maps `medium` to `high`, `xhigh` to `max`) |
| `openai:`, `xai:` reasoning models | `reasoning_effort` (see [Limits](#limits)) |
| `openrouter:` (not `anthropic/*`) | `output_config.effort` (`anthropic/*` models run with thinking disabled and no effort) |
| everything else | not sent |

### Subagents on another provider

Give a subagent a prefixed `model:`. The main session stays on your
subscription; the subagent's steps go to the provider. Save this as
`~/.claude/agents/glm-worker.md` (or in a project's `.claude/agents/`):

```markdown
---
name: glm-worker
description: General worker on a Z.ai GLM model (via provider-router). Use for self-contained tasks that should not spend the Claude subscription.
model: zai:glm-5.3
tools: Read, Grep, Glob, Bash
autoCompactWindow: 160000
---
You are a focused worker. Do exactly the task you are given with the tools you have,
then report the result briefly: what you did, what you found, and any command output
the task asked for, verbatim.
```

Then ask: "Use the glm-worker agent to list every TODO in src/". More in
[`examples/agents/`](examples/agents/): `gpt-worker` (`openai:gpt-5-mini`)
and `platform-opus` (`anthropic:claude-opus-4-6`, billed to a Platform key
instead of the subscription). Several routed subagents can run in parallel,
also in the background while the main session keeps working.

## Auto mode

In auto mode (`--permission-mode auto`, or Shift+Tab) Claude Code's own
safety classifier decides each tool call that no rule settles. With routed
models this works as usual: the provider's reply is handed to Claude Code,
Claude Code judges the tool calls with its classifier, and the router lets
exactly those classifier requests through to Anthropic. No verdict is forged
and no check is skipped; a call the classifier blocks does not run.

This works on Claude Code 2.1.332: its classifier requests carry a new
`data_flow` field, whose shape varies with the session's plugins and MCP
servers. The router accepts it only within fixed bounds (a plain object at
most 8 levels deep, short lower-case keys, lists of at most 1024 items, at
most 50000 values, short strings, numbers, booleans or null, no router model
id anywhere); anything else is refused, and auto mode fails closed.

- **The classifier runs on your subscription.** Its requests go to the
  Anthropic API on your Claude sign-in, not to a provider key, and they carry
  the session's prompts and tool calls (routed ones included). From the first
  routed step on, the session classifies locally, also for later steps on
  subscription models.
- **You can refuse it.** Set `autoModeClassifier` to `false` and the router
  refuses the session's classifier requests once any step was routed. Auto
  mode then fails closed: a call no rule settles is refused with a visible
  message that auto mode cannot determine the tool's safety. The opt-out
  covers the whole session; right after a plugin reload with it set, one
  classifier request can be refused before the next step. Set in the
  [config file](#config-file), it acts from the next classifier request,
  with no reload; setting it back to `true` there lets them through again.
- **Behind `ANTHROPIC_BASE_URL`** classifier requests carry no marker the
  router can recognize, so the exception never applies: a classifier request
  sent while a routed step is in flight is refused, and that call fails
  closed.

The same applies to `/model`'s test request (see
[Where a prefixed id works](#where-a-prefixed-id-works)): a hook above the
router could write a request of that shape. It gets only a local 200 or 400;
nothing is sent or billed.

## The `/providers` command

```
/providers          status of every provider
/providers models   ask each configured provider for its models
/providers config   show the merged settings and where each value comes from
/providers config set <field> <value>   write a field to the config file
/providers config unset <field>         remove a field from the config file
```

With `openrouterModels` set, `/providers models` lists only the OpenRouter
models it allows; the header reads
`openrouter: N of M models (models: amazon)`. `openrouterProviders` does not
narrow the list: with only a host filter set, the output ends with
`openrouter: the host filter (openrouterProviders) no longer narrows this list;
use openrouterModels to list fewer models`. A host slug whose base is not an
OpenRouter host (`amazon`) gets
`openrouter: warning: not an OpenRouter host: amazon (hosts look like
amazon-bedrock, amazon-nova)`; the host list is fetched from OpenRouter
without your key, and no warning is shown if that fails or the list comes back
empty. With an undetermined
filter nothing is fetched: `openrouter: not listed (filter undetermined:
<reason>)` or `openrouter: not listed (models filter undetermined: <reason>)`
(see [OpenRouter](#openrouter)).

`/providers` shows, for each provider, whether a key is set, plus:

- warnings for invalid settings and config file entries;
- the config file's path and state: `config file: <path> (loaded)`,
  `(missing)`, `(not read yet)` or `(error: ...)`;
- the transport in use (`transport: curl`, or `transport: fetch (30 s limit)`
  when `curl` cannot be started);
- the two OpenRouter filters, one line each: `openrouter hosts: only
  amazon-bedrock`, `openrouter hosts: none (no provider restriction)` or
  `openrouter hosts: undetermined (<reason>); openrouter: requests are refused`;
  and `openrouter models: only amazon`, `openrouter models: none (no model
  restriction)` or `openrouter models: undetermined (<reason>); openrouter:
  requests are refused`;
- the `autoModeClassifier` setting and how many classifier requests were
  passed and refused;
- the safety counters `shadow: shadowLeaks N, shadowRefused M, model checks K`.
  `shadowLeaks` must be 0; if it is not, please open an issue. `model checks`
  counts the `/model` test requests the router answered with a 200; a refused
  one counts in `shadowRefused`;
- a `routing is off` line when the router has switched itself off (see
  [Limits](#limits)).

### `/providers config`

`/providers config` shows `openrouterProviders`, `openrouterModels`,
`customEndpoints`, `contextWindows` and `autoModeClassifier` as the router uses them, each with
its source (`settings`, `file` or `default`) and how many entries were skipped.
No key is shown.

`set` and `unset` edit the plugin's [config file](#config-file) and no other
file; keys are never written. Field names are case-insensitive. A write
rewrites the whole file as JSON indented by two spaces: the other fields keep
their values, but not their layout, a number beyond JSON double precision is
rounded (one too large becomes `null`), and of a repeated name only the last
value is kept.

| Field | `set` value |
|---|---|
| `openrouterProviders` | host slugs separated by commas or spaces |
| `openrouterModels` | makers or exact ids separated by commas or spaces |
| `customEndpoints` | comma-separated `name=url` |
| `contextWindows` | comma-separated `model=tokens` |
| `autoModeClassifier` | `true` or `false` |

```
/providers config set openrouterProviders amazon-bedrock
/providers config set openrouterModels amazon
/providers config set contextWindows openai:gpt-5=400000
/providers config set autoModeClassifier false
/providers config unset openrouterModels
```

The value is checked with the same rules as the file load. One bad entry
refuses the whole value, and nothing is written. The router also refuses:

- a config file that is invalid JSON (an empty file too), not an object,
  unreadable or over 4 MiB: fix it by hand first;
- a key field (`ZAI_API_KEY` and the like): `keys are never stored in this
  file`;
- a value that contains one of your configured keys, or anything shaped like
  a key (`sk-...`, `Bearer ...`);
- a `customEndpoints` URL with a query string or a fragment;
- a `contextWindows` entry with a space in it: separate entries with commas;
- an empty `openrouterProviders` or `openrouterModels`: use `unset` for no filter.

A refusal does not quote the value. After a write, the reply shows the new
merged view; if the file could not be re-checked within 1 s, the reply says
the values may be the old ones. A non-empty settings list still wins over the file for
`openrouterProviders`, `openrouterModels`, `customEndpoints` and `contextWindows`, and the reply
notes it. The classifier is on only when no source says otherwise, so a
`false` in the settings keeps it off whatever the file says.

If a write is cut short, the file may be incomplete. A bad file fails closed:
`openrouter:` requests are refused and the classifier is off until you fix it.

### Upgrading from 0.5.0

- A settings string for `customEndpoints` or `contextWindows` (what
  `/plugin config` stores) is now split into entries and counts. An old value
  left there now wins over the config file's; a warning names both when the
  file holds the field too. Clear the setting if the file should decide.
  In a `customEndpoints` settings string, put an endpoint whose URL has a
  `?` or `#` last or on its own line: a comma after it is not a separator.
- `openrouterProviders` no longer narrows `/providers models`; it is a host
  filter only. Use `openrouterModels` to list fewer models.
- `amazon` is not a host. Replace `openrouterProviders: amazon` with
  `amazon-bedrock` or `amazon-nova`, and add `openrouterModels: amazon`.
  `/providers models` warns about a slug that is not a host.

## Limits

**Replies**

- **No streaming.** A routed reply appears when it is complete.
- **Long replies are fine.** Provider calls run through a `curl` child
  process with a 570 s timeout. When `curl` cannot be started, the router
  falls back to Claude Code's own HTTP call, which has a 30 s limit; a slower
  reply then fails with an error saying so.
- **Errors come back as the model's reply**, prefixed `[provider-router]`,
  with stop reason `refusal` (Claude Code has no error stop reason), or
  `model_context_window_exceeded` for a context-length error. A parent agent
  gets the same text from a routed subagent.
- **Esc ends a provider call at once.** The `curl` child is killed; a request
  already sent may still be billed. If Claude Code cancels a call without
  Esc, the step shows a `[provider-router]` error instead of ending silently.

**Model features**

- **No extended thinking** on any routed model; thinking blocks in a reply
  are dropped.
- **Effort** (Claude Code's effort level, such as the `/model` picker's
  effort control) reaches four providers; elsewhere it is not sent:
  - `zai:` gets `output_config.effort` (`low`, `medium`, `high`, `xhigh`,
    `max`). GLM-5.4 and GLM-5.3 support `low`, `high` and `max`; Z.ai maps
    `medium` to `high` and `xhigh` to `max`. A numeric effort is not sent.
  - `openai:` reasoning models (`o*`, `gpt-5*` except `gpt-5-chat*`) and
    `xai:` reasoning models (every `grok` id except `*non-reasoning*`) get
    `reasoning_effort`. On xAI, `xhigh` and `max` are sent as `xhigh`.
  - `openrouter:` models get `output_config.effort` for the same five
    levels, except `anthropic/*` models: those run with thinking disabled
    and no effort.
- **Reasoning models drop sampling settings.** `temperature` and `top_p` are
  not sent to OpenAI and xAI reasoning models; xAI reasoning models also
  drop `stop` sequences, which xAI rejects.
- **xAI uses Chat Completions.** xAI's Anthropic-compatible endpoint is
  deprecated, so `xai:` goes to its OpenAI-compatible API (which xAI lists
  as legacy next to its Responses API).
- **Prompt caching and server tools** (web search, code execution) are passed
  to `anthropic:`, `zai:` and `openrouter:` as Claude Code wrote them (at most 4 cache
  breakpoints); whether they work is up to the provider and has not been
  verified live. On `openai:`, `xai:` and `custom:` neither is translated.
- **Deferred tools** (tool search) are sent once loaded; until then they are
  left out, on every provider.
- **Output limits are fixed per model** (`max_tokens`, by id prefix):

  | Models | `max_tokens` |
  |---|---|
  | `openai:gpt-5*` | 128000 (`gpt-5-chat*`: 16384) |
  | `openai:gpt-4.1*` | 32768 |
  | `openai:gpt-4o*` | 16384 |
  | `openai:o1*`, `o3*`, `o4-mini*` | 100000 (`o1-mini`: 65536) |
  | `anthropic:claude-fable*` | 128000 |
  | `anthropic:claude-opus*` | 32000 |
  | `anthropic:claude-sonnet*`, `claude-haiku*` | 64000 |
  | `zai:glm*` (`glm-5.3`, `glm-5.4`, ...) | 32768 |
  | `xai:grok-4*`, `xai:grok-build*` | 32768 (assumed: xAI publishes no maximum) |
  | `openrouter:<vendor>/...` | the same limit as the family above (`anthropic/claude-*`, `z-ai/glm*`, `openai/gpt-*`, `openai/o1*`, `o3*`, `o4-mini*`, `x-ai/grok-*`) |
  | everything else, every `custom:` model | 8192, not configurable |

  A very long file write on an 8192 model can stop at the limit.

**Conversation history**

- Claude Code sends a conversation as a thread (after the first request, only
  the new messages), so the router keeps each routed conversation's history
  in memory. When it has none for a step (after Esc, a failed step, an
  engine fork such as compaction, a resumed subagent, or a switch from a
  subscription model), it rebuilds it from the session's own history.
- A plugin reload (including a `/plugin configure` or `/config` change)
  clears that memory, but each routed conversation's system prompt and tools
  are also kept in Claude Code's per-session plugin state, which survives the
  reload; the next step rebuilds the conversation from the session's history
  and carries on.
- A resume or restart of Claude Code keeps no such state. A routed
  conversation continued after one, or one whose history cannot be rebuilt,
  answers that the router does not know it: run `/clear` or `/compact` and
  continue (a subagent: start a new one).
- That stored prompt and tool list can be read and rewritten by a plugin
  loaded above the router, just as such a plugin can already rewrite each
  step (`turn.step`). No key is ever stored there.
- After `/rewind`, continuing from an earlier turn drops the turns after it.

**Cost**

- `/cost` shows a `provider-router-shadow` line with 0 tokens and $0. That is
  the local stand-in for a routed step and never costs anything. Routed usage
  and cost are on each provider's dashboard; the router records the real
  token counts itself for compaction.
- Your subscription pays for routed sessions only in auto mode, for the
  classifier requests (see [Auto mode](#auto-mode)).

**Organization-managed guards**

- Where an organization's guard plugin loads, Claude Code shows engine
  requests only to the guard's plugins, so the router cannot capture them.
  The first routed step's stand-in request (for the non-existent model
  `provider-router-shadow`) then goes to Anthropic, is refused there and is
  not billed; the step answers `routing is off ...`, and later routed steps
  answer the same without sending anything.
- Routing turns back on when the router sees a Claude Code request (a step on
  an unprefixed model), which cannot happen under such a guard; otherwise
  restart Claude Code. A routed step that sends no request at all (another
  plugin answered it) also turns routing off until then.

## Troubleshooting

| Symptom | Fix |
|---|---|
| `[provider-router] openai error: no API key for openai ...` | set the env variable the message names where `claude` starts, or the settings field |
| `/providers` says `key: no` though you exported the key | the variable must be set in the shell that starts `claude`; check the name (`ROUTER_ANTHROPIC_API_KEY`, not `ANTHROPIC_API_KEY`) |
| a settings field (e.g. xAI) is missing in `/plugin configure` | old plugin version: `/plugin update`, then reload plugins or restart |
| `Model '...' not found` after `/model` | Claude Code older than 2.1.334: see [Where a prefixed id works](#where-a-prefixed-id-works) |
| `API error: 400 provider-router: ... · model not changed` after `/model <routed id>` | the router cannot route that id, and the reason says why: set the key, add the model to `openrouterModels`, fix the filter or the config file, add the `customEndpoints` entry, or correct the id (see the rows below) |
| `error 401` / `error 403` | wrong key, or the key has no access to that model |
| `error 404` | wrong model id or base URL; compare with `/providers models` |
| `error 429`, or `credit balance is too low` | rate limit, or no credit on the provider account |
| openrouter `error 404` `No allowed providers are available for the selected model` | `openrouterProviders` lists no host that serves this model (for example `amazon`, which is a maker, not a host): use hosts such as `amazon-bedrock`, `amazon-nova`; `/providers models` warns about a slug that is not a host |
| `openrouter model <id> is not in openrouterModels; request refused` | add the model's maker or exact id to `openrouterModels`, or remove the filter |
| `openrouter filter undetermined` / `openrouter models filter undetermined` | a filter is set but cannot be read (no valid entry, bad or unchecked config file): fix the value or the file; nothing is sent until then |
| `unknown custom endpoint "x"` | the name in `custom:<name>:` must match a `customEndpoints` entry |
| `malformed model id "..."` | a prefix with nothing after it: use `<prefix>:<model>` or `custom:<name>:<model>` |
| `the conversation so far is not known to the router` | Claude Code was resumed or restarted mid-conversation (a plugin reload alone no longer causes it), or the history cannot be rebuilt: run `/clear` or `/compact` |
| `/providers` shows `config file: ... (error: ...)` | the config file is not valid JSON or cannot be read: fix it (no restart needed); until then the last good values apply, the classifier is off and `openrouter:` requests are refused |
| a config file option has no effect | a non-empty list in the settings screen or a settings file wins; clear it there, or check `/providers` for a warning |
| `routing is off: this plugin saw no engine request ...` | an organization guard may hide requests from the plugin (see [Limits](#limits)); without a guard, run a step on an unprefixed model or restart |
| `<model> is temporarily unavailable, so auto mode cannot determine the safety of <tool>` | classifier requests are refused: `autoModeClassifier` is `false` (in the settings or the config file), the config file is bad, the session runs behind `ANTHROPIC_BASE_URL`, or the plugin is older than Claude Code 2.1.332's classifier format; leave auto mode, turn the option on, fix the file or update the plugin |
| `The server-side auto mode classifier gave no verdict ...` | an old plugin version: update it |
| context-length error in a subagent | task too large for the model: lower `autoCompactWindow` or split the task |
| anything else | `/providers`, `/providers models`, `claude --debug` |

## Security

- Keys come from env variables and the settings screen (Claude Code's secure
  storage), never from the config file. The router writes them nowhere: not
  to disk, logs, state, transcripts or replies.
- Provider error text is scrubbed of configured keys, and of anything shaped
  like a key, before it is shown.
- A key is sent only to its own provider's base URL. Custom endpoint URLs are
  yours to choose; use `https` for anything not on your machine.
- On the `curl` transport the command line is always
  `curl --disable --config -`. The URL, headers (your key among them) and
  body go in a curl config on the child's stdin: never on the command line,
  in a file or in the child's environment. `--disable` keeps curl from
  reading any `.curlrc`.
- The captured request never leaves your machine: the router answers it
  locally, its model id does not exist, and any request the router cannot
  match is refused (it fails closed).
- The router never uses your Claude sign-in for a routed model call. The only
  first-party traffic it lets through is auto mode's classifier requests,
  which Claude Code itself sends on your subscription; set
  `autoModeClassifier: false` to refuse them.

## How it works

```
                        Claude Code engine
                                |
                          turn.step(e)
                                |
                     provider-router hook:
                     prefix of e.model?
               +----------------+------------------+
           no prefix                            prefix
               |                                   |
       next(e), unchanged         1. shadow step: the engine builds this
               |                     step's request (system prompt, tools,
      Claude subscription            messages) for a model id that does not
                                     exist; the router's http.fetch hook
                                     captures it (it is never sent)
                                  2. inside that hook: rebuild the full
                                     conversation (history kept per loop),
                                     send it to the provider with your key
                                     through a curl child process
                                        |                     |
                             Anthropic Messages API   OpenAI Chat Completions
                             anthropic:, zai:,        openai:, xai:, custom:<name>:
                             openrouter:
                             (as is)                  (translated both ways)
                                        |                     |
                                  3. the provider's reply is returned to the
                                     engine as an Anthropic stream, in place
                                     of the answer it asked for; Claude Code
                                     runs the tools as usual
```

The reply the engine reads carries zero usage (so `/cost` shows zero) and
the provider's model name; the router records the real token counts itself.

For routed models the system prompt's opening identity sentence ("You are
Claude Code.", "You are Claude Code, Anthropic's official CLI for Claude.",
"You are a Claude agent, built on Anthropic's Claude Agent SDK.") becomes
"You are a Coding agent", since the model is not Claude. The rest of the
prompt is sent unchanged, and a subagent prompt of your own is sent as
written.

The engine behaviour this relies on is in
[`docs/design-notes.md`](docs/design-notes.md).

## Verified status

Providers (at the v0.1.0 release, Claude Code 2.1.323):

| Provider | Status |
|---|---|
| Z.ai (`zai:glm-5.3`) | live-verified: routed main session, subagent, two parallel subagents, background subagent |
| custom: Z.ai OpenAI-compatible | live-verified, same cases |
| custom: LiteLLM proxy with a key | live-verified, same cases |
| Anthropic Platform (`anthropic:`) | unit-tested; requests reach the API and `/providers models` works, no full live run |
| OpenAI Platform (`openai:`) | unit-tested only |
| xAI (`xai:`) | unit-tested only; no live run yet |
| OpenRouter (`openrouter:`) | live-verified at v0.6.0 (Claude Code 2.1.334, `amazon/ergo-1.0`, hosts `amazon-bedrock, amazon-nova`, models `amazon`): routed main session, subagent, parallel and background subagents, `/providers models` and `/providers config`, a model outside `openrouterModels` refused locally. The model sometimes runs a command and then does not repeat its output, so single smoke cases can fail on the reply text |

Auto mode and transport (Claude Code 2.1.325, local mock provider):
auto mode with routed models (routed main session starting a subagent, a
routed subagent's command, a blocked call, the `autoModeClassifier`
opt-out); a 60 s reply through the `curl` transport; the 30 s fallback error
without `curl`; default and accept-edits modes unchanged.

Claude Code 2.1.332 (2026-11-28, local mock provider): a routed
conversation answers after a plugin reload; in auto mode a subagent runs
(its classifier request passed); `/providers` shows the `config file:` line
and `shadowLeaks 0`; `scripts/automode-check.sh` (routed subagent's Bash
call among its cases) passes 4 of 4. Effort on `zai:` is covered by unit tests only, not yet live.

Not yet checked by hand: Esc during a routed step, automatic compaction of a
routed main session, `/rewind` in a routed session, and rebuilding a routed
conversation from session history. Reports welcome.

## Development

```bash
claude plugin test .                                                       # unit tests
npm_config_cache="$TMPDIR/npm-cache" npx -y -p typescript@5.6.3 tsc -p .   # type check
claude plugin validate .                                                   # manifest and hooks
```

**Live smoke test** (calls real providers, costs a little; each provider runs
only when its key is set):

```bash
ZAI_API_KEY=... scripts/smoke.sh
OPENAI_API_KEY=sk-... SMOKE_ONLY=openai scripts/smoke.sh
XAI_API_KEY=... SMOKE_ONLY=xai scripts/smoke.sh
OPENROUTER_API_KEY=sk-or-... SMOKE_ONLY=openrouter scripts/smoke.sh
SMOKE_CUSTOM_URL=http://localhost:4000/v1 SMOKE_CUSTOM_NAME=litellm \
  SMOKE_CUSTOM_MODEL=my-model ROUTER_CUSTOM_API_KEYS="litellm=sk-..." scripts/smoke.sh
```

Needs `claude`, `jq` and `timeout` (on macOS `brew install coreutils` gives
`gtimeout`, which the script uses). Settings:

| Variable | Meaning |
|---|---|
| `SMOKE_CASES` | any of `main turns switch switch-plain sub parallel background errors` (default all) |
| `SMOKE_ONLY` | provider labels: `anthropic zai openai xai openrouter custom` |
| `SMOKE_ANTHROPIC_MODEL` | default `claude-haiku-5-5` |
| `SMOKE_ZAI_MODEL` | default `glm-5.3` |
| `SMOKE_OPENAI_MODEL` | default `gpt-5-mini` |
| `SMOKE_XAI_MODEL` | default `grok-4.7` |
| `SMOKE_OPENROUTER_MODEL` | default `z-ai/glm-4.6` |
| `SMOKE_OPENROUTER_PROVIDERS` | comma-separated hosts for `openrouterProviders`, default `z-ai` |
| `SMOKE_CUSTOM_NAME` | default `smoke` |
| `SMOKE_MAIN_MODEL` | subscription model for the subagent and switch cases (default: your default model) |
| `SMOKE_TIMEOUT` | seconds per session, default 600 |
| `SMOKE_KEEP=1` | keep the output directory |

Transcripts are read from `${CLAUDE_CONFIG_DIR:-~/.claude}/projects`.

**No-key checks.** The auto-mode check runs four cases against a local mock
provider (it costs only the small classifier requests on your subscription):

```bash
npm run automode             # or scripts/automode-check.sh
```

The `/model` switch check drives four interactive sessions against the same
mock (switch in, routed to routed, out and back, refused). It saves and
restores `model` in `~/.claude/settings.json` and uses a few small `haiku`
steps on your subscription. It exits with 2 before starting anything when
another run of it or of `scripts/smoke.sh` is active or the settings file is
not valid JSON. It also exits with 2 when an earlier run was killed before it
put `model` back: it prints the value saved then, the current one and the path
of `.provider-router-model.backup` (beside the settings file), and changes
nothing. Set `model` yourself if needed and delete that file, or run again
with `MODEL_GUARD_RECOVER=1` to put the saved value back. A model you set yourself while it runs is left alone, unless
it is one the check itself switches to (`haiku`, `custom:mock:m`,
`custom:mock:m2`): that cannot be told from the check's own change and is
replaced by the value saved at the start. Putting the value back rewrites the
file in jq's formatting (2-space indent), through a temp file renamed over it.
`SWITCH_SLOW=2` doubles its fixed waits on a slow machine:

```bash
npm run switchcheck          # or scripts/model-switch-check.sh
```

[`scripts/probes/README.md`](scripts/probes/README.md) lists probes that
re-check the engine behaviour the router depends on; re-run them after a
Claude Code release that changes the plugin API or auto mode.

Contributor conventions are in [CLAUDE.md](CLAUDE.md).

## License

MIT, see [LICENSE](LICENSE).
