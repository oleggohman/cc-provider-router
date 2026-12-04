// The `/providers` command: which providers are configured, whether each has
// a key (never the key itself), the shadow-safety counters, and on demand
// (`/providers models`) each provider's model list from `GET /v1/models`.
// No discovery at session start, no cache, no status line.

import { raceCall, type FetchResponse, type Sleep } from './call.ts'
import { configCommandText, type ConfigView } from './config-edit.ts'
import { KEY_SOURCES, SLUG_RE, configFileLine, modelAllowed, secretsOf, shownUrl, type Config, type KeyedProvider } from './config.ts'
import { localError, providerError, redact } from './errors.ts'
import { ANTHROPIC_ROWS, ANTHROPIC_VERSION, authHeader, openrouterListId, type AnthropicRow } from './providers/anthropic.ts'
import { OPENAI_BASE, XAI_BASE } from './providers/openai.ts'
import { customLabel } from './route.ts'
import { transportLine, type TransportKind } from './transport.ts'

export type ListFetch = (url: string, init: { method: 'GET'; headers: Record<string, string> }) => Promise<FetchResponse>

// `blind`: the shadow circuit breaker is set (shadow.ts), routing is off.
// The classifier counts: requests the autoModeClassifier predicate passed and
// refused (shadow.ts); absent counts read as 0.
export type ShadowCounters = { shadowLeaks: number; shadowRefused: number; classifierPassed?: number; classifierRefused?: number; modelChecks?: number; blind?: boolean }

// A built-in provider (`keyed`) needs a key; a custom endpoint may run
// without one. `anthropic` rows carry their auth header kind.
type Row = {
  label: string
  baseUrl: string
  key: string | undefined
  keyed?: KeyedProvider
  anthropic?: AnthropicRow
}

// How long `/providers models` waits for one provider's list.
export const LIST_TIMEOUT_MS = 20_000

function rows(cfg: Config): Row[] {
  const out: Row[] = [
    { label: 'anthropic', baseUrl: ANTHROPIC_ROWS.anthropic.baseUrl, key: cfg.keys.anthropic, keyed: 'anthropic', anthropic: ANTHROPIC_ROWS.anthropic },
    { label: 'openai', baseUrl: OPENAI_BASE, key: cfg.keys.openai, keyed: 'openai' },
    { label: 'zai', baseUrl: ANTHROPIC_ROWS.zai.baseUrl, key: cfg.keys.zai, keyed: 'zai', anthropic: ANTHROPIC_ROWS.zai },
    { label: 'xai', baseUrl: XAI_BASE, key: cfg.keys.xai, keyed: 'xai' },
    { label: 'openrouter', baseUrl: ANTHROPIC_ROWS.openrouter.baseUrl, key: cfg.keys.openrouter, keyed: 'openrouter', anthropic: ANTHROPIC_ROWS.openrouter },
  ]
  for (const [name, ep] of cfg.custom) out.push({ label: customLabel(name), baseUrl: ep.url, key: ep.key })
  return out
}

function keyHint(p: KeyedProvider): string {
  return `${KEY_SOURCES[p].env} or /config ${KEY_SOURCES[p].field}`
}

// The openrouterProviders (hosts) and openrouterModels filters as shown
// (config.ts: `undetermined` refuses every openrouter: request).
function filterLine(label: 'hosts' | 'models', f: Config['openrouterFilter'] | Config['openrouterModels']): string {
  if (f.kind === 'only') return `openrouter ${label}: only ${('slugs' in f ? f.slugs : f.entries).join(', ')}`
  if (f.kind === 'none') return `openrouter ${label}: none (no ${label === 'hosts' ? 'provider' : 'model'} restriction)`
  return `openrouter ${label}: undetermined (${f.reason}); openrouter: requests are refused`
}

// `transport`: the provider transport this module load uses (transport.ts),
// when known.
export function statusText(cfg: Config, stats: ShadowCounters, transport?: TransportKind): string {
  const list = rows(cfg)
  const width = Math.max(...list.map(r => r.label.length))
  const lines = ['provider-router']
  for (const r of list) {
    const key = r.key ? 'yes' : r.keyed ? `no (set ${keyHint(r.keyed)})` : 'no'
    lines.push(`  ${r.label.padEnd(width)}  ${shownUrl(r.baseUrl)}  key: ${key}`)
  }
  if (cfg.custom.size === 0) lines.push('  custom: none (add name=url to the /config field customEndpoints)')
  lines.push(filterLine('hosts', cfg.openrouterFilter))
  lines.push(filterLine('models', cfg.openrouterModels))
  if (transport) lines.push(transportLine(transport))
  if (cfg.file) lines.push(configFileLine(cfg.file))
  lines.push(`autoModeClassifier: ${cfg.autoModeClassifier ? 'on' : 'off (auto mode refuses its classifier requests once a routed step ran, or before any step)'}`)
  lines.push(`classifier requests: passed ${stats.classifierPassed ?? 0}, refused ${stats.classifierRefused ?? 0}`)
  lines.push(`shadow: shadowLeaks ${stats.shadowLeaks}, shadowRefused ${stats.shadowRefused}, model checks ${stats.modelChecks ?? 0}`)
  if (stats.blind) lines.push("routing is off: this plugin saw no engine request for a routed step (an organization guard may hide Claude Code's requests); it resumes once the plugin sees a Claude Code request, or restart Claude Code")
  for (const w of cfg.warnings) lines.push(`warning: ${w}`)
  lines.push('Run /providers models to list each provider\'s models.')
  return redact(lines.join('\n'), secretsOf(cfg))
}

// Model ids from an Anthropic (`data[].id`, with `type: "model"`) or OpenAI
// (`data[].id`, `object: "list"`) list; null when the body is neither.
function parseIds(text: string): string[] | null {
  try {
    const j = JSON.parse(text)
    if (!Array.isArray(j?.data)) return null
    return j.data.map((m: any) => m?.id).filter((id: unknown): id is string => typeof id === 'string' && !!id)
  } catch {
    return null
  }
}

// The author segment of an OpenRouter model id. OpenRouter's Anthropic-format
// list prefixes every id with `anthropic/` (`anthropic/amazon/nova-pro-v1`,
// `anthropic/claude-haiku-5.5[1m]`): one leading `anthropic/` is stripped when
// the rest still holds a `/`, and the author is the lower-cased text before the
// first `/` of what remains. An id without `/` has no author.
export function openrouterAuthor(id: string): string | undefined {
  let rest = id
  if (rest.toLowerCase().startsWith('anthropic/') && rest.slice('anthropic/'.length).includes('/')) rest = rest.slice('anthropic/'.length)
  const i = rest.indexOf('/')
  if (i <= 0) return undefined
  return rest.slice(0, i).toLowerCase()
}

export { openrouterListId }

// `narrow`: the openrouterModels filter; the header then reads `N of M models`.
async function listOne(fetch: ListFetch, r: Row, secrets: string[], mapId?: (id: string) => string, narrow?: Config['openrouterModels']): Promise<string> {
  if (r.keyed && !r.key) return `${r.label}: skipped (no key)`
  let headers: Record<string, string> = {}
  let url: string
  if (r.anthropic) {
    url = `${r.baseUrl}/v1/models?limit=1000`
    headers = { 'anthropic-version': ANTHROPIC_VERSION, ...authHeader(r.anthropic.auth, r.key!) }
  } else {
    url = `${r.baseUrl}/models`
    if (r.key) headers.authorization = `Bearer ${r.key}`
  }
  let res: FetchResponse
  try {
    res = await fetch(url, { method: 'GET', headers })
  } catch (err) {
    return localError(r.label, `unreachable: ${String(err)}`, secrets).text
  }
  if (!res.ok) return providerError(r.label, res.status, res.text, secrets).text
  const ids = parseIds(res.text)
  if (!ids) return localError(r.label, `unreadable model list (status ${res.status})`, secrets).text
  if (ids.length === 0) return `${r.label}: no models listed`
  const all = mapId ? [...new Set(ids.map(mapId))] : ids
  const shown = narrow?.kind === 'only' ? all.filter(id => modelAllowed(narrow, id)) : all
  const header =
    narrow?.kind === 'only'
      ? `${r.label}: ${shown.length} of ${all.length} models (models: ${redact(narrow.entries.join(', '), secrets)})`
      : `${r.label}: ${shown.length} model${shown.length === 1 ? '' : 's'}`
  return [header, ...shown.map(id => `  ${r.label}:${redact(id, secrets)}`)].join('\n')
}

// One provider's list, or a line saying it did not answer in time (one
// hanging endpoint must not stall the command).
async function listWithin(fetch: ListFetch, r: Row, secrets: string[], sleep: Sleep, mapId?: (id: string) => string, narrow?: Config['openrouterModels']): Promise<string> {
  // Nothing aborts this signal, so the outcome is never 'cancelled'.
  const out = await raceCall(sleep, new AbortController().signal, () => listOne(fetch, r, secrets, mapId, narrow), LIST_TIMEOUT_MS)
  if (out.kind === 'done') return out.value
  if (out.kind === 'failed') return localError(r.label, `unreachable: ${String(out.error)}`, secrets).text
  return `${r.label}: no answer within ${Math.round(LIST_TIMEOUT_MS / 1000)} s`
}

// The env names of the built-in keys, as a list in prose.
function keyEnvNames(): string {
  const names = Object.values(KEY_SOURCES).map(s => s.env)
  return `${names.slice(0, -1).join(', ')} or ${names.at(-1)}`
}

export const OPENROUTER_HOSTS_URL = 'https://openrouter.ai/api/v1/providers'

// Warning lines for host-filter slugs whose base (the part before `/`) is not
// an OpenRouter host. The public host list is fetched with no headers (never
// the key), once, within LIST_TIMEOUT_MS; any failure gives no lines. Only the
// user's own slug base and up to 3 host slugs starting with it are printed.
async function hostWarnings(fetch: ListFetch, slugs: string[], secrets: string[], sleep: Sleep): Promise<string[]> {
  const out = await raceCall(sleep, new AbortController().signal, async () => {
    const res = await fetch(OPENROUTER_HOSTS_URL, { method: 'GET', headers: {} })
    if (!res.ok) return undefined
    const j = JSON.parse(res.text)
    if (!Array.isArray(j?.data)) return undefined
    return j.data.map((h: any) => h?.slug).filter((x: unknown): x is string => typeof x === 'string') as string[]
  }, LIST_TIMEOUT_MS)
  if (out.kind !== 'done' || !out.value) return []
  const known = new Set(out.value)
  // A list with no slug at all says nothing about any host.
  if (known.size === 0) return []
  const lines: string[] = []
  for (const base of new Set(slugs.map(s => s.split('/')[0]!))) {
    if (!base || known.has(base)) continue
    const hints = [...new Set(out.value.filter(h => h.startsWith(base) && SLUG_RE.test(h)))].slice(0, 3)
    lines.push(redact(`openrouter: warning: not an OpenRouter host: ${base}${hints.length ? ` (hosts look like ${hints.join(', ')})` : ''}`, secrets))
  }
  return lines
}

// The openrouter row: the (narrowed) list, then the host warnings, run
// concurrently; fail closed on an undetermined filter, nothing fetched.
async function listOpenrouter(fetch: ListFetch, r: Row, cfg: Config, secrets: string[], sleep: Sleep): Promise<string> {
  if (!r.key) return `${r.label}: skipped (no key)`
  if (cfg.openrouterFilter.kind === 'undetermined') {
    return redact(`${r.label}: not listed (filter undetermined: ${cfg.openrouterFilter.reason})`, secrets)
  }
  if (cfg.openrouterModels.kind === 'undetermined') {
    return redact(`${r.label}: not listed (models filter undetermined: ${cfg.openrouterModels.reason})`, secrets)
  }
  const host = cfg.openrouterFilter
  const [list, warnings] = await Promise.all([
    listWithin(fetch, r, secrets, sleep, openrouterListId, cfg.openrouterModels),
    host.kind === 'only' ? hostWarnings(fetch, host.slugs, secrets, sleep).catch(() => []) : Promise.resolve([] as string[]),
  ])
  const lines = [list, ...warnings]
  if (host.kind === 'only' && cfg.openrouterModels.kind === 'none') {
    lines.push(`${r.label}: the host filter (openrouterProviders) no longer narrows this list; use openrouterModels to list fewer models`)
  }
  return lines.join('\n')
}

// Every provider's models, fetched now (no cache). Providers without a key
// are skipped, not called.
export async function listModels(fetch: ListFetch, cfg: Config, sleep: Sleep): Promise<string> {
  const list = rows(cfg)
  if (!list.some(r => r.key || !r.keyed)) {
    return `no provider has a key: set ${keyEnvNames()} (or the /config fields), or add a custom endpoint`
  }
  const secrets = secretsOf(cfg)
  const parts = await Promise.all(
    list.map(r => (r.keyed === 'openrouter' ? listOpenrouter(fetch, r, cfg, secrets, sleep) : listWithin(fetch, r, secrets, sleep))),
  )
  return parts.join('\n')
}

// `view`: what the `config` subcommand needs besides the merged config (the
// raw settings and the file's state, for the source of each value).
export async function providersCommand(args: string, cfg: Config, fetch: ListFetch, stats: ShadowCounters, sleep: Sleep, transport?: TransportKind, view?: ConfigView): Promise<string> {
  const raw = args.trim()
  // Only the subcommand word is lowercased: later words (set/unset) keep
  // their text for the value they carry.
  const [word = ''] = raw.split(/\s+/)
  const a = raw.toLowerCase()
  if (a === '') return statusText(cfg, stats, transport)
  if (a === 'models') return `${statusText(cfg, stats, transport)}\n\n${await listModels(fetch, cfg, sleep)}`
  if (word.toLowerCase() === 'config') {
    return configCommandText(raw.slice(word.length), cfg, view ?? { options: {} })
  }
  return 'usage: /providers [models | config]'
}
