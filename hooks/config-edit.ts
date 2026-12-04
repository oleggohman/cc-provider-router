// `/providers config`: the plugin's own settings as one merged view, and
// where each value comes from, and `set` / `unset`, which edit the plugin's
// config file (a fresh read of the raw file, one edit, one write).
//
// Only normalized, accepted values are shown (the slugs after
// normalizeProviderSlugs, endpoint URLs without user info, windows as parsed).
// A dropped entry is a count, never its text; file text is never quoted; the
// output goes through `redact` with every key value read (in use or not).
//
// Editing: the new value is validated with the config load's own normalizers
// (config.ts), never against the file's other content; `set` is stricter than
// the load where a typed value is likely a mistake or a secret (anything
// shaped like a key, a query string in an endpoint URL, a space in a model
// id). A refusal never quotes the value or the field name (either may be a
// pasted key), writes nothing and leaves the file as it was; the user fixes a
// bad file by hand. A write re-serializes the whole file (JSON.parse, then
// JSON.stringify with two spaces): other fields keep their values, not their
// layout.

import {
  CONFIG_FILE_MAX_BYTES,
  CONFIG_FILE_NAME,
  KEY_SOURCES,
  autoModeClassifierOf,
  codeOf,
  configFileLine,
  endpointEntry,
  normalizeModelEntries,
  normalizeProviderSlugs,
  notFound,
  secretsOf,
  shownUrl,
  splitList,
  windowEntry,
  type Config,
  type ConfigFile,
  type Options,
} from './config.ts'
import { redact } from './errors.ts'

// The file system calls an edit needs, injected (register.ts passes `$.fs.*`).
export type ConfigIO = {
  stat: (path: string) => Promise<{ kind: string; size: number }>
  exists: (path: string) => Promise<boolean>
  read: (path: string) => Promise<unknown>
  write: (path: string, text: string) => Promise<unknown>
}

// What the show needs besides the merged config: the raw settings (`options`
// of `register`) and the file's tracked state, to tell the sources apart.
// An edit also needs `io` and `refresh`: the config as re-read after the
// write (register.ts awaits a check in flight, clears the cached mtime and
// rebuilds the config), with `fresh` false when that re-read did not finish
// within its bound (the config is then the last known one).
export type ConfigView = { options: Options; file?: ConfigFile; io?: ConfigIO; refresh?: () => Promise<{ cfg: Config; fresh: boolean }> }

// The fields the config file holds; `set` / `unset` accept exactly these
// (matched case-insensitively), in the order the show lists them.
export const CONFIG_FIELDS = ['openrouterProviders', 'openrouterModels', 'customEndpoints', 'contextWindows', 'autoModeClassifier'] as const
export type ConfigField = (typeof CONFIG_FIELDS)[number]

type Source = 'settings' | 'file' | 'default'

// A list option counts as set when non-empty (config.ts `listSource`: it then
// wins): a list with a string entry, or a settings string that splits into at
// least one entry.
function settingsList(options: Options, field: 'customEndpoints' | 'contextWindows'): boolean {
  const v: unknown = options[field]
  if (typeof v === 'string') return splitList(v, field === 'contextWindows' ? 'windows' : 'endpoints').length > 0
  return Array.isArray(v) && v.some(x => typeof x === 'string')
}

// The file's field is present (the file loaded; a missing file has none).
function fileHas(file: ConfigFile | undefined, field: ConfigField): boolean {
  return !!file && file.status === 'loaded' && !!file.good && field in file.good.fields
}

function listSource(view: ConfigView, field: 'customEndpoints' | 'contextWindows'): Source {
  if (settingsList(view.options, field)) return 'settings'
  const items: unknown = view.file?.good?.fields[field]
  return view.file && view.file.status !== 'missing' && Array.isArray(items) && items.length > 0 ? 'file' : 'default'
}

type FilterField = 'openrouterProviders' | 'openrouterModels'

// Mirrors openrouterFilterOf / openrouterModelsOf: a settings value decides
// when non-empty or of a wrong type; else the file (also when it is unread or
// bad: that is what makes the filter undetermined); else the default.
function filterSource(view: ConfigView, field: FilterField): Source {
  const opt: unknown = view.options[field]
  if (opt !== undefined && !Array.isArray(opt) && typeof opt !== 'string') return 'settings'
  if (Array.isArray(opt) ? opt.length > 0 : typeof opt === 'string' && opt.trim() !== '') return 'settings'
  const f = view.file
  if (!f) return 'default'
  if (f.status === 'unread' || f.status === 'error') return 'file'
  return fileHas(f, field) ? 'file' : 'default'
}

// The classifier is on only when no source says otherwise, so the source is
// the one that turned it off; when on, the file if it states a value, else
// the settings if they do, else the default.
function classifierSource(cfg: Config, view: ConfigView): Source {
  const fromFile = fileHas(view.file, 'autoModeClassifier')
  if (!cfg.autoModeClassifier) {
    if (!autoModeClassifierOf(view.options)) return 'settings'
    return 'file'
  }
  if (fromFile) return 'file'
  return view.options.autoModeClassifier !== undefined ? 'settings' : 'default'
}

// How many entries of `field` (from `source`) were dropped, from the load's
// warnings (which never quote the entry).
function skipped(cfg: Config, field: ConfigField, source: Source): string {
  if (source === 'default') return ''
  const label = source === 'file' ? `${CONFIG_FILE_NAME} ${field}` : field
  const n = cfg.warnings.filter(w => w.startsWith(`${label} entry `) && w.includes(' skipped')).length
  return n > 0 ? ` (${n} ${n === 1 ? 'entry' : 'entries'} skipped)` : ''
}

function filterValue(f: Config['openrouterFilter'] | Config['openrouterModels'], none: string): string {
  if (f.kind === 'only') return `only ${('slugs' in f ? f.slugs : f.entries).join(', ')}`
  if (f.kind === 'none') return none
  return `undetermined (${f.reason}); openrouter: requests are refused`
}

// The merged config as text: the file line, then one line per field.
export function configShowText(cfg: Config, view: ConfigView): string {
  const lines = ['provider-router config']
  if (cfg.file) lines.push(configFileLine(cfg.file))
  const endpoints = [...cfg.custom].map(([name, ep]) => `${name}=${shownUrl(ep.url)}`)
  const windows = [...cfg.contextWindows].map(([model, tokens]) => `${model}=${tokens}`)
  const filterFrom = filterSource(view, 'openrouterProviders')
  const modelsFrom = filterSource(view, 'openrouterModels')
  const endpointsFrom = listSource(view, 'customEndpoints')
  const windowsFrom = listSource(view, 'contextWindows')
  const classifierFrom = classifierSource(cfg, view)
  lines.push(`  openrouterProviders: ${filterValue(cfg.openrouterFilter, 'none (no provider restriction)')} [${filterFrom}]${skipped(cfg, 'openrouterProviders', filterFrom)}`)
  lines.push(`  openrouterModels: ${filterValue(cfg.openrouterModels, 'none (no model restriction)')} [${modelsFrom}]${skipped(cfg, 'openrouterModels', modelsFrom)}`)
  lines.push(`  customEndpoints: ${endpoints.length > 0 ? endpoints.join(', ') : 'none'} [${endpointsFrom}]${skipped(cfg, 'customEndpoints', endpointsFrom)}`)
  lines.push(`  contextWindows: ${windows.length > 0 ? windows.join(', ') : 'none'} [${windowsFrom}]${skipped(cfg, 'contextWindows', windowsFrom)}`)
  lines.push(`  autoModeClassifier: ${cfg.autoModeClassifier ? 'on' : 'off'} [${classifierFrom}]`)
  lines.push('A non-empty settings list wins over the file; the classifier is on only when no source says otherwise.')
  return redact(lines.join('\n'), keysOf(cfg))
}

// ---------------------------------------------------------------------------
// set / unset

const USAGE = 'usage: /providers config [set <field> <value> | unset <field>]; fields: ' + CONFIG_FIELDS.join(', ')
const NO_KEYS = 'keys are never stored in this file: use env or the /config key fields'
const STALE = 'note: the config file check did not finish in time, so the values above may be the old ones; run /providers config again.'

type Refusal = { ok: false; reason: string }

// The field as typed (case-insensitive) as one of the four fields, or why not.
function fieldOf(name: string): { ok: true; field: ConfigField } | Refusal {
  const lower = name.toLowerCase()
  const field = CONFIG_FIELDS.find(f => f.toLowerCase() === lower)
  if (field) return { ok: true, field }
  const isKey = Object.values(KEY_SOURCES).some(s => s.field.toLowerCase() === lower) || /api_?key$/i.test(name)
  return { ok: false, reason: isKey ? NO_KEYS : `unknown field; expected one of ${CONFIG_FIELDS.join(', ')}` }
}

// The value as the JSON the file holds, checked with the config load's own
// rules. Any dropped entry refuses the whole value; reasons never quote it.
// Also refused, though the load would take them: a value `redact` would
// change (shaped like a key, configured here or not), a query string or
// fragment in an endpoint URL (a likely place for a key; the request path is
// appended to the URL, so it could not work), and a space in a model id
// (entries separated by spaces instead of commas).
function valueOf(field: ConfigField, value: string, secrets: readonly string[]): { ok: true; json: unknown } | Refusal {
  const lower = value.toLowerCase()
  if (secrets.some(k => k.trim() !== '' && lower.includes(k.trim().toLowerCase()))) {
    return { ok: false, reason: 'the value contains a configured API key; nothing was written' }
  }
  if (redact(value) !== value) return { ok: false, reason: `the value looks like an API key; ${NO_KEYS}` }
  if (field === 'autoModeClassifier') {
    const v = lower.trim()
    return v === 'true' || v === 'false' ? { ok: true, json: v === 'true' } : { ok: false, reason: 'expected true or false' }
  }
  if (field === 'openrouterProviders' || field === 'openrouterModels') {
    const items = splitList(value, 'slug')
    if (items.length === 0) return { ok: false, reason: 'the list is empty; use unset to remove the filter' }
    const warnings: string[] = []
    const hosts = field === 'openrouterProviders'
    const entries = hosts ? normalizeProviderSlugs(items, field, warnings, secrets) : normalizeModelEntries(items, field, warnings, secrets)
    const what = hosts ? 'provider slug' : 'model entry'
    const example = hosts ? 'z-ai or deepinfra/fp8' : 'amazon or amazon/ergo-1.0'
    if (warnings.length > 0) return { ok: false, reason: `${warnings.length} ${warnings.length === 1 ? `entry is not a valid ${what}` : `entries are not valid ${what === 'model entry' ? 'model entries' : 'provider slugs'}`} (like ${example})` }
    return { ok: true, json: entries }
  }
  const items = value.split(',').map(x => x.trim()).filter(Boolean)
  if (items.length === 0) return { ok: false, reason: 'the list is empty; use unset to remove the field' }
  for (const [i, raw] of items.entries()) {
    const e = field === 'customEndpoints' ? endpointEntry(raw) : windowEntry(raw)
    if (!e.ok) return { ok: false, reason: `entry ${i + 1}: ${e.reason}` }
    if (field === 'customEndpoints' && /[?#]/.test(raw)) return { ok: false, reason: `entry ${i + 1}: a query string or fragment in the URL is not allowed` }
    if (field === 'contextWindows' && /\s/.test(raw)) return { ok: false, reason: `entry ${i + 1}: a model id has no spaces; separate entries with commas` }
  }
  return { ok: true, json: items }
}

// A fresh read of the file's raw object: `{}` for a missing file (a stat
// ENOENT that `exists` confirms), a refusal for anything else unusable.
async function readRaw(io: ConfigIO, path: string): Promise<{ ok: true; obj: Record<string, unknown>; existed: boolean } | Refusal> {
  let st: { kind: string; size: number }
  try {
    st = await io.stat(path)
  } catch (err) {
    let exists = true
    if (notFound(err, path)) {
      try {
        exists = await io.exists(path)
      } catch {
        exists = true
      }
    }
    return exists ? { ok: false, reason: `cannot stat the file${codeOf(err)}` } : { ok: true, obj: {}, existed: false }
  }
  if (st?.kind !== 'file') return { ok: false, reason: 'the config file is not a regular file' }
  if (!(st.size <= CONFIG_FILE_MAX_BYTES)) return { ok: false, reason: 'the config file is over 4 MiB' }
  let text: unknown
  try {
    text = await io.read(path)
  } catch (err) {
    return { ok: false, reason: `the config file is unreadable${codeOf(err)}` }
  }
  if (typeof text !== 'string') return { ok: false, reason: 'the config file is unreadable' }
  let j: unknown
  try {
    j = JSON.parse(text)
  } catch {
    return { ok: false, reason: 'the config file is invalid JSON; fix it by hand first' }
  }
  if (j === null || typeof j !== 'object' || Array.isArray(j)) return { ok: false, reason: 'the config file is not what was expected: expected a JSON object; fix it by hand first' }
  return { ok: true, obj: j as Record<string, unknown>, existed: true }
}

// What a settings value does to the edit, for the reply.
function overrideNote(action: 'set' | 'unset', field: ConfigField, newValue: unknown, cfg: Config, view: ConfigView): string {
  if (field === 'autoModeClassifier') {
    if (autoModeClassifierOf(view.options)) return ''
    if (action === 'set' && newValue === false) return ''
    return 'note: the settings say false, so the classifier stays off whatever the file says.'
  }
  const from = field === 'openrouterProviders' || field === 'openrouterModels' ? filterSource(view, field) : listSource(view, field)
  return from === 'settings' ? `note: the settings hold a non-empty ${field}; it wins over the file, so this change takes effect once that setting is cleared.` : ''
}

// The classifier set to false is off whatever the settings say.
function offNote(action: 'set' | 'unset', field: ConfigField, newValue: unknown): string {
  return action === 'set' && field === 'autoModeClassifier' && newValue === false ? 'note: the file says false, so the classifier is off whatever the settings say.' : ''
}

// Every key value read (in use or not) plus those in use.
function keysOf(cfg: Config): string[] {
  return [...secretsOf(cfg), ...(cfg.rawKeys ?? [])]
}

async function edit(action: 'set' | 'unset', field: ConfigField, json: unknown, cfg: Config, view: ConfigView): Promise<string> {
  const secrets = keysOf(cfg)
  const refuse = (reason: string) => redact(`config ${action} refused: ${reason}`, secrets)
  const path = view.file?.path
  if (!view.io || !view.file) return refuse('editing is not available here')
  if (path === undefined) return refuse('there is no config file path (neither CLAUDE_CONFIG_DIR nor HOME is set)')
  const raw = await readRaw(view.io, path)
  if (!raw.ok) return refuse(raw.reason)
  if (action === 'unset' && !(field in raw.obj)) return `${field} is not set in ${path}; nothing to do`
  if (action === 'set') raw.obj[field] = json
  else delete raw.obj[field]
  let failure = ''
  try {
    await view.io.write(path, JSON.stringify(raw.obj, null, 2) + '\n')
  } catch (err) {
    failure = `could not write the file${codeOf(err)}; it may be incomplete (a bad file refuses openrouter: requests and turns the classifier off until fixed)`
  }
  let fresh = cfg
  let stale = true
  try {
    const r = await view.refresh?.()
    if (r) {
      fresh = r.cfg
      stale = !r.fresh
    }
  } catch {
    // The old state is shown, and said to be.
  }
  if (failure) return redact(`config ${action} failed: ${failure}\n${configShowText(fresh, view)}${stale ? `\n${STALE}` : ''}`, secrets)
  const lines = [`config ${action}: ${field} ${action === 'set' ? 'written to' : 'removed from'} ${path}`, configShowText(fresh, view)]
  if (stale) lines.push(STALE)
  for (const n of [overrideNote(action, field, json, fresh, view), offNote(action, field, json)]) if (n) lines.push(n)
  return redact(lines.join('\n'), [...secrets, ...keysOf(fresh)])
}

// `/providers config ...`: `rest` is what follows `config`, in its original
// case. Only the subcommand word and the field name are matched
// case-insensitively; the value is taken verbatim.
export async function configCommandText(rest: string, cfg: Config, view: ConfigView): Promise<string> {
  const text = rest.trim()
  if (text === '') return configShowText(cfg, view)
  const m = /^(\S+)(?:\s+(\S+))?(?:\s+([\s\S]*))?$/.exec(text)
  const sub = m?.[1]?.toLowerCase()
  const name = m?.[2]
  const value = m?.[3]?.trim() ?? ''
  if (!m || (sub !== 'set' && sub !== 'unset') || !name) return USAGE
  const f = fieldOf(name)
  if (!f.ok) return redact(`config ${sub} refused: ${f.reason}`, keysOf(cfg))
  if (sub === 'unset') return value === '' ? edit('unset', f.field, undefined, cfg, view) : USAGE
  if (value === '') return USAGE
  const v = valueOf(f.field, value, keysOf(cfg))
  if (!v.ok) return redact(`config set refused: ${v.reason}`, keysOf(cfg))
  return edit('set', f.field, v.json, cfg, view)
}
