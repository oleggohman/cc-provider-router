import { describe, expect, test } from 'claude-code/testing'
import { compactThreshold, maybeCompact, type UsageMap } from './context.ts'
import { fetchSide, markStep, onSubagentTurnEnd, onUnprefixedStep, register, routedStep } from './register.ts'
import { clearLoop, newLoopStore } from './loop-store.ts'
import { classifyModel } from './route.ts'
import { SHADOW_MODEL, beginShadow, endShadow, latestJob, noteStep, resetShadow, sessionFlags, shadowFetch, shadowStats } from './shadow.ts'
import type { ThreadState } from './thread.ts'
import type { TransportCache } from './transport.ts'
import { cfg, drain, engine, provider, sleeper, step, tick } from '../tests/harness.ts'

test('unprefixed turn.step passes through to next unchanged', async ($, on) => {
  on('clock.sleep', () => ({ value: undefined }) as any)
  const seen: any[] = []
  on('turn.step', async function* (_$, e) {
    seen.push(e)
    yield { kind: 'text', index: 0, text: 'from-engine' } as any
    yield { kind: 'stop', stopReason: 'end_turn', usage: { input_tokens: 1, output_tokens: 1, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } } as any
    return { turnId: e.turnId, index: e.index, answer: 'from-engine', toolUses: [] } as any
  })

  const e = { turnId: 't1', index: 0, model: 'claude-haiku-4-5', messageCount: 1 }
  const { chunks, result } = await drain($.turn.step(e) as any)

  expect(seen.length).toBe(1)
  expect(seen[0].model).toBe('claude-haiku-4-5')
  expect(seen[0].turnId).toBe('t1')
  expect(chunks[0].text).toBe('from-engine')
  expect(result.answer).toBe('from-engine')
})

// ---------------------------------------------------------------------------
// Loop state kept by the router across steps (usage for compaction, thread
// state for continues).

function loopState() {
  const usage = new Map<string, any>([['main', { model: 'openai:gpt-5', inputTokens: 1 }], ['ag-1', { model: 'openai:gpt-5', inputTokens: 2 }]])
  const threads = new Map<string, any>([['main', { system: 'S', tools: [], base: [] }], ['ag-1', { system: 'A', tools: [{ name: 'Bash' }], base: [{ role: 'user', content: 'x' }] }]])
  return { usage, threads }
}

test('an unprefixed step forgets that loop only (back on the subscription)', () => {
  const s = loopState()
  onUnprefixedStep(s, undefined)
  expect(s.usage.has('main')).toBe(false)
  expect(s.threads.has('main')).toBe(false)
  expect(s.threads.has('ag-1')).toBe(true)
  onUnprefixedStep(s, 'ag-1')
  expect(s.usage.size + s.threads.size).toBe(0)
})

test('an unprefixed step asks for a tombstone per loop, saying whether memory had an entry; a hung set never delays it', async () => {
  const s = loopState()
  const asked: [string, boolean][] = []
  onUnprefixedStep(s, 'ag-1', (k, had) => asked.push([k, had]))
  onUnprefixedStep(s, 'ag-1', (k, had) => asked.push([k, had]))
  expect(asked).toEqual([['ag-1', true], ['ag-1', false]])
  // A failing tombstone request never fails the step.
  onUnprefixedStep(s, undefined, () => {
    throw new Error('boom')
  })
  expect(s.threads.has('main')).toBe(false)
  // With the real store over a `set` that never answers: returns at once.
  const sets: any[] = []
  const hung = { state: { set: (r: any, v: any) => (sets.push([r, v]), new Promise<never>(() => {})) }, clock: { sleep: () => new Promise<void>(() => {}) } }
  const store = newLoopStore()
  const s2 = loopState()
  expect(onUnprefixedStep(s2, undefined, (k, had) => clearLoop(hung, store, k, had))).toBe(undefined)
  expect(s2.threads.has('main')).toBe(false)
  await tick()
  expect(sets).toEqual([[{ plugin: 'provider-router', key: 'loops', id: 'main' }, { v: 1, cleared: true }]])
})

test("a subagent's turn end frees its usage and conversation, keeps its system prompt and tools for a resume", () => {
  const s = loopState()
  onSubagentTurnEnd(s, 'ag-1')
  expect(s.usage.has('ag-1')).toBe(false)
  expect(s.threads.get('ag-1')).toEqual({ system: 'A', tools: [{ name: 'Bash' }], base: undefined })
  expect(s.usage.has('main')).toBe(true)
  expect(s.threads.get('main').base).toEqual([])
})

function engineStub(on: any) {
  const seen: any[] = []
  on('turn.step', async function* (_$: any, e: any) {
    seen.push(e)
    return { turnId: e.turnId, index: e.index, answer: 'ENGINE', toolUses: [] } as any
  } as any)
  return seen
}

test('a malformed prefixed id is answered locally and never reaches the engine', async ($, on) => {
  on('clock.sleep', () => ({ value: undefined }) as any)
  const seen = engineStub(on)
  for (const model of ['openai:', 'xai:', 'custom:gw', 'custom:gw:']) {
    const { result } = await drain($.turn.step({ turnId: 't1', index: 0, model, messageCount: 1 }) as any)
    expect(result.answer).toContain('[provider-router]')
    expect(result.answer).toContain('malformed model id')
    expect(result.stopReason).toBe('refusal')
  }
  expect(seen.length).toBe(0)
})

test('an xai: step with no key is answered locally: no shadow, no network', async ($, on) => {
  on('clock.sleep', () => ({ value: undefined }) as any)
  on('env.get', () => ({ value: undefined }) as any)
  const net: any[] = []
  on('http.fetch', (_$: any, e: any) => {
    net.push(e)
    return { value: { status: 200, ok: true, headers: {}, text: '' } }
  })
  const seen = engineStub(on)
  const { result } = await drain($.turn.step({ turnId: 't1', index: 0, model: 'xai:grok-4.7', messageCount: 1 }) as any)
  expect(result.answer).toContain('[provider-router] xai error')
  expect(result.answer).toContain('XAI_API_KEY')
  expect(seen.length).toBe(0)
  expect(net.length).toBe(0)
})

test('a failed config load is not kept: the step ends with a local error, the next one loads again', async ($, on) => {
  on('clock.sleep', () => ({ value: undefined }) as any)
  let calls = 0
  on('env.get', (_$: any, e: any) => {
    if (calls++ === 0) throw new Error('env refused')
    return { value: e.name === 'OPENAI_API_KEY' ? 'sk-test-plugin-key-123456' : undefined }
  })
  const net: any[] = []
  on('http.fetch', (_$: any, e: any) => {
    net.push(e)
    return { value: { status: 200, ok: true, headers: {}, text: '' } }
  })
  const seen = engineStub(on)
  const first = await drain($.turn.step({ turnId: 't1', index: 0, model: 'openai:gpt-5', messageCount: 1 }) as any)
  expect(first.result.answer).toContain('[provider-router] openai error')
  expect(seen.length).toBe(0)
  const second = await drain($.turn.step({ turnId: 't1', index: 1, model: 'openai:gpt-5', messageCount: 1 }) as any)
  // Past the config and the key check: the engine was asked for the shadow.
  expect(second.result.answer).toContain('shadow request failed')
  expect(seen.length).toBe(1)
  expect(net.length).toBe(0)
})

test('session.start: /providers is registered with both subcommands in its hint', async ($, on) => {
  const specs: any[] = []
  on('command.register', (_$: any, e: any) => {
    specs.push(e)
    return { value: undefined } as any
  })
  on('session.start', (_$: any, e: any) => ({ cwd: e.cwd }) as any)
  await ($ as any).session.start({ cwd: '/tmp', surface: null, isInteractive: false })
  expect(specs.length).toBe(1)
  expect(specs[0].name).toBe('providers')
  expect(specs[0].argumentHint).toBe('[models | config]')
  expect(specs[0].description).toContain('/providers config')
})

test('session.start: a refused /providers registration does not fail the session', async ($, on) => {
  let asked = 0
  on('command.register', () => {
    asked++
    throw new Error('commands are off in this mode')
  })
  on('session.start', (_$: any, e: any) => ({ cwd: e.cwd }) as any)
  const r: any = await ($ as any).session.start({ cwd: '/tmp', surface: null, isInteractive: false })
  expect(asked).toBe(1)
  expect(r.cwd).toBe('/tmp')
})

// ---------------------------------------------------------------------------
// Session flags for the autoModeClassifier opt-out (shadow.ts): set by the
// turn.step hook for every step, before anything else runs.

test('markStep: a routed step of any loop sets routedSeen and stepSeen; an unprefixed step never clears routedSeen', () => {
  resetShadow()
  markStep(classifyModel('claude-haiku-4-5'))
  expect(sessionFlags()).toEqual({ routedSeen: false, stepSeen: true })
  markStep(classifyModel('custom:gw:m'))
  expect(sessionFlags()).toEqual({ routedSeen: true, stepSeen: true })
  markStep(classifyModel('claude-haiku-4-5'))
  expect(sessionFlags()).toEqual({ routedSeen: true, stepSeen: true })
  resetShadow()
})

test('markStep: a malformed prefixed id counts as routed (the stricter reading)', () => {
  resetShadow()
  markStep(classifyModel('openai:'))
  expect(sessionFlags()).toEqual({ routedSeen: true, stepSeen: true })
  resetShadow()
})

test('the plugin loads with autoModeClassifier false and unprefixed steps still pass through', { options: { autoModeClassifier: false } }, async ($, on) => {
  on('clock.sleep', () => ({ value: undefined }) as any)
  const seen = engineStub(on)
  const { result } = await drain($.turn.step({ turnId: 't1', index: 0, model: 'claude-haiku-4-5', messageCount: 1 }) as any)
  expect(seen.length).toBe(1)
  expect(result.answer).toBe('ENGINE')
})

// ---------------------------------------------------------------------------
// Provider transport (transport.ts): built from the http.fetch hook's own `$`
// for a captured shadow request's handler; shown by /providers.

const FAKE = 'FAKEKEYregister01234567'

function fake$(over: { spawn?: (req: any) => any; fetch?: (url: string, init: any) => Promise<any> } = {}) {
  const spawned: any[] = []
  const fetched: string[] = []
  const versionOk = (req: any) => {
    spawned.push(req)
    const chunks = req.argv.includes('--version')
      ? [{ stream: 'stdout', text: 'curl 8.7.1 (x) libcurl/8.7.1\n' }]
      : [{ stream: 'stdout', text: '{"ok":1}\n@@provider-router-status@@200' }]
    let i = 0
    return { [Symbol.asyncIterator]: () => ({ next: async () => (i < chunks.length ? { done: false, value: chunks[i++] } : { done: true, value: { code: 0, signal: null } }) }) }
  }
  const $ = {
    env: { get: async (n: string) => (n === 'OPENAI_API_KEY' ? FAKE : undefined) },
    process: { spawn: over.spawn ?? versionOk },
    clock: { sleep: () => new Promise<void>(() => undefined) },
    http: {
      fetch: over.fetch ?? (async (url: string) => (fetched.push(url), { status: 200, ok: true, headers: {}, text: '{}' })),
    },
  }
  return { $, spawned, fetched }
}

test('fetchSide: curl when curl --version runs (checked once per load); calls go through curl with the key on stdin only', async () => {
  const f = fake$()
  const t: TransportCache = {}
  const cache = {}
  const side = await fetchSide(f.$, new AbortController().signal, t, cache, {})
  expect(side.transport).toBe('curl')
  const r = await side.fetch('https://api.openai.com/v1/chat/completions', { method: 'POST', headers: { authorization: `Bearer ${FAKE}` }, body: '{}' })
  expect(r.status).toBe(200)
  await fetchSide(f.$, new AbortController().signal, t, cache, {})
  expect(f.spawned.filter(s => s.argv.includes('--version')).length).toBe(1)
  const call = f.spawned.find(s => !s.argv.includes('--version'))
  expect(call.argv).toEqual(['curl', '--disable', '--config', '-'])
  expect(JSON.stringify([call.argv, call.env]).includes(FAKE)).toBe(false)
  expect(f.fetched.length).toBe(0)
})

test('fetchSide: $.http.fetch when curl cannot be started', async () => {
  const f = fake$({
    spawn: () => {
      throw new Error('spawn curl ENOENT')
    },
  })
  const side = await fetchSide(f.$, new AbortController().signal, {}, {}, {})
  expect(side.transport).toBe('fetch')
  await side.fetch('https://api.openai.com/v1/chat/completions', { method: 'POST', headers: {}, body: '{}' })
  expect(f.fetched).toEqual(['https://api.openai.com/v1/chat/completions'])
})

// The `http.fetch` hook as register wires it (the kit's `$` has no `http`
// noun, so the registered hook cannot be driven through the plugin): `register`
// is called with a recording `on`, and the hook it registered, with its
// `.catch`, is run with the fake `$` above.
describe('the registered http.fetch hook', () => {
  const SHADOW_URL = 'https://api.anthropic.com/v1/messages?beta=true'

  function registered(options: Record<string, unknown> = {}) {
    const hooks = new Map<string, { hook: any; failed?: any }>()
    const on = (name: string, ...rest: any[]) => {
      const entry = { hook: rest[rest.length - 1], failed: undefined as any }
      hooks.set(name, entry)
      return { catch: (h: any) => void (entry.failed = h) }
    }
    register(on as any, options as any)
    return hooks.get('http.fetch')!
  }

  // An engine request of the main loop: `next.origin` as the host sets it.
  function engineFetch(body: Record<string, unknown>, headers: Record<string, string> = {}) {
    const init = { method: 'POST', headers: { 'content-type': 'application/json', 'x-claude-code-session-id': 'sess-1', ...headers }, body: JSON.stringify(body), compress: 'gzip' }
    return { url: SHADOW_URL, init }
  }

  function network() {
    const calls: any[] = []
    const next = Object.assign((e: any) => (calls.push(e), { value: { status: 200, ok: true, headers: {}, text: '{"network":true}' } }), {
      origin: { plugin: 'engine', tier: 'core' },
      signal: new AbortController().signal,
      called: false,
      error: { kind: 'throw', budget: 100 },
    })
    return { calls, next }
  }

  const shadowBody = { model: SHADOW_MODEL, messages: [{ role: 'user', content: 'hi' }], system: [{ type: 'text', text: 'SYS' }], max_tokens: 32000, metadata: { user_id: 'u' }, stream: true }
  const classifierBody = { max_tokens: 64, messages: [{ role: 'user', content: '<transcript>x</transcript>' }], metadata: { user_id: 'u' }, model: 'claude-sonnet-5', stop_sequences: ['</severity>'], system: [{ type: 'text', text: 'You are a security monitor for autonomous AI coding agents.' }], thinking: { type: 'disabled' } }
  const CLASSIFIER_HEADERS = { 'anthropic-beta': 'claude-code-20250219,auto-mode-classifier-2026-07-16,claude-code-side-query-2026-09-29', 'x-stainless-timeout': '60' }

  test('a captured shadow request is answered by the handler with the side built from the hook\'s own $ (curl), zero network calls', async () => {
    resetShadow()
    const { hook, failed } = registered()
    expect(typeof failed).toBe('function')
    const f = fake$()
    const net = network()
    const got: any[] = []
    const job = beginShadow('main', { messageCount: 1, handler: async (_body, side) => (got.push(side), 'SSE') })
    try {
      const out: any = await hook(f.$, engineFetch(shadowBody), net.next)
      expect(out.value.text).toBe('SSE')
      expect(got.length).toBe(1)
      expect(got[0].transport).toBe('curl')
      expect(got[0].signal).toBe(net.next.signal)
      expect(f.spawned.some((s: any) => s.argv.includes('--version'))).toBe(true)
      expect(net.calls.length).toBe(0)
    } finally {
      endShadow('main', job.id)
    }
  })

  test('the .catch refuses a request while a shadow is pending, so a hook overrun never lets it out', async () => {
    resetShadow()
    const { failed } = registered()
    const net = network()
    const job = beginShadow('main', { messageCount: 1 })
    try {
      const out: any = await failed(undefined, engineFetch({ model: 'claude-haiku-4-5', messages: [] }), net.next)
      expect(out.value.status).toBe(400)
      expect(net.calls.length).toBe(0)
    } finally {
      endShadow('main', job.id)
    }
  })

  test('autoModeClassifier: false from the options reaches the hook and its .catch: a classifier request is refused once a step was routed', async () => {
    resetShadow()
    noteStep(true)
    const off = registered({ autoModeClassifier: false })
    const f = fake$()
    const net = network()
    const ev = engineFetch(classifierBody, CLASSIFIER_HEADERS)
    expect(((await off.hook(f.$, ev, net.next)) as any).value.status).toBe(400)
    expect(((await off.failed(undefined, ev, net.next)) as any).value.status).toBe(400)
    expect(net.calls.length).toBe(0)
    // The shipped default lets it through.
    const on = registered()
    expect(((await on.hook(f.$, ev, net.next)) as any).value.text).toBe('{"network":true}')
    expect(net.calls.length).toBe(1)
  })
})

// The plugin's own config file (config.ts) as register wires it: re-read by
// mtime at a routed step's start, at /providers, and before the classifier
// predicate grants the exception; no reload, so the session flags stay.
describe('the config file, through the registered hooks', () => {
  const HOME = '/home/tester'
  const PATH = `${HOME}/.claude/provider-router.json`
  const SHADOW_URL = 'https://api.anthropic.com/v1/messages?beta=true'
  const classifierBody = { max_tokens: 64, messages: [{ role: 'user', content: '<transcript>x</transcript>' }], metadata: { user_id: 'u' }, model: 'claude-sonnet-5', stop_sequences: ['</severity>'], system: [{ type: 'text', text: 'You are a security monitor for autonomous AI coding agents.' }], thinking: { type: 'disabled' } }
  const classifierEv = () => ({
    url: SHADOW_URL,
    init: { method: 'POST', headers: { 'content-type': 'application/json', 'x-claude-code-session-id': 'sess-1', 'anthropic-beta': 'claude-code-20250219,auto-mode-classifier-2026-07-16' }, body: JSON.stringify(classifierBody) },
  })

  function registeredAll(options: Record<string, unknown> = {}) {
    const hooks = new Map<string, { hook: any; failed?: any }>()
    const on = (name: string, ...rest: any[]) => {
      const entry = { hook: rest[rest.length - 1], failed: undefined as any }
      hooks.set(name, entry)
      return { catch: (h: any) => void (entry.failed = h) }
    }
    register(on as any, options as any)
    return (name: string) => hooks.get(name)!
  }

  // A `$` with env (HOME, no keys), an in-memory config file and a curl that
  // answers `--version`; every stat counted, no network beneath. `vars`: more
  // env variables (a fake key).
  function file$(initial?: { text: string; mtimeMs: number; error?: string }, vars: Record<string, string> = {}) {
    const disk: { entry?: { text: string; mtimeMs: number; error?: string } } = { entry: initial }
    const calls = { stat: 0, read: 0, fetch: 0, write: 0 }
    const $ = {
      env: { get: async (n: string) => (n === 'HOME' ? HOME : vars[n]) },
      fs: {
        stat: async (p: string) => {
          calls.stat++
          if (p !== PATH || !disk.entry) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' })
          return { kind: 'file', size: disk.entry.text.length, mtimeMs: disk.entry.mtimeMs, isLink: false }
        },
        exists: async (p: string) => p === PATH && !!disk.entry,
        // The mtime stays as it was: a write the stat cannot tell apart.
        write: async (p: string, text: string) => {
          calls.write++
          if (p !== PATH) throw new Error('unexpected path')
          disk.entry = { text, mtimeMs: disk.entry?.mtimeMs ?? 1 }
        },
        read: async (_p: string) => {
          calls.read++
          if (!disk.entry) throw new Error('ENOENT')
          if (disk.entry.error) throw new Error(disk.entry.error)
          return disk.entry.text
        },
      },
      process: {
        spawn: (_req: any) => {
          let done = false
          return { [Symbol.asyncIterator]: () => ({ next: async () => (done ? { done: true, value: { code: 0, signal: null } } : ((done = true), { done: false, value: { stream: 'stdout', text: 'curl 8.7.1\n' } })) }) }
        },
      },
      clock: { sleep: () => new Promise<void>(() => undefined) },
      http: { fetch: async () => (calls.fetch++, { status: 599, ok: false, headers: {}, text: '' }) },
    }
    return { $, disk, calls }
  }

  function network() {
    const calls: any[] = []
    const next = Object.assign((e: any) => (calls.push(e), { value: { status: 200, ok: true, headers: {}, text: '{"network":true}' } }), {
      origin: { plugin: 'engine', tier: 'core' },
      signal: new AbortController().signal,
      called: false,
      error: { kind: 'throw', budget: 100 },
    })
    return { calls, next }
  }

  const status = (out: any) => out.value?.status
  const passed = (out: any) => out.value?.text === '{"network":true}'

  test('file false with no step seen: the classifier request is refused, zero network calls', async () => {
    resetShadow()
    const hooks = registeredAll()
    const f = file$({ text: JSON.stringify({ autoModeClassifier: false }), mtimeMs: 1 })
    const net = network()
    expect(status(await hooks('http.fetch').hook(f.$, classifierEv(), net.next))).toBe(400)
    expect(net.calls.length).toBe(0)
    expect(f.calls.fetch).toBe(0)
  })

  test('options on, file false and never checked: the .catch refuses an engine request after a reload, zero network calls', async () => {
    for (const routed of [false, true]) {
      resetShadow()
      if (routed) noteStep(true)
      const hooks = registeredAll()
      const f = file$({ text: JSON.stringify({ autoModeClassifier: false }), mtimeMs: 1 })
      const net = network()
      expect(status(await hooks('http.fetch').failed(undefined, classifierEv(), net.next))).toBe(400)
      expect(net.calls.length).toBe(0)
      expect(f.calls.stat).toBe(0)
      expect(f.calls.fetch).toBe(0)
    }
    resetShadow()
  })

  test('no file: the first classifier request after a reload gets a fresh check and passes; the .catch then passes too', async () => {
    for (const routed of [false, true]) {
      resetShadow()
      if (routed) noteStep(true)
      const hooks = registeredAll()
      const f = file$()
      const net = network()
      const fetchHook = hooks('http.fetch')
      expect(passed(await fetchHook.hook(f.$, classifierEv(), net.next))).toBe(true)
      expect(f.calls.stat).toBe(1)
      expect(passed(await fetchHook.failed(undefined, classifierEv(), net.next))).toBe(true)
      expect(net.calls.length).toBe(2)
    }
    resetShadow()
  })

  test('file changed to false mid-session: the next classifier request is refused with no routed step between; back to true grants the next', async () => {
    resetShadow()
    noteStep(true)
    const hooks = registeredAll()
    const f = file$({ text: JSON.stringify({ autoModeClassifier: true }), mtimeMs: 1 })
    const net = network()
    const fetchHook = hooks('http.fetch')
    expect(passed(await fetchHook.hook(f.$, classifierEv(), net.next))).toBe(true)
    f.disk.entry = { text: JSON.stringify({ autoModeClassifier: false }), mtimeMs: 2 }
    expect(status(await fetchHook.hook(f.$, classifierEv(), net.next))).toBe(400)
    // The refresh updated the value the .catch reads too.
    expect(status(await fetchHook.failed(undefined, classifierEv(), net.next))).toBe(400)
    expect(net.calls.length).toBe(1)
    f.disk.entry = { text: JSON.stringify({ autoModeClassifier: true }), mtimeMs: 3 }
    expect(passed(await fetchHook.hook(f.$, classifierEv(), net.next))).toBe(true)
    expect(net.calls.length).toBe(2)
    resetShadow()
  })

  test('an unreadable file or invalid JSON: refused, zero network calls', async () => {
    for (const entry of [{ text: '{}', mtimeMs: 1, error: 'EACCES' }, { text: '{ nope', mtimeMs: 1 }]) {
      resetShadow()
      noteStep(true)
      const hooks = registeredAll()
      const f = file$(entry)
      const net = network()
      expect(status(await hooks('http.fetch').hook(f.$, classifierEv(), net.next))).toBe(400)
      expect(net.calls.length).toBe(0)
    }
    resetShadow()
  })

  test('the classifier check stats the file once per request; unchanged it is not read again; other engine requests never stat it', async () => {
    resetShadow()
    const hooks = registeredAll()
    const f = file$({ text: JSON.stringify({ autoModeClassifier: true }), mtimeMs: 1 })
    const net = network()
    const fetchHook = hooks('http.fetch')
    await fetchHook.hook(f.$, classifierEv(), net.next)
    await fetchHook.hook(f.$, classifierEv(), net.next)
    expect(f.calls.stat).toBe(2)
    expect(f.calls.read).toBe(1)
    const other = { url: SHADOW_URL, init: { method: 'POST', headers: { 'x-claude-code-session-id': 's' }, body: JSON.stringify({ model: 'claude-haiku-4-5', messages: [] }) } }
    await fetchHook.hook(f.$, other, net.next)
    expect(f.calls.stat).toBe(2)
  })

  test('a routed step re-reads a changed file at its start and updates the fetch hook\'s value in the same step', async () => {
    resetShadow()
    const hooks = registeredAll()
    const f = file$({ text: JSON.stringify({ autoModeClassifier: true }), mtimeMs: 1 })
    const net = network()
    // No openai key: the step ends with its local error before the engine.
    const engineNext = Object.assign(async function* () {}, { signal: new AbortController().signal })
    const out = await drain(hooks('turn.step').hook(f.$, step('openai:gpt-5'), engineNext))
    expect(JSON.stringify(out.chunks)).toContain('OPENAI_API_KEY')
    expect(f.calls.stat).toBe(1)
    f.disk.entry = { text: JSON.stringify({ autoModeClassifier: false }), mtimeMs: 2 }
    await drain(hooks('turn.step').hook(f.$, step('openai:gpt-5'), engineNext))
    expect(f.calls.stat).toBe(2)
    expect(f.calls.read).toBe(2)
    // The .catch (which never re-reads) now refuses the classifier request.
    expect(status(await hooks('http.fetch').failed(undefined, classifierEv(), net.next))).toBe(400)
    expect(net.calls.length).toBe(0)
    resetShadow()
  })

  // The openrouterProviders filter (config.ts): a file check that did not
  // finish within its bound never leaves the last state's filter in force.
  test('an openrouter: step whose file check times out is refused before the engine, zero network calls; /providers says why', async () => {
    resetShadow()
    const hooks = registeredAll()
    const f = file$({ text: JSON.stringify({ contextWindows: [] }), mtimeMs: 1 }, { OPENROUTER_API_KEY: 'k-or-fake-key-5678' })
    const run = async () => ((await hooks('command.run').hook(f.$, { command: 'providers', args: '' })) as any).text as string
    // A finished check of a good file without the field: no filter.
    expect(await run()).toContain('openrouter hosts: none')
    // The file now holds a filter, but its check hangs past the bound.
    f.disk.entry = { text: JSON.stringify({ openrouterProviders: ['zai'] }), mtimeMs: 2 }
    f.$.fs.stat = () => (f.calls.stat++, new Promise<never>(() => undefined))
    f.$.clock.sleep = async () => undefined
    let engineCalls = 0
    const engineNext = Object.assign(async function* () { engineCalls++ }, { signal: new AbortController().signal })
    const out = await drain(hooks('turn.step').hook(f.$, step('openrouter:z-ai/glm-4.6'), engineNext))
    expect(out.result.answer).toContain('openrouter filter undetermined: config file check timed out; requests are refused until it is resolved')
    expect(out.result.stopReason).toBe('refusal')
    expect(engineCalls).toBe(0)
    expect(f.calls.fetch).toBe(0)
    expect(shadowStats().pending).toBe(0)
    expect(await run()).toContain('openrouter hosts: undetermined (config file check timed out); openrouter: requests are refused')
    // Another provider's step is not held back by the filter: it gets its own (missing key) error.
    const other = await drain(hooks('turn.step').hook(f.$, step('openai:gpt-5'), engineNext))
    expect(other.result.answer).toContain('OPENAI_API_KEY')
    expect(f.calls.fetch).toBe(0)
    resetShadow()
  })

  // The model allow-list (config.ts) is decided on its own: a file check that
  // timed out leaves it undetermined unless its own option decides it.
  for (const [name, options, expectOnly] of [
    ['hosts option set, models from the file', { openrouterProviders: ['amazon-bedrock'] }, 'models'],
    ['models option set, hosts from the file', { openrouterModels: ['amazon'] }, 'hosts'],
  ] as const) {
    test(`an openrouter: step is refused with zero network calls when the file check times out (${name})`, async () => {
      resetShadow()
      const hooks = registeredAll(options)
      const f = file$({ text: JSON.stringify({ openrouterProviders: ['zai'], openrouterModels: ['amazon'] }), mtimeMs: 1 }, { OPENROUTER_API_KEY: 'k-or-fake-key-5678' })
      f.$.fs.stat = () => (f.calls.stat++, new Promise<never>(() => undefined))
      f.$.clock.sleep = async () => undefined
      let engineCalls = 0
      const engineNext = Object.assign(async function* () { engineCalls++ }, { signal: new AbortController().signal })
      const out = await drain(hooks('turn.step').hook(f.$, step('openrouter:amazon/ergo-1.0'), engineNext))
      expect(out.result.answer).toContain(expectOnly === 'models' ? 'openrouter models filter undetermined: config file check timed out' : 'openrouter filter undetermined: config file check timed out')
      expect(out.result.stopReason).toBe('refusal')
      expect(engineCalls).toBe(0)
      expect(f.calls.fetch).toBe(0)
      expect(shadowStats().pending).toBe(0)
      resetShadow()
    })
  }

  test('an openrouter: model outside openrouterModels is refused before the engine, zero network calls', async () => {
    resetShadow()
    const hooks = registeredAll({ openrouterModels: ['amazon'] })
    const f = file$({ text: JSON.stringify({ contextWindows: [] }), mtimeMs: 1 }, { OPENROUTER_API_KEY: 'k-or-fake-key-5678' })
    let engineCalls = 0
    const engineNext = Object.assign(async function* () { engineCalls++ }, { signal: new AbortController().signal })
    const out = await drain(hooks('turn.step').hook(f.$, step('openrouter:z-ai/glm-4.6'), engineNext))
    expect(out.result.answer).toContain('is not in openrouterModels')
    expect(out.result.stopReason).toBe('refusal')
    expect(engineCalls).toBe(0)
    expect(f.calls.fetch).toBe(0)
    expect(shadowStats().pending).toBe(0)
    resetShadow()
  })

  test('a non-empty openrouterProviders option decides even when the file check times out', async () => {
    const hooks = registeredAll({ openrouterProviders: ['zai'] })
    const f = file$({ text: JSON.stringify({ contextWindows: [] }), mtimeMs: 1 })
    f.$.fs.stat = () => new Promise<never>(() => undefined)
    f.$.clock.sleep = async () => undefined
    const text = ((await hooks('command.run').hook(f.$, { command: 'providers', args: '' })) as any).text as string
    expect(text).toContain('openrouter hosts: only z-ai')
  })

  test('/providers re-reads a changed file and shows the config-file line', async () => {
    const hooks = registeredAll()
    const f = file$()
    const run = async () => ((await hooks('command.run').hook(f.$, { command: 'providers', args: '' })) as any).text as string
    expect(await run()).toContain(`config file: ${PATH} (missing)`)
    f.disk.entry = { text: JSON.stringify({ autoModeClassifier: false }), mtimeMs: 1 }
    let text = await run()
    expect(text).toContain(`config file: ${PATH} (loaded)`)
    expect(text).toContain('autoModeClassifier: off')
    f.disk.entry = { text: '{ nope', mtimeMs: 2 }
    text = await run()
    expect(text).toMatch(new RegExp(`config file: ${PATH} \\(error: [^)]+\\)`))
  })
  describe('/providers config set / unset', () => {
    const runWith = (hooks: ReturnType<typeof registeredAll>, f: ReturnType<typeof file$>) => async (args: string) => ((await hooks('command.run').hook(f.$, { command: 'providers', args })) as any).text as string

    test('set openrouterProviders amazon: written, and the filter is then only amazon', async () => {
      const hooks = registeredAll()
      const f = file$()
      const run = runWith(hooks, f)
      const text = await run('config set openrouterProviders amazon')
      expect(JSON.parse(f.disk.entry!.text)).toEqual({ openrouterProviders: ['amazon'] })
      expect(text).toContain('openrouterProviders: only amazon [file]')
      expect(await run('')).toContain('openrouter hosts: only amazon')
    })

    test('a write that leaves the mtime unchanged is still picked up by the next show and set', async () => {
      const hooks = registeredAll()
      const f = file$({ text: JSON.stringify({ openrouterProviders: ['zai'] }), mtimeMs: 7 })
      const run = runWith(hooks, f)
      expect(await run('config')).toContain('openrouterProviders: only z-ai [file]')
      const text = await run('config set openrouterProviders amazon')
      expect(f.disk.entry!.mtimeMs).toBe(7)
      expect(text).toContain('openrouterProviders: only amazon [file]')
      expect(await run('config')).toContain('openrouterProviders: only amazon [file]')
      expect(await run('config unset openrouterProviders')).toContain('openrouterProviders: none (no provider restriction) [default]')
    })

    test('a file check still in flight when the write happens does not leave its stale result in force', async () => {
      const hooks = registeredAll()
      const f = file$({ text: JSON.stringify({ openrouterProviders: ['zai'] }), mtimeMs: 7 })
      const run = runWith(hooks, f)
      // The command's own check hangs past the bound (sleep ends at once); it
      // reads the old text and resolves only once the write has happened.
      let release: () => void = () => undefined
      const gate = new Promise<void>(r => (release = r))
      const oldText = f.disk.entry!.text
      const stat = f.$.fs.stat
      const read = f.$.fs.read
      let first = true
      f.$.fs.stat = async (p: string) => {
        if (!first) return stat(p)
        first = false
        await gate
        return { kind: 'file', size: oldText.length, mtimeMs: 7, isLink: false }
      }
      let firstRead = true
      f.$.fs.read = async (p: string) => (firstRead ? ((firstRead = false), oldText) : read(p))
      const write = f.$.fs.write
      f.$.fs.write = async (p: string, t: string) => {
        await write(p, t)
        void Promise.resolve().then(() => release())
      }
      // Only the command's first check is cut short; the re-read after the write runs to the end.
      let slept = false
      f.$.clock.sleep = () => (slept ? new Promise<void>(() => undefined) : ((slept = true), Promise.resolve()))
      const text = await run('config set openrouterProviders amazon')
      expect(text).toContain('openrouterProviders: only amazon [file]')
      expect(text).not.toContain('z-ai')
    })

    test('a file check that never ends does not hang the command after the write; the reply says the view may be old', async () => {
      const hooks = registeredAll()
      const f = file$({ text: JSON.stringify({ openrouterProviders: ['zai'] }), mtimeMs: 7 })
      const run = runWith(hooks, f)
      // The command's own check never ends; every bound ends at once.
      const stat = f.$.fs.stat
      let first = true
      f.$.fs.stat = (p: string) => (first ? ((first = false), new Promise<never>(() => undefined)) : stat(p))
      f.$.clock.sleep = async () => undefined
      const text = await run('config set openrouterProviders amazon')
      expect(JSON.parse(f.disk.entry!.text)).toEqual({ openrouterProviders: ['amazon'] })
      expect(text).toContain(`openrouterProviders written to ${PATH}`)
      expect(text).toContain('the config file check did not finish in time')
      expect(text).toContain('openrouterProviders: undetermined (config file check timed out)')
    })

    test('a slow check that ends after the bound with the old text at an unchanged mtime: the next command re-reads the file', async () => {
      const hooks = registeredAll()
      const f = file$({ text: JSON.stringify({ openrouterProviders: ['zai'] }), mtimeMs: 7 })
      const run = runWith(hooks, f)
      // The command's own check hangs past both bounds; released after the
      // command returned, it reports the old size and mtime and reads the old text.
      let release: () => void = () => undefined
      const gate = new Promise<void>(r => (release = r))
      const oldText = f.disk.entry!.text
      const stat = f.$.fs.stat
      const read = f.$.fs.read
      let first = true
      let slowRead = false
      f.$.fs.stat = async (p: string) => {
        if (!first) return stat(p)
        first = false
        await gate
        slowRead = true
        return { kind: 'file', size: oldText.length, mtimeMs: 7, isLink: false }
      }
      f.$.fs.read = async (p: string) => (slowRead ? ((slowRead = false), oldText) : read(p))
      // Every bound of the set command ends at once; later ones never do.
      let quick = true
      f.$.clock.sleep = () => (quick ? Promise.resolve() : new Promise<void>(() => undefined))
      const text = await run('config set openrouterProviders amazon')
      quick = false
      expect(JSON.parse(f.disk.entry!.text)).toEqual({ openrouterProviders: ['amazon'] })
      expect(f.disk.entry!.mtimeMs).toBe(7)
      expect(text).toContain('the config file check did not finish in time')
      release()
      for (let i = 0; i < 50; i++) await Promise.resolve()
      const next = await run('config')
      expect(next).toContain('openrouterProviders: only amazon [file]')
      expect(next).not.toContain('z-ai')
    })

    test('refused or cut-short writes leave no openrouter: network call', async () => {
      const KEYS = { OPENROUTER_API_KEY: 'k-or-fake-key-5678' }
      const engineCalls: number[] = []
      const engineNext = Object.assign(async function* () { engineCalls.push(1) }, { signal: new AbortController().signal })
      const attempt = async (label: string, f: ReturnType<typeof file$>, args: string) => {
        resetShadow()
        const hooks = registeredAll()
        await runWith(hooks, f)(args)
        const out = await drain(hooks('turn.step').hook(f.$, step('openrouter:z-ai/glm-4.6'), engineNext))
        expect(out.result.stopReason, label).toBe('refusal')
        expect(engineCalls.length, label).toBe(0)
        expect(f.calls.fetch, label).toBe(0)
        expect(shadowStats().pending, label).toBe(0)
        resetShadow()
      }
      // A refused write on a bad file: the file stays bad, the filter undetermined.
      const bad = file$({ text: '{ nope', mtimeMs: 1 }, KEYS)
      await attempt('refused', bad, 'config set openrouterProviders amazon')
      expect(bad.calls.write).toBe(0)
      // A write cut short: the file is left as invalid JSON.
      const cut = file$({ text: '{}', mtimeMs: 1 }, KEYS)
      cut.$.fs.write = async (_p: string, t: string) => { cut.disk.entry = { text: t.slice(0, 12), mtimeMs: 1 } }
      await attempt('cut short', cut, 'config set openrouterProviders amazon')
      expect(cut.disk.entry!.text.length).toBe(12)
    })
  })

  // The `/model` test request (shadow.ts, isModelCheckRequest) through the
  // registered hook: answered from the router's own routing rules, never sent.
  describe('the /model check', () => {
    const FAKE_KEY = 'ORKEYmodelcheck0123'
    const checkEv = (model: string) => ({
      url: SHADOW_URL,
      init: {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-claude-code-session-id': 'sess-1', 'anthropic-beta': 'claude-code-20250219,claude-code-side-query-2026-09-29' },
        body: JSON.stringify({
          data_flow: { session: { type: 'session', id: '00000000-0000-4000-8000-000000000001' } },
          max_tokens: 1,
          messages: [{ role: 'user', content: [{ type: 'text', text: 'Hi', cache_control: { type: 'ephemeral' } }] }],
          metadata: { user_id: 'u' },
          model,
          system: [{ type: 'text', text: 'x-anthropic-billing-header: cc_version=2.1.334;' }],
        }),
      },
    })

    async function check(model: string, file: Record<string, unknown> | string | undefined, vars: Record<string, string> = { OPENROUTER_API_KEY: FAKE_KEY }, which: 'hook' | 'failed' = 'hook') {
      resetShadow()
      const hooks = registeredAll()
      const text = file === undefined ? undefined : typeof file === 'string' ? file : JSON.stringify(file)
      const f = file$(text === undefined ? undefined : { text, mtimeMs: 1 }, vars)
      const net = network()
      const out: any = await (which === 'hook' ? hooks('http.fetch').hook(f.$, checkEv(model), net.next) : hooks('http.fetch').failed(undefined, checkEv(model), net.next))
      // Zero network: neither the engine's fetch nor `$.http.fetch` was called.
      expect(net.calls.length).toBe(0)
      expect(f.calls.fetch).toBe(0)
      return { out, f }
    }
    const reason = (out: any) => JSON.parse(out.value.text).error.message as string

    test('a routable id is answered 200 and counted', async () => {
      const { out } = await check('openrouter:amazon/ergo-1.0', { openrouterModels: ['amazon'] })
      expect(status(out)).toBe(200)
      expect(JSON.parse(out.value.text).model).toBe('openrouter:amazon/ergo-1.0')
      expect(shadowStats().modelChecks).toBe(1)
    })

    test('a model outside openrouterModels is refused naming openrouterModels', async () => {
      const { out } = await check('openrouter:z-ai/glm-5.4', { openrouterModels: ['amazon'] })
      expect(status(out)).toBe(400)
      expect(reason(out)).toContain('openrouterModels')
      expect(shadowStats().modelChecks).toBe(0)
    })

    test('no key is refused naming the key', async () => {
      const { out } = await check('openrouter:amazon/ergo-1.0', { openrouterModels: ['amazon'] }, {})
      expect(status(out)).toBe(400)
      expect(reason(out)).toContain('OPENROUTER_API_KEY')
    })

    test('an undetermined filter is refused', async () => {
      const { out } = await check('openrouter:amazon/ergo-1.0', { openrouterProviders: 'not a list' })
      expect(status(out)).toBe(400)
      expect(reason(out)).toContain('undetermined')
    })

    test('an unreadable config file is refused as undetermined', async () => {
      const { out } = await check('openrouter:amazon/ergo-1.0', '{ nope')
      expect(status(out)).toBe(400)
      expect(reason(out)).toContain('undetermined')
    })

    test('the shadow model as a routed id, or in a custom endpoint URL, is refused', async () => {
      const cases: [string, Record<string, unknown> | undefined][] = [
        ['openrouter:provider-router-shadow', undefined],
        ['custom:gw:provider-router-shadow', { customEndpoints: ['gw=https://gw.example/v1'] }],
        ['custom:gw:m', { customEndpoints: ['gw=https://gw.example/provider-router-shadow'] }],
      ]
      for (const [model, file] of cases) {
        const { out } = await check(model, file)
        expect(status(out), model).toBe(400)
        expect(reason(out), model).toContain('shadow')
      }
      expect(shadowStats().modelChecks).toBe(0)
    })

    test('an unknown custom endpoint is refused, a known one answered', async () => {
      const bad = await check('custom:nope:m', { customEndpoints: ['gw=https://gw.example/v1'] })
      expect(status(bad.out)).toBe(400)
      expect(reason(bad.out)).toContain('nope')
      const good = await check('custom:gw:m', { customEndpoints: ['gw=https://gw.example/v1'] })
      expect(status(good.out)).toBe(200)
    })

    test('a malformed id is refused with the id forms', async () => {
      const { out } = await check('custom:gw', undefined)
      expect(status(out)).toBe(400)
      expect(reason(out)).toContain('malformed model id "custom:gw"')
      expect(reason(out)).toContain('custom:<name>:<id>')
    })

    test('the .catch never answers a check: it refuses', async () => {
      const { out } = await check('openrouter:amazon/ergo-1.0', { openrouterModels: ['amazon'] }, undefined, 'failed')
      expect(status(out)).toBe(400)
      expect(shadowStats().modelChecks).toBe(0)
    })
  })
})

test('/providers shows the autoModeClassifier option and the classifier counters', { options: { autoModeClassifier: false } }, async ($, on) => {
  on('env.get', () => ({ value: undefined }) as any)
  const r: any = await ($ as any).command.run({ command: 'providers', args: '' })
  expect(r.text).toContain('autoModeClassifier: off')
  expect(r.text).toMatch(/classifier requests: passed \d+, refused \d+/)
})

test('/providers names the transport; in the test kit (no process noun) it is fetch with its 30 s limit', async ($, on) => {
  on('env.get', () => ({ value: undefined }) as any)
  const r: any = await ($ as any).command.run({ command: 'providers', args: '' })
  expect(r.text).toContain('transport: fetch (30 s limit)')
})

// ---------------------------------------------------------------------------
// routedStep, answer in place: the step registers a job whose handler answers
// the engine's shadow request with the provider's reply; the engine's own
// chunks flow up; after the stream the step decides delivery.

const ZAI = { provider: 'zai', model: 'glm-5.3' } as const
const ZAI_ID = 'zai:glm-5.3'
const zcfg = () => cfg({ zai: 'k-zai-test-1' })
const reply = (content: any[], stop = 'end_turn') => ({ status: 200, text: JSON.stringify({ model: 'glm-5.3', content, stop_reason: stop, usage: { input_tokens: 42, output_tokens: 3 } }) })
const TEXT = reply([{ type: 'text', text: '  Hello there \n' }])
const TOOL = reply([{ type: 'text', text: 'Running' }, { type: 'tool_use', id: 'call_1', name: 'Bash', input: { command: 'ls', cwd: '/tmp', opts: { a: 1, b: [1, { c: 2, d: 3 }] } } }], 'tool_use')
const io = (fetch: any, signal = new AbortController().signal, over: any = {}) => ({ fetch, sleep: sleeper().sleep, signal, ...over })
const zstep = (over: any = {}) => step('zai:glm-5.3', over)

// The engine's stream as the step reads it, with what it yielded and returned.
function tap(next: (e: any) => AsyncGenerator<any, any>) {
  const yielded: any[] = []
  const t = { yielded, returned: undefined as any, next: undefined as any }
  t.next = async function* (e: any): AsyncGenerator<any, any> {
    const it = next(e)
    let s = await it.next()
    while (!s.done) {
      yielded.push(s.value)
      yield s.value
      s = await it.next()
    }
    t.returned = s.value
    return s.value
  }
  return t
}

// A provider call that waits until the test settles it.
function held() {
  const calls: any[] = []
  let settle: ((v: any) => void) | undefined
  let fail: ((e: unknown) => void) | undefined
  const fetch = (url: string, init: any) => {
    calls.push({ url, init })
    return new Promise<any>((res, rej) => {
      settle = (a: any) => res({ status: a.status, ok: a.status >= 200 && a.status < 300, text: a.text })
      fail = rej
    })
  }
  return { calls, fetch, settle: (a: any) => settle?.(a), fail: (e: unknown) => fail?.(e) }
}

async function until(cond: () => boolean) {
  for (let i = 0; i < 50 && !cond(); i++) await tick()
}

describe('routedStep: the engine answers in place', () => {
  test("registers a job with the handler, yields the engine's chunks unchanged, returns its result, ends the job", async () => {
    resetShadow()
    const eng = engine({}, { refs: true })
    const t = tap(eng.next)
    const p = provider([TOOL])
    const g = routedStep(zstep(), t.next, ZAI, zcfg(), io(p.fetch), new Map())
    const first = await g.next()
    // The job is pending while the engine's stream runs.
    expect(shadowStats().pending).toBe(1)
    const rest = await drain(g)
    const chunks = [first.value, ...rest.chunks]
    expect(eng.seen[0].model).toBe(SHADOW_MODEL)
    expect(eng.network.length).toBe(0)
    expect(p.calls.length).toBe(1)
    expect(eng.answers[0].text).toContain('"id":"msg_pr_')
    expect(eng.answers[0].text).toContain('"input_tokens":0')
    expect(chunks).toEqual(t.yielded)
    expect(chunks.map(c => c.kind)).toEqual(['engine', 'text', 'tool', 'input', 'stop', 'engine'])
    // The step returns the engine's result as it is: its zeros, not the
    // provider's usage (that goes to the usage record, see below).
    expect(rest.result).toEqual(t.returned)
    expect(rest.result.usage.input_tokens).toBe(0)
    expect(shadowStats()).toEqual({ shadowLeaks: 0, shadowRefused: 0, pending: 0, blind: false, classifierPassed: 0, classifierRefused: 0, modelChecks: 0 })
  })

  test('openrouter with an undetermined filter: a local refusal before the shadow step, the engine never asked, zero network calls', async () => {
    resetShadow()
    const eng = engine()
    const p = provider([TEXT])
    const undetermined = cfg({ openrouter: 'k-or-test-1' }, { openrouterFilter: { kind: 'undetermined', reason: 'config file unreadable' } })
    const threads = new Map<string, ThreadState>([['main', { system: 'S', tools: [], base: [{ role: 'user', content: 'x' }] }]])
    const { chunks, result } = await drain(routedStep(step('openrouter:z-ai/glm-4.6'), eng.next, { provider: 'openrouter', model: 'z-ai/glm-4.6' }, undetermined, io(p.fetch), threads))
    expect(result.answer).toBe('[provider-router] openrouter error: openrouter filter undetermined: config file unreadable; requests are refused until it is resolved')
    expect(result.stopReason).toBe('refusal')
    expect(chunks.map(c => c.kind)).toEqual(['text', 'stop'])
    expect(eng.seen.length).toBe(0)
    expect(eng.network.length).toBe(0)
    expect(p.calls.length).toBe(0)
    expect(shadowStats().pending).toBe(0)
    // As for any step that was not delivered: the loop's conversation is dropped.
    expect(threads.get('main')?.base).toBeUndefined()
  })

  test("an error outcome: none of the stub's chunks, then the error chunks and their result", async () => {
    resetShadow()
    const eng = engine({}, { refs: true })
    const t = tap(eng.next)
    const p = provider([{ status: 500, text: '{"error":{"message":"boom"}}' }])
    const { chunks, result } = await drain(routedStep(zstep(), t.next, ZAI, zcfg(), io(p.fetch), new Map()))
    // The engine read the stub (an empty answer) and yielded its chunks.
    expect(eng.answers[0].text).toContain('msg_shadow')
    expect(t.yielded.some(c => c.kind === 'stop' && c.stopReason === 'end_turn')).toBe(true)
    expect(chunks.length).toBe(2)
    expect(chunks[0].kind).toBe('text')
    expect(chunks[0].text.startsWith('[provider-router] zai error 500')).toBe(true)
    expect(chunks[1]).toEqual({ kind: 'stop', stopReason: 'refusal', usage: { input_tokens: 0, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, model: 'zai:glm-5.3' } })
    expect(result.answer).toBe(chunks[0].text)
    expect(result.stopReason).toBe('refusal')
    expect(eng.network.length).toBe(0)
    expect(shadowStats().pending).toBe(0)
  })

  test('a cancelled outcome (Esc during the provider call): nothing yielded, the cancelled result', async () => {
    resetShadow()
    const eng = engine({}, { refs: true })
    const h = held()
    const esc = new AbortController()
    const pending = drain(routedStep(zstep(), eng.next, ZAI, zcfg(), io(h.fetch, esc.signal), new Map()))
    await until(() => h.calls.length > 0)
    esc.abort()
    const { chunks, result } = await pending
    expect(chunks).toEqual([])
    expect(result).toEqual({ turnId: 't1', index: 0, answer: '', toolUses: [], stopReason: null, usage: null })
    expect(eng.answers[0].text).toContain('msg_shadow')
    expect(shadowStats().pending).toBe(0)
    // A late reply changes nothing and rejects nothing.
    h.settle(TEXT)
    await tick()
  })

  test('an early failure (missing key, unknown endpoint) answers without calling next', async () => {
    resetShadow()
    const eng = engine()
    const p = provider([TEXT])
    const missing = await drain(routedStep(zstep(), eng.next, ZAI, cfg({}), io(p.fetch), new Map()))
    expect(missing.result.answer).toContain('ZAI_API_KEY')
    const unknown = await drain(routedStep(step('custom:nope:m'), eng.next, { provider: 'custom', name: 'nope', model: 'm' } as any, cfg({}), io(p.fetch), new Map()))
    expect(unknown.result.answer).toContain('[provider-router]')
    expect(unknown.result.stopReason).toBe('refusal')
    expect(eng.seen.length).toBe(0)
    expect(p.calls.length).toBe(0)
    expect(shadowStats().pending).toBe(0)
  })

  test('the handler gets the fetch hook transport: curl when curl runs, never the step io fetch', async () => {
    resetShadow()
    const spawned: any[] = []
    const okReply = JSON.stringify({ choices: [{ message: { content: 'VIA-CURL' }, finish_reason: 'stop' }], usage: { prompt_tokens: 3, completion_tokens: 1 } })
    const f = fake$({
      spawn: (req: any) => {
        spawned.push(req)
        const chunks = req.argv.includes('--version') ? [{ stream: 'stdout', text: 'curl 8.7.1\n' }] : [{ stream: 'stdout', text: `${okReply}\n@@provider-router-status@@200` }]
        let i = 0
        return { [Symbol.asyncIterator]: () => ({ next: async () => (i < chunks.length ? { done: false, value: chunks[i++] } : { done: true, value: { code: 0, signal: null } }) }) }
      },
    })
    const kinds: string[] = []
    const side = async () => {
      const s = await fetchSide(f.$, new AbortController().signal, {}, {}, {})
      kinds.push(s.transport)
      return s
    }
    const eng = engine({}, { side })
    const stepFetch = provider([TEXT])
    const { result } = await drain(routedStep(step('openai:gpt-5'), eng.next, { provider: 'openai', model: 'gpt-5' } as any, cfg({ openai: FAKE }), io(stepFetch.fetch), new Map()))
    expect(kinds).toEqual(['curl'])
    expect(result.answer).toBe('VIA-CURL')
    expect(stepFetch.calls.length).toBe(0)
    expect(f.fetched.length).toBe(0)
    const call = spawned.find(s => !s.argv.includes('--version'))
    expect(call.argv).toEqual(['curl', '--disable', '--config', '-'])
    expect(eng.network.length).toBe(0)
  })
})

describe('routedStep: usage comes from the job, not the engine result', () => {
  // The engine's result carries the SSE's zeros; the provider's real usage
  // goes to the loop's usage record only after a delivered step.
  const usageAt = (inputTokens: number) => ({ status: 200, text: JSON.stringify({ model: 'glm-5.3', content: [{ type: 'text', text: 'Hi' }], stop_reason: 'end_turn', usage: { input_tokens: inputTokens, output_tokens: 3 } }) })
  const record = (map: UsageMap) => map.get('main')

  test('a delivered reply records the provider\'s real usage for its loop', async () => {
    resetShadow()
    const usage: UsageMap = new Map()
    const { result } = await drain(routedStep(zstep(), engine().next, ZAI, zcfg(), io(provider([TEXT]).fetch), new Map(), usage))
    expect(record(usage)).toEqual({ model: 'zai:glm-5.3', inputTokens: 42 })
    expect(result.usage.input_tokens).toBe(0)
  })

  test('an error step records nothing and keeps the previous record', async () => {
    resetShadow()
    const usage: UsageMap = new Map([['main', { model: 'zai:glm-5.3', inputTokens: 390000 }]])
    await drain(routedStep(zstep(), engine().next, ZAI, zcfg(), io(provider([{ status: 503, text: '{}' }]).fetch), new Map(), usage))
    expect(record(usage)).toEqual({ model: 'zai:glm-5.3', inputTokens: 390000 })
  })

  test('a step whose delivery does not match records nothing', async () => {
    resetShadow()
    const usage: UsageMap = new Map()
    const eng = engine()
    const next = async function* (e: any): AsyncGenerator<any, any> {
      return { ...(yield* eng.next(e)), stopReason: null }
    }
    await drain(routedStep(zstep(), next, ZAI, zcfg(), io(provider([TEXT]).fetch), new Map(), usage))
    expect(usage.size).toBe(0)
  })

  test('Esc before delivery records nothing', async () => {
    resetShadow()
    const usage: UsageMap = new Map()
    const h = held()
    const esc = new AbortController()
    const pending = drain(routedStep(zstep(), engine().next, ZAI, zcfg(), io(h.fetch, esc.signal), new Map(), usage))
    await until(() => h.calls.length > 0)
    esc.abort()
    await pending
    expect(usage.size).toBe(0)
    h.settle(TEXT)
    await tick()
  })

  test("the mod's own compaction is scheduled from the recorded usage, the engine's result stays at zero", async () => {
    resetShadow()
    const at = compactThreshold(ZAI_ID, new Map())!
    const usage: UsageMap = new Map()
    const { result } = await drain(routedStep(zstep(), engine().next, ZAI, zcfg(), io(provider([usageAt(at)]).fetch), new Map(), usage))
    expect(result.usage.input_tokens).toBe(0)
    const queued: Array<() => void> = []
    expect(maybeCompact(usage, new Map(), { after: (_ms, fn) => void queued.push(fn), compact: async () => ({}) })).toBe(true)
    expect(queued.length).toBe(1)
  })
})

describe('routedStep: the delivery decision', () => {
  const PRIOR: ThreadState = { system: 'OLD-SYS', tools: [{ name: 'Old' }], base: [{ role: 'user', content: 'old' }, { role: 'assistant', content: 'OLD' }], anchors: { msg_old: 2 } }
  const seeded = () => new Map<string, ThreadState>([['main', structuredClone(PRIOR)]])
  const minted = (eng: { answers: any[] }) => /"id":"(msg_pr_[^"]+)"/.exec(eng.answers[0].text)![1]!

  test('handed reply, the result matches (answer trimmed, argument keys reordered), not aborted: recorded with the minted id as an anchor', async () => {
    resetShadow()
    const eng = engine()
    const threads = seeded()
    const { result } = await drain(routedStep(zstep(), eng.next, ZAI, zcfg(), io(provider([TOOL]).fetch), threads))
    expect(result.answer).toBe('Running')
    expect(Object.keys(result.toolUses[0].input)).toEqual(['opts', 'cwd', 'command'])
    const s = threads.get('main')!
    expect(s.base).toEqual([{ role: 'user', content: 'list files' }, { role: 'assistant', content: JSON.parse(TOOL.text).content }])
    expect(s.anchors).toEqual({ [minted(eng)]: 2 })
    expect(s.system).toEqual([{ type: 'text', text: 'CAPTURED-SYS' }])
    expect(s.tools!.map((x: any) => x.name)).toEqual(['Bash'])
  })

  test('handed error, the error chunks read to the end, not aborted: the error text is recorded, only after the last read', async () => {
    resetShadow()
    const threads = seeded()
    const g = routedStep(zstep(), engine().next, ZAI, zcfg(), io(provider([{ status: 503, text: '{}' }]).fetch), threads)
    const text = await g.next()
    const stop = await g.next()
    expect(stop.value.kind).toBe('stop')
    expect(threads.get('main')!.base).toBe(undefined)
    const end = await g.next()
    expect(end.done).toBe(true)
    expect(threads.get('main')!.base).toEqual([{ role: 'user', content: 'list files' }, { role: 'assistant', content: [{ type: 'text', text: text.value.text }] }])
  })

  test('handed reply, the result differs (stop reason null, other text, other argument value, other tool name): the conversation is dropped, system and tools kept', async () => {
    const changes: Array<(r: any) => any> = [
      r => ({ ...r, stopReason: null }),
      r => ({ ...r, answer: 'Running!' }),
      r => ({ ...r, toolUses: [{ ...r.toolUses[0], input: { ...r.toolUses[0].input, command: 'rm' } }] }),
      r => ({ ...r, toolUses: [{ ...r.toolUses[0], name: 'Write' }] }),
      r => ({ ...r, toolUses: [] }),
    ]
    for (const change of changes) {
      resetShadow()
      const eng = engine()
      const next = async function* (e: any): AsyncGenerator<any, any> {
        return change(yield* eng.next(e))
      }
      const threads = seeded()
      const { result } = await drain(routedStep(zstep(), next, ZAI, zcfg(), io(provider([TOOL]).fetch), threads))
      expect(result.answer === 'Running' || result.answer === 'Running!').toBe(true)
      const s = threads.get('main')!
      expect(s.base).toBe(undefined)
      expect(s.anchors).toBe(undefined)
      expect(s.system).toEqual([{ type: 'text', text: 'CAPTURED-SYS' }])
      expect(s.tools!.map((x: any) => x.name)).toEqual(['Bash'])
    }
  })

  test('handed cancelled, aborted: nothing recorded, the conversation dropped, nothing yielded', async () => {
    resetShadow()
    const h = held()
    const esc = new AbortController()
    const threads = seeded()
    const pending = drain(routedStep(zstep(), engine().next, ZAI, zcfg(), io(h.fetch, esc.signal), threads))
    await until(() => h.calls.length > 0)
    esc.abort()
    const { chunks } = await pending
    expect(chunks).toEqual([])
    expect(threads.get('main')!.base).toBe(undefined)
    expect(threads.get('main')!.system).toEqual([{ type: 'text', text: 'CAPTURED-SYS' }])
  })

  test('captured, never handed (the stream ended first): the conversation is dropped, an error reply, a late reply discarded', async () => {
    resetShadow()
    const h = held()
    const threads = seeded()
    // An engine whose stream ends without waiting for its request's answer.
    const answers: any[] = []
    const next = async function* (e: any): AsyncGenerator<any, any> {
      const body = JSON.stringify({ model: e.model, system: [{ type: 'text', text: 'CAPTURED-SYS' }], tools: [{ name: 'Bash', input_schema: { type: 'object' } }], messages: [{ role: 'user', content: 'go' }] })
      void Promise.resolve(shadowFetch({ url: 'https://api.anthropic.com/v1/messages', init: { method: 'POST', headers: { 'x-claude-code-session-id': 's1' }, body } }, () => ({ value: { status: 599 } }), { autoModeClassifier: true })).then(a => answers.push(a))
      await until(() => h.calls.length > 0)
      yield { kind: 'engine', ref: 1 }
      return { turnId: e.turnId, index: e.index, answer: '', toolUses: [], stopReason: null, usage: null }
    }
    const { chunks, result } = await drain(routedStep(zstep(), next, ZAI, zcfg(), io(h.fetch), threads))
    expect(chunks.map(c => c.kind)).toEqual(['text', 'stop'])
    expect(result.answer).toContain('[provider-router] zai error')
    expect(result.answer).toContain('not handed')
    expect(threads.get('main')!.base).toBe(undefined)
    expect(shadowStats().pending).toBe(0)
    h.settle(TEXT)
    await until(() => answers.length > 0)
    expect(answers[0].value.text).toContain('msg_shadow')
    expect(threads.get('main')!.base).toBe(undefined)
  })

  test('registered (never captured), not aborted: the conversation is dropped and the breaker rule applies', async () => {
    resetShadow()
    const threads = seeded()
    const silent = async function* (e: any): AsyncGenerator<any, any> {
      yield { kind: 'engine', ref: 1 }
      return { turnId: e.turnId, index: e.index, answer: '', toolUses: [] }
    }
    const { chunks, result } = await drain(routedStep(zstep(), silent, ZAI, zcfg(), io(provider([TEXT]).fetch), threads))
    expect(chunks.some(c => c.kind === 'engine')).toBe(false)
    expect(result.answer).toContain('not captured')
    expect(result.answer).toContain('routing is off')
    expect(threads.get('main')!.base).toBe(undefined)
    expect(threads.get('main')!.system).toBe('OLD-SYS')
    expect(shadowStats().blind).toBe(true)
    resetShadow()
  })

  test('aborted before handed (Esc before the request): nothing recorded, the loop state untouched, nothing yielded', async () => {
    resetShadow()
    const threads = seeded()
    const esc = new AbortController()
    const next = async function* (e: any): AsyncGenerator<any, any> {
      yield { kind: 'engine', ref: 1 }
      esc.abort()
      return { turnId: e.turnId, index: e.index, answer: '', toolUses: [], stopReason: null, usage: null }
    }
    const { chunks, result } = await drain(routedStep(zstep(), next, ZAI, zcfg(), io(provider([TEXT]).fetch, esc.signal), threads))
    expect(chunks).toEqual([])
    expect(result.stopReason).toBe(null)
    expect(threads.get('main')).toEqual(PRIOR)
    expect(shadowStats().blind).toBe(false)
    expect(shadowStats().pending).toBe(0)
  })

  test('iterator closed mid-stream: the conversation is dropped, the job ended, the engine stream closed', async () => {
    resetShadow()
    const threads = seeded()
    let closed = false
    const eng = engine()
    const next = async function* (e: any): AsyncGenerator<any, any> {
      try {
        return yield* eng.next(e)
      } finally {
        closed = true
      }
    }
    const g = routedStep(zstep(), next, ZAI, zcfg(), io(provider([TOOL]).fetch), threads)
    expect((await g.next()).value.kind).toBe('text')
    await g.return(undefined)
    expect(closed).toBe(true)
    expect(threads.get('main')!.base).toBe(undefined)
    expect(threads.get('main')!.system).toEqual([{ type: 'text', text: 'CAPTURED-SYS' }])
    expect(shadowStats().pending).toBe(0)
  })
})

describe('routedStep: abandonment and job identity', () => {
  test("the step's signal aborting while the generator stays suspended: the listener ends the job, a new step runs, the old continuation touches nothing", async () => {
    resetShadow()
    const h = held()
    const threads = new Map<string, ThreadState>()
    const stepCtl = new AbortController()
    // The fetch hook's own dispatch stays live (the turn.step hook's budget ran out).
    const side = async () => ({ fetch: h.fetch, sleep: sleeper().sleep, signal: new AbortController().signal, transport: 'fetch' as const })
    const old = routedStep(zstep(), engine({}, { side }).next, ZAI, zcfg(), io(provider([]).fetch, stepCtl.signal), threads)
    const pull = old.next()
    await until(() => h.calls.length > 0)
    expect(shadowStats().pending).toBe(1)
    stepCtl.abort()
    expect(shadowStats().pending).toBe(0)
    // The next step on the loop starts and records its reply.
    const fresh = engine()
    const r = await drain(routedStep(zstep({ index: 1 }), fresh.next, ZAI, zcfg(), io(provider([TEXT]).fetch), threads))
    expect(r.result.answer).toBe('Hello there')
    const recorded = structuredClone(threads.get('main'))
    expect(recorded!.base!.length).toBe(2)
    // The old provider call answers late; the old generator is resumed to its end.
    h.settle(TOOL)
    await pull
    await drain(old)
    expect(threads.get('main')).toEqual(recorded)
    expect(shadowStats().pending).toBe(0)
  })

  test('a timeout followed at once by a new step on the loop; a late reply of the timed-out call changes nothing', async () => {
    resetShadow()
    const h = held()
    const s = sleeper()
    const threads = new Map<string, ThreadState>()
    const first = drain(routedStep(zstep(), engine().next, ZAI, zcfg(), { fetch: h.fetch, sleep: s.sleep, signal: new AbortController().signal, timeoutMs: 1000 }, threads))
    await until(() => s.calls.length > 0)
    s.fire()
    const timedOut = await first
    expect(timedOut.result.answer).toContain('timed out')
    expect(threads.get('main')!.base![1]).toEqual({ role: 'assistant', content: [{ type: 'text', text: timedOut.result.answer }] })
    const next = await drain(routedStep(zstep({ index: 1 }), engine().next, ZAI, zcfg(), io(provider([TEXT]).fetch), threads))
    expect(next.result.answer).toBe('Hello there')
    const recorded = structuredClone(threads.get('main'))
    h.settle(TOOL)
    await tick()
    expect(threads.get('main')).toEqual(recorded)
  })

  test("a continuation whose job is no longer the loop's newest leaves the loop's state alone", async () => {
    resetShadow()
    const threads = new Map<string, ThreadState>()
    const old = routedStep(zstep(), engine().next, ZAI, zcfg(), io(provider([TOOL]).fetch), threads)
    expect((await old.next()).value.kind).toBe('text')
    // The old job is ended from outside (as the abort listener would) while
    // its stream is suspended; a newer step then records.
    endShadow('main', latestJob('main')!)
    await drain(routedStep(zstep({ index: 1 }), engine().next, ZAI, zcfg(), io(provider([TEXT]).fetch), threads))
    const recorded = structuredClone(threads.get('main'))
    expect(recorded!.base![1].content).toEqual([{ type: 'text', text: '  Hello there \n' }])
    await drain(old)
    expect(threads.get('main')).toEqual(recorded)
  })

  test('listeners and timers are gone once a step settles (reply, error, Esc)', async () => {
    const counted = (ctl: AbortController) => {
      const c = { n: 0, signal: undefined as any }
      c.signal = {
        get aborted() {
          return ctl.signal.aborted
        },
        addEventListener: (t: 'abort', f: any, o?: any) => (c.n++, ctl.signal.addEventListener(t, f, o)),
        removeEventListener: (t: 'abort', f: any) => (c.n--, ctl.signal.removeEventListener(t, f)),
      }
      return c
    }
    for (const kind of ['reply', 'error', 'esc'] as const) {
      resetShadow()
      const ctl = new AbortController()
      const c = counted(ctl)
      const s = sleeper()
      const h = held()
      const fetch = kind === 'reply' ? provider([TEXT]).fetch : kind === 'error' ? provider([{ status: 500, text: '{}' }]).fetch : h.fetch
      const pending = drain(routedStep(zstep(), engine().next, ZAI, zcfg(), { fetch, sleep: s.sleep, signal: c.signal }, new Map()))
      if (kind === 'esc') {
        await until(() => h.calls.length > 0)
        ctl.abort()
        // Fired `once` listeners leave on their own.
        c.n = 0
      }
      await pending
      await tick()
      if (kind !== 'esc') expect([kind, c.n]).toEqual([kind, 0])
      expect(s.calls.every(x => x.signal?.aborted)).toBe(true)
      expect(shadowStats().pending).toBe(0)
    }
  })
})
