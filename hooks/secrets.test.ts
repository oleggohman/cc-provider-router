import { describe, expect, test } from 'claude-code/testing'
import { maybeCompact, recordUsage, withContextHint, type UsageMap } from './context.ts'
import { providerSend } from './answer.ts'
import { KEY_SOURCES, loadConfig, missingKeyMessage, newConfigFile, reloadFileIfChanged, secretsOf } from './config.ts'
import { localError, providerError } from './errors.ts'
import { listModels, providersCommand, statusText } from './providers-command.ts'
import { modelCheckOf, routedStep } from './register.ts'
import { resetShadow, shadowStats } from './shadow.ts'
import { curlFetch, type Spawn, type SpawnChunk, type SpawnRequest } from './transport.ts'
import { drain, engine, provider, sleeper, step } from '../tests/harness.ts'

// Suite-wide secret check: drives every path that produces text the person,
// the model, a log or stored state could see (config warnings, error
// replies, routed step chunks and results, /providers, compaction) with test
// key values, and asserts none of them contains a key. The key values are
// deliberately not shaped like `sk-...` so the generic pattern stripping in
// errors.ts cannot hide a missing per-key redaction.
//
// The mod keeps no store, status line or log of its own (no `$.store`,
// `$.ui.status`, `$.ui.log` calls); its only outputs are the ones below.

const KEYS = {
  openai: 'OAKEYvalue0123abcd',
  anthropic: 'ANKEYvalue4567efgh',
  zai: 'ZAKEYvalue89abijkl',
  xai: 'XAIKEYvalue2345ijkl',
  openrouter: 'ORKEYvalue6789mnop',
  gw: 'GWKEYvaluecdefmnop',
}
const ALL = Object.values(KEYS)

const OPTIONS = {
  openaiApiKey: KEYS.openai,
  anthropicApiKey: '',
  zaiApiKey: '',
  xaiApiKey: KEYS.xai,
  openrouterApiKey: '',
  customEndpoints: ['gw=http://gw.example.internal:4000/v1', `broken=${KEYS.gw}`, 'nourl='],
  contextWindows: [`bad=${KEYS.openai}`],
}

const ENV: Record<string, string> = {
  ROUTER_ANTHROPIC_API_KEY: KEYS.anthropic,
  ZAI_API_KEY: KEYS.zai,
  XAI_API_KEY: KEYS.xai,
  OPENROUTER_API_KEY: KEYS.openrouter,
  ROUTER_CUSTOM_API_KEYS: `gw=${KEYS.gw},${KEYS.openai}`,
}

const env = { env: { get: async (n: string) => ENV[n] } }

// Every output: echoes the request's own auth header back in the body, the
// worst case of a provider repeating the key in an error.
function echoingProvider(status: number) {
  return provider((_url, init) => {
    const auth = init.headers?.authorization ?? init.headers?.['x-api-key'] ?? ''
    return { status, text: JSON.stringify({ error: { message: `bad key ${auth} (${String(auth).replace('Bearer ', '')})` } }) }
  })
}

function assertClean(label: string, outputs: unknown[]) {
  const text = JSON.stringify(outputs)
  for (const k of ALL) {
    if (text.includes(k)) throw new Error(`${label}: output contains a test key value`)
  }
  expect(text.length > 2).toBe(true)
}

const ROUTES = [
  { model: 'openai:gpt-5', route: { provider: 'openai', model: 'gpt-5' } },
  { model: 'anthropic:claude-sonnet-4-5', route: { provider: 'anthropic', model: 'claude-sonnet-4-5' } },
  { model: 'zai:glm-5.3', route: { provider: 'zai', model: 'glm-5.3' } },
  { model: 'xai:grok-4.7', route: { provider: 'xai', model: 'grok-4.7' } },
  { model: 'openrouter:z-ai/glm-4.6', route: { provider: 'openrouter', model: 'z-ai/glm-4.6' } },
  { model: 'custom:gw:llama-3', route: { provider: 'custom', name: 'gw', model: 'llama-3' } },
] as const

describe('no key value in any output', () => {
  test('config warnings and missing-key messages', async () => {
    const c = await loadConfig(env, OPTIONS)
    expect(c.warnings.length >= 3).toBe(true)
    assertClean('warnings', [c.warnings, missingKeyMessage('openai'), missingKeyMessage('anthropic'), missingKeyMessage('zai'), missingKeyMessage('xai')])
  })

  test('the config file: key fields, bad entries, read errors and invalid JSON never echo a key; /providers shows its line clean', async () => {
    const path = '/home/t/.claude/provider-router.json'
    const texts = [
      JSON.stringify({ openaiApiKey: KEYS.openai, zaiApiKey: KEYS.zai, [`${KEYS.gw}`]: 1, customEndpoints: [`gw=https://u:${KEYS.gw}@gw.example/v1`, `bad=${KEYS.anthropic}`], contextWindows: [`m=${KEYS.xai}`], autoModeClassifier: KEYS.openai }),
      `{"openaiApiKey": "${KEYS.openai}", broken`,
      // Key-shaped field names: never echoed, configured or not.
      JSON.stringify({ [`sk-live-${KEYS.openai}`]: true, [`ZAI_API_KEY=${KEYS.zai}`]: 1, [KEYS.anthropic]: 1, [`${KEYS.xai}_apiKey`]: 1, UNSETkeyvalue77: 1 }),
    ]
    for (const text of texts) {
      const $ = {
        env: { get: async (n: string) => (n === 'HOME' ? '/home/t' : ENV[n]) },
        fs: { stat: async () => ({ kind: 'file', size: text.length, mtimeMs: 1, isLink: false }), exists: async () => true, read: async () => text },
      }
      const file = newConfigFile()
      await reloadFileIfChanged($, file)
      const c = await loadConfig($, OPTIONS, file)
      expect(c.file?.path).toBe(path)
      const shown = [c.warnings, c.file, await providersCommand('', c, echoingProvider(200).fetch, shadowStats(), sleeper().sleep)]
      assertClean('config file', shown)
      expect(JSON.stringify(shown).includes('UNSETkeyvalue77')).toBe(false)
    }
    const failing = {
      env: { get: async (n: string) => (n === 'HOME' ? '/home/t' : ENV[n]) },
      fs: { stat: async () => ({ kind: 'file', size: 2, mtimeMs: 1, isLink: false }), exists: async () => true, read: async () => Promise.reject(new Error(`EACCES ${ALL.join(' ')}`)) },
    }
    const file = newConfigFile()
    await reloadFileIfChanged(failing, file)
    expect(file.status).toBe('error')
    assertClean('config file read error', [file.error, statusText(await loadConfig(failing, OPTIONS, file), shadowStats())])
  })

  test('a key pasted into openrouterProviders (settings or file) reaches no warning, /providers line or request, in any letter case', async () => {
    // The slug normalization lowercases, which a case-sensitive redaction would miss.
    const cleanAnyCase = (label: string, outputs: unknown[]) => {
      const text = JSON.stringify(outputs).toLowerCase()
      for (const k of ALL) {
        if (text.includes(k.toLowerCase())) throw new Error(`${label}: output contains a test key value (in some case)`)
      }
    }
    const pasted = [KEYS.xai, KEYS.openrouter.toLowerCase(), ` ${KEYS.gw.toUpperCase()} `, KEYS.zai]
    const messages = { model: 'z-ai/glm-4.6', max_tokens: 10, system: 's', messages: [{ role: 'user' as const, content: 'hi' }] }
    const sent = async (c: any) => {
      const p = provider([{ status: 200, text: JSON.stringify({ model: 'm', content: [{ type: 'text', text: 'ok' }], stop_reason: 'end_turn' }) }])
      const target = providerSend({ provider: 'openrouter', model: 'z-ai/glm-4.6' }, c, 'high', p.fetch)
      if (target.ok) await target.send(messages)
      return { target, bodies: p.calls.map(call => call.init.body) }
    }

    // Settings list: the keys are dropped, the real slug stays.
    const c = await loadConfig(env, { ...OPTIONS, openrouterProviders: [...pasted, 'openai'] })
    expect(c.openrouterFilter).toEqual({ kind: 'only', slugs: ['openai'] })
    expect(c.warnings.filter(w => w.includes('openrouterProviders')).length).toBe(pasted.length)
    const out = await sent(c)
    expect(out.bodies.length).toBe(1)
    expect(JSON.parse(out.bodies[0]).provider).toEqual({ only: ['openai'] })
    cleanAnyCase('filter option', [c.warnings, c.openrouterFilter, statusText(c, shadowStats()), out.bodies])

    // Nothing but keys: undetermined, the request is refused, nothing is sent.
    const onlyKeys = await loadConfig(env, { ...OPTIONS, openrouterProviders: pasted })
    expect(onlyKeys.openrouterFilter.kind).toBe('undetermined')
    const refused = await sent(onlyKeys)
    expect(refused.target.ok).toBe(false)
    expect(refused.bodies.length).toBe(0)
    cleanAnyCase('filter option, keys only', [onlyKeys.warnings, onlyKeys.openrouterFilter, statusText(onlyKeys, shadowStats()), refused.target])

    // Keys that are read but not in use: an env key shadowed by a /config
    // key field, and the value of a skipped ROUTER_CUSTOM_API_KEYS entry.
    const unusedEnv = { env: { get: async (n: string) => ({ OPENROUTER_API_KEY: KEYS.anthropic, ROUTER_CUSTOM_API_KEYS: `bad name=${KEYS.gw},${KEYS.zai}` })[n] } }
    const unusedOptions = { openrouterApiKey: KEYS.openrouter }
    const unusedPasted = [KEYS.anthropic.toLowerCase(), ` ${KEYS.gw.toUpperCase()} `, KEYS.zai]
    const unused = await loadConfig(unusedEnv, { ...unusedOptions, openrouterProviders: [...unusedPasted, 'openai'] })
    expect(unused.openrouterFilter).toEqual({ kind: 'only', slugs: ['openai'] })
    const unusedOut = await sent(unused)
    expect(unusedOut.bodies.length).toBe(1)
    expect(JSON.parse(unusedOut.bodies[0]).provider).toEqual({ only: ['openai'] })
    cleanAnyCase('filter option, keys not in use', [unused.warnings, unused.openrouterFilter, statusText(unused, shadowStats()), unusedOut.bodies])
    const unusedOnly = await loadConfig(unusedEnv, { ...unusedOptions, openrouterProviders: unusedPasted })
    expect(unusedOnly.openrouterFilter.kind).toBe('undetermined')
    const unusedRefused = await sent(unusedOnly)
    expect(unusedRefused.target.ok).toBe(false)
    expect(unusedRefused.bodies.length).toBe(0)
    cleanAnyCase('filter option, only keys not in use', [unusedOnly.warnings, unusedOnly.openrouterFilter, statusText(unusedOnly, shadowStats()), unusedRefused.target])

    // The config file's list goes through the same check.
    const text = JSON.stringify({ openrouterProviders: [...pasted, 'x-ai'] })
    const $ = {
      env: { get: async (n: string) => (n === 'HOME' ? '/home/t' : ENV[n]) },
      fs: { stat: async () => ({ kind: 'file', size: text.length, mtimeMs: 1, isLink: false }), exists: async () => true, read: async () => text },
    }
    const file = newConfigFile()
    await reloadFileIfChanged($, file)
    const fromFile = await loadConfig($, OPTIONS, file)
    expect(fromFile.openrouterFilter).toEqual({ kind: 'only', slugs: ['x-ai'] })
    const fileOut = await sent(fromFile)
    cleanAnyCase('filter file', [fromFile.warnings, fromFile.openrouterFilter, statusText(fromFile, shadowStats()), fileOut.bodies])
    // /providers config: the file's pasted keys (any case) and credentialed URL are not shown.
    const shown = await providersCommand('config', fromFile, echoingProvider(200).fetch, shadowStats(), sleeper().sleep, undefined, { options: OPTIONS, file })
    expect(shown).toContain('openrouterProviders: only x-ai [file]')
    cleanAnyCase('config show', [shown])
    // /providers config set / unset: a key in the value or the field name is refused and never echoed.
    const keyCfg = await loadConfig(env, OPTIONS, file)
    const wrote: string[] = []
    const io = { stat: async () => ({ kind: 'file', size: 2 }), exists: async () => true, read: async () => '{}', write: async (_p: string, t: string) => void wrote.push(t) }
    const edits = [
      `config set openrouterProviders amazon ${KEYS.openrouter.toLowerCase()}`,
      `config set customEndpoints gw=http://gw.example/v1?k=${KEYS.gw}`,
      `config set contextWindows ${KEYS.xai.toUpperCase()}=5000`,
      `config set openaiApiKey ${KEYS.openai}`,
      `config set ${KEYS.zai} true`,
      `config unset ${KEYS.anthropic}`,
    ]
    const refusals: string[] = []
    for (const cmd of edits) refusals.push(await providersCommand(cmd, keyCfg, echoingProvider(200).fetch, shadowStats(), sleeper().sleep, undefined, { options: OPTIONS, file, io }))
    expect(wrote.length).toBe(0)
    cleanAnyCase('config set refusals', refusals)
    const credText = JSON.stringify({ customEndpoints: [`gw=https://u:${KEYS.gw}@gw.example/v1`] })
    const $c = { ...$, fs: { ...$.fs, read: async () => credText, stat: async () => ({ kind: 'file', size: credText.length, mtimeMs: 2, isLink: false }) } }
    await reloadFileIfChanged($c, file)
    const credCfg = await loadConfig($c, {}, file)
    cleanAnyCase('config show, credentialed url', [await providersCommand('config', credCfg, echoingProvider(200).fetch, shadowStats(), sleeper().sleep, undefined, { options: {}, file })])
  })

  test('routed steps: provider errors echoing the key, thrown errors, success', async () => {
    const c = await loadConfig(env, OPTIONS)
    const outputs: unknown[] = []
    for (const status of [400, 401, 403, 429, 500, 503]) {
      for (const r of ROUTES) {
        resetShadow()
        const p = echoingProvider(status)
        const io = { fetch: p.fetch, sleep: sleeper().sleep, signal: new AbortController().signal }
        outputs.push(await drain(routedStep(step(r.model), engine().next, r.route as any, c, io, new Map())))
        expect(p.calls.length).toBe(1)
      }
    }
    for (const r of ROUTES) {
      resetShadow()
      const p = provider([new Error(`socket hang up, auth ${ALL.join(' ')}`)])
      const io = { fetch: p.fetch, sleep: sleeper().sleep, signal: new AbortController().signal }
      outputs.push(await drain(routedStep(step(r.model, { agentId: 'ag-1' }), engine().next, r.route as any, c, io, new Map())))
    }
    // Success: a provider whose reply text quotes nothing secret.
    resetShadow()
    const ok = provider([{ status: 200, text: JSON.stringify({ choices: [{ message: { content: 'fine' }, finish_reason: 'stop' }], usage: { prompt_tokens: 3, completion_tokens: 1 } }) }])
    outputs.push(await drain(routedStep(step('openai:gpt-5'), engine().next, ROUTES[0].route as any, c, { fetch: ok.fetch, sleep: sleeper().sleep, signal: new AbortController().signal }, new Map())))
    assertClean('routed steps', outputs)
    expect(shadowStats().shadowLeaks).toBe(0)
  })

  test('routed step with a missing key and an unknown custom endpoint', async () => {
    const c = await loadConfig({ env: { get: async () => undefined } }, { ...OPTIONS, openaiApiKey: '' })
    const io = { fetch: echoingProvider(200).fetch, sleep: sleeper().sleep, signal: new AbortController().signal }
    const outputs = [
      await drain(routedStep(step('openai:gpt-5'), engine().next, { provider: 'openai', model: 'gpt-5' }, c, io, new Map())),
      await drain(routedStep(step('custom:nope:x'), engine().next, { provider: 'custom', name: 'nope', model: 'x' }, c, io, new Map())),
    ]
    assertClean('missing key', outputs)
  })

  test('model check reasons: a custom endpoint URL or filter reason carries no key', async () => {
    const withKey = `gw=https://u:${KEYS.gw}@gw.example/v1/provider-router-shadow`
    const c = await loadConfig(env, { ...OPTIONS, openrouterApiKey: KEYS.openrouter, customEndpoints: [withKey, `gw2=http://gw.example/${KEYS.gw}`], openrouterModels: [`only-${KEYS.openrouter}`] })
    const outputs: unknown[] = []
    for (const model of ['custom:gw:m', 'custom:gw2:m', `custom:gw2:${KEYS.gw}`, `openrouter:${KEYS.openrouter}/x`, 'openrouter:amazon/x', 'openrouter:provider-router-shadow']) {
      outputs.push(modelCheckOf(model, c))
    }
    assertClean('model check', outputs)
  })

  test('/providers status and model listing, including errors echoing the key', async () => {
    const c = await loadConfig(env, OPTIONS)
    const outputs: unknown[] = []
    outputs.push(await providersCommand('', c, echoingProvider(200).fetch, shadowStats(), sleeper().sleep))
    for (const status of [200, 401, 500]) outputs.push(await listModels(echoingProvider(status).fetch, c, sleeper().sleep))
    outputs.push(await listModels(provider([new Error(`refused ${ALL.join(',')}`)]).fetch, c, sleeper().sleep))
    assertClean('/providers', outputs)
  })

  test('curl transport: no key in argv or the child env, nor in error text, for every provider row', async () => {
    const c = await loadConfig(env, OPTIONS)
    const outputs: unknown[] = []
    const requests: SpawnRequest[] = []
    // Worst case: curl failing and repeating its whole config (the key in it) on stderr.
    const spawn: Spawn = req => {
      requests.push(req)
      const chunks: SpawnChunk[] = [{ stream: 'stderr', text: `curl: (7) failed; config was: ${req.input}` }]
      let i = 0
      return {
        [Symbol.asyncIterator]: () => ({
          next: async () => (i < chunks.length ? { done: false, value: chunks[i++]! } : { done: true, value: { code: 7, signal: null } }),
        }),
      } as any
    }
    const keyed = { ...c, keys: { ...c.keys, anthropic: KEYS.anthropic, zai: KEYS.zai, openrouter: KEYS.openrouter } }
    for (const r of ROUTES) {
      const fetch = curlFetch(spawn, { signal: new AbortController().signal, timeoutMs: 570_000, secrets: secretsOf(keyed) })
      const target = providerSend(r.route as any, keyed, 'high', fetch)
      expect(target.ok).toBe(true)
      if (!target.ok) continue
      try {
        outputs.push(await target.send({ model: r.route.model, max_tokens: 10, system: 's', messages: [{ role: 'user', content: 'hi' }] }))
      } catch (err) {
        outputs.push(String(err), localError(r.model, `request failed: ${String(err)}`, secretsOf(keyed)))
      }
    }
    expect(requests.length).toBe(ROUTES.length)
    for (const req of requests) {
      assertClean('argv and env', [req.argv, req.env ?? {}])
      // Every key source's env variable is blanked, so an inherited key never reaches the child.
      for (const s of Object.values(KEY_SOURCES)) expect(req.env?.[s.env]).toBe('')
      // The key did go to curl, on stdin.
      expect(ALL.some(k => req.input?.includes(k))).toBe(true)
    }
    assertClean('curl errors', outputs)
  })

  test('/providers with either transport line', async () => {
    const c = await loadConfig(env, OPTIONS)
    const outputs: unknown[] = []
    for (const kind of ['curl', 'fetch'] as const) {
      outputs.push(await providersCommand('', c, echoingProvider(200).fetch, shadowStats(), sleeper().sleep, kind))
      outputs.push(await providersCommand('models', c, echoingProvider(401).fetch, shadowStats(), sleeper().sleep, kind))
    }
    assertClean('/providers transport', outputs)
  })

  test('context hints and compaction', async () => {
    const outputs: unknown[] = []
    for (const k of ALL) {
      const err = providerError('openai', 400, JSON.stringify({ error: { message: `context_length_exceeded for ${k}` } }), ALL)
      outputs.push(withContextHint(err, undefined), withContextHint(err, 'ag-1'))
      outputs.push(localError('zai', `boom ${k}`, ALL))
    }
    const t: UsageMap = new Map()
    const c = await loadConfig(env, OPTIONS)
    const e = step('openai:gpt-5')
    const r = await drain(routedStep(e, engine().next, ROUTES[0].route as any, c, { fetch: echoingProvider(401).fetch, sleep: sleeper().sleep, signal: new AbortController().signal }, new Map()))
    recordUsage(t, 'main', e.model, r.result.usage)
    outputs.push(r, t.get('main'))
    maybeCompact(t, c.contextWindows, { after: (_ms, fn) => (fn(), { cancel() {} }), compact: async () => ({ skip: 'no' }) })
    assertClean('context', outputs)
  })

  test('through the plugin: routed step and /providers with keys from env', async ($, on) => {
    on('clock.sleep', () => ({ value: undefined }) as any)
    on('env.get', (_$, e: any) => ({ value: e.name === 'OPENAI_API_KEY' ? KEYS.openai : ENV[e.name] }) as any)
    // The network echoes the auth the mod sent (the keys it holds).
    on('http.fetch', (_$, e: any) => {
      const h = e.init?.headers ?? {}
      const auth = String(h.authorization ?? h['x-api-key'] ?? '')
      return { value: { status: 401, ok: false, headers: {}, text: JSON.stringify({ error: { message: `bad ${auth} ${auth.replace('Bearer ', '')}` } }) } }
    })
    on('turn.step', async function* (_$, e) {
      return { turnId: e.turnId, index: e.index, answer: '', toolUses: [] } as any
    })
    const outputs: unknown[] = []
    outputs.push(await drain($.turn.step(step('openai:gpt-5')) as any))
    outputs.push(await drain($.turn.step(step('zai:glm-5.3', { agentId: 'ag-2' })) as any))
    outputs.push(await drain($.turn.step(step('xai:grok-4.7', { agentId: 'ag-3' })) as any))
    outputs.push(await ($ as any).command.run({ command: 'providers', args: '' }))
    outputs.push(await ($ as any).command.run({ command: 'providers', args: 'models' }))
    assertClean('plugin', outputs)
  })
})
