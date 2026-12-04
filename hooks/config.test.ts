import { describe, expect, test } from 'claude-code/testing'
import {
  CONFIG_FILE_MAX_BYTES,
  autoModeClassifierOf,
  buildConfig,
  classifierOn,
  loadConfig,
  loadEnv,
  missingKeyMessage,
  modelAllowed,
  newConfigFile,
  parseConfigFile,
  refreshWithin,
  reloadFileIfChanged,
  secretsOf,
  splitList,
  withFileUnchecked,
  type ConfigFile,
  type OpenRouterModelFilter,
} from './config.ts'
import { providerSend } from './answer.ts'
import { provider } from '../tests/harness.ts'

// A stand-in for `$` that holds only `env`: touching any other noun throws,
// which proves config comes from options + env alone. (The test kit's `$` is
// the engine's and has no `env` noun, so `mock.env` cannot be used here.)
function fakeEnv(vars: Record<string, string>): any {
  const env = { get: async (name: string) => vars[name] }
  return new Proxy({ env }, {
    get(target, prop) {
      if (prop === 'env') return target.env
      if (prop === 'then') return undefined
      throw new Error(`unexpected read of $.${String(prop)}`)
    },
  })
}

const EMPTY = { openaiApiKey: '', anthropicApiKey: '', zaiApiKey: '', xaiApiKey: '', customEndpoints: [], contextWindows: [] }

describe('loadConfig', () => {
  test('env only', async () => {
    const c = await loadConfig(fakeEnv({ OPENAI_API_KEY: 'env-oa', ROUTER_ANTHROPIC_API_KEY: 'env-an', ZAI_API_KEY: 'env-zai' }), EMPTY)
    expect(c.keys).toEqual({ openai: 'env-oa', anthropic: 'env-an', zai: 'env-zai' })
    expect(c.warnings).toEqual([])
  })

  test('xAI key from XAI_API_KEY env', async () => {
    const c = await loadConfig(fakeEnv({ XAI_API_KEY: 'env-xai' }), EMPTY)
    expect(c.keys.xai).toBe('env-xai')
    expect(c.warnings).toEqual([])
  })

  test('xAI key: the xaiApiKey option wins over XAI_API_KEY', async () => {
    const c = await loadConfig(fakeEnv({ XAI_API_KEY: 'env-xai' }), { ...EMPTY, xaiApiKey: 'cfg-xai' })
    expect(c.keys.xai).toBe('cfg-xai')
  })

  test('OpenRouter key from OPENROUTER_API_KEY env', async () => {
    const c = await loadConfig(fakeEnv({ OPENROUTER_API_KEY: 'env-or' }), EMPTY)
    expect(c.keys.openrouter).toBe('env-or')
    expect(c.warnings).toEqual([])
  })

  test('OpenRouter key: the openrouterApiKey option wins over OPENROUTER_API_KEY', async () => {
    const c = await loadConfig(fakeEnv({ OPENROUTER_API_KEY: 'env-or' }), { ...EMPTY, openrouterApiKey: 'cfg-or' })
    expect(c.keys.openrouter).toBe('cfg-or')
  })

  test('no xAI key when neither the option nor the env is set', async () => {
    const c = await loadConfig(fakeEnv({}), EMPTY)
    expect(c.keys.xai).toBe(undefined)
  })

  test('/config only', async () => {
    const c = await loadConfig(fakeEnv({}), { ...EMPTY, openaiApiKey: 'cfg-oa', anthropicApiKey: 'cfg-an', zaiApiKey: 'cfg-zai' })
    expect(c.keys).toEqual({ openai: 'cfg-oa', anthropic: 'cfg-an', zai: 'cfg-zai' })
  })

  test('both: /config wins over env', async () => {
    const c = await loadConfig(fakeEnv({ OPENAI_API_KEY: 'env-oa', ZAI_API_KEY: 'env-zai' }), { ...EMPTY, openaiApiKey: 'cfg-oa' })
    expect(c.keys.openai).toBe('cfg-oa')
    expect(c.keys.zai).toBe('env-zai')
    expect(c.keys.anthropic).toBe(undefined)
  })

  test('ANTHROPIC_API_KEY is not used for anthropic:', async () => {
    const c = await loadConfig(fakeEnv({ ANTHROPIC_API_KEY: 'nope' }), EMPTY)
    expect(c.keys.anthropic).toBe(undefined)
  })

  test('custom endpoint name=url', async () => {
    const c = await loadConfig(fakeEnv({}), { ...EMPTY, customEndpoints: ['mygw=http://gateway.example.internal:4000/v1', 'local=http://localhost:11434/v1/'] })
    expect(c.custom.get('mygw')).toEqual({ url: 'http://gateway.example.internal:4000/v1', key: undefined })
    expect(c.custom.get('local')?.url).toBe('http://localhost:11434/v1')
    expect(c.warnings).toEqual([])
  })

  test('custom endpoint key from ROUTER_CUSTOM_API_KEYS', async () => {
    const c = await loadConfig(fakeEnv({ ROUTER_CUSTOM_API_KEYS: 'mygw=sk-gw, other=sk-o' }), { ...EMPTY, customEndpoints: ['mygw=https://gw.example/v1', 'local=http://localhost:1/v1'] })
    expect(c.custom.get('mygw')?.key).toBe('sk-gw')
    expect(c.custom.get('local')?.key).toBe(undefined)
  })

  test('empty customEndpoints list gives no custom endpoints', async () => {
    const c = await loadConfig(fakeEnv({}), EMPTY)
    expect(c.custom.size).toBe(0)
    expect(c.warnings).toEqual([])
  })

  test('malformed entries are skipped with a warning naming the field, never the value', async () => {
    const c = await loadConfig(fakeEnv({}), {
      ...EMPTY,
      customEndpoints: ['nourl', 'bad name=http://x', 'ftp=ftp://x', 'ok=https://ok.example/v1', '=http://x'],
    })
    expect([...c.custom.keys()]).toEqual(['ok'])
    expect(c.warnings.length).toBe(4)
    for (const w of c.warnings) {
      expect(w).toContain('customEndpoints')
      expect(w.includes('ftp://x')).toBe(false)
    }
  })

  test('a custom endpoint URL with credentials (user:pass@) is skipped; the warning never echoes them', async () => {
    const c = await loadConfig(fakeEnv({}), { ...EMPTY, customEndpoints: ['gw=https://user:pass-secret-1@gw.example/v1', 'ok=https://ok.example/v1/@path'] })
    expect([...c.custom.keys()]).toEqual(['ok'])
    expect(c.warnings.length).toBe(1)
    expect(c.warnings[0]).toContain('customEndpoints entry 1')
    expect(c.warnings[0]).toContain('ROUTER_CUSTOM_API_KEYS')
    expect(c.warnings[0]).not.toContain('pass-secret')
  })

  test('secretsOf lists every configured key once, built-in and custom', async () => {
    const c = await loadConfig(fakeEnv({ OPENAI_API_KEY: 'env-oa', ROUTER_CUSTOM_API_KEYS: 'gw=sk-gw' }), { ...EMPTY, zaiApiKey: 'cfg-za', customEndpoints: ['gw=https://gw.example/v1', 'local=http://localhost:1/v1'] })
    expect(secretsOf(c).sort()).toEqual(['cfg-za', 'env-oa', 'sk-gw'])
  })

  test('malformed ROUTER_CUSTOM_API_KEYS entry warns without echoing the key', async () => {
    const c = await loadConfig(fakeEnv({ ROUTER_CUSTOM_API_KEYS: 'sk-secret-without-name' }), EMPTY)
    expect(c.warnings.length).toBe(1)
    expect(c.warnings[0]).toContain('ROUTER_CUSTOM_API_KEYS')
    expect(c.warnings[0]!.includes('sk-secret')).toBe(false)
  })

  test('context windows: model=tokens entries', async () => {
    const c = await loadConfig(fakeEnv({}), { ...EMPTY, contextWindows: ['openai:my-model=64000', 'custom:gw:llama=8192'] })
    expect(c.contextWindows.get('openai:my-model')).toBe(64000)
    expect(c.contextWindows.get('custom:gw:llama')).toBe(8192)
    // Only the entries: built-in windows live in limits.ts.
    expect(c.contextWindows.size).toBe(2)
  })

  test('invalid contextWindows entry warns naming the field', async () => {
    const c = await loadConfig(fakeEnv({}), { ...EMPTY, contextWindows: ['m=abc', 'nomodel', 'z=-5'] })
    expect(c.warnings.length).toBe(3)
    for (const w of c.warnings) expect(w).toContain('contextWindows')
  })

  test('missing options (plugin loaded without userConfig) do not crash', async () => {
    const c = await loadConfig(fakeEnv({}), {})
    expect(c.keys).toEqual({})
    expect(c.custom.size).toBe(0)
  })

  test('config comes only from options + env: no other $ reads', async () => {
    const c = await loadConfig(fakeEnv({ OPENAI_API_KEY: 'env-oa' }), { ...EMPTY, customEndpoints: ['a=http://a/v1'], contextWindows: ['m=1'] })
    expect(c.keys.openai).toBe('env-oa')
    expect(c.custom.size).toBe(1)
  })
})

describe('autoModeClassifier option', () => {
  test('defaults to true when the option is absent', async () => {
    expect(autoModeClassifierOf({})).toBe(true)
    expect((await loadConfig(fakeEnv({}), EMPTY)).autoModeClassifier).toBe(true)
  })

  test('true and false as booleans (the declared userConfig type)', async () => {
    expect(autoModeClassifierOf({ autoModeClassifier: true })).toBe(true)
    expect(autoModeClassifierOf({ autoModeClassifier: false })).toBe(false)
    const c = await loadConfig(fakeEnv({}), { ...EMPTY, autoModeClassifier: false })
    expect(c.autoModeClassifier).toBe(false)
    expect(c.warnings).toEqual([])
  })

  test("the strings 'true' and 'false' are read as booleans", () => {
    expect(autoModeClassifierOf({ autoModeClassifier: 'true' })).toBe(true)
    expect(autoModeClassifierOf({ autoModeClassifier: 'false' })).toBe(false)
  })

  test('an unrecognized value turns the classifier off (the stricter choice) with a warning naming the field', async () => {
    for (const v of ['yes', 0, 1, ['true'], '']) {
      expect(autoModeClassifierOf({ autoModeClassifier: v as any })).toBe(false)
      const c = await loadConfig(fakeEnv({}), { ...EMPTY, autoModeClassifier: v as any })
      expect(c.autoModeClassifier).toBe(false)
      expect(c.warnings.length).toBe(1)
      expect(c.warnings[0]).toContain('autoModeClassifier')
    }
  })

  test('env does not set it: config comes from the option alone', async () => {
    const c = await loadConfig(fakeEnv({ AUTO_MODE_CLASSIFIER: 'false' }), EMPTY)
    expect(c.autoModeClassifier).toBe(true)
  })
})

// ---------------------------------------------------------------------------
// The plugin's own config file, `${CLAUDE_CONFIG_DIR or HOME/.claude}/provider-router.json`.

const HOME = '/home/tester'
const PATH = `${HOME}/.claude/provider-router.json`

// A fake `$` with env, an in-memory file system and a clock: `files` maps a
// path to its text and mtime (or `error`, a read that fails); every stat and
// read is counted. `clock.sleep` resolves at once unless `hangClock`.
function fakeFs(vars: Record<string, string> = { HOME }, files: Record<string, { text?: string; mtimeMs: number; size?: number; error?: string; kind?: string }> = {}, over: { hangStat?: boolean; hangClock?: boolean } = {}) {
  const calls = { stat: 0, read: 0, exists: 0, env: [] as string[] }
  const $ = {
    env: { get: async (n: string) => (calls.env.push(n), vars[n]) },
    fs: {
      stat: async (p: string): Promise<any> => {
        calls.stat++
        if (over.hangStat) return new Promise(() => undefined)
        const f = files[p]
        if (!f) throw Object.assign(new Error(`ENOENT: no such file ${p}`), { code: 'ENOENT' })
        return { kind: f.kind ?? 'file', size: f.size ?? (f.text ?? '').length, mtimeMs: f.mtimeMs, isLink: false }
      },
      exists: async (p: string) => (calls.exists++, p in files),
      read: async (p: string) => {
        calls.read++
        const f = files[p]
        if (!f) throw new Error('ENOENT')
        if (f.error) throw new Error(f.error)
        return f.text
      },
    },
    clock: { sleep: (_ms: number) => (over.hangClock ? new Promise<void>(() => undefined) : Promise.resolve()) },
  }
  return { $, calls, files }
}

const json = (v: unknown) => JSON.stringify(v)

async function fileConfig(text: string | undefined, options: Record<string, any> = EMPTY, vars: Record<string, string> = { HOME }) {
  const f = fakeFs(vars, text === undefined ? {} : { [PATH]: { text, mtimeMs: 1 } })
  const file = newConfigFile()
  await reloadFileIfChanged(f.$, file)
  return { cfg: await loadConfig(f.$, options, file), file, f }
}

describe('config file: merge with the options', () => {
  test('file only: lists and the classifier switch from the file', async () => {
    const { cfg } = await fileConfig(json({ customEndpoints: ['gw=https://gw.example/v1'], contextWindows: ['custom:gw:m=128000'], autoModeClassifier: true }), {})
    expect(cfg.custom.get('gw')?.url).toBe('https://gw.example/v1')
    expect(cfg.contextWindows.get('custom:gw:m')).toBe(128000)
    expect(cfg.autoModeClassifier).toBe(true)
    expect(cfg.warnings).toEqual([])
    expect(cfg.file).toEqual({ path: PATH, status: 'loaded' })
  })

  test('options only (no file): as without the file', async () => {
    const { cfg } = await fileConfig(undefined, { ...EMPTY, customEndpoints: ['a=http://a/v1'] })
    expect([...cfg.custom.keys()]).toEqual(['a'])
    expect(cfg.autoModeClassifier).toBe(true)
    expect(cfg.file).toEqual({ path: PATH, status: 'missing' })
  })

  test('a non-empty options list wins over the file', async () => {
    const { cfg } = await fileConfig(json({ customEndpoints: ['f=http://f/v1'], contextWindows: ['m=1'] }), { ...EMPTY, customEndpoints: ['o=http://o/v1'], contextWindows: ['n=2'] })
    expect([...cfg.custom.keys()]).toEqual(['o'])
    expect([...cfg.contextWindows.keys()]).toEqual(['n'])
  })

  test('the options default [] leaves the file list in place', async () => {
    const { cfg } = await fileConfig(json({ customEndpoints: ['f=http://f/v1'] }), { customEndpoints: [], contextWindows: [], autoModeClassifier: true })
    expect([...cfg.custom.keys()]).toEqual(['f'])
  })

  test('options default true + file false: off', async () => {
    const { cfg } = await fileConfig(json({ autoModeClassifier: false }), { ...EMPTY, autoModeClassifier: true })
    expect(cfg.autoModeClassifier).toBe(false)
  })

  test('file true + options false: off', async () => {
    const { cfg } = await fileConfig(json({ autoModeClassifier: true }), { ...EMPTY, autoModeClassifier: false })
    expect(cfg.autoModeClassifier).toBe(false)
  })

  test('an invalid value in either source: off, with a warning', async () => {
    for (const v of ['yes', 0, null, ['true']]) {
      const { cfg } = await fileConfig(json({ autoModeClassifier: v }), EMPTY)
      expect(cfg.autoModeClassifier).toBe(false)
      expect(cfg.warnings.some(w => w.includes('provider-router.json') && w.includes('autoModeClassifier'))).toBe(true)
    }
    const { cfg } = await fileConfig(json({ autoModeClassifier: true }), { ...EMPTY, autoModeClassifier: 'yes' })
    expect(cfg.autoModeClassifier).toBe(false)
  })

  test('a key field in the file is ignored with a warning that never echoes it', async () => {
    const { cfg } = await fileConfig(json({ openaiApiKey: 'FILEKEYvalue0001', zaiApiKey: 'FILEKEYvalue0002', someOtherApiKey: 'FILEKEYvalue0003' }), EMPTY)
    expect(cfg.keys).toEqual({})
    expect(cfg.warnings.length).toBe(3)
    expect(cfg.warnings.every(w => w.includes('ignored'))).toBe(true)
    expect(JSON.stringify([...cfg.warnings, cfg.file]).includes('FILEKEYvalue')).toBe(false)
  })

  test('an unknown field is a warning', async () => {
    const { cfg } = await fileConfig(json({ customEndpoint: ['x=http://x/v1'] }), EMPTY)
    expect(cfg.warnings.length).toBe(1)
    expect(cfg.warnings[0]).toContain('customEndpoint')
    expect(cfg.custom.size).toBe(0)
  })

  test('a field name that is not a plain name is never echoed; field warnings are capped', async () => {
    const names = ['sk-live-FILEKEYvalue0004', 'ZAI_API_KEY=FILEKEYvalue0005', 'FILEKEYvalue0006', `x${'a'.repeat(60)}`, 'FILEKEYvalue0007_apiKey']
    const { cfg } = await fileConfig(json(Object.fromEntries(names.map(n => [n, true]))), EMPTY)
    expect(cfg.warnings.length).toBe(names.length)
    expect(cfg.warnings.every(w => w.includes('a field') && w.includes('ignored'))).toBe(true)
    expect(JSON.stringify(cfg.warnings).includes('FILEKEYvalue')).toBe(false)
    expect(JSON.stringify(cfg.warnings).includes('a'.repeat(60))).toBe(false)
    const many = await fileConfig(json(Object.fromEntries(Array.from({ length: 1000 }, (_, i) => [`junk${String.fromCharCode(97 + (i % 26))}${i}`, 1]))), EMPTY)
    expect(many.cfg.warnings.length).toBe(11)
    expect(many.cfg.warnings[10]).toContain('990 more fields ignored')
  })

  test('a list field that is not a list is a warning, and ignored', async () => {
    const { cfg } = await fileConfig(json({ customEndpoints: 'gw=http://gw/v1' }), EMPTY)
    expect(cfg.custom.size).toBe(0)
    expect(cfg.warnings[0]).toContain('customEndpoints')
  })

  test('credentials in a file URL: skipped with a warning that never echoes them', async () => {
    const { cfg } = await fileConfig(json({ customEndpoints: ['gw=https://user:pass-secret-9@gw.example/v1', 'ok=https://ok.example/v1'] }), EMPTY)
    expect([...cfg.custom.keys()]).toEqual(['ok'])
    expect(cfg.warnings.length).toBe(1)
    expect(cfg.warnings[0]).toContain('provider-router.json customEndpoints entry 1')
    expect(cfg.warnings[0]).not.toContain('pass-secret')
  })

  test('custom endpoint keys for file endpoints come from ROUTER_CUSTOM_API_KEYS', async () => {
    const { cfg } = await fileConfig(json({ customEndpoints: ['gw=https://gw.example/v1'] }), EMPTY, { HOME, ROUTER_CUSTOM_API_KEYS: 'gw=sk-gw-file' })
    expect(cfg.custom.get('gw')?.key).toBe('sk-gw-file')
  })

  test('a file over 4 MiB is an error (not read): classifier off', async () => {
    const f = fakeFs({ HOME }, { [PATH]: { text: '{}', size: CONFIG_FILE_MAX_BYTES + 1, mtimeMs: 1 } })
    const file = newConfigFile()
    await reloadFileIfChanged(f.$, file)
    expect(file.status).toBe('error')
    expect(file.error).toContain('4 MiB')
    expect(f.calls.read).toBe(0)
    expect((await loadConfig(f.$, EMPTY, file)).autoModeClassifier).toBe(false)
  })

  test('invalid JSON, a non-object, an unreadable file, a directory: errors, classifier off, no file text in the error', async () => {
    for (const entry of [{ text: '{"autoModeClassifier": true, "x": SECRETTEXT' }, { text: '[1]' }, { text: 'null' }, { text: '{}', error: 'EACCES: permission denied' }, { text: '', kind: 'dir' }]) {
      const f = fakeFs({ HOME }, { [PATH]: { ...entry, mtimeMs: 1 } })
      const file = newConfigFile()
      await reloadFileIfChanged(f.$, file)
      expect(file.status).toBe('error')
      expect(String(file.error).includes('SECRETTEXT')).toBe(false)
      const c = await loadConfig(f.$, EMPTY, file)
      expect(c.autoModeClassifier).toBe(false)
      expect(c.file?.status).toBe('error')
    }
  })

  test('the path: CLAUDE_CONFIG_DIR wins over HOME; neither set is a missing file without any fs call', async () => {
    const a = fakeFs({ HOME, CLAUDE_CONFIG_DIR: '/cfg/dir/' }, { '/cfg/dir/provider-router.json': { text: json({ autoModeClassifier: false }), mtimeMs: 1 } })
    const fa = newConfigFile()
    await reloadFileIfChanged(a.$, fa)
    expect(fa.path).toBe('/cfg/dir/provider-router.json')
    expect(fa.status).toBe('loaded')
    const b = fakeFs({})
    const fb = newConfigFile()
    await reloadFileIfChanged(b.$, fb)
    expect(fb.status).toBe('missing')
    expect(b.calls.stat + b.calls.read + b.calls.exists).toBe(0)
    expect(classifierOn({}, fb)).toBe(true)
  })

  test('without a file state (loadConfig as before): options + env only', async () => {
    const c = await loadConfig(fakeEnv({}), EMPTY)
    expect(c.file).toBe(undefined)
    expect(c.autoModeClassifier).toBe(true)
  })
})

describe('config file: re-read rules', () => {
  test('a changed mtimeMs is re-read; an unchanged one is not', async () => {
    const f = fakeFs({ HOME }, { [PATH]: { text: json({ autoModeClassifier: true }), mtimeMs: 1 } })
    const file = newConfigFile()
    expect(await reloadFileIfChanged(f.$, file)).toBe(true)
    expect(await reloadFileIfChanged(f.$, file)).toBe(false)
    expect(f.calls.read).toBe(1)
    expect(f.calls.stat).toBe(2)
    f.files[PATH] = { text: json({ autoModeClassifier: false }), mtimeMs: 2 }
    expect(await reloadFileIfChanged(f.$, file)).toBe(true)
    expect(f.calls.read).toBe(2)
    expect(classifierOn({}, file)).toBe(false)
  })

  test('the path is resolved once per file state (env read once)', async () => {
    const f = fakeFs({ HOME })
    const file = newConfigFile()
    await reloadFileIfChanged(f.$, file)
    await reloadFileIfChanged(f.$, file)
    expect(f.calls.env.filter(n => n === 'HOME').length).toBe(1)
  })

  test('missing: options + env only; a file that goes missing drops its values', async () => {
    const f = fakeFs({ HOME }, { [PATH]: { text: json({ customEndpoints: ['f=http://f/v1'], autoModeClassifier: false }), mtimeMs: 1 } })
    const file = newConfigFile()
    await reloadFileIfChanged(f.$, file)
    expect((await loadConfig(f.$, EMPTY, file)).custom.size).toBe(1)
    delete f.files[PATH]
    expect(await reloadFileIfChanged(f.$, file)).toBe(true)
    const c = await loadConfig(f.$, EMPTY, file)
    expect(c.custom.size).toBe(0)
    expect(c.autoModeClassifier).toBe(true)
    expect(c.file?.status).toBe('missing')
  })

  test('bad at startup: options + env only, classifier off', async () => {
    const { cfg } = await fileConfig('not json', { ...EMPTY, customEndpoints: ['o=http://o/v1'] })
    expect([...cfg.custom.keys()]).toEqual(['o'])
    expect(cfg.autoModeClassifier).toBe(false)
    expect(cfg.file?.status).toBe('error')
  })

  test('bad later: the previous good values stay, classifier off until a good file is read', async () => {
    const f = fakeFs({ HOME }, { [PATH]: { text: json({ customEndpoints: ['f=http://f/v1'], autoModeClassifier: true }), mtimeMs: 1 } })
    const file = newConfigFile()
    await reloadFileIfChanged(f.$, file)
    f.files[PATH] = { text: '{ broken', mtimeMs: 2 }
    await reloadFileIfChanged(f.$, file)
    let c = await loadConfig(f.$, EMPTY, file)
    expect([...c.custom.keys()]).toEqual(['f'])
    expect(c.autoModeClassifier).toBe(false)
    expect(c.file?.status).toBe('error')
    f.files[PATH] = { text: json({ customEndpoints: ['g=http://g/v1'], autoModeClassifier: true }), mtimeMs: 3 }
    await reloadFileIfChanged(f.$, file)
    c = await loadConfig(f.$, EMPTY, file)
    expect([...c.custom.keys()]).toEqual(['g'])
    expect(c.autoModeClassifier).toBe(true)
  })

  test('a stat failure on a file that exists is an error (classifier off)', async () => {
    const f = fakeFs({ HOME }, { [PATH]: { text: '{}', mtimeMs: 1 } })
    f.$.fs.stat = async () => {
      throw new Error('EACCES')
    }
    const file = newConfigFile()
    await reloadFileIfChanged(f.$, file)
    expect(file.status).toBe('error')
    expect(classifierOn({}, file)).toBe(false)
  })

  // A file that vanished from view (`exists` false): how the stat failed decides.
  const vanished = async (err: unknown, vars: Record<string, string> = { HOME }) => {
    const path = `${vars.HOME}/.claude/provider-router.json`
    const f = fakeFs(vars, { [path]: { text: json({ openrouterProviders: ['openai'] }), mtimeMs: 1 } })
    const file = newConfigFile()
    await reloadFileIfChanged(f.$, file)
    expect(file.status).toBe('loaded')
    delete f.files[path]
    f.$.fs.stat = async () => {
      throw err
    }
    await reloadFileIfChanged(f.$, file)
    return { file, cfg: await loadConfig(f.$, EMPTY, file) }
  }

  test('a stat failure is a missing file only when it says ENOENT (the code, or the host message)', async () => {
    for (const err of [Object.assign(new Error('no such file'), { code: 'ENOENT' }), new Error(`$.fs.stat(${PATH}) failed: ENOENT`)]) {
      const { file, cfg } = await vanished(err)
      expect(file.status).toBe('missing')
      expect(file.good).toBeUndefined()
      expect(cfg.openrouterFilter).toEqual({ kind: 'none' })
      expect(cfg.autoModeClassifier).toBe(true)
    }
  })

  test('any other stat failure is an error even when exists() says false: filter undetermined, classifier off', async () => {
    const errors = [
      Object.assign(new Error('permission denied'), { code: 'EACCES' }),
      Object.assign(new Error('i/o error'), { code: 'EIO' }),
      // A code that is not ENOENT decides, whatever the message says.
      Object.assign(new Error('failed: ENOENT'), { code: 'EACCES' }),
      new Error(`$.fs.stat(${PATH}) failed: EACCES`),
      new Error('boom'),
      'not an error object',
      undefined,
    ]
    for (const err of errors) {
      const { file, cfg } = await vanished(err)
      expect(file.status).toBe('error')
      expect(String(file.error)).toContain('cannot stat it')
      // The last good version stays for the lists, but never decides the filter.
      expect(file.good).toBeDefined()
      expect(cfg.openrouterFilter.kind).toBe('undetermined')
      expect(cfg.autoModeClassifier).toBe(false)
    }
    expect((await vanished(Object.assign(new Error('x'), { code: 'EACCES' }))).file.error).toBe('cannot stat it (EACCES)')
  })

  test('ENOENT in the path alone does not make a stat failure a missing file', async () => {
    const home = '/home/ENOENT'
    const { file, cfg } = await vanished(new Error(`$.fs.stat(${home}/.claude/provider-router.json) failed: EACCES`), { HOME: home })
    expect(file.status).toBe('error')
    expect(cfg.openrouterFilter.kind).toBe('undetermined')
  })

  test('a stat that says ENOENT while exists() fails or says true is an error', async () => {
    for (const exists of [async () => true, async () => Promise.reject(new Error('refused'))]) {
      const f = fakeFs({ HOME }, {})
      f.$.fs.exists = exists as any
      const file = newConfigFile()
      await reloadFileIfChanged(f.$, file)
      expect(file.status).toBe('error')
      expect(classifierOn({}, file)).toBe(false)
    }
  })

  test('env keys are kept across a re-read: buildConfig over the same env part reads no env', async () => {
    const f = fakeFs({ HOME, OPENAI_API_KEY: 'env-oa' }, { [PATH]: { text: json({ contextWindows: ['m=1'] }), mtimeMs: 1 } })
    const file = newConfigFile()
    await reloadFileIfChanged(f.$, file)
    const envPart = await loadEnv(f.$, EMPTY)
    const before = f.calls.env.length
    f.files[PATH] = { text: json({ contextWindows: ['m=2'] }), mtimeMs: 2 }
    await reloadFileIfChanged(f.$, file)
    const c = buildConfig(envPart, EMPTY, file)
    expect(f.calls.env.length).toBe(before)
    expect(c.keys.openai).toBe('env-oa')
    expect(c.contextWindows.get('m')).toBe(2)
  })

  test('a never-read file state counts as off for the classifier (fail closed)', () => {
    expect(classifierOn({}, newConfigFile())).toBe(false)
    expect(classifierOn({})).toBe(true)
  })

  test('refreshWithin: a hung stat times out (false) and leaves the state as it was', async () => {
    const f = fakeFs({ HOME }, {}, { hangStat: true })
    const file: ConfigFile = newConfigFile()
    expect(await refreshWithin(f.$, file, 1000)).toBe(false)
    expect(file.status).toBe('unread')
  })

  test('refreshWithin: concurrent refreshes share one stat', async () => {
    const f = fakeFs({ HOME }, { [PATH]: { text: '{}', mtimeMs: 1 } }, { hangClock: true })
    const file = newConfigFile()
    await Promise.all([refreshWithin(f.$, file, 1000), refreshWithin(f.$, file, 1000)])
    expect(f.calls.stat).toBe(1)
    expect(file.status).toBe('loaded')
  })
})

describe('missingKeyMessage', () => {
  test('names the env variable and the /config field, never a value', async () => {
    expect(missingKeyMessage('openai')).toContain('OPENAI_API_KEY')
    expect(missingKeyMessage('openai')).toContain('openaiApiKey')
    expect(missingKeyMessage('anthropic')).toContain('ROUTER_ANTHROPIC_API_KEY')
    expect(missingKeyMessage('anthropic')).toContain('anthropicApiKey')
    expect(missingKeyMessage('zai')).toContain('ZAI_API_KEY')
    expect(missingKeyMessage('zai')).toContain('zaiApiKey')
    expect(missingKeyMessage('xai')).toContain('XAI_API_KEY')
    expect(missingKeyMessage('xai')).toContain('xaiApiKey')
    expect(missingKeyMessage('openrouter')).toContain('OPENROUTER_API_KEY')
    expect(missingKeyMessage('openrouter')).toContain('openrouterApiKey')
  })
})

describe('openrouterProviders filter', () => {
  const only = (...slugs: string[]) => ({ kind: 'only', slugs })
  const undetermined = (cfg: any) => {
    expect(cfg.openrouterFilter.kind).toBe('undetermined')
    expect(cfg.openrouterFilter.reason.length).toBeGreaterThan(0)
  }

  test('normalizes: trim, lowercase, zai -> z-ai, dedupe', async () => {
    const { cfg } = await fileConfig(undefined, { ...EMPTY, openrouterProviders: [' ZAI ', 'openai', 'anthropic', 'openai'] })
    expect(cfg.openrouterFilter).toEqual(only('z-ai', 'openai', 'anthropic'))
    expect(cfg.warnings).toEqual([])
  })

  test('an invalid entry among valid ones is dropped with a warning', async () => {
    const { cfg } = await fileConfig(undefined, { ...EMPTY, openrouterProviders: ['openai', 'bad!slug', 'x-ai'] })
    expect(cfg.openrouterFilter).toEqual(only('openai', 'x-ai'))
    expect(cfg.warnings).toEqual(['openrouterProviders entry 2 skipped: expected a provider slug like z-ai'])
  })

  test('slugs with variants and dots are kept', async () => {
    const { cfg } = await fileConfig(undefined, { ...EMPTY, openrouterProviders: ['deepinfra/fp8', 'google-vertex', 'a.b-c'] })
    expect(cfg.openrouterFilter).toEqual(only('deepinfra/fp8', 'google-vertex', 'a.b-c'))
  })

  test('the option wins over the file', async () => {
    const { cfg } = await fileConfig(json({ openrouterProviders: ['openai'] }), { ...EMPTY, openrouterProviders: ['zai'] })
    expect(cfg.openrouterFilter).toEqual(only('z-ai'))
  })

  test('none: absent everywhere, file missing, file without the field, file []', async () => {
    expect((await fileConfig(undefined, EMPTY)).cfg.openrouterFilter).toEqual({ kind: 'none' })
    expect((await fileConfig(undefined, { ...EMPTY, openrouterProviders: [] })).cfg.openrouterFilter).toEqual({ kind: 'none' })
    expect((await fileConfig(json({ contextWindows: [] }), EMPTY)).cfg.openrouterFilter).toEqual({ kind: 'none' })
    expect((await fileConfig(json({ openrouterProviders: [] }), EMPTY)).cfg.openrouterFilter).toEqual({ kind: 'none' })
  })

  test('no file tracked: none', async () => {
    const cfg = await loadConfig(fakeEnv({}), EMPTY)
    expect(cfg.openrouterFilter).toEqual({ kind: 'none' })
  })

  test('a valid file field gives only', async () => {
    const { cfg } = await fileConfig(json({ openrouterProviders: ['zai', 'OpenAI'] }), EMPTY)
    expect(cfg.openrouterFilter).toEqual(only('z-ai', 'openai'))
    expect(cfg.warnings).toEqual([])
  })

  test('file entry warnings name the file', async () => {
    const { cfg } = await fileConfig(json({ openrouterProviders: ['openai', 'No!Good'] }), EMPTY)
    expect(cfg.openrouterFilter).toEqual(only('openai'))
    expect(cfg.warnings).toEqual(['provider-router.json openrouterProviders entry 2 skipped: expected a provider slug like z-ai'])
  })

  test('fail closed: every option entry invalid', async () => {
    const { cfg } = await fileConfig(undefined, { ...EMPTY, openrouterProviders: ['!!', 'a!b'] })
    undetermined(cfg)
    expect((cfg.openrouterFilter as any).reason).toContain('openrouterProviders')
  })

  test('fail closed: non-string option items are invalid, never none', async () => {
    const { cfg } = await fileConfig(undefined, { ...EMPTY, openrouterProviders: [1] as any })
    undetermined(cfg)
  })

  test('fail closed: file unread and no option', () => {
    const cfg = buildConfig({ keys: {}, customKeys: new Map(), rawKeys: [], warnings: [] }, EMPTY, newConfigFile())
    undetermined(cfg)
    expect((cfg.openrouterFilter as any).reason).toContain('not read yet')
  })

  test('an option decides even while the file is unread', () => {
    const cfg = buildConfig({ keys: {}, customKeys: new Map(), rawKeys: [], warnings: [] }, { ...EMPTY, openrouterProviders: ['openai'] }, newConfigFile())
    expect(cfg.openrouterFilter).toEqual(only('openai'))
  })

  test('fail closed: file error with no good values', async () => {
    const { cfg } = await fileConfig('{ not json', EMPTY)
    undetermined(cfg)
    expect((cfg.openrouterFilter as any).reason).toContain('unreadable')
  })

  test('fail closed: file field not an array, stored raw by parseConfigFile', async () => {
    const parsed = parseConfigFile(json({ openrouterProviders: 'zai' }))
    expect(parsed.ok && parsed.values.fields.openrouterProviders).toBe('zai')
    const { cfg } = await fileConfig(json({ openrouterProviders: 'zai' }), EMPTY)
    undetermined(cfg)
    expect(cfg.warnings.some(w => w.includes('openrouterProviders') && w.includes('list'))).toBe(true)
    for (const v of [null, 5, {}, true]) undetermined((await fileConfig(json({ openrouterProviders: v }), EMPTY)).cfg)
  })

  test('fail closed: file field non-empty but every entry invalid, or non-string items only', async () => {
    undetermined((await fileConfig(json({ openrouterProviders: ['!!', ''] }), EMPTY)).cfg)
    undetermined((await fileConfig(json({ openrouterProviders: [1] }), EMPTY)).cfg)
  })

  test('fail closed: a bad file after a good one is undetermined, whatever the good version held', async () => {
    for (const good of [{ openrouterProviders: ['openai'] }, { contextWindows: [] }, { openrouterProviders: [] }]) {
      const f = fakeFs({ HOME }, { [PATH]: { text: json(good), mtimeMs: 1 } })
      const file = newConfigFile()
      await reloadFileIfChanged(f.$, file)
      expect((await loadConfig(f.$, EMPTY, file)).openrouterFilter.kind).not.toBe('undetermined')
      // E.g. a trailing comma typed while adding the field.
      f.files[PATH] = { text: '{ "openrouterProviders": ["zai"], }', mtimeMs: 2 }
      await reloadFileIfChanged(f.$, file)
      expect(file.status).toBe('error')
      expect(file.good).toBeDefined()
      const cfg = await loadConfig(f.$, EMPTY, file)
      undetermined(cfg)
      expect((cfg.openrouterFilter as any).reason).toContain('unreadable')
      // An option still decides.
      expect((await loadConfig(f.$, { ...EMPTY, openrouterProviders: ['x-ai'] }, file)).openrouterFilter).toEqual(only('x-ai'))
    }
  })

  test('a file that goes missing after a good one: none (deleting the file removes its filter)', async () => {
    const f = fakeFs({ HOME }, { [PATH]: { text: json({ openrouterProviders: ['openai'] }), mtimeMs: 1 } })
    const file = newConfigFile()
    await reloadFileIfChanged(f.$, file)
    delete f.files[PATH]
    await reloadFileIfChanged(f.$, file)
    expect(file.status).toBe('missing')
    expect((await loadConfig(f.$, EMPTY, file)).openrouterFilter).toEqual({ kind: 'none' })
  })

  test('fail closed: a file check that did not finish is undetermined unless a non-empty option decides', async () => {
    const env = { keys: {}, customKeys: new Map(), rawKeys: [], warnings: [] }
    const timedOut = { kind: 'undetermined', reason: 'config file check timed out' }
    // Whatever the last state said: loaded without the field, loaded with one, missing.
    for (const text of [json({ contextWindows: [] }), json({ openrouterProviders: ['openai'] }), undefined]) {
      const f = fakeFs({ HOME }, text === undefined ? {} : { [PATH]: { text, mtimeMs: 1 } })
      const file = newConfigFile()
      await reloadFileIfChanged(f.$, file)
      for (const options of [EMPTY, { ...EMPTY, openrouterProviders: [] }, { ...EMPTY, openrouterProviders: '  ' }]) {
        const cfg = buildConfig(env, options, file)
        expect(cfg.openrouterFilter.kind).not.toBe('undetermined')
        const unchecked = withFileUnchecked(cfg, options)
        expect(unchecked.openrouterFilter).toEqual(timedOut)
        expect(unchecked.openrouterModels).toEqual(timedOut)
        // Only the two filters differ; the config they were built from is untouched.
        expect({ ...unchecked, openrouterFilter: cfg.openrouterFilter, openrouterModels: cfg.openrouterModels }).toEqual(cfg)
      }
    }
    // Never read at all.
    expect(withFileUnchecked(buildConfig(env, EMPTY, newConfigFile()), EMPTY).openrouterFilter).toEqual(timedOut)
    // An option that decides is kept: a valid list, and the undetermined ones.
    const file = newConfigFile()
    for (const options of [{ ...EMPTY, openrouterProviders: ['zai'] }, { ...EMPTY, openrouterProviders: ['!!'] }, { ...EMPTY, openrouterProviders: 5 }]) {
      // Both filters decided by their options (the host one varies).
      const both = { ...options, openrouterModels: ['amazon'] }
      const cfg = buildConfig(env, both as any, file)
      expect(withFileUnchecked(cfg, both as any)).toEqual(cfg)
    }
    expect(buildConfig(env, { ...EMPTY, openrouterProviders: ['zai'] }, file).openrouterFilter).toEqual(only('z-ai'))
  })

  test('fail closed: an option that is neither a list nor a string is undetermined with a warning, never none', async () => {
    for (const v of [5, 0, true, false, {}, null]) {
      const { cfg } = await fileConfig(json({ openrouterProviders: ['openai'] }), { ...EMPTY, openrouterProviders: v as any })
      undetermined(cfg)
      expect(cfg.warnings).toEqual(['openrouterProviders: expected a list of strings; openrouter: requests are refused'])
    }
    // A blank string is an unset option: the file decides.
    expect((await fileConfig(json({ openrouterProviders: ['openai'] }), { ...EMPTY, openrouterProviders: ' ' })).cfg.openrouterFilter).toEqual(only('openai'))
    expect((await fileConfig(undefined, { ...EMPTY, openrouterProviders: 'zai' })).cfg.openrouterFilter).toEqual(only('z-ai'))
  })

  test('an entry equal to a configured key (any case) is dropped with a warning that does not quote it', async () => {
    const OR = 'ORKEYfake0123456789'
    const GW = 'gwkeyfake-abcdef.0123'
    const $ = fakeEnv({ OPENROUTER_API_KEY: OR, ROUTER_CUSTOM_API_KEYS: `gw=${GW}` })
    const cfg = await loadConfig($, { ...EMPTY, openrouterProviders: [OR.toLowerCase(), 'openai', ` ${GW.toUpperCase()} `] })
    expect(cfg.openrouterFilter).toEqual(only('openai'))
    expect(cfg.warnings).toEqual([
      'openrouterProviders entry 1 skipped: it is a configured API key, not a provider slug',
      'openrouterProviders entry 3 skipped: it is a configured API key, not a provider slug',
    ])
    // Nothing left but a key: undetermined, never none.
    undetermined(await loadConfig($, { ...EMPTY, openrouterProviders: [OR] }))
    // The file's list goes through the same check.
    const f = fakeFs({ HOME, OPENROUTER_API_KEY: OR }, { [PATH]: { text: json({ openrouterProviders: [OR.toLowerCase(), 'x-ai'] }), mtimeMs: 1 } })
    const file = newConfigFile()
    await reloadFileIfChanged(f.$, file)
    const fromFile = await loadConfig(f.$, EMPTY, file)
    expect(fromFile.openrouterFilter).toEqual(only('x-ai'))
    expect(JSON.stringify([fromFile.warnings, fromFile.openrouterFilter]).toLowerCase().includes(OR.toLowerCase())).toBe(false)
  })

  test('an entry equal to a key that is not in use is dropped too: an env key shadowed by a /config key, a skipped ROUTER_CUSTOM_API_KEYS entry', async () => {
    const SHADOWED = 'ENVKEYfake-shadowed.01'
    const BADNAME = 'gwkeyfake-badname.02'
    const BARE = 'GWKEYfake-bare.03'
    const REPLACED = 'gwkeyfake-replaced.04'
    const $ = fakeEnv({ OPENROUTER_API_KEY: SHADOWED, ROUTER_CUSTOM_API_KEYS: `bad name=${BADNAME}, ${BARE} ,gw=${REPLACED},gw=gwkeyfake-inuse.05` })
    const options = { ...EMPTY, openrouterApiKey: 'ORKEYfake-inuse.00' }
    const env = await loadEnv($, options)
    expect(env.keys.openrouter).toBe('ORKEYfake-inuse.00')
    expect([...env.customKeys]).toEqual([['gw', 'gwkeyfake-inuse.05']])
    const pasted = [SHADOWED.toLowerCase(), ` ${BADNAME.toUpperCase()} `, BARE, REPLACED]
    const cfg = await loadConfig($, { ...options, openrouterProviders: [...pasted, 'openai'] })
    expect(cfg.openrouterFilter).toEqual(only('openai'))
    expect(cfg.warnings.filter(w => w.includes('openrouterProviders'))).toEqual([1, 2, 3, 4].map(i => `openrouterProviders entry ${i} skipped: it is a configured API key, not a provider slug`))
    // Nothing left but such keys: undetermined, never none.
    undetermined(await loadConfig($, { ...options, openrouterProviders: pasted }))
    // The file's list goes through the same check.
    const f = fakeFs({ HOME, OPENROUTER_API_KEY: SHADOWED, ROUTER_CUSTOM_API_KEYS: `bad name=${BADNAME}` }, { [PATH]: { text: json({ openrouterProviders: [SHADOWED.toLowerCase(), BADNAME, 'x-ai'] }), mtimeMs: 1 } })
    const file = newConfigFile()
    await reloadFileIfChanged(f.$, file)
    const fromFile = await loadConfig(f.$, options, file)
    expect(fromFile.openrouterFilter).toEqual(only('x-ai'))
    const shown = JSON.stringify([cfg.warnings, cfg.openrouterFilter, fromFile.warnings, fromFile.openrouterFilter]).toLowerCase()
    for (const k of [SHADOWED, BADNAME, BARE, REPLACED]) expect(shown.includes(k.toLowerCase())).toBe(false)
  })

  test('a slug is at most 64 characters', async () => {
    const ok = 'a'.repeat(64)
    const { cfg } = await fileConfig(undefined, { ...EMPTY, openrouterProviders: [ok, 'b'.repeat(65)] })
    expect(cfg.openrouterFilter).toEqual(only(ok))
    expect(cfg.warnings).toEqual(['openrouterProviders entry 2 skipped: expected a provider slug like z-ai'])
  })
})

describe('multi-value settings', () => {
  const only = (...slugs: string[]) => ({ kind: 'only', slugs })
  const undetermined = (cfg: any) => expect(cfg.openrouterFilter.kind).toBe('undetermined')
  const fileOf = (v: unknown) => json({ openrouterProviders: v })

  test('openrouterProviders: option string, array entry and file entry split on commas and whitespace', async () => {
    expect((await fileConfig(undefined, { ...EMPTY, openrouterProviders: 'amazon, amazon-bedrock' })).cfg.openrouterFilter).toEqual(only('amazon', 'amazon-bedrock'))
    expect((await fileConfig(undefined, { ...EMPTY, openrouterProviders: ['a,b'] })).cfg.openrouterFilter).toEqual(only('a', 'b'))
    expect((await fileConfig(undefined, { ...EMPTY, openrouterProviders: ['a', 'b c'] })).cfg.openrouterFilter).toEqual(only('a', 'b', 'c'))
    expect((await fileConfig(fileOf(['a b']), EMPTY)).cfg.openrouterFilter).toEqual(only('a', 'b'))
    expect((await fileConfig(fileOf(['x,y', 'x']), EMPTY)).cfg.openrouterFilter).toEqual(only('x', 'y'))
  })

  test('a blank option string is none; a separators-only value is undetermined', async () => {
    expect((await fileConfig(undefined, { ...EMPTY, openrouterProviders: '   ' })).cfg.openrouterFilter).toEqual({ kind: 'none' })
    undetermined((await fileConfig(undefined, { ...EMPTY, openrouterProviders: ' , ' })).cfg)
    undetermined((await fileConfig(undefined, { ...EMPTY, openrouterProviders: [' , '] })).cfg)
    undetermined((await fileConfig(fileOf([' , ']), EMPTY)).cfg)
  })

  test('a separators-only value refuses the request with zero network calls', async () => {
    const env = fakeEnv({ OPENROUTER_API_KEY: 'k-or-test-1' })
    const c = await loadConfig(env, { ...EMPTY, openrouterProviders: ' , ' })
    expect(c.openrouterFilter.kind).toBe('undetermined')
    const p = provider([{ status: 200, text: '{}' }])
    const t = providerSend({ provider: 'openrouter', model: 'amazon/ergo-1.0' }, c, undefined, p.fetch)
    expect(t.ok).toBe(false)
    expect(p.calls.length).toBe(0)
  })

  test('a key inside a comma list is dropped without quoting it', async () => {
    const KEYV = 'k-or-Secret-9'
    const e = await loadEnv(fakeEnv({ OPENROUTER_API_KEY: KEYV }), EMPTY)
    const cfg = buildConfig(e, { ...EMPTY, openrouterProviders: `amazon, ${KEYV}, x-ai` })
    expect(cfg.openrouterFilter).toEqual(only('amazon', 'x-ai'))
    expect(cfg.warnings).toEqual(['openrouterProviders entry 2 skipped: it is a configured API key, not a provider slug'])
    expect(JSON.stringify(cfg.warnings).toLowerCase()).not.toContain(KEYV.toLowerCase())
  })

  test('contextWindows and customEndpoints settings strings are used', async () => {
    const { cfg } = await fileConfig(undefined, { ...EMPTY, contextWindows: 'probe-model=100000', customEndpoints: 'a=https://x/v1, b=https://y/v1' })
    expect(cfg.contextWindows.get('probe-model')).toBe(100000)
    expect([...cfg.custom.entries()].map(([n, v]) => [n, v.url])).toEqual([['a', 'https://x/v1'], ['b', 'https://y/v1']])
    expect(cfg.warnings).toEqual([])
  })

  test('contextWindows string: every comma and newline splits', async () => {
    const { cfg } = await fileConfig(undefined, { ...EMPTY, contextWindows: 'a=1, openrouter:amazon/ergo-1.0=1000000, zai:glm-5.4[1m]=1000000' })
    expect([...cfg.contextWindows.entries()]).toEqual([['a', 1], ['openrouter:amazon/ergo-1.0', 1000000], ['zai:glm-5.4[1m]', 1000000]])
    const nl = await fileConfig(undefined, { ...EMPTY, contextWindows: 'a=1\nb=2' })
    expect([...nl.cfg.contextWindows.keys()]).toEqual(['a', 'b'])
  })

  test('a comma inside a URL path survives as a settings string and as a file entry', async () => {
    const s = await fileConfig(undefined, { ...EMPTY, customEndpoints: 'a=https://x/v1,beta/y, b=https://y/v1\nc=https://z/q' })
    expect([...s.cfg.custom.entries()].map(([n, v]) => [n, v.url])).toEqual([['a', 'https://x/v1,beta/y'], ['b', 'https://y/v1'], ['c', 'https://z/q']])
    const f = await fileConfig(json({ customEndpoints: ['a=https://x/v1,b=2/y'] }), {})
    expect(f.cfg.custom.get('a')?.url).toBe('https://x/v1,b=2/y')
    expect(f.cfg.warnings).toEqual([])
  })

  test('splitList endpoints: no split at a comma after a ? or # in the current piece', () => {
    expect(splitList('a=https://h/v1?x=1,y=2', 'endpoints')).toEqual(['a=https://h/v1?x=1,y=2'])
    expect(splitList('a=https://h/v1#f,y=2', 'endpoints')).toEqual(['a=https://h/v1#f,y=2'])
    expect(splitList('a=https://x/v1, b=https://y/v1', 'endpoints')).toEqual(['a=https://x/v1', 'b=https://y/v1'])
    expect(splitList('a=https://x/v1,b=https://y/v1?x=1,y=2\nc=https://z/v1,d=https://w/v1', 'endpoints')).toEqual(['a=https://x/v1', 'b=https://y/v1?x=1,y=2', 'c=https://z/v1', 'd=https://w/v1'])
  })

  test('a customEndpoints settings string with a query keeps the URL whole', async () => {
    const { cfg } = await fileConfig(undefined, { ...EMPTY, customEndpoints: 'a=https://h/v1?x=1,y=2' })
    expect(cfg.custom.get('a')?.url).toBe('https://h/v1?x=1,y=2')
    expect(cfg.custom.has('y')).toBe(false)
    expect(cfg.warnings).toEqual([])
  })

  test('settings string + file list: the settings value wins with a warning naming both sources', async () => {
    const { cfg } = await fileConfig(json({ contextWindows: ['old=5'], customEndpoints: ['f=https://f/v1'] }), { ...EMPTY, contextWindows: 'new=7', customEndpoints: 'g=https://g/v1' })
    expect(cfg.contextWindows.get('new')).toBe(7)
    expect(cfg.contextWindows.has('old')).toBe(false)
    expect(cfg.warnings).toEqual([
      'customEndpoints: the settings value is used; provider-router.json also holds customEndpoints, which is ignored',
      'contextWindows: the settings value is used; provider-router.json also holds contextWindows, which is ignored',
    ])
    // No warning when the file holds none.
    expect((await fileConfig(json({ contextWindows: [] }), { ...EMPTY, contextWindows: 'new=7' })).cfg.warnings).toEqual([])
  })
})

describe('openrouterModels filter', () => {
  const only = (...entries: string[]) => ({ kind: 'only', entries })
  const undetermined = (cfg: any) => {
    expect(cfg.openrouterModels.kind).toBe('undetermined')
    expect(cfg.openrouterModels.reason.length).toBeGreaterThan(0)
  }

  test('normalizes: trim, lowercase, dedupe; authors and exact ids; comma/space lists', async () => {
    const { cfg } = await fileConfig(undefined, { ...EMPTY, openrouterModels: [' Amazon ', 'amazon', 'meta-llama/Llama-3.1:free'] })
    expect(cfg.openrouterModels).toEqual(only('amazon', 'meta-llama/llama-3.1:free'))
    expect(cfg.warnings).toEqual([])
    expect((await fileConfig(undefined, { ...EMPTY, openrouterModels: 'amazon, amazon/ergo-1.0  x-ai' })).cfg.openrouterModels).toEqual(only('amazon', 'amazon/ergo-1.0', 'x-ai'))
  })

  test('an invalid entry among valid ones is dropped with a warning', async () => {
    const { cfg } = await fileConfig(undefined, { ...EMPTY, openrouterModels: ['amazon', 'bad!id', 'a/b/c'] })
    expect(cfg.openrouterModels).toEqual(only('amazon'))
    expect(cfg.warnings).toEqual([
      'openrouterModels entry 2 skipped: expected a model entry like amazon or amazon/ergo-1.0',
      'openrouterModels entry 3 skipped: expected a model entry like amazon or amazon/ergo-1.0',
    ])
  })

  test('the option wins over the file; the file decides otherwise', async () => {
    expect((await fileConfig(json({ openrouterModels: ['meta'] }), { ...EMPTY, openrouterModels: ['amazon'] })).cfg.openrouterModels).toEqual(only('amazon'))
    const f = await fileConfig(json({ openrouterModels: ['Meta-Llama', 'x'] }), EMPTY)
    expect(f.cfg.openrouterModels).toEqual(only('meta-llama', 'x'))
    expect(f.cfg.warnings).toEqual([])
    expect((await fileConfig(json({ openrouterModels: ['ok', 'No!Good'] }), EMPTY)).cfg.warnings).toEqual(['provider-router.json openrouterModels entry 2 skipped: expected a model entry like amazon or amazon/ergo-1.0'])
  })

  test('none: absent everywhere, missing file, file without the field, [] and a blank string', async () => {
    expect((await fileConfig(undefined, EMPTY)).cfg.openrouterModels).toEqual({ kind: 'none' })
    expect((await fileConfig(undefined, { ...EMPTY, openrouterModels: [] })).cfg.openrouterModels).toEqual({ kind: 'none' })
    expect((await fileConfig(undefined, { ...EMPTY, openrouterModels: '  ' })).cfg.openrouterModels).toEqual({ kind: 'none' })
    expect((await fileConfig(json({ contextWindows: [] }), EMPTY)).cfg.openrouterModels).toEqual({ kind: 'none' })
    expect((await fileConfig(json({ openrouterModels: [] }), EMPTY)).cfg.openrouterModels).toEqual({ kind: 'none' })
    expect((await loadConfig(fakeEnv({}), EMPTY)).openrouterModels).toEqual({ kind: 'none' })
  })

  test('fail closed: no valid option entry, blank-ish entries, non-string items, non-list option', async () => {
    undetermined((await fileConfig(undefined, { ...EMPTY, openrouterModels: ['!!', 'a!b'] })).cfg)
    undetermined((await fileConfig(undefined, { ...EMPTY, openrouterModels: ' , ' })).cfg)
    undetermined((await fileConfig(undefined, { ...EMPTY, openrouterModels: [' , '] })).cfg)
    undetermined((await fileConfig(undefined, { ...EMPTY, openrouterModels: [1] as any })).cfg)
    undetermined((await fileConfig(undefined, { ...EMPTY, openrouterModels: 5 as any })).cfg)
    undetermined((await fileConfig(undefined, { ...EMPTY, openrouterModels: true as any })).cfg)
  })

  test('fail closed: file unread, unreadable, a bad version after a good one, a non-list or all-invalid field', async () => {
    const unread = buildConfig({ keys: {}, customKeys: new Map(), rawKeys: [], warnings: [] }, EMPTY, newConfigFile())
    undetermined(unread)
    expect((unread.openrouterModels as any).reason).toContain('not read yet')
    // An option decides even while the file is unread.
    expect(buildConfig({ keys: {}, customKeys: new Map(), rawKeys: [], warnings: [] }, { ...EMPTY, openrouterModels: ['amazon'] }, newConfigFile()).openrouterModels).toEqual(only('amazon'))
    const bad = await fileConfig('{ not json', EMPTY)
    undetermined(bad.cfg)
    expect((bad.cfg.openrouterModels as any).reason).toContain('unreadable')
    const parsed = parseConfigFile(json({ openrouterModels: 'amazon' }))
    expect(parsed.ok && parsed.values.fields.openrouterModels).toBe('amazon')
    const str = await fileConfig(json({ openrouterModels: 'amazon' }), EMPTY)
    undetermined(str.cfg)
    expect(str.cfg.warnings.some((w: string) => w.includes('openrouterModels') && w.includes('list'))).toBe(true)
    for (const v of [null, 5, {}, true]) undetermined((await fileConfig(json({ openrouterModels: v }), EMPTY)).cfg)
    undetermined((await fileConfig(json({ openrouterModels: ['!!'] }), EMPTY)).cfg)
    undetermined((await fileConfig(json({ openrouterModels: [' , '] }), EMPTY)).cfg)
  })

  test('the two filters resolve independently', async () => {
    const { cfg } = await fileConfig(json({ openrouterModels: ['amazon'] }), { ...EMPTY, openrouterProviders: ['amazon-bedrock'] })
    expect(cfg.openrouterFilter).toEqual({ kind: 'only', slugs: ['amazon-bedrock'] })
    expect(cfg.openrouterModels).toEqual(only('amazon'))
    const m = await fileConfig(json({ openrouterProviders: ['x-ai'] }), EMPTY)
    expect(m.cfg.openrouterModels).toEqual({ kind: 'none' })
  })

  test('a key pasted into the list is dropped without being quoted, in any letter case', async () => {
    const KEY = 'Sk-Or-Test-Key-9876'
    const env = { keys: {}, customKeys: new Map(), rawKeys: [KEY], warnings: [] }
    const c = buildConfig(env, { ...EMPTY, openrouterModels: [KEY.toLowerCase(), 'amazon'] })
    expect(c.openrouterModels).toEqual(only('amazon'))
    expect(c.warnings).toEqual(['openrouterModels entry 1 skipped: it is a configured API key, not a model entry'])
    undetermined(buildConfig(env, { ...EMPTY, openrouterModels: [KEY] }))
  })

  test('modelAllowed: none allows, only matches an author or an exact id, undetermined refuses', () => {
    expect(modelAllowed({ kind: 'none' }, 'any/model')).toBe(true)
    expect(modelAllowed({ kind: 'undetermined', reason: 'x' }, 'any/model')).toBe(false)
    const f: OpenRouterModelFilter = { kind: 'only', entries: ['amazon', 'meta-llama/llama-3.1'] }
    expect(modelAllowed(f, 'amazon/ergo-1.0')).toBe(true)
    expect(modelAllowed(f, 'Amazon/Ergo-1.0')).toBe(true)
    expect(modelAllowed(f, 'amazonx/ergo')).toBe(false)
    expect(modelAllowed(f, 'amazon')).toBe(false)
    expect(modelAllowed(f, 'meta-llama/llama-3.1')).toBe(true)
    expect(modelAllowed(f, 'meta-llama/llama-3.1:free')).toBe(false)
    expect(modelAllowed(f, 'meta-llama/llama-3.2')).toBe(false)
    expect(modelAllowed(f, 'openrouter/auto')).toBe(false)
  })

  test('modelAllowed: an exact entry matches the id with or without [1m], and may carry [1m] itself', () => {
    const plain: OpenRouterModelFilter = { kind: 'only', entries: ['anthropic/claude-haiku-5.5'] }
    expect(modelAllowed(plain, 'anthropic/claude-haiku-5.5')).toBe(true)
    expect(modelAllowed(plain, 'Anthropic/Claude-Haiku-5.5[1m]')).toBe(true)
    expect(modelAllowed(plain, 'anthropic/claude-haiku-5.5:free[1m]')).toBe(false)
    expect(modelAllowed(plain, 'anthropic/claude-haiku-5.5[1m][1m]')).toBe(false)
    expect(modelAllowed(plain, 'anthropic/claude-haiku-5.5[2m]')).toBe(false)
    const suffixed: OpenRouterModelFilter = { kind: 'only', entries: ['anthropic/claude-haiku-5.5[1m]'] }
    expect(modelAllowed(suffixed, 'anthropic/claude-haiku-5.5[1m]')).toBe(true)
    expect(modelAllowed(suffixed, 'anthropic/claude-haiku-5.5')).toBe(true)
    expect(modelAllowed(suffixed, 'anthropic/claude-opus-5[1m]')).toBe(false)
  })

  test('an entry with [1m] is a valid exact id; [1m] on an author or elsewhere is not', () => {
    const env = { keys: {}, customKeys: new Map(), rawKeys: [], warnings: [] }
    const c = buildConfig(env, { ...EMPTY, openrouterModels: 'Anthropic/Claude-Haiku-5.5[1M], amazon' })
    expect(c.openrouterModels).toEqual(only('anthropic/claude-haiku-5.5[1m]', 'amazon'))
    expect(c.warnings).toEqual([])
    undetermined(buildConfig(env, { ...EMPTY, openrouterModels: 'amazon[1m]' }))
    undetermined(buildConfig(env, { ...EMPTY, openrouterModels: 'a/b[1m]c' }))
    undetermined(buildConfig(env, { ...EMPTY, openrouterModels: 'a/b[2m]' }))
  })

  test('withFileUnchecked: each filter undetermined unless its own option decides it', () => {
    const base = buildConfig({ keys: {}, customKeys: new Map(), rawKeys: [], warnings: [] }, EMPTY)
    const both = withFileUnchecked(base, EMPTY)
    expect(both.openrouterFilter).toEqual({ kind: 'undetermined', reason: 'config file check timed out' })
    expect(both.openrouterModels).toEqual({ kind: 'undetermined', reason: 'config file check timed out' })
    const hostsOpt = { ...EMPTY, openrouterProviders: ['amazon-bedrock'] }
    const a = withFileUnchecked(buildConfig({ keys: {}, customKeys: new Map(), rawKeys: [], warnings: [] }, hostsOpt), hostsOpt)
    expect(a.openrouterFilter).toEqual({ kind: 'only', slugs: ['amazon-bedrock'] })
    expect(a.openrouterModels.kind).toBe('undetermined')
    const modelsOpt = { ...EMPTY, openrouterModels: ['amazon'] }
    const b = withFileUnchecked(buildConfig({ keys: {}, customKeys: new Map(), rawKeys: [], warnings: [] }, modelsOpt), modelsOpt)
    expect(b.openrouterModels).toEqual(only('amazon'))
    expect(b.openrouterFilter.kind).toBe('undetermined')
    // An invalid but non-empty option still decides (it is undetermined on its own).
    const badOpt = { ...EMPTY, openrouterModels: ['!!'] }
    expect(withFileUnchecked(buildConfig({ keys: {}, customKeys: new Map(), rawKeys: [], warnings: [] }, badOpt), badOpt).openrouterModels).toEqual({ kind: 'undetermined', reason: 'every openrouterModels entry is invalid' })
  })
})
