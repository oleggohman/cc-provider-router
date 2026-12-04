import { describe, expect, test } from 'claude-code/testing'
import { configCommandText, configShowText, type ConfigIO, type ConfigView } from './config-edit.ts'
import { CONFIG_FILE_MAX_BYTES, buildConfig, newConfigFile, parseConfigFile, type Config, type ConfigFile, type EnvPart } from './config.ts'

// The show reads the merged config and says where each value came from.
// Built through buildConfig so the tests follow the real merge rules.

const PATH = '/home/tester/.claude/provider-router.json'
const ENVPART: EnvPart = { keys: {}, customKeys: new Map(), rawKeys: [], warnings: [] }

function loaded(json: unknown): ConfigFile {
  const f = newConfigFile()
  const parsed = parseConfigFile(JSON.stringify(json))
  if (!parsed.ok) throw new Error('bad fixture')
  Object.assign(f, { resolved: true, path: PATH, status: 'loaded', mtimeMs: 1, good: parsed.values })
  return f
}

function missing(): ConfigFile {
  return Object.assign(newConfigFile(), { resolved: true, path: PATH, status: 'missing' })
}

function show(options: Record<string, any>, file: ConfigFile, env: EnvPart = ENVPART): string {
  return configShowText(buildConfig(env, options, file), { options, file })
}

describe('configShowText', () => {
  test('missing file: path, state and every field as default', () => {
    const t = show({}, missing())
    expect(t).toContain(`config file: ${PATH} (missing)`)
    expect(t).toContain('openrouterProviders: none (no provider restriction) [default]')
    expect(t).toContain('customEndpoints: none [default]')
    expect(t).toContain('contextWindows: none [default]')
    expect(t).toContain('autoModeClassifier: on [default]')
  })

  test('file values are shown normalized with the source file', () => {
    const t = show({}, loaded({ openrouterProviders: [' Amazon ', 'zai'], customEndpoints: ['gw=http://gw.example:4000/v1/'], contextWindows: ['My-Model=64000'], autoModeClassifier: true }))
    expect(t).toContain(`config file: ${PATH} (loaded)`)
    expect(t).toContain('openrouterProviders: only amazon, z-ai [file]')
    expect(t).toContain('customEndpoints: gw=http://gw.example:4000/v1 [file]')
    expect(t).toContain('contextWindows: My-Model=64000 [file]')
    expect(t).toContain('autoModeClassifier: on [file]')
  })

  test('a non-empty settings list wins over the file and is labelled settings', () => {
    const t = show({ openrouterProviders: ['deepinfra/fp8'], customEndpoints: ['a=http://a.example/v1'] }, loaded({ openrouterProviders: ['amazon'], customEndpoints: ['b=http://b.example/v1'], contextWindows: ['m=1000'] }))
    expect(t).toContain('openrouterProviders: only deepinfra/fp8 [settings]')
    expect(t).toContain('customEndpoints: a=http://a.example/v1 [settings]')
    expect(t).toContain('contextWindows: m=1000 [file]')
    expect(t).not.toContain('amazon')
    expect(t).not.toContain('b.example')
  })

  test('a settings string for customEndpoints / contextWindows is labelled settings, with its skipped count', () => {
    const t = show({ contextWindows: 'probe-model=100000, bad', customEndpoints: 'gw=http://gw.example/v1' }, loaded({ customEndpoints: ['b=http://b.example/v1'], contextWindows: ['m=1000'] }))
    expect(t).toContain('customEndpoints: gw=http://gw.example/v1 [settings]')
    expect(t).toContain('contextWindows: probe-model=100000 [settings] (1 entry skipped)')
    expect(t).not.toContain('b.example')
  })

  test('a blank or separator-only settings string does not count: the file is the source', () => {
    const t = show({ contextWindows: ' , ,\n', customEndpoints: '  \n ' }, loaded({ customEndpoints: ['b=http://b.example/v1'], contextWindows: ['m=1000'] }))
    expect(t).toContain('customEndpoints: b=http://b.example/v1 [file]')
    expect(t).toContain('contextWindows: m=1000 [file]')
  })

  test('classifier: settings false with file true stays off, source settings', () => {
    const t = show({ autoModeClassifier: false }, loaded({ autoModeClassifier: true }))
    expect(t).toContain('autoModeClassifier: off [settings]')
  })

  test('classifier: file false with settings true is off, source file', () => {
    const t = show({ autoModeClassifier: true }, loaded({ autoModeClassifier: false }))
    expect(t).toContain('autoModeClassifier: off [file]')
  })

  test('classifier: a bad file turns it off, source file', () => {
    const f = Object.assign(newConfigFile(), { resolved: true, path: PATH, status: 'error', error: 'invalid JSON' })
    const t = show({}, f)
    expect(t).toContain(`config file: ${PATH} (error: invalid JSON)`)
    expect(t).toContain('autoModeClassifier: off [file]')
    expect(t).toContain('openrouterProviders: undetermined (config file unreadable)')
  })

  test('dropped entries are counted, never quoted; a credentialed URL is not shown', () => {
    const t = show({}, loaded({ customEndpoints: ['gw=https://user:hunter2pw@gw.example/v1', 'ok=http://ok.example/v1', 'nonsense'], contextWindows: ['bad=NaN'], openrouterProviders: ['amazon', 'NOT!A!SLUG'] }))
    expect(t).toContain('customEndpoints: ok=http://ok.example/v1 [file] (2 entries skipped)')
    expect(t).toContain('contextWindows: none [file] (1 entry skipped)')
    expect(t).toContain('openrouterProviders: only amazon [file] (1 entry skipped)')
    for (const bad of ['hunter2pw', 'user:', 'nonsense', 'NaN', 'NOT!A!SLUG']) expect(t).not.toContain(bad)
  })

  test('a configured key never appears', () => {
    const KEY = 'ORKEYvalue6789mnop'
    const env: EnvPart = { keys: { openrouter: KEY }, customKeys: new Map([['gw', 'GWKEYvaluecdefmnop']]), rawKeys: [KEY, 'GWKEYvaluecdefmnop'], warnings: [] }
    const t = show({}, loaded({ customEndpoints: ['gw=http://gw.example/v1'], openrouterProviders: [KEY.toUpperCase(), 'amazon'] }), env)
    expect(t).toContain('openrouterProviders: only amazon [file] (1 entry skipped)')
    expect(t.toLowerCase()).not.toContain(KEY.toLowerCase())
    expect(t).not.toContain('GWKEYvaluecdefmnop')
  })

  test('a key that was read but is not in use never appears either', () => {
    const SHADOWED = 'ENVKEYshadowed4321'
    const env: EnvPart = { keys: { openrouter: 'ORKEYvalue6789mnop' }, customKeys: new Map(), rawKeys: ['ORKEYvalue6789mnop', SHADOWED], warnings: [] }
    const t = show({}, loaded({ contextWindows: [`${SHADOWED}=1000`] }), env)
    expect(t).toContain('contextWindows: [redacted]=1000 [file]')
    expect(t).not.toContain(SHADOWED)
  })
})

// set / unset: a fresh read, an edit of the raw object, one write, then the
// refreshed state. The I/O is injected, so no file system is involved.

const KEY = 'ORKEYvalue6789mnop'
const KEYED: EnvPart = { keys: { openrouter: KEY }, customKeys: new Map(), rawKeys: [KEY], warnings: [] }

type Disk = { text?: string; statErr?: unknown; kind?: string; size?: number; readErr?: unknown; existsAnyway?: boolean; writeErr?: unknown; stale?: boolean; refreshErr?: unknown }

function rig(disk: Disk = {}, options: Record<string, any> = {}, env: EnvPart = ENVPART, pathArg: string | null = PATH) {
  const path = pathArg ?? undefined
  const writes: { path: string; text: string }[] = []
  const calls = { refresh: 0 }
  const io: ConfigIO = {
    stat: async () => {
      if (disk.statErr) throw disk.statErr
      if (disk.text === undefined) throw Object.assign(new Error('stat failed: ENOENT'), { code: 'ENOENT' })
      return { kind: disk.kind ?? 'file', size: disk.size ?? disk.text.length }
    },
    exists: async () => disk.text !== undefined || !!disk.existsAnyway,
    read: async () => {
      if (disk.readErr) throw disk.readErr
      return disk.text
    },
    write: async (p, text) => {
      if (disk.writeErr) throw disk.writeErr
      writes.push({ path: p, text })
      disk.text = text
    },
  }
  const file = Object.assign(newConfigFile(), { resolved: true, path, status: 'missing' }) as ConfigFile
  const current = (): Config => {
    const f = newConfigFile()
    if (disk.text === undefined) Object.assign(f, { resolved: true, path, status: 'missing' })
    else {
      const parsed = parseConfigFile(disk.text)
      Object.assign(f, parsed.ok ? { resolved: true, path, status: 'loaded', mtimeMs: 1, good: parsed.values } : { resolved: true, path, status: 'error', error: parsed.error })
    }
    Object.assign(file, f)
    return buildConfig(env, options, file)
  }
  const view: ConfigView = {
    options,
    file,
    io,
    refresh: async () => {
      calls.refresh++
      if (disk.refreshErr) throw disk.refreshErr
      return { cfg: current(), fresh: !disk.stale }
    },
  }
  const run = async (rest: string) => configCommandText(rest, current(), view)
  return { run, writes, disk, calls, view }
}

describe('config set / unset', () => {
  test('set openrouterProviders amazon on a missing file writes the file and shows the new state', async () => {
    const r = rig()
    const t = await r.run('set openrouterProviders amazon')
    expect(r.writes.length).toBe(1)
    expect(r.writes[0]!.path).toBe(PATH)
    expect(JSON.parse(r.writes[0]!.text)).toEqual({ openrouterProviders: ['amazon'] })
    expect(r.writes[0]!.text).toBe('{\n  "openrouterProviders": [\n    "amazon"\n  ]\n}\n')
    expect(r.calls.refresh).toBe(1)
    expect(t).toContain('openrouterProviders: only amazon [file]')
  })

  test('slugs may be comma- or space-separated and are written normalized', async () => {
    const r = rig()
    await r.run('set openrouterProviders Amazon, zai  deepinfra/fp8')
    expect(JSON.parse(r.writes[0]!.text)).toEqual({ openrouterProviders: ['amazon', 'z-ai', 'deepinfra/fp8'] })
  })

  test('an existing file keeps its other and unknown fields; the edited field is replaced', async () => {
    const r = rig({ text: JSON.stringify({ contextWindows: ['m=1000'], somethingNew: { a: 1 }, openrouterProviders: ['old'] }) })
    await r.run('set openrouterProviders amazon')
    expect(JSON.parse(r.writes[0]!.text)).toEqual({ contextWindows: ['m=1000'], somethingNew: { a: 1 }, openrouterProviders: ['amazon'] })
  })

  test('unset removes the field and keeps the rest', async () => {
    const r = rig({ text: JSON.stringify({ contextWindows: ['m=1000'], openrouterProviders: ['amazon'] }) })
    const t = await r.run('unset openrouterProviders')
    expect(JSON.parse(r.writes[0]!.text)).toEqual({ contextWindows: ['m=1000'] })
    expect(t).toContain('openrouterProviders: none (no provider restriction) [default]')
  })

  test('unset of a field the file does not hold, or of a missing file, writes nothing', async () => {
    const a = rig({ text: JSON.stringify({ contextWindows: ['m=1000'] }) })
    expect(await a.run('unset openrouterProviders')).toContain('not set')
    expect(a.writes.length).toBe(0)
    const b = rig()
    expect(await b.run('unset autoModeClassifier')).toContain('not set')
    expect(b.writes.length).toBe(0)
  })

  test('URL and model id keep their case; subcommand and field name are matched case-insensitively', async () => {
    const r = rig()
    await r.run('SET CustomEndpoints Gw=http://GW.Example:4000/V1/')
    await r.run('Set CONTEXTWINDOWS My-Model_X=64000, Other/Model=1000')
    expect(JSON.parse(r.writes[1]!.text)).toEqual({ customEndpoints: ['Gw=http://GW.Example:4000/V1/'], contextWindows: ['My-Model_X=64000', 'Other/Model=1000'] })
    const t = await r.run('set customendpoints Gw=http://GW.Example:4000/V1/')
    expect(t).toContain('Gw=http://GW.Example:4000/V1 [file]')
  })

  test('show prints openrouterModels with its source', () => {
    const none = show({}, missing())
    expect(none).toContain('openrouterModels: none (no model restriction) [default]')
    const f = show({}, loaded({ openrouterModels: [' Amazon ', 'Meta-Llama/Llama-3'] }))
    expect(f).toContain('openrouterModels: only amazon, meta-llama/llama-3 [file]')
    const s = show({ openrouterModels: 'amazon, meta-llama' }, loaded({ openrouterModels: ['x'] }))
    expect(s).toContain('openrouterModels: only amazon, meta-llama [settings]')
    const bad = show({}, loaded({ openrouterModels: ['NOT!MODEL', 'amazon'] }))
    expect(bad).toContain('openrouterModels: only amazon [file] (1 entry skipped)')
  })

  test('set openrouterModels writes a normalized list; unset removes it', async () => {
    const r = rig()
    const t = await r.run('set openrouterModels Amazon, meta-llama  Amazon/Ergo-1.0')
    expect(JSON.parse(r.writes[0]!.text)).toEqual({ openrouterModels: ['amazon', 'meta-llama', 'amazon/ergo-1.0'] })
    expect(t).toContain('openrouterModels: only amazon, meta-llama, amazon/ergo-1.0 [file]')
    const u = await r.run('unset openrouterModels')
    expect(JSON.parse(r.writes[1]!.text)).toEqual({})
    expect(u).toContain('openrouterModels: none (no model restriction) [default]')
  })

  test('set openrouterModels refuses an invalid entry or an empty list without echo', async () => {
    const r = rig()
    const bad = await r.run('set openrouterModels amazon, bad!entry$')
    expect(bad).toContain('config set refused')
    expect(bad).not.toContain('bad!entry')
    expect(await r.run('set openrouterModels ,, ,')).toContain('empty')
    expect(await r.run('set openrouterModels a/b/c')).toContain('config set refused')
    expect(r.writes.length).toBe(0)
  })

  test('set openrouterProviders with two space-separated slugs writes two slugs', async () => {
    const r = rig()
    await r.run('set openrouterProviders amazon-bedrock amazon-nova')
    expect(JSON.parse(r.writes[0]!.text)).toEqual({ openrouterProviders: ['amazon-bedrock', 'amazon-nova'] })
  })

  test('settings note for openrouterModels, from a string setting too', async () => {
    const r = rig({}, { openrouterModels: ['deepinfra'] })
    expect(await r.run('set openrouterModels amazon')).toContain('settings hold a non-empty openrouterModels; it wins over the file')
    const s = rig({}, { openrouterModels: 'deepinfra' })
    expect(await s.run('set openrouterModels amazon')).toContain('it wins over the file')
    const n = rig({}, { openrouterProviders: ['deepinfra'] })
    expect(await n.run('set openrouterModels amazon')).not.toContain('it wins over the file')
  })

  test('autoModeClassifier takes true or false as a boolean', async () => {
    const r = rig()
    await r.run('set autoModeClassifier FALSE')
    expect(JSON.parse(r.writes[0]!.text)).toEqual({ autoModeClassifier: false })
    const t = await r.run('set autoModeClassifier true')
    expect(JSON.parse(r.writes[1]!.text)).toEqual({ autoModeClassifier: true })
    expect(t).toContain('autoModeClassifier: on [file]')
  })

  test('refusals about the file: nothing is written', async () => {
    const err = (code: string) => Object.assign(new Error(`x failed: ${code}`), { code })
    const cases: [string, Disk, string | null, RegExp][] = [
      ['path undefined', {}, null, /neither CLAUDE_CONFIG_DIR nor HOME/],
      ['stat error', { text: '{}', statErr: err('EACCES') }, PATH, /cannot stat the file \(EACCES\)/],
      ['ENOENT that exists denies', { statErr: err('ENOENT'), existsAnyway: true }, PATH, /cannot stat the file/],
      ['not a file', { text: '{}', kind: 'directory' }, PATH, /not a regular file/],
      ['too big', { text: '{}', size: CONFIG_FILE_MAX_BYTES + 1 }, PATH, /over 4 MiB/],
      ['unreadable', { text: '{}', readErr: err('EACCES') }, PATH, /unreadable \(EACCES\)/],
      ['not JSON', { text: '{ nope' }, PATH, /invalid JSON/],
      ['empty file', { text: '' }, PATH, /invalid JSON/],
      ['not an object', { text: '[1]' }, PATH, /expected a JSON object/],
    ]
    for (const [name, disk, path, re] of cases) {
      const r = rig(disk, {}, ENVPART, path)
      const t = await r.run('set openrouterProviders amazon')
      expect(t, name).toMatch(re)
      expect(r.writes.length, name).toBe(0)
      const u = await r.run('unset openrouterProviders')
      expect(u, name).toMatch(re)
      expect(r.writes.length, name).toBe(0)
    }
  })

  test('refusals about the field or the value: nothing is written, the value is never echoed', async () => {
    const GWKEY = 'GWKEYvaluecdefmnop'
    const env: EnvPart = { keys: { openrouter: KEY }, customKeys: new Map([['gw', GWKEY]]), rawKeys: [KEY, GWKEY], warnings: [] }
    const cases: [string, RegExp, string[]][] = [
      ['set openaiApiKey sk-secretvalue1', /keys are never stored/, ['sk-secretvalue1']],
      ['set OPENROUTERAPIKEY sk-secretvalue2', /keys are never stored/, ['sk-secretvalue2']],
      ['unset zaiApiKey', /keys are never stored/, []],
      ['set whatever sk-secretvalue3', /unknown field/, ['sk-secretvalue3', 'whatever']],
      [`set ${KEY} x`, /unknown field/, [KEY]],
      [`set openrouterProviders amazon ${KEY.toLowerCase()}`, /configured API key/, [KEY]],
      [`set openrouterProviders pre${KEY.toUpperCase()}post`, /configured API key/, [KEY]],
      [`set customEndpoints gw=http://gw.example/v1?k=${GWKEY.toLowerCase()}`, /configured API key/, [GWKEY]],
      [`set contextWindows ${KEY}=5000`, /configured API key/, [KEY]],
      ['set openrouterProviders good bad!slug', /1 entry is not a valid provider slug/, ['bad!slug']],
      ['set openrouterProviders', /usage/, []],
      ['set openrouterProviders , ,', /empty; use unset/, []],
      ['set customEndpoints gw=https://user:hunter2pw@gw.example/v1', /credentials in the URL/, ['hunter2pw']],
      ['set customEndpoints nonsense-entry', /expected name=http\(s\):\/\/url/, ['nonsense-entry']],
      ['set contextWindows m=abc', /expected model=tokens/, ['m=abc']],
      ['set contextWindows m=0', /expected model=tokens/, []],
      ['set contextWindows openai:gpt-5=400000 xai:grok-4=100', /entry 1: a model id has no spaces; separate entries with commas/, ['grok-4']],
      ['set contextWindows a=1, b=2 c=3', /entry 2: a model id has no spaces/, ['c=3']],
      ['set contextWindows sk-abcdefgh12345678XYZ=1000', /looks like an API key/, ['sk-abcdefgh12345678XYZ']],
      ['set openrouterProviders amazon sk-proj-abcdefgh12345678', /looks like an API key/, ['sk-proj-abcdefgh12345678']],
      ['set customEndpoints x=https://h.test/v1?api_key=SECRETVALUE123', /entry 1: a query string or fragment in the URL is not allowed/, ['SECRETVALUE123']],
      ['set customEndpoints a=http://a.example/v1, x=https://h.test/v1#SECRETVALUE456', /entry 2: a query string or fragment in the URL is not allowed/, ['SECRETVALUE456']],
      ['set autoModeClassifier maybe', /expected true or false/, ['maybe']],
      ['set autoModeClassifier', /usage/, []],
      ['unset', /usage/, []],
      ['unset openrouterProviders extra', /usage/, ['extra']],
      ['frobnicate openrouterProviders x', /usage/, ['frobnicate']],
    ]
    for (const [cmd, re, leaks] of cases) {
      const r = rig({ text: JSON.stringify({ contextWindows: ['m=1000'] }) }, {}, env)
      const t = await r.run(cmd)
      expect(t, cmd).toMatch(re)
      expect(r.writes.length, cmd).toBe(0)
      for (const l of leaks) expect(t.toLowerCase(), cmd).not.toContain(l.toLowerCase())
    }
  })

  test('an existing key field in the file does not block editing another field', async () => {
    const r = rig({ text: JSON.stringify({ openaiApiKey: 'x', unknownThing: 1 }) })
    await r.run('set openrouterProviders amazon')
    expect(r.writes.length).toBe(1)
    expect(JSON.parse(r.writes[0]!.text)).toEqual({ openaiApiKey: 'x', unknownThing: 1, openrouterProviders: ['amazon'] })
  })

  test('a failing write is reported by its code only; the state is refreshed', async () => {
    const r = rig({ text: '{}', writeErr: Object.assign(new Error(`failed: EACCES ${KEY}`), { code: 'EACCES' }) }, {}, KEYED)
    const t = await r.run('set openrouterProviders amazon')
    expect(t).toContain('could not write the file (EACCES)')
    expect(t).not.toContain(KEY)
    expect(r.calls.refresh).toBe(1)
  })

  test('a refresh that did not finish, or failed, is said in the reply; a finished one is not', async () => {
    const STALE = 'the config file check did not finish in time'
    const a = rig({ text: '{}', stale: true })
    const t = await a.run('set openrouterProviders amazon')
    expect(a.writes.length).toBe(1)
    expect(t).toContain(`openrouterProviders written to ${PATH}`)
    expect(t).toContain(STALE)
    const b = rig({ text: JSON.stringify({ openrouterProviders: ['amazon'] }), refreshErr: new Error('boom') })
    expect(await b.run('unset openrouterProviders')).toContain(STALE)
    const c = rig({ text: '{}', stale: true, writeErr: Object.assign(new Error('failed'), { code: 'EACCES' }) })
    expect(await c.run('set openrouterProviders amazon')).toContain(STALE)
    const d = rig({ text: '{}' })
    expect(await d.run('set openrouterProviders amazon')).not.toContain(STALE)
  })

  test('settings note for customEndpoints and contextWindows from a string setting', async () => {
    const r = rig({}, { customEndpoints: 'a=http://a.example/v1', contextWindows: 'probe-model=100000' })
    expect(await r.run('set customEndpoints b=http://b.example/v1')).toContain('settings hold a non-empty customEndpoints; it wins over the file')
    expect(await r.run('set contextWindows m=1000')).toContain('settings hold a non-empty contextWindows; it wins over the file')
    const n = rig({}, { customEndpoints: ' ', contextWindows: ', ,' })
    expect(await n.run('set customEndpoints b=http://b.example/v1')).not.toContain('it wins over the file')
    expect(await n.run('set contextWindows m=1000')).not.toContain('it wins over the file')
  })

  test('settings note: a non-empty settings list wins over the file', async () => {
    const r = rig({}, { openrouterProviders: ['deepinfra'], customEndpoints: ['a=http://a.example/v1'] })
    expect(await r.run('set openrouterProviders amazon')).toContain('settings hold a non-empty openrouterProviders; it wins over the file')
    expect(await r.run('set customEndpoints b=http://b.example/v1')).toContain('settings hold a non-empty customEndpoints; it wins over the file')
    expect(await r.run('set contextWindows m=1000')).not.toContain('it wins over the file')
  })

  test('classifier note: settings false stays off; file false is off whatever the settings say', async () => {
    const a = rig({}, { autoModeClassifier: false })
    const on = await a.run('set autoModeClassifier true')
    expect(on).toContain('autoModeClassifier: off [settings]')
    expect(on).toContain('settings say false, so the classifier stays off')
    const b = rig({}, { autoModeClassifier: true })
    const off = await b.run('set autoModeClassifier false')
    expect(off).toContain('autoModeClassifier: off [file]')
    expect(off).toContain('off whatever the settings say')
    const c = rig({ text: JSON.stringify({ autoModeClassifier: true }) }, {})
    expect(await c.run('set autoModeClassifier true')).not.toContain('stays off')
  })
})
