import { describe, expect, test } from 'claude-code/testing'
import { configShowText } from './config-edit.ts'
import { buildConfig, newConfigFile, parseConfigFile, type ConfigFile, type EnvPart } from './config.ts'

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
    const t = show({}, loaded({ customEndpoints: ['gw=https://user:hunter2pw@gw.example/v1', 'ok=http://ok.example/v1', 'nonsense'], contextWindows: ['bad=NaN'], openrouterProviders: ['amazon', 'NOT A SLUG!'] }))
    expect(t).toContain('customEndpoints: ok=http://ok.example/v1 [file] (2 entries skipped)')
    expect(t).toContain('contextWindows: none [file] (1 entry skipped)')
    expect(t).toContain('openrouterProviders: only amazon [file] (1 entry skipped)')
    for (const bad of ['hunter2pw', 'user:', 'nonsense', 'NaN', 'NOT A SLUG']) expect(t).not.toContain(bad)
  })

  test('a configured key never appears', () => {
    const KEY = 'ORKEYvalue6789mnop'
    const env: EnvPart = { keys: { openrouter: KEY }, customKeys: new Map([['gw', 'GWKEYvaluecdefmnop']]), rawKeys: [KEY, 'GWKEYvaluecdefmnop'], warnings: [] }
    const t = show({}, loaded({ customEndpoints: ['gw=http://gw.example/v1'], openrouterProviders: [KEY.toUpperCase(), 'amazon'] }), env)
    expect(t).toContain('openrouterProviders: only amazon [file] (1 entry skipped)')
    expect(t.toLowerCase()).not.toContain(KEY.toLowerCase())
    expect(t).not.toContain('GWKEYvaluecdefmnop')
  })
})
