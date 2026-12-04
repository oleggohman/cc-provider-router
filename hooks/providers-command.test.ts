import { describe, expect, test } from 'claude-code/testing'
import { LIST_TIMEOUT_MS, listModels, openrouterAuthor, openrouterListId, providersCommand, statusText } from './providers-command.ts'
import { cfg, provider, sleeper } from '../tests/harness.ts'
import { buildConfig, newConfigFile, parseConfigFile } from './config.ts'

// The command takes a fetch function; tests pass a stand-in. No live
// provider is ever called, and no listing happens unless asked for.

const OA = 'oa-test-key-AAAA1111'
const AN = 'an-test-key-BBBB2222'
const ZA = 'za-test-key-CCCC3333'
const GW = 'gw-test-key-DDDD4444'
const XA = 'xa-test-key-EEEE5555'
const STATS = { shadowLeaks: 0, shadowRefused: 2, pending: 0 }

const full = () =>
  cfg(
    { openai: OA, anthropic: AN, zai: ZA },
    {
      custom: new Map([
        ['gw', { url: 'http://gateway.example.internal:4000/v1', key: GW }],
        ['local', { url: 'http://localhost:8000/v1', key: undefined }],
      ]),
    },
  )

const anthropicList = (ids: string[]) => JSON.stringify({ data: ids.map(id => ({ type: 'model', id, display_name: id })), has_more: false })
const openaiList = (ids: string[]) => JSON.stringify({ object: 'list', data: ids.map(id => ({ object: 'model', id })) })

describe('statusText', () => {
  test('lists every provider with key yes/no, custom endpoints, and the shadow counters', () => {
    const t = statusText(cfg({ openai: OA }, { custom: new Map([['gw', { url: 'http://gw:4000/v1', key: undefined }]]) }), STATS)
    expect(t).toMatch(/anthropic\s.*key: no/)
    expect(t).toMatch(/openai\s.*key: yes/)
    expect(t).toMatch(/zai\s.*key: no/)
    expect(t).toMatch(/custom:gw\s.*http:\/\/gw:4000\/v1.*key: no/)
    expect(t).toContain('shadowLeaks 0')
    expect(t).toContain('shadowRefused 2')
    expect(t).toContain('/providers models')
    expect(t).not.toContain(OA)
  })

  test('the shadow line shows model checks, read as 0 when absent', () => {
    expect(statusText(cfg({}), STATS)).toContain('model checks 0')
    expect(statusText(cfg({}), { ...STATS, modelChecks: 3 })).toContain('model checks 3')
  })

  test('the circuit breaker: shown when routing is off, absent otherwise', () => {
    expect(statusText(cfg({}), { ...STATS, blind: true })).toContain('routing is off')
    expect(statusText(cfg({}), { ...STATS, blind: false })).not.toContain('routing is off')
    expect(statusText(cfg({}), STATS)).not.toContain('routing is off')
  })

  test('autoModeClassifier: on or off from the config, with the opt-out\'s effect', () => {
    expect(statusText(cfg({}), STATS)).toContain('autoModeClassifier: on')
    const off = statusText(cfg({}, { autoModeClassifier: false }), STATS)
    expect(off).toContain('autoModeClassifier: off')
    expect(off).not.toContain('autoModeClassifier: on')
  })

  test('the config file line: loaded, missing, error with its reason; absent without a file state', () => {
    const p = '/home/tester/.claude/provider-router.json'
    expect(statusText(cfg({}, { file: { path: p, status: 'loaded' } }), STATS)).toContain(`config file: ${p} (loaded)`)
    expect(statusText(cfg({}, { file: { path: p, status: 'missing' } }), STATS)).toContain(`config file: ${p} (missing)`)
    expect(statusText(cfg({}, { file: { path: p, status: 'error', error: 'invalid JSON' } }), STATS)).toContain(`config file: ${p} (error: invalid JSON)`)
    expect(statusText(cfg({}, { file: { path: undefined, status: 'missing' } }), STATS)).toContain('config file: (neither CLAUDE_CONFIG_DIR nor HOME is set) (missing)')
    expect(statusText(cfg({}), STATS)).not.toContain('config file:')
  })

  test('the config file line never shows a key', () => {
    const t = statusText(cfg({ openai: OA }, { file: { path: `/home/${OA}/provider-router.json`, status: 'error', error: `read failed ${OA}` } }), STATS)
    expect(t).toContain('config file:')
    expect(t).not.toContain(OA)
  })

  test('classifier requests passed and refused, from the counters', () => {
    const t = statusText(cfg({}), { ...STATS, classifierPassed: 3, classifierRefused: 1 })
    expect(t).toContain('classifier requests: passed 3, refused 1')
    expect(statusText(cfg({}), STATS)).toContain('classifier requests: passed 0, refused 0')
  })

  test('the transport line: curl, or fetch with its 30 s limit; absent when unknown', () => {
    expect(statusText(cfg({}), STATS, 'curl')).toContain('transport: curl')
    expect(statusText(cfg({}), STATS, 'curl')).not.toContain('30 s limit')
    expect(statusText(cfg({}), STATS, 'fetch')).toContain('transport: fetch (30 s limit)')
    expect(statusText(cfg({}), STATS)).not.toContain('transport:')
  })

  test('no custom endpoints: says so', () => {
    expect(statusText(cfg({}), STATS)).toContain('custom: none')
  })

  test('config warnings are shown', () => {
    const t = statusText(cfg({}, { warnings: ['customEndpoints entry 1 skipped: expected name=http(s)://url'] }), STATS)
    expect(t).toContain('customEndpoints entry 1 skipped')
  })

  test('a url with user info is shown without it', () => {
    const t = statusText(cfg({}, { custom: new Map([['gw', { url: 'https://user:pa55word@gw.example/v1', key: undefined }]]) }), STATS)
    expect(t).not.toContain('pa55word')
    expect(t).toContain('https://gw.example/v1')
  })
})

describe('xai row', () => {
  test('/providers status line: base URL and key yes/no, with the key names when unset', () => {
    const withKey = statusText(cfg({ xai: XA }), STATS)
    expect(withKey).toMatch(/xai\s+https:\/\/api\.x\.ai\/v1\s+key: yes/)
    expect(withKey).not.toContain(XA)
    const noKey = statusText(cfg({}), STATS)
    expect(noKey).toMatch(/xai\s+https:\/\/api\.x\.ai\/v1\s+key: no \(set XAI_API_KEY or \/config xaiApiKey\)/)
  })

  test('models: GET https://api.x.ai/v1/models with the bearer key, ids listed as xai:<id>', async () => {
    const p = provider([{ status: 200, text: openaiList(['grok-4.7', 'grok-4.3']) }])
    const t = await listModels(p.fetch, cfg({ xai: XA }), sleeper().sleep)
    expect(p.calls.map(c => c.url)).toEqual(['https://api.x.ai/v1/models'])
    expect(p.calls[0]!.init.method).toBe('GET')
    expect(p.calls[0]!.init.headers.authorization).toBe(`Bearer ${XA}`)
    expect(t).toContain('xai: 2 models')
    expect(t).toContain('xai:grok-4.7')
    expect(t).toContain('xai:grok-4.3')
    expect(t).not.toContain(XA)
  })

  test('models: an unkeyed xai row is skipped with no call', async () => {
    const p = provider([{ status: 200, text: openaiList(['gpt-5']) }])
    const t = await listModels(p.fetch, cfg({ openai: OA }), sleeper().sleep)
    expect(p.calls.some(c => c.url.includes('x.ai'))).toBe(false)
    expect(t).toContain('xai: skipped (no key)')
  })

  test('models: an xAI error echoing the key is reported without it', async () => {
    const p = provider([{ status: 401, text: JSON.stringify({ error: { message: `Incorrect API key: ${XA}` } }) }])
    const t = await listModels(p.fetch, cfg({ xai: XA }), sleeper().sleep)
    expect(t).toContain('[provider-router] xai error 401')
    expect(t).not.toContain(XA)
  })
})

describe('openrouter row', () => {
  const OR = 'or-test-key-FFFF6666'

  test('/providers status line: base URL and key yes/no, with the key names when unset', () => {
    const withKey = statusText(cfg({ openrouter: OR }), STATS)
    expect(withKey).toMatch(/openrouter\s+https:\/\/openrouter\.ai\/api\s+key: yes/)
    expect(withKey).not.toContain(OR)
    const noKey = statusText(cfg({}), STATS)
    expect(noKey).toMatch(/openrouter\s+https:\/\/openrouter\.ai\/api\s+key: no \(set OPENROUTER_API_KEY or \/config openrouterApiKey\)/)
  })

  test('the filter lines: hosts and models; only, none, undetermined', () => {
    const only = statusText(cfg({ openrouter: OR }, { openrouterFilter: { kind: 'only', slugs: ['z-ai', 'deepinfra'] }, openrouterModels: { kind: 'only', entries: ['amazon', 'meta-llama/x'] } }), STATS)
    expect(only).toContain('openrouter hosts: only z-ai, deepinfra')
    expect(only).toContain('openrouter models: only amazon, meta-llama/x')
    const none = statusText(cfg({}), STATS)
    expect(none).toContain('openrouter hosts: none (no provider restriction)')
    expect(none).toContain('openrouter models: none (no model restriction)')
    const bad = statusText(cfg({}, { openrouterFilter: { kind: 'undetermined', reason: 'the config file is not read yet' }, openrouterModels: { kind: 'undetermined', reason: 'config file unreadable' } }), STATS)
    expect(bad).toContain('openrouter hosts: undetermined (the config file is not read yet); openrouter: requests are refused')
    expect(bad).toContain('openrouter models: undetermined (config file unreadable); openrouter: requests are refused')
    for (const t of [only, none, bad]) expect(t).not.toContain(OR)
  })

  test('models: GET <base>/v1/models with the bearer key, ids listed as openrouter:<id>', async () => {
    const p = provider([{ status: 200, text: openaiList(['z-ai/glm-4.6', 'anthropic/claude-sonnet-4.5']) }])
    const t = await listModels(p.fetch, cfg({ openrouter: OR }), sleeper().sleep)
    expect(p.calls.map(c => c.url)).toEqual(['https://openrouter.ai/api/v1/models?limit=1000'])
    expect(p.calls[0]!.init.method).toBe('GET')
    expect(p.calls[0]!.init.headers.authorization).toBe(`Bearer ${OR}`)
    expect(p.calls[0]!.init.headers['x-api-key']).toBeUndefined()
    expect(t).toContain('openrouter: 2 models')
    expect(t).toContain('openrouter:z-ai/glm-4.6')
    expect(t).not.toContain(OR)
  })

  test('models: an unkeyed openrouter row is skipped with no call', async () => {
    const p = provider([{ status: 200, text: openaiList(['gpt-5']) }])
    const t = await listModels(p.fetch, cfg({ openai: OA }), sleeper().sleep)
    expect(p.calls.some(c => c.url.includes('openrouter'))).toBe(false)
    expect(t).toContain('openrouter: skipped (no key)')
  })

  describe('openrouterAuthor', () => {
    test('prefixed 3-segment id: the author after the anthropic/ prefix', () => {
      expect(openrouterAuthor('anthropic/amazon/nova-pro-v1')).toBe('amazon')
    })
    test('prefixed 2-segment Claude id: anthropic', () => {
      expect(openrouterAuthor('anthropic/claude-haiku-5.5')).toBe('anthropic')
    })
    test('unprefixed id: the first segment', () => {
      expect(openrouterAuthor('amazon/nova-pro-v1')).toBe('amazon')
    })
    test('a [1m] suffix does not change the author', () => {
      expect(openrouterAuthor('anthropic/z-ai/glm-5.4[1m]')).toBe('z-ai')
      expect(openrouterAuthor('anthropic/claude-haiku-5.5[1m]')).toBe('anthropic')
    })
    test('an id without / has no author', () => {
      expect(openrouterAuthor('gpt-5')).toBeUndefined()
      expect(openrouterAuthor('')).toBeUndefined()
    })
    test('the author is lower-cased', () => {
      expect(openrouterAuthor('anthropic/Amazon/Nova-Pro')).toBe('amazon')
    })
  })

  describe('openrouterListId', () => {
    test('a wrapped non-Anthropic id loses the prefix and [1m]', () => {
      expect(openrouterListId('anthropic/amazon/ergo-1.0[1m]')).toBe('amazon/ergo-1.0')
      expect(openrouterListId('anthropic/amazon/nova-pro-v1')).toBe('amazon/nova-pro-v1')
    })
    test('an Anthropic id is unchanged, [1m] included', () => {
      expect(openrouterListId('anthropic/claude-haiku-5.5[1m]')).toBe('anthropic/claude-haiku-5.5[1m]')
      expect(openrouterListId('anthropic/claude-haiku-5.5')).toBe('anthropic/claude-haiku-5.5')
    })
    test('a plain id is unchanged', () => {
      expect(openrouterListId('z-ai/glm-4.6')).toBe('z-ai/glm-4.6')
      expect(openrouterListId('gpt-5')).toBe('gpt-5')
      expect(openrouterListId('amazon/ergo-1.0[1m]')).toBe('amazon/ergo-1.0[1m]')
    })
  })

  describe('real ids in the listing', () => {
    const IDS = [
      'anthropic/amazon/nova-pro-v1',
      'anthropic/amazon/ergo-1.0[1m]',
      'amazon/ergo-1.0',
      'anthropic/z-ai/glm-5.4[1m]',
      'anthropic/claude-haiku-5.5[1m]',
    ]
    const run = async (openrouterFilter: any) => {
      const p = provider([{ status: 200, text: anthropicList(IDS) }])
      const t = await listModels(p.fetch, cfg({ openrouter: OR }, { openrouterFilter }), sleeper().sleep)
      return { p, t }
    }

    test('ids are normalized and duplicates listed once', async () => {
      const { t } = await run({ kind: 'none' })
      expect(t).toContain('openrouter: 4 models')
      expect(t).toContain('openrouter:amazon/nova-pro-v1')
      expect(t.split('openrouter:amazon/ergo-1.0').length - 1).toBe(1)
      expect(t).toContain('openrouter:z-ai/glm-5.4\n')
      expect(t).toContain('openrouter:anthropic/claude-haiku-5.5[1m]')
      expect(t).not.toContain('anthropic/amazon')
      expect(t).not.toContain('anthropic/z-ai')
      expect(t).not.toContain(OR)
    })

    test('a host filter does not narrow the list by author', async () => {
      const { t } = await run({ kind: 'only', slugs: ['amazon'] })
      expect(t).toContain('openrouter: 4 models')
      expect(t).not.toContain('by author')
      expect(t).toContain('openrouter:z-ai/glm-5.4')
      expect(t).toContain('openrouter:anthropic/claude-haiku-5.5[1m]')
    })

    test('undetermined: no fetch for openrouter, the reason is printed', async () => {
      const { p, t } = await run({ kind: 'undetermined', reason: 'the config file is not read yet' })
      expect(p.calls.length).toBe(0)
      expect(t).toContain('openrouter: not listed (filter undetermined: the config file is not read yet)')
    })

    test('no key wins over the filter', async () => {
      const p = provider([{ status: 200, text: openaiList(['gpt-5']) }])
      const t = await listModels(p.fetch, cfg({ openai: OA }, { openrouterFilter: { kind: 'undetermined', reason: 'x' } }), sleeper().sleep)
      expect(t).toContain('openrouter: skipped (no key)')
      expect(t).not.toContain('not listed')
    })

    test('other rows are untouched by the filter', async () => {
      const p = provider(url => (url.includes('openrouter') ? { status: 200, text: anthropicList(IDS) } : { status: 200, text: openaiList(['gpt-5', 'gpt-4o']) }))
      const t = await listModels(p.fetch, cfg({ openai: OA, openrouter: OR }, { openrouterFilter: { kind: 'only', slugs: ['amazon'] } }), sleeper().sleep)
      expect(t).toContain('openai: 2 models')
      expect(t).toContain('openai:gpt-5')
    })
  })
})

describe('openrouter models narrowing and host warning', () => {
  const OR = 'or-test-key-FFFF6666'
  const MODELS_URL = 'https://openrouter.ai/api/v1/models?limit=1000'
  const HOSTS_URL = 'https://openrouter.ai/api/v1/providers'
  const IDS = ['anthropic/amazon/nova-pro-v1', 'anthropic/amazon/ergo-1.0[1m]', 'anthropic/z-ai/glm-5.4[1m]', 'meta-llama/llama-4', 'anthropic/claude-haiku-5.5[1m]']
  const hosts = (slugs: string[]) => JSON.stringify({ data: slugs.map(slug => ({ slug, name: `Name of ${slug}`, secret_field: 'LEAK-ME' })) })
  const HOSTS = hosts(['amazon-bedrock', 'amazon-nova', 'amazon-extra', 'amazon-more', 'z-ai', 'deepinfra'])
  const serve = (hostAnswer: { status: number; text: string } | Error = { status: 200, text: HOSTS }) =>
    provider((url: string) => (url === HOSTS_URL ? (hostAnswer as any) : url === MODELS_URL ? { status: 200, text: anthropicList(IDS) } : { status: 404, text: '' }))
  const run = (over: any, p = serve()) => listModels(p.fetch, cfg({ openrouter: OR }, over), sleeper().sleep).then(t => ({ t, p }))

  test('openrouterModels author narrows the list; header says N of M and names the entries', async () => {
    const { t } = await run({ openrouterModels: { kind: 'only', entries: ['amazon'] } })
    expect(t).toContain('openrouter: 2 of 5 models (models: amazon)')
    expect(t).toContain('openrouter:amazon/nova-pro-v1')
    expect(t).toContain('openrouter:amazon/ergo-1.0')
    expect(t).not.toContain('openrouter:z-ai')
    expect(t).not.toContain('openrouter:meta-llama')
    expect(t).not.toContain('claude-haiku')
  })

  test('openrouterModels exact id and several entries', async () => {
    const { t } = await run({ openrouterModels: { kind: 'only', entries: ['amazon/ergo-1.0', 'meta-llama'] } })
    expect(t).toContain('openrouter: 2 of 5 models (models: amazon/ergo-1.0, meta-llama)')
    expect(t).toContain('openrouter:amazon/ergo-1.0')
    expect(t).toContain('openrouter:meta-llama/llama-4')
    expect(t).not.toContain('nova-pro')
  })

  test('no models filter: plain count', async () => {
    const { t } = await run({})
    expect(t).toContain('openrouter: 5 models')
    expect(t).not.toContain(' of ')
  })

  test('undetermined models filter: not listed, nothing fetched (no providers fetch either)', async () => {
    const { t, p } = await run({ openrouterModels: { kind: 'undetermined', reason: 'the config file is not read yet' }, openrouterFilter: { kind: 'only', slugs: ['amazon'] } })
    expect(p.calls.length).toBe(0)
    expect(t).toContain('openrouter: not listed (models filter undetermined: the config file is not read yet)')
  })

  test('undetermined host filter: no providers fetch', async () => {
    const { p } = await run({ openrouterFilter: { kind: 'undetermined', reason: 'x' } })
    expect(p.calls.length).toBe(0)
  })

  test('unknown host slug: warning with hints, own slug only; the providers call has no auth and no key in the URL', async () => {
    const { t, p } = await run({ openrouterFilter: { kind: 'only', slugs: ['amazon'] }, openrouterModels: { kind: 'only', entries: ['amazon'] } })
    expect(t).toContain('openrouter: warning: not an OpenRouter host: amazon (hosts look like amazon-bedrock, amazon-nova, amazon-extra)')
    expect(t).not.toContain('amazon-more')
    expect(t).not.toContain('LEAK-ME')
    expect(t).not.toContain('Name of')
    const hostCalls = p.calls.filter(c => c.url === HOSTS_URL)
    expect(hostCalls.length).toBe(1)
    expect(hostCalls[0]!.init.method).toBe('GET')
    expect(hostCalls[0]!.init.headers).toEqual({})
    expect(p.calls.every(c => !c.url.includes(OR))).toBe(true)
    expect(t).not.toContain(OR)
  })

  test('a known host prints no warning and no hint; a base with a path is checked by its first segment', async () => {
    const { t } = await run({ openrouterFilter: { kind: 'only', slugs: ['amazon-bedrock', 'deepinfra/fp8'] }, openrouterModels: { kind: 'only', entries: ['amazon'] } })
    expect(t).not.toContain('warning')
  })

  test('unknown slug without a similar host: warning without hints', async () => {
    const { t } = await run({ openrouterFilter: { kind: 'only', slugs: ['nonesuch'] }, openrouterModels: { kind: 'only', entries: ['amazon'] } })
    expect(t).toContain('openrouter: warning: not an OpenRouter host: nonesuch')
    expect(t).not.toContain('hosts look like')
  })

  test('an empty host list, or one with no slug, prints no warning', async () => {
    for (const text of [JSON.stringify({ data: [] }), JSON.stringify({ data: [{ name: 'x' }, { slug: 7 }, null] })]) {
      const p = serve({ status: 200, text })
      const { t } = await run({ openrouterFilter: { kind: 'only', slugs: ['amazon-bedrock', 'nonesuch'] }, openrouterModels: { kind: 'only', entries: ['amazon'] } }, p)
      expect(p.calls.filter(c => c.url === HOSTS_URL).length).toBe(1)
      expect(t).not.toContain('warning')
      expect(t).toContain('openrouter: 2 of 5 models (models: amazon)')
    }
  })

  test('a listed [1m] id is kept by its exact entry, with or without the suffix', async () => {
    for (const entry of ['anthropic/claude-haiku-5.5', 'anthropic/claude-haiku-5.5[1m]']) {
      const { t } = await run({ openrouterModels: { kind: 'only', entries: [entry] } })
      expect(t).toContain(`openrouter: 1 of 5 models (models: ${entry})`)
      expect(t).toContain('openrouter:anthropic/claude-haiku-5.5[1m]')
    }
  })

  test('hint slugs that do not match the slug pattern are dropped', async () => {
    const p = serve({ status: 200, text: hosts(['amazon-ok', 'amazon BAD slug', 'amazon-\u0001x']) })
    const { t } = await run({ openrouterFilter: { kind: 'only', slugs: ['amazon'] }, openrouterModels: { kind: 'only', entries: ['amazon'] } }, p)
    expect(t).toContain('(hosts look like amazon-ok)')
    expect(t).not.toContain('BAD')
  })

  test('providers fetch failure, bad status, bad body: nothing extra, list still shown', async () => {
    for (const ans of [new Error('boom'), { status: 500, text: 'oops' }, { status: 200, text: 'not json' }, { status: 200, text: '{"data":5}' }] as any[]) {
      const { t, p } = await run({ openrouterFilter: { kind: 'only', slugs: ['amazon'] }, openrouterModels: { kind: 'only', entries: ['amazon'] } }, serve(ans))
      expect(t).toContain('openrouter: 2 of 5 models')
      expect(t).not.toContain('warning')
      expect(t).not.toContain('boom')
      expect(t).not.toContain('oops')
      expect(p.calls.filter(c => c.url === HOSTS_URL).length).toBe(1)
    }
  })

  test('providers fetch timeout: nothing extra, bounded by the list timeout', async () => {
    const fetch = (url: string) => (url === HOSTS_URL ? new Promise<any>(() => {}) : Promise.resolve({ status: 200, ok: true, text: anthropicList(IDS) }))
    const timers: number[] = []
    const sleep = async (ms: number) => {
      timers.push(ms)
      for (let i = 0; i < 50; i++) await Promise.resolve()
    }
    const t = await listModels(fetch as any, cfg({ openrouter: OR }, { openrouterFilter: { kind: 'only', slugs: ['amazon'] }, openrouterModels: { kind: 'only', entries: ['amazon'] } }), sleep)
    expect(timers).toContain(LIST_TIMEOUT_MS)
    expect(t).toContain('openrouter: 2 of 5 models')
    expect(t).not.toContain('warning')
  })

  test('no host filter: the providers list is not fetched', async () => {
    const { p } = await run({ openrouterModels: { kind: 'only', entries: ['amazon'] } })
    expect(p.calls.map(c => c.url)).toEqual([MODELS_URL])
  })

  test('host filter set, models filter unset: the "no longer narrows" line', async () => {
    const { t } = await run({ openrouterFilter: { kind: 'only', slugs: ['amazon-bedrock'] } })
    expect(t).toContain('openrouter: the host filter (openrouterProviders) no longer narrows this list; use openrouterModels to list fewer models')
    const set = await run({ openrouterFilter: { kind: 'only', slugs: ['amazon-bedrock'] }, openrouterModels: { kind: 'only', entries: ['amazon'] } })
    expect(set.t).not.toContain('no longer narrows')
    const none = await run({})
    expect(none.t).not.toContain('no longer narrows')
  })

  test('a key-bearing slug in a warning is redacted', async () => {
    const { t } = await run({ openrouterFilter: { kind: 'only', slugs: [OR] }, openrouterModels: { kind: 'only', entries: ['amazon'] } })
    expect(t).not.toContain(OR)
  })
})

describe('providersCommand', () => {
  test('without args: status only, no network', async () => {
    const p = provider([{ status: 500, text: '' }])
    const t = await providersCommand('', full(), p.fetch, STATS, sleeper().sleep)
    expect(p.calls.length).toBe(0)
    expect(t).toContain('shadowLeaks 0')
  })

  test('without args: the transport line is passed through', async () => {
    const p = provider([{ status: 500, text: '' }])
    expect(await providersCommand('', full(), p.fetch, STATS, sleeper().sleep, 'fetch')).toContain('transport: fetch (30 s limit)')
    expect(await providersCommand('', full(), p.fetch, STATS, sleeper().sleep, 'curl')).toContain('transport: curl')
    expect(p.calls.length).toBe(0)
  })

  test('unknown argument: usage line, no network', async () => {
    const p = provider([{ status: 500, text: '' }])
    const t = await providersCommand('bogus', full(), p.fetch, STATS, sleeper().sleep)
    expect(p.calls.length).toBe(0)
    expect(t).toContain('usage: /providers [models | config]')
  })

  test('models: Anthropic shape for anthropic and zai, OpenAI shape for openai and custom', async () => {
    const p = provider(url => {
      if (url.startsWith('https://api.anthropic.com/')) return { status: 200, text: anthropicList(['claude-opus-4-6', 'claude-haiku-4-5']) }
      if (url.startsWith('https://api.z.ai/')) return { status: 200, text: anthropicList(['glm-5.3']) }
      if (url.startsWith('https://api.openai.com/')) return { status: 200, text: openaiList(['gpt-5', 'o3']) }
      if (url.startsWith('http://gateway.example.internal')) return { status: 200, text: openaiList(['llama-3']) }
      return { status: 200, text: openaiList(['qwen']) }
    })
    const t = await providersCommand('models', full(), p.fetch, STATS, sleeper().sleep)
    const byUrl = new Map(p.calls.map(c => [c.url, c.init]))
    const an = byUrl.get('https://api.anthropic.com/v1/models?limit=1000')!
    expect(an.method).toBe('GET')
    expect(an.headers['x-api-key']).toBe(AN)
    expect(an.headers['anthropic-version']).toBe('2023-06-01')
    const za = byUrl.get('https://api.z.ai/api/anthropic/v1/models?limit=1000')!
    expect(za.headers.authorization).toBe(`Bearer ${ZA}`)
    expect(za.headers['x-api-key']).toBeUndefined()
    const oa = byUrl.get('https://api.openai.com/v1/models')!
    expect(oa.headers.authorization).toBe(`Bearer ${OA}`)
    const gw = byUrl.get('http://gateway.example.internal:4000/v1/models')!
    expect(gw.headers.authorization).toBe(`Bearer ${GW}`)
    const local = byUrl.get('http://localhost:8000/v1/models')!
    expect(local.headers.authorization).toBeUndefined()
    expect(t).toContain('anthropic:claude-opus-4-6')
    expect(t).toContain('zai:glm-5.3')
    expect(t).toContain('openai:gpt-5')
    expect(t).toContain('custom:gw:llama-3')
    expect(t).toContain('custom:local:qwen')
    for (const k of [OA, AN, ZA, GW]) expect(t).not.toContain(k)
  })

  test('models: a provider without a key is skipped, not called', async () => {
    const p = provider([{ status: 200, text: openaiList(['gpt-5']) }])
    const t = await listModels(p.fetch, cfg({ openai: OA }), sleeper().sleep)
    expect(p.calls.map(c => c.url)).toEqual(['https://api.openai.com/v1/models'])
    expect(t).toMatch(/anthropic: skipped \(no key\)/)
    expect(t).toMatch(/zai: skipped \(no key\)/)
  })

  test('models: no provider usable says how to add one', async () => {
    const p = provider([{ status: 200, text: '' }])
    const t = await listModels(p.fetch, cfg({}), sleeper().sleep)
    expect(p.calls.length).toBe(0)
    expect(t).toContain('no provider has a key')
  })

  test('models: provider down (5xx, 401 echoing the key, unreachable) is reported per provider', async () => {
    const p = provider(url => {
      if (url.includes('anthropic.com')) return { status: 503, text: JSON.stringify({ error: { type: 'overloaded_error', message: 'Overloaded' } }) }
      if (url.includes('openai.com')) return { status: 401, text: JSON.stringify({ error: { message: `Incorrect API key provided: ${OA}` } }) }
      if (url.includes('z.ai')) return new Error(`connect ECONNREFUSED (key ${ZA})`)
      return { status: 200, text: 'not json' }
    })
    const t = await listModels(p.fetch, full(), sleeper().sleep)
    expect(t).toContain('[provider-router] anthropic error 503')
    expect(t).toContain('[provider-router] openai error 401')
    expect(t).toContain('[provider-router] zai error')
    expect(t).toContain('unreachable')
    expect(t).toContain('custom:gw')
    expect(t).toContain('unreadable model list')
    for (const k of [OA, AN, ZA, GW]) expect(t).not.toContain(k)
  })
})

describe('models: timeout', () => {
  test('a provider that never answers is reported after the timeout; the others still list', async () => {
    const hanging = (url: string, _init: any) => (url.includes('gateway') ? new Promise<any>(() => {}) : Promise.resolve({ status: 200, ok: true, text: openaiList(['m1']) }))
    const timers: number[] = []
    // A sleep that fires at once: the hanging fetch loses, answered ones win (they resolve first).
    const sleep = async (ms: number) => {
      timers.push(ms)
      for (let i = 0; i < 50; i++) await Promise.resolve()
    }
    const c = cfg({}, { custom: new Map([['gw', { url: 'http://gateway.example.internal:4000/v1', key: undefined }], ['local', { url: 'http://localhost:8000/v1', key: undefined }]]) })
    const out = await listModels(hanging as any, c, sleep)
    expect(out).toContain('custom:gw: no answer within 20 s')
    expect(out).toContain('custom:local: 1 model')
    expect(timers.every(ms => ms === LIST_TIMEOUT_MS)).toBe(true)
  })
})

describe('through the plugin', () => {
  test('/providers answers with the status and no network', async ($, on) => {
    const net: any[] = []
    on('http.fetch', (_$, e) => {
      net.push(e)
      return { value: { status: 200, ok: true, headers: {}, text: '' } }
    })
    on('env.get', (_$, e: any) => ({ value: e.name === 'OPENAI_API_KEY' ? OA : undefined }) as any)
    const r: any = await ($ as any).command.run({ command: 'providers', args: '' })
    expect(r.text).toMatch(/openai\s.*key: yes/)
    expect(r.text).toMatch(/anthropic\s.*key: no/)
    expect(r.text).toContain('shadowLeaks 0')
    expect(r.text).not.toContain(OA)
    expect(net.length).toBe(0)
  })
})

describe('providersCommand config', () => {
  const file = (json: unknown) => {
    const parsed = parseConfigFile(JSON.stringify(json))
    if (!parsed.ok) throw new Error('bad fixture')
    return Object.assign(newConfigFile(), { resolved: true, path: '/home/t/.claude/provider-router.json', status: 'loaded', mtimeMs: 1, good: parsed.values })
  }
  const run = async (args: string) => {
    const f = file({ openrouterProviders: ['amazon'] })
    const p = provider([{ status: 500, text: '' }])
    const c = buildConfig({ keys: {}, customKeys: new Map(), rawKeys: [], warnings: [] }, {}, f)
    const text = await providersCommand(args, c, p.fetch, STATS, sleeper().sleep, undefined, { options: {}, file: f })
    return { text, calls: p.calls }
  }

  test('`config` shows the merged settings, no network', async () => {
    const r = await run('config')
    expect(r.text).toContain('openrouterProviders: only amazon [file]')
    expect(r.calls.length).toBe(0)
  })

  test('the subcommand is matched in any letter case and with extra spaces', async () => {
    expect((await run('  CONFIG  ')).text).toContain('openrouterProviders: only amazon [file]')
  })

  test('`config` with an unknown argument is a usage line, no network', async () => {
    const r = await run('config bogus')
    expect(r.text).toContain('usage: /providers config')
    expect(r.calls.length).toBe(0)
  })

  test('set and unset take the value from the original text; the subcommand and field in any case', async () => {
    const f = file({})
    const writes: string[] = []
    const io = {
      stat: async () => ({ kind: 'file', size: 2 }),
      exists: async () => true,
      read: async () => '{}',
      write: async (_p: string, t: string) => void writes.push(t),
    }
    const c = buildConfig({ keys: {}, customKeys: new Map(), rawKeys: [], warnings: [] }, {}, f)
    const p = provider([{ status: 500, text: '' }])
    const text = await providersCommand('CONFIG Set CustomEndpoints Gw=http://GW.Example/V1', c, p.fetch, STATS, sleeper().sleep, undefined, { options: {}, file: f, io })
    expect(JSON.parse(writes[0]!)).toEqual({ customEndpoints: ['Gw=http://GW.Example/V1'] })
    expect(text).toContain('config set: customEndpoints written to')
    expect(p.calls.length).toBe(0)
  })

  test('set without the editing I/O is refused, nothing written', async () => {
    const r = await run('config set openrouterProviders amazon')
    expect(r.text).toContain('editing is not available')
    expect(r.calls.length).toBe(0)
  })
})
