// Configuration: API keys, custom endpoints, context windows and the
// auto-mode classifier option.
//
// Sources: `register` options (/config, /plugin configure), env, and the
// plugin's own JSON file `${CLAUDE_CONFIG_DIR or HOME/.claude}/provider-router.json`
// (customEndpoints, contextWindows, autoModeClassifier, openrouterProviders,
// openrouterModels;
// never keys).
// Options and env are read once per module load (a /config change reloads
// the module); the env part, keys included, is kept across file re-reads.
// The file does not reload the module: register.ts re-checks its mtimeMs at a
// routed step's start, at /providers and before the classifier exception is
// granted (reloadFileIfChanged, refreshWithin).
//
// Merge: a list option that is non-empty wins, else the file's list (both
// through the same parsers and the credentials-in-URL check). The classifier
// is on only when no source says otherwise: `false` or an invalid value in
// the options or the file, or a file that cannot be read or parsed, turns it
// off. A missing file is options + env only; a bad file keeps the previous
// good file's values with the classifier off. Key fields in the file are
// ignored with a warning, unknown fields warn.
//
// The openrouterProviders (hosts) and openrouterModels (authors / model ids)
// filters fail closed alike (openrouterFilterOf, openrouterModelsOf): an option
// wins; else a never-read file, or a bad one (an earlier good version's
// filter is not kept, unlike the lists above), or a field that is not a list
// or has no valid entry, is `undetermined` (openrouter: requests refused),
// never `none`. Only an absent field, `[]`, a missing file (deleting the file
// removes its filter; a stat failure other than ENOENT is `error`, not
// missing) or no tracked file means no filter. A step whose file
// check timed out is `undetermined` too, whatever the last state said
// (withFileUnchecked).
//
// Key values never appear in warnings or messages; file errors never quote
// the file's text.

import { redact } from './errors.ts'
import type { SimpleProvider } from './route.ts'

// Every built-in provider needs a key.
export type KeyedProvider = SimpleProvider

export type CustomEndpoint = { url: string; key: string | undefined }

// What /providers shows of the config file.
export type ConfigFileView = { path: string | undefined; status: ConfigFileStatus; error?: string }

export type OpenRouterFilter =
  | { kind: 'none' }
  | { kind: 'only'; slugs: string[] }
  // Configured but not determinable: openrouter: requests are refused.
  | { kind: 'undetermined'; reason: string }

// The model allow-list of openrouter: requests: an author (`amazon`) or an
// exact model id (`amazon/ergo-1.0`); fails closed like OpenRouterFilter.
export type OpenRouterModelFilter =
  | { kind: 'none' }
  | { kind: 'only'; entries: string[] }
  | { kind: 'undetermined'; reason: string }

export type Config = {
  keys: Partial<Record<KeyedProvider, string>>
  custom: Map<string, CustomEndpoint>
  contextWindows: Map<string, number>
  // Let the engine's auto-mode classifier requests through (shadow.ts).
  autoModeClassifier: boolean
  // The hosting-provider filter of openrouter: requests; see openrouterFilterOf.
  openrouterFilter: OpenRouterFilter
  // The model allow-list of openrouter: requests; see openrouterModelsOf.
  openrouterModels: OpenRouterModelFilter
  warnings: string[]
  // Every key value read, also those not in use (EnvPart.rawKeys); only for
  // refusing a value that contains one (config-edit.ts), never shown.
  rawKeys?: string[]
  // The config file, when one is tracked (register.ts always tracks it).
  file?: ConfigFileView
}

// Minimal view of `$` this module needs; env names must be string literals.
type Env = { env: { get: (name: string) => Promise<string | undefined> } }

type FsStat = { kind: string; size: number; mtimeMs: number }
type FileEnv = Env & {
  fs: {
    stat: (path: string) => Promise<FsStat>
    exists: (path: string) => Promise<boolean>
    read: (path: string) => Promise<unknown>
  }
}

export type Options = Readonly<Record<string, string | number | boolean | readonly string[]>>

// Where each provider's key comes from. loadConfig reads the same env names
// as literals: `$.env.get` accepts only literal names.
export const KEY_SOURCES: Record<KeyedProvider, { env: string; field: string }> = {
  openai: { env: 'OPENAI_API_KEY', field: 'openaiApiKey' },
  anthropic: { env: 'ROUTER_ANTHROPIC_API_KEY', field: 'anthropicApiKey' },
  zai: { env: 'ZAI_API_KEY', field: 'zaiApiKey' },
  xai: { env: 'XAI_API_KEY', field: 'xaiApiKey' },
  openrouter: { env: 'OPENROUTER_API_KEY', field: 'openrouterApiKey' },
}

const NAME_RE = /^[A-Za-z0-9_-]+$/

// A URL as shown: without user info (`user:pass@`).
export function shownUrl(url: string): string {
  return url.replace(/^(https?:\/\/)[^/@\s]*@/, '$1')
}

// The plugin's config file (config.ts): its path and whether it was loaded.
export function configFileLine(f: ConfigFileView): string {
  const path = f.path ?? '(neither CLAUDE_CONFIG_DIR nor HOME is set)'
  const state = f.status === 'error' ? `error: ${f.error ?? 'unknown'}` : f.status === 'unread' ? 'not read yet' : f.status
  return `config file: ${path} (${state})`
}

// Every configured key, for redacting error and status text.
export function secretsOf(cfg: Config): string[] {
  return [...Object.values(cfg.keys), ...[...cfg.custom.values()].map(c => c.key)].filter((k): k is string => !!k)
}

export function missingKeyMessage(provider: KeyedProvider): string {
  const s = KEY_SOURCES[provider]
  return `no API key for ${provider}: set env ${s.env} or the /config field ${s.field}`
}

function str(v: unknown): string {
  return typeof v === 'string' ? v.trim() : ''
}

function list(v: unknown): string[] {
  return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []
}

// How a settings string (`/plugin config` stores a `multiple` field as one
// plain string) is split into entries: `slug` on commas and whitespace,
// `windows` on every comma and newline (a model id never holds either),
// `endpoints` on newlines and on a comma followed by `name=` (a comma inside
// a URL path stays, and so does one after a `?` or `#` in the same entry: a
// query's `,y=2` is not a new entry). Blank pieces are dropped.
export type SplitKind = 'slug' | 'windows' | 'endpoints'

export function splitList(text: string, kind: SplitKind): string[] {
  const pieces =
    kind === 'slug' ? text.split(/[\s,]+/)
    : kind === 'windows' ? text.split(/[,\n]/)
    : text.split(/\r?\n/).flatMap(splitEndpoints)
  return pieces.map(x => x.trim()).filter(Boolean)
}

// One line of a customEndpoints settings string, cut at each comma followed by
// `name=` unless the piece so far already holds a `?` or `#`.
function splitEndpoints(line: string): string[] {
  const out: string[] = []
  let start = 0
  for (const m of line.matchAll(/,\s*(?=[A-Za-z0-9_-]+=)/g)) {
    if (/[?#]/.test(line.slice(start, m.index))) continue
    out.push(line.slice(start, m.index))
    start = m.index + m[0].length
  }
  out.push(line.slice(start))
  return out
}

// A trimmed `name=value` entry split at its first (or last) `=`; both parts
// are '' when there is no `=` or nothing before it.
function splitPair(raw: string, at: 'first' | 'last'): { name: string; value: string } {
  const entry = raw.trim()
  const eq = at === 'first' ? entry.indexOf('=') : entry.lastIndexOf('=')
  return eq > 0 ? { name: entry.slice(0, eq).trim(), value: entry.slice(eq + 1).trim() } : { name: '', value: '' }
}

// The `autoModeClassifier` option: true when absent (the manifest default),
// `true` / `false` as booleans or strings. Any other value turns it off, the
// stricter choice: classifier requests are then refused once a step was routed.
export function autoModeClassifierOf(options: Options): boolean {
  return switchOn(options.autoModeClassifier)
}

function switchOn(v: unknown): boolean {
  return v === undefined || v === true || v === 'true'
}

function knownSwitch(v: unknown): boolean {
  return v === undefined || v === true || v === false || v === 'true' || v === 'false'
}

// ---------------------------------------------------------------------------
// The config file.

export const CONFIG_FILE_NAME = 'provider-router.json'
// `$.fs.read` rejects larger files; checked from the stat first.
export const CONFIG_FILE_MAX_BYTES = 4 * 1024 * 1024
// How long a classifier request waits for the file check (register.ts).
export const CONFIG_FILE_TIMEOUT_MS = 1000

const FILE_LABEL = CONFIG_FILE_NAME
const FILE_FIELDS = new Set(['customEndpoints', 'contextWindows', 'autoModeClassifier', 'openrouterProviders', 'openrouterModels'])
const KEY_FIELDS = new Set(Object.values(KEY_SOURCES).map(s => s.field))

// `unread`: never checked (or every check timed out) this module load.
export type ConfigFileStatus = 'unread' | 'missing' | 'loaded' | 'error'

// A good file's fields (only the known ones) and its warnings.
export type FileValues = { fields: { customEndpoints?: unknown; contextWindows?: unknown; autoModeClassifier?: unknown; openrouterProviders?: unknown; openrouterModels?: unknown }; warnings: string[] }

// The file's state for one module load. `path` is resolved once; `mtimeMs` is
// that of the version last checked (good or bad); `good` the last good
// file's values, kept while a later version is bad, dropped when the file
// goes missing. `pending`: the check in flight, shared by concurrent callers.
export type ConfigFile = {
  resolved: boolean
  path: string | undefined
  status: ConfigFileStatus
  error?: string
  mtimeMs?: number
  good?: FileValues
  version: number
  pending?: Promise<boolean>
}

export function newConfigFile(): ConfigFile {
  return { resolved: false, path: undefined, status: 'unread', version: 0 }
}

// The file's fields and warnings; an error for invalid JSON or a non-object
// (never quoting the text: it may hold a key; field names only via fieldName).
export function parseConfigFile(text: string): { ok: true; values: FileValues } | { ok: false; error: string } {
  let j: unknown
  try {
    j = JSON.parse(text)
  } catch {
    return { ok: false, error: 'invalid JSON' }
  }
  if (j === null || typeof j !== 'object' || Array.isArray(j)) return { ok: false, error: 'expected a JSON object' }
  const fields: FileValues['fields'] = {}
  const warnings: string[] = []
  let ignored = 0
  const ignore = (text: string) => {
    if (++ignored <= MAX_FIELD_WARNINGS) warnings.push(text)
  }
  for (const [k, v] of Object.entries(j as Record<string, unknown>)) {
    if (KEY_FIELDS.has(k) || /api_?key$/i.test(k)) {
      ignore(`${FILE_LABEL}: ${fieldName(k)} ignored: keys are read from env or /config, never from this file`)
    } else if (!FILE_FIELDS.has(k)) {
      ignore(`${FILE_LABEL}: unknown field ${fieldName(k)} ignored`)
    } else if (k === 'autoModeClassifier') {
      fields.autoModeClassifier = v
      if (!knownSwitch(v)) warnings.push(`${FILE_LABEL}: autoModeClassifier: expected true or false; the classifier is off`)
    } else if (k === 'openrouterProviders' || k === 'openrouterModels') {
      // Kept raw: a value that is not a list must resolve to `undetermined`.
      fields[k] = v
      if (!Array.isArray(v)) warnings.push(`${FILE_LABEL}: ${k}: expected a list of strings; openrouter: requests are refused`)
    } else if (!Array.isArray(v)) {
      warnings.push(`${FILE_LABEL}: ${k}: expected a list of strings; ignored`)
    } else {
      fields[k as 'customEndpoints' | 'contextWindows'] = v
    }
  }
  if (ignored > MAX_FIELD_WARNINGS) warnings.push(`${FILE_LABEL}: ${ignored - MAX_FIELD_WARNINGS} more fields ignored`)
  return { ok: true, values: { fields, warnings } }
}

// At most this many ignored-field warnings per file; the rest are counted.
const MAX_FIELD_WARNINGS = 10

// A field name as shown: a known field, or a plain name (letters and `_`,
// no digits, short), else "a field": a name is file text and may be a key.
function fieldName(k: string): string {
  return FILE_FIELDS.has(k) || KEY_FIELDS.has(k) || /^[A-Za-z][A-Za-z_]{0,39}$/.test(k) ? k : 'a field'
}

// The file's path: `CLAUDE_CONFIG_DIR` as given, else `HOME/.claude`;
// undefined when neither is set.
async function configFilePath($: Env): Promise<string | undefined> {
  const dir = str(await $.env.get('CLAUDE_CONFIG_DIR')).replace(/\/+$/, '')
  if (dir) return `${dir}/${CONFIG_FILE_NAME}`
  const home = str(await $.env.get('HOME')).replace(/\/+$/, '')
  return home ? `${home}/.claude/${CONFIG_FILE_NAME}` : undefined
}

// An fs error as shown: its errno code alone, never its message.
export function codeOf(err: unknown): string {
  const code = (err as { code?: unknown } | null)?.code
  return typeof code === 'string' && /^E[A-Z]+$/.test(code) ? ` (${code})` : ''
}

// Whether a `$.fs.stat` rejection says the path is missing: the errno code
// when the error carries one, else the host's message (` failed: ENOENT`
// last), read without the path so a directory named ENOENT cannot decide.
export function notFound(err: unknown, path: string): boolean {
  const e = err as { code?: unknown; message?: unknown } | null
  if (typeof e?.code === 'string') return e.code === 'ENOENT'
  return typeof e?.message === 'string' && /\bENOENT\b/.test(e.message.split(path).join(''))
}

function setState(file: ConfigFile, status: ConfigFileStatus, extra: { error?: string; mtimeMs?: number; good?: FileValues | null } = {}): boolean {
  file.status = status
  file.error = extra.error
  file.mtimeMs = extra.mtimeMs
  if (extra.good !== undefined) file.good = extra.good ?? undefined
  file.version++
  return true
}

// Checks the file and re-reads it when its mtimeMs changed (or its state
// did: appeared, went missing, became unstat-able). Updates `file` in place;
// true when anything changed. Never rejects: a failure is the `error` state.
// `missing` is a stat that failed with ENOENT (notFound) on a path `exists`
// denies; any other stat failure is `error`.
export async function reloadFileIfChanged($: FileEnv, file: ConfigFile): Promise<boolean> {
  try {
    if (!file.resolved) {
      file.path = await configFilePath($)
      file.resolved = true
    }
  } catch {
    return file.status === 'error' && file.error === 'cannot resolve its path' ? false : setState(file, 'error', { error: 'cannot resolve its path' })
  }
  const path = file.path
  if (path === undefined) return file.status === 'missing' ? false : setState(file, 'missing', { good: null })
  let st: FsStat
  try {
    st = await $.fs.stat(path)
  } catch (err) {
    // Missing only when the stat says so and `exists` agrees: an unreadable
    // directory or volume (`exists` false too) must stay an error.
    let exists = true
    if (notFound(err, path)) {
      try {
        exists = await $.fs.exists(path)
      } catch {
        exists = true
      }
    }
    if (!exists) return file.status === 'missing' ? false : setState(file, 'missing', { good: null })
    const error = `cannot stat it${codeOf(err)}`
    return file.status === 'error' && file.error === error && file.mtimeMs === undefined ? false : setState(file, 'error', { error })
  }
  if ((file.status === 'loaded' || file.status === 'error') && file.mtimeMs !== undefined && file.mtimeMs === st?.mtimeMs) return false
  const mtimeMs = typeof st?.mtimeMs === 'number' ? st.mtimeMs : undefined
  if (st?.kind !== 'file') return setState(file, 'error', { error: 'not a regular file', mtimeMs })
  if (!(st.size <= CONFIG_FILE_MAX_BYTES)) return setState(file, 'error', { error: 'over 4 MiB', mtimeMs })
  let text: unknown
  try {
    text = await $.fs.read(path)
  } catch (err) {
    return setState(file, 'error', { error: `unreadable${codeOf(err)}`, mtimeMs })
  }
  if (typeof text !== 'string') return setState(file, 'error', { error: 'unreadable', mtimeMs })
  const parsed = parseConfigFile(text)
  if (!parsed.ok) return setState(file, 'error', { error: parsed.error, mtimeMs })
  return setState(file, 'loaded', { mtimeMs, good: parsed.values })
}

// reloadFileIfChanged bounded at `ms` (`$.clock.sleep`): true when the check
// finished in time, false on the timeout (the check goes on; a later call
// shares it). Concurrent calls share one check. Never rejects.
export async function refreshWithin($: FileEnv & { clock: { sleep: (ms: number, opts?: { signal?: AbortSignal }) => Promise<void> } }, file: ConfigFile, ms: number): Promise<boolean> {
  try {
    if (!file.pending) {
      const p = reloadFileIfChanged($, file).finally(() => {
        if (file.pending === p) file.pending = undefined
      })
      file.pending = p
    }
    const check = file.pending.then(() => true)
    const stop = new AbortController()
    const timer = Promise.resolve()
      .then(() => $.clock.sleep(ms, { signal: stop.signal }))
      .then(
        () => false,
        () => false,
      )
    try {
      return await Promise.race([check, timer])
    } finally {
      stop.abort()
    }
  } catch {
    return false
  }
}

// The classifier switch from the options and, when tracked, the file: on
// only when no source says otherwise. A never-read or bad file is off.
export function classifierOn(options: Options, file?: ConfigFile): boolean {
  if (!autoModeClassifierOf(options)) return false
  if (!file || file.status === 'missing') return true
  if (file.status !== 'loaded') return false
  return switchOn(file.good?.fields.autoModeClassifier)
}

// ---------------------------------------------------------------------------
// Options + env, and the merge.

// The part read from env (and the key options) once per module load.
// `rawKeys`: every key value read, also one not in use (an env key shadowed by
// a /config key field, a ROUTER_CUSTOM_API_KEYS entry skipped or replaced);
// only for the openrouterProviders equality check, never shown.
export type EnvPart = { keys: Config['keys']; customKeys: Map<string, string>; rawKeys: string[]; warnings: string[] }

export async function loadEnv($: Env, options: Options): Promise<EnvPart> {
  const warnings: string[] = []

  const envKeys: Record<KeyedProvider, string | undefined> = {
    openai: await $.env.get('OPENAI_API_KEY'),
    anthropic: await $.env.get('ROUTER_ANTHROPIC_API_KEY'),
    zai: await $.env.get('ZAI_API_KEY'),
    xai: await $.env.get('XAI_API_KEY'),
    openrouter: await $.env.get('OPENROUTER_API_KEY'),
  }
  const keys: Config['keys'] = {}
  const seen: string[] = []
  for (const p of Object.keys(KEY_SOURCES) as KeyedProvider[]) {
    const v = str(options[KEY_SOURCES[p].field]) || str(envKeys[p])
    if (v) keys[p] = v
    seen.push(str(options[KEY_SOURCES[p].field]), str(envKeys[p]))
  }

  // Custom endpoint keys: one env variable `name=key,name2=key2`
  // (env names must be literals, so a per-endpoint variable is not possible).
  const customKeys = new Map<string, string>()
  const rawKeys = str(await $.env.get('ROUTER_CUSTOM_API_KEYS'))
  if (rawKeys) {
    rawKeys.split(',').forEach((part, i) => {
      if (!part.trim()) return
      // The text after the first `=`, or all of it: a skipped entry's key too.
      seen.push(part.slice(part.indexOf('=') + 1).trim())
      const { name, value: key } = splitPair(part, 'first')
      if (!NAME_RE.test(name) || !key) {
        warnings.push(`ROUTER_CUSTOM_API_KEYS entry ${i + 1} skipped: expected name=key`)
        return
      }
      customKeys.set(name, key)
    })
  }
  return { keys, customKeys, rawKeys: seen.filter(Boolean), warnings }
}

// A list option when non-empty, else the file's list; `label` names the
// source in warnings. A settings string is split by `splitList`; when the file
// holds a non-empty list of the field too, a warning names both sources.
function listSource(options: Options, field: 'customEndpoints' | 'contextWindows', file: ConfigFile | undefined, warnings: string[]): { items: string[]; label: string } {
  const raw = options[field]
  const own = typeof raw === 'string' ? splitList(raw, field === 'contextWindows' ? 'windows' : 'endpoints') : list(raw)
  const fileList = !file || file.status === 'missing' ? [] : list(file.good?.fields[field])
  if (own.length > 0 || !file || file.status === 'missing') {
    if (typeof raw === 'string' && own.length > 0 && fileList.length > 0) {
      warnings.push(`${field}: the settings value is used; ${FILE_LABEL} also holds ${field}, which is ignored`)
    }
    return { items: own, label: field }
  }
  return { items: fileList, label: `${FILE_LABEL} ${field}` }
}

// A provider slug as OpenRouter writes it (`z-ai`, `deepinfra/fp8`), at most
// 64 characters.
export const SLUG_RE = /^[a-z0-9._/-]{1,64}$/

// A model filter entry: an author (`amazon`) or an author/model id
// (`amazon/ergo-1.0`, `x/y:free`), the id optionally with the listed `[1m]`
// suffix (`anthropic/claude-haiku-5.5[1m]`).
const MODEL_ENTRY_RE = /^[a-z0-9._-]{1,64}(\/[a-z0-9._:-]{1,128}(\[1m\])?)?$/

// What one filter field accepts; `what` completes the warning text.
type EntryKind = { re: RegExp; what: string; example: string; alias?: (slug: string) => string }

const PROVIDER_ENTRY: EntryKind = { re: SLUG_RE, what: 'provider slug', example: 'z-ai', alias: s => (s === 'zai' ? 'z-ai' : s) }
const MODEL_ENTRY: EntryKind = { re: MODEL_ENTRY_RE, what: 'model entry', example: 'amazon or amazon/ergo-1.0' }

// The filter entries: trimmed, lowercased, deduped; an entry that does not
// match `kind` (or is not a string) is dropped with a warning.
// `secrets`: every key value read (EnvPart.rawKeys). An entry equal to one in any letter case
// (a key pasted into the list) is dropped with a warning that does not quote
// it: lowercased, it would pass as an entry, be sent to OpenRouter and shown by
// /providers, and `redact` (case-sensitive) would miss it.
function normalizeEntries(items: readonly unknown[], label: string, warnings: string[], secrets: readonly string[], kind: EntryKind): string[] {
  const keys = secrets.map(k => k.trim().toLowerCase()).filter(Boolean)
  const entries: string[] = []
  // Each string item is split (`a, b`); one that yields no piece, or is not a
  // string, stays one invalid entry. A whole item equal to a key is dropped
  // before the split, so a key holding a separator is not cut into entries.
  let n = 0
  const take = (entry: string) => {
    n++
    if (entry && keys.includes(entry)) {
      warnings.push(`${label} entry ${n} skipped: it is a configured API key, not a ${kind.what}`)
      return
    }
    if (kind.alias) entry = kind.alias(entry)
    if (!kind.re.test(entry)) {
      warnings.push(`${label} entry ${n} skipped: expected a ${kind.what} like ${kind.example}`)
      return
    }
    if (!entries.includes(entry)) entries.push(entry)
  }
  for (const raw of items) {
    const whole = typeof raw === 'string' ? raw.trim().toLowerCase() : ''
    if (whole && keys.includes(whole)) {
      take(whole)
      continue
    }
    const pieces = typeof raw === 'string' ? splitList(raw.toLowerCase(), 'slug') : []
    if (pieces.length === 0) take('')
    else pieces.forEach(take)
  }
  return entries
}

// The filter entries as slugs: `zai` as `z-ai`; see normalizeEntries.
export function normalizeProviderSlugs(items: readonly unknown[], label: string, warnings: string[], secrets: readonly string[] = []): string[] {
  return normalizeEntries(items, label, warnings, secrets, PROVIDER_ENTRY)
}

// The model filter entries; see normalizeEntries.
export function normalizeModelEntries(items: readonly unknown[], label: string, warnings: string[], secrets: readonly string[] = []): string[] {
  return normalizeEntries(items, label, warnings, secrets, MODEL_ENTRY)
}

type Resolved = { kind: 'none' } | { kind: 'only'; items: string[] } | { kind: 'undetermined'; reason: string }

// One filter field's resolution; fails closed (rules in the header).
// 1. A non-empty option is normalized; no valid entry is `undetermined`, and
//    so is an option that is neither a list nor a string (a blank string is unset).
// 2. Else a never-read file, or a bad one (even after a good version), is
//    `undetermined`; a missing file is `none`.
// 3. Else a file field that is present: not a list, or non-empty with no valid
//    entry, is `undetermined`; `[]` is `none`; otherwise `only`.
// 4. Else `none`.
function resolveFilter(field: 'openrouterProviders' | 'openrouterModels', options: Options, file: ConfigFile | undefined, warnings: string[], secrets: readonly string[]): Resolved {
  const kind = field === 'openrouterProviders' ? PROVIDER_ENTRY : MODEL_ENTRY
  const opt: unknown = options[field]
  if (opt !== undefined && !Array.isArray(opt) && typeof opt !== 'string') {
    warnings.push(`${field}: expected a list of strings; openrouter: requests are refused`)
    return { kind: 'undetermined', reason: `${field} is not a list` }
  }
  const own = Array.isArray(opt) ? opt : typeof opt === 'string' && opt.trim() ? [opt] : []
  const resolve = (items: readonly unknown[], label: string, none: string): Resolved => {
    const entries = normalizeEntries(items, label, warnings, secrets, kind)
    return entries.length > 0 ? { kind: 'only', items: entries } : { kind: 'undetermined', reason: none }
  }
  if (own.length > 0) return resolve(own, field, `every ${field} entry is invalid`)
  if (!file) return { kind: 'none' }
  if (file.status === 'unread') return { kind: 'undetermined', reason: 'config file not read yet' }
  // As strict as the classifier rule: an earlier good version never decides.
  if (file.status === 'error') return { kind: 'undetermined', reason: 'config file unreadable' }
  const fields = file.status === 'missing' ? undefined : file.good?.fields
  if (!fields || !(field in fields)) return { kind: 'none' }
  const raw = fields[field]
  if (!Array.isArray(raw)) return { kind: 'undetermined', reason: `${FILE_LABEL} ${field} is not a list` }
  if (raw.length === 0) return { kind: 'none' }
  return resolve(raw, `${FILE_LABEL} ${field}`, `every ${FILE_LABEL} ${field} entry is invalid`)
}

// The openrouterProviders (hosts) filter; see resolveFilter.
// `secrets`: every key value read (see normalizeEntries).
export function openrouterFilterOf(options: Options, file: ConfigFile | undefined, warnings: string[], secrets: readonly string[] = []): OpenRouterFilter {
  const r = resolveFilter('openrouterProviders', options, file, warnings, secrets)
  return r.kind === 'only' ? { kind: 'only', slugs: r.items } : r
}

// The openrouterModels (authors / model ids) allow-list; same rules.
export function openrouterModelsOf(options: Options, file: ConfigFile | undefined, warnings: string[], secrets: readonly string[] = []): OpenRouterModelFilter {
  const r = resolveFilter('openrouterModels', options, file, warnings, secrets)
  return r.kind === 'only' ? { kind: 'only', entries: r.items } : r
}

// Whether a model id passes the allow-list: an author entry matches the
// author's models, an entry with a `/` the exact id; both lowercased. One
// trailing `[1m]` (the 1M variant of the same model) is ignored on the id and
// on an exact entry, so either form of the entry allows either form of the id.
export function modelAllowed(filter: OpenRouterModelFilter, model: string): boolean {
  if (filter.kind !== 'only') return filter.kind === 'none'
  const bare = (s: string) => (s.endsWith('[1m]') ? s.slice(0, -'[1m]'.length) : s)
  const id = model.toLowerCase()
  return filter.entries.some(e => (e.includes('/') ? bare(id) === bare(e) : id.startsWith(`${e}/`)))
}

// `cfg` for a step whose file check did not finish in time (refreshWithin
// returned false): the file's last state may be stale, so each filter is
// `undetermined` unless its own option decides it (a non-empty list, valid or
// not). Nothing else changes: the classifier has its own rule (register.ts).
export function withFileUnchecked(cfg: Config, options: Options): Config {
  const unchecked = { kind: 'undetermined', reason: 'config file check timed out' } as const
  return {
    ...cfg,
    ...(openrouterFilterOf(options, undefined, []).kind === 'none' ? { openrouterFilter: unchecked } : {}),
    ...(openrouterModelsOf(options, undefined, []).kind === 'none' ? { openrouterModels: unchecked } : {}),
  }
}

// One customEndpoints entry `name=url`: the name and the URL (trailing `/`
// stripped), or why it is not valid. The reason never quotes the entry.
export function endpointEntry(raw: string): { ok: true; name: string; url: string } | { ok: false; reason: string } {
  const { name, value } = splitPair(raw, 'first')
  const url = value.replace(/\/+$/, '')
  if (!NAME_RE.test(name) || !/^https?:\/\/[^\s]+$/.test(url)) return { ok: false, reason: 'expected name=http(s)://url' }
  // Credentials in the URL would reach error text (and the transcript).
  if (/^https?:\/\/[^\s/]*@/.test(url)) return { ok: false, reason: 'credentials in the URL are not allowed; put the key in env ROUTER_CUSTOM_API_KEYS' }
  return { ok: true, name, url }
}

// One contextWindows entry `model=tokens` (split at the last `=`).
export function windowEntry(raw: string): { ok: true; model: string; tokens: number } | { ok: false; reason: string } {
  const { name: model, value } = splitPair(raw, 'last')
  const tokens = model ? Number(value) : NaN
  if (!model || !Number.isInteger(tokens) || tokens <= 0) return { ok: false, reason: 'expected model=tokens' }
  return { ok: true, model, tokens }
}

// The merged config: the env part (kept across file re-reads), the options
// and, when tracked, the file. Warnings are redacted with the keys.
export function buildConfig(env: EnvPart, options: Options, file?: ConfigFile): Config {
  const warnings = [...env.warnings]

  const custom = new Map<string, CustomEndpoint>()
  const endpoints = listSource(options, 'customEndpoints', file, warnings)
  endpoints.items.forEach((raw, i) => {
    const e = endpointEntry(raw)
    if (!e.ok) {
      warnings.push(`${endpoints.label} entry ${i + 1} skipped: ${e.reason}`)
      return
    }
    custom.set(e.name, { url: e.url, key: env.customKeys.get(e.name) })
  })

  // Exact-id entries; the built-in windows are in limits.ts.
  const contextWindows = new Map<string, number>()
  const windows = listSource(options, 'contextWindows', file, warnings)
  windows.items.forEach((raw, i) => {
    const w = windowEntry(raw)
    if (!w.ok) {
      warnings.push(`${windows.label} entry ${i + 1} skipped: ${w.reason}`)
      return
    }
    contextWindows.set(w.model, w.tokens)
  })

  if (!knownSwitch(options.autoModeClassifier)) warnings.push('autoModeClassifier: expected true or false; the classifier is off')
  if (file && file.status !== 'missing' && file.good) warnings.push(...file.good.warnings)

  // Every key value read, also those not in use (secretsOf lists only those in use).
  const openrouterFilter = openrouterFilterOf(options, file, warnings, env.rawKeys)
  const openrouterModels = openrouterModelsOf(options, file, warnings, env.rawKeys)

  const cfg: Config = { keys: env.keys, custom, contextWindows, autoModeClassifier: classifierOn(options, file), openrouterFilter, openrouterModels, warnings, rawKeys: env.rawKeys }
  const secrets = secretsOf(cfg)
  cfg.warnings = warnings.map(w => redact(w, secrets))
  if (file) cfg.file = { path: file.path, status: file.status, ...(file.error ? { error: file.error } : {}) }
  return cfg
}

// Options + env, and the file's last checked state when given (loadConfig
// never reads the file itself: see reloadFileIfChanged).
export async function loadConfig($: Env, options: Options, file?: ConfigFile): Promise<Config> {
  return buildConfig(await loadEnv($, options), options, file)
}
