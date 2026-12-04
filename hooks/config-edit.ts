// `/providers config`: the plugin's own settings as one merged view, and
// where each value comes from. This module is the read-only show; the editing
// subcommands (set, unset) build on the same field table.
//
// Only normalized, accepted values are shown (the slugs after
// normalizeProviderSlugs, endpoint URLs without user info, windows as parsed).
// A dropped entry is a count, never its text; file text is never quoted; the
// output goes through `redact` with every configured key.

import { autoModeClassifierOf, CONFIG_FILE_NAME, configFileLine, secretsOf, shownUrl, type Config, type ConfigFile, type Options } from './config.ts'
import { redact } from './errors.ts'

// What the show needs besides the merged config: the raw settings (`options`
// of `register`) and the file's tracked state, to tell the sources apart.
export type ConfigView = { options: Options; file?: ConfigFile }

// The fields the config file holds; `set` / `unset` accept exactly these
// (matched case-insensitively), in the order the show lists them.
export const CONFIG_FIELDS = ['openrouterProviders', 'customEndpoints', 'contextWindows', 'autoModeClassifier'] as const
export type ConfigField = (typeof CONFIG_FIELDS)[number]

type Source = 'settings' | 'file' | 'default'

// A list option counts as set when non-empty (config.ts: it then wins).
function settingsList(options: Options, field: 'customEndpoints' | 'contextWindows'): boolean {
  const v: unknown = options[field]
  return Array.isArray(v) && v.length > 0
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

// Mirrors openrouterFilterOf: a settings value decides when non-empty or of a
// wrong type; else the file (also when it is unread or bad: that is what
// makes the filter undetermined); else the default.
function filterSource(view: ConfigView): Source {
  const opt: unknown = view.options.openrouterProviders
  if (opt !== undefined && !Array.isArray(opt) && typeof opt !== 'string') return 'settings'
  if (Array.isArray(opt) ? opt.length > 0 : typeof opt === 'string' && opt.trim() !== '') return 'settings'
  const f = view.file
  if (!f) return 'default'
  if (f.status === 'unread' || f.status === 'error') return 'file'
  return fileHas(f, 'openrouterProviders') ? 'file' : 'default'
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

function filterValue(f: Config['openrouterFilter']): string {
  if (f.kind === 'only') return `only ${f.slugs.join(', ')}`
  if (f.kind === 'none') return 'none (no provider restriction)'
  return `undetermined (${f.reason}); openrouter: requests are refused`
}

// The merged config as text: the file line, then one line per field.
export function configShowText(cfg: Config, view: ConfigView): string {
  const lines = ['provider-router config']
  if (cfg.file) lines.push(configFileLine(cfg.file))
  const endpoints = [...cfg.custom].map(([name, ep]) => `${name}=${shownUrl(ep.url)}`)
  const windows = [...cfg.contextWindows].map(([model, tokens]) => `${model}=${tokens}`)
  const filterFrom = filterSource(view)
  const endpointsFrom = listSource(view, 'customEndpoints')
  const windowsFrom = listSource(view, 'contextWindows')
  const classifierFrom = classifierSource(cfg, view)
  lines.push(`  openrouterProviders: ${filterValue(cfg.openrouterFilter)} [${filterFrom}]${skipped(cfg, 'openrouterProviders', filterFrom)}`)
  lines.push(`  customEndpoints: ${endpoints.length > 0 ? endpoints.join(', ') : 'none'} [${endpointsFrom}]${skipped(cfg, 'customEndpoints', endpointsFrom)}`)
  lines.push(`  contextWindows: ${windows.length > 0 ? windows.join(', ') : 'none'} [${windowsFrom}]${skipped(cfg, 'contextWindows', windowsFrom)}`)
  lines.push(`  autoModeClassifier: ${cfg.autoModeClassifier ? 'on' : 'off'} [${classifierFrom}]`)
  lines.push('A non-empty settings list wins over the file; the classifier is on only when no source says otherwise.')
  return redact(lines.join('\n'), secretsOf(cfg))
}
