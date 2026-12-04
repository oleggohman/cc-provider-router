import { describe, expect, test } from 'claude-code/testing'
import { ANTHROPIC_ROWS, ANTHROPIC_VERSION, complete, openrouterFields, parseMessage } from './anthropic.ts'
import { routedStep } from '../register.ts'
import { SHADOW_MODEL, resetShadow, shadowStats } from '../shadow.ts'
import { cfg, drain, engine as sharedEngine, provider, sleeper, step, tick, ZERO } from '../../tests/harness.ts'

// The test kit refuses `$.http.fetch` from a test's own hooks, so the adapter
// takes a fetch function and the tests pass a counting stand-in for the
// network. No live provider is ever called.

const KEY = 'sk-ant-test-KEY-0123456789abcdef'
const OKEY = 'sk-or-v1-test-key-0123456789abcdefSECRET77'
const ZKEY = 'zai-test-key-abcdef0123456789.XYZsecret99'

const REQ = {
  model: 'claude-sonnet-4-5',
  max_tokens: 64000,
  system: [{ type: 'text', text: 'SYS' }],
  messages: [{ role: 'user', content: 'hi' }],
  tools: [{ name: 'Bash', description: 'run', input_schema: { type: 'object', properties: { command: { type: 'string' } } } }],
}

const OK_TEXT = JSON.stringify({
  id: 'msg_1',
  type: 'message',
  role: 'assistant',
  model: 'claude-sonnet-4-5-20250929',
  content: [
    { type: 'thinking', thinking: 'hidden', signature: 'sig' },
    { type: 'text', text: 'Hello there' },
  ],
  stop_reason: 'end_turn',
  usage: { input_tokens: 11, output_tokens: 7, cache_read_input_tokens: 3, cache_creation_input_tokens: 0 },
})

const TOOL_TEXT = JSON.stringify({
  type: 'message',
  model: 'claude-sonnet-4-5',
  content: [
    { type: 'text', text: 'Running it.' },
    { type: 'tool_use', id: 'toolu_9', name: 'Bash', input: { command: 'ls' } },
  ],
  stop_reason: 'tool_use',
  usage: { input_tokens: 20, output_tokens: 9 },
})

describe('anthropic adapter', () => {
  test('success: POST <base>/v1/messages with version and x-api-key; reply parsed, thinking dropped', async () => {
    const p = provider([{ status: 200, text: OK_TEXT }])
    const r = await complete(p.fetch, REQ, ANTHROPIC_ROWS.anthropic, KEY, [KEY])
    expect(p.calls.length).toBe(1)
    const { url, init } = p.calls[0]!
    expect(url).toBe('https://api.anthropic.com/v1/messages')
    expect(init.method).toBe('POST')
    expect(init.headers['anthropic-version']).toBe(ANTHROPIC_VERSION)
    expect(init.headers['x-api-key']).toBe(KEY)
    expect(init.headers['content-type']).toBe('application/json')
    expect(init.headers.authorization).toBeUndefined()
    // Never the session's own credential, never compressed like an engine request.
    expect(init.auth).toBeUndefined()
    expect(init.compress).toBeUndefined()
    const sent = JSON.parse(init.body)
    expect(sent).toEqual(REQ)
    expect(sent.stream).toBeUndefined()
    expect(r.ok).toBe(true)
    if (!r.ok) return
    expect(r.reply.content).toEqual([{ type: 'text', text: 'Hello there' }])
    expect(r.reply.stopReason).toBe('end_turn')
    expect(r.reply.model).toBe('claude-sonnet-4-5-20250929')
    expect(r.reply.usage).toEqual({ input_tokens: 11, output_tokens: 7, cache_read_input_tokens: 3, cache_creation_input_tokens: 0 })
  })

  test('error text redacts every configured key passed in, not only its own', async () => {
    const OTHER = 'other-provider-secret-value'
    const p = provider([{ status: 400, text: JSON.stringify({ error: { message: `bad header ${OTHER}` } }) }])
    const r = await complete(p.fetch, REQ, ANTHROPIC_ROWS.anthropic, KEY, [KEY, OTHER])
    expect(r.ok).toBe(false)
    if (r.ok) return
    expect(r.error.text).toContain('[redacted]')
    expect(r.error.text).not.toContain(OTHER)
  })

  test('tool_use reply: blocks kept in order, missing cache usage reads 0', async () => {
    const p = provider([{ status: 200, text: TOOL_TEXT }])
    const r = await complete(p.fetch, REQ, ANTHROPIC_ROWS.anthropic, KEY, [KEY])
    expect(r.ok).toBe(true)
    if (!r.ok) return
    expect(r.reply.content).toEqual([
      { type: 'text', text: 'Running it.' },
      { type: 'tool_use', id: 'toolu_9', name: 'Bash', input: { command: 'ls' } },
    ])
    expect(r.reply.stopReason).toBe('tool_use')
    expect(r.reply.usage).toEqual({ input_tokens: 20, output_tokens: 9, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 })
  })

  test('401: clear error, refusal stop, the key never echoed', async () => {
    const p = provider([{ status: 401, text: JSON.stringify({ type: 'error', error: { type: 'authentication_error', message: `invalid x-api-key ${KEY}` } }) }])
    const r = await complete(p.fetch, REQ, ANTHROPIC_ROWS.anthropic, KEY, [KEY])
    expect(r.ok).toBe(false)
    if (r.ok) return
    expect(r.error.text).toContain('[provider-router] anthropic error 401: authentication failed')
    expect(r.error.text).not.toContain(KEY)
    expect(r.error.stopReason).toBe('refusal')
  })

  test('429 rate limit', async () => {
    const p = provider([{ status: 429, text: JSON.stringify({ type: 'error', error: { type: 'rate_limit_error', message: 'Number of requests has exceeded your rate limit' } }) }])
    const r = await complete(p.fetch, REQ, ANTHROPIC_ROWS.anthropic, KEY, [KEY])
    expect(r.ok).toBe(false)
    if (r.ok) return
    expect(r.error.text).toContain('error 429: rate limited or out of quota: Number of requests')
  })

  test('5xx: 500 and 529', async () => {
    const p = provider([
      { status: 500, text: JSON.stringify({ type: 'error', error: { type: 'api_error', message: 'Internal server error' } }) },
      { status: 529, text: JSON.stringify({ type: 'error', error: { type: 'overloaded_error', message: 'Overloaded' } }) },
    ])
    const a = await complete(p.fetch, REQ, ANTHROPIC_ROWS.anthropic, KEY, [KEY])
    const b = await complete(p.fetch, REQ, ANTHROPIC_ROWS.anthropic, KEY, [KEY])
    expect(!a.ok && a.error.text.includes('error 500: provider internal error')).toBe(true)
    expect(!b.ok && b.error.text.includes('error 529: provider overloaded: Overloaded')).toBe(true)
  })

  test('context-length 400 stops with model_context_window_exceeded', async () => {
    const p = provider([{ status: 400, text: JSON.stringify({ type: 'error', error: { type: 'invalid_request_error', message: 'prompt is too long: 210000 tokens > 200000 maximum' } }) }])
    const r = await complete(p.fetch, REQ, ANTHROPIC_ROWS.anthropic, KEY, [KEY])
    expect(!r.ok && r.error.stopReason).toBe('model_context_window_exceeded')
  })

  test('a 200 that is not a message is an error, not a crash', async () => {
    const p = provider([{ status: 200, text: '<html>gateway</html>' }])
    const r = await complete(p.fetch, REQ, ANTHROPIC_ROWS.anthropic, KEY, [KEY])
    expect(r.ok).toBe(false)
    if (r.ok) return
    expect(r.error.text).toContain('[provider-router] anthropic error')
    expect(r.error.text).toContain('unreadable reply')
  })

  test('a 200 carrying an error body: its message is the error, the key redacted, on every row', async () => {
    const rows = [
      [ANTHROPIC_ROWS.anthropic, KEY],
      [ANTHROPIC_ROWS.zai, ZKEY],
      [ANTHROPIC_ROWS.openrouter, OKEY],
    ] as const
    for (const [row, key] of rows) {
      const p = provider([{ status: 200, text: JSON.stringify({ type: 'error', error: { type: 'overloaded_error', message: `Provider returned error for ${key}` } }) }])
      const r = await complete(p.fetch, REQ, row, key, [key])
      expect(r.ok).toBe(false)
      if (r.ok) continue
      expect(r.error.text.startsWith(`[provider-router] ${row.label} error: the provider answered an error (status 200): Provider returned error for `)).toBe(true)
      expect(r.error.text).not.toContain('unreadable reply')
      expect(r.error.text).not.toContain(key)
      expect(r.error.text).toContain('[redacted]')
      expect(r.error.stopReason).toBe('refusal')
    }
  })

  test('a 200 error body about the context length stops with model_context_window_exceeded; a long message is capped', async () => {
    const p = provider([
      { status: 200, text: JSON.stringify({ error: { code: 400, message: 'This endpoint\'s maximum context length is 200000 tokens' } }) },
      { status: 200, text: JSON.stringify({ error: { message: 'x'.repeat(2000) } }) },
    ])
    const a = await complete(p.fetch, REQ, ANTHROPIC_ROWS.openrouter, OKEY, [OKEY])
    const b = await complete(p.fetch, REQ, ANTHROPIC_ROWS.openrouter, OKEY, [OKEY])
    expect(!a.ok && a.error.stopReason).toBe('model_context_window_exceeded')
    expect(!b.ok && b.error.text.length <= 503).toBe(true)
  })

  test('a 200 with an error field that carries no message, or with content beside it, is read as before', async () => {
    const p = provider([
      { status: 200, text: JSON.stringify({ error: { code: 500 } }) },
      { status: 200, text: JSON.stringify({ error: { message: '  ' } }) },
      { status: 200, text: JSON.stringify({ error: null, content: [{ type: 'text', text: 'fine' }], stop_reason: 'end_turn' }) },
    ])
    const a = await complete(p.fetch, REQ, ANTHROPIC_ROWS.anthropic, KEY, [KEY])
    const b = await complete(p.fetch, REQ, ANTHROPIC_ROWS.anthropic, KEY, [KEY])
    const c = await complete(p.fetch, REQ, ANTHROPIC_ROWS.anthropic, KEY, [KEY])
    expect(!a.ok && a.error.text).toContain('unreadable reply')
    expect(!b.ok && b.error.text).toContain('unreadable reply')
    expect(c.ok && c.reply.content).toEqual([{ type: 'text', text: 'fine' }])
  })
})

describe('parseMessage', () => {
  test('empty text blocks are dropped (never stored in the thread, which Anthropic would reject)', () => {
    const r = parseMessage(JSON.stringify({ content: [{ type: 'text', text: '' }, { type: 'tool_use', id: 'c1', name: 'Bash', input: {} }], stop_reason: 'tool_use' }), 'm')!
    expect(r.content).toEqual([{ type: 'tool_use', id: 'c1', name: 'Bash', input: {} }])
  })

  test('stop_reason tool_use without a tool block ends the turn', () => {
    expect(parseMessage(JSON.stringify({ content: [{ type: 'text', text: 'hi' }], stop_reason: 'tool_use' }), 'm')!.stopReason).toBe('end_turn')
  })
})

describe('zai row', () => {
  test('Bearer header, Z.ai base URL, no x-api-key', async () => {
    const p = provider([{ status: 200, text: OK_TEXT }])
    const r = await complete(p.fetch, { ...REQ, model: 'glm-5.3' }, ANTHROPIC_ROWS.zai, ZKEY, [ZKEY])
    expect(r.ok).toBe(true)
    const { url, init } = p.calls[0]!
    expect(url).toBe('https://api.z.ai/api/anthropic/v1/messages')
    expect(init.headers.authorization).toBe(`Bearer ${ZKEY}`)
    expect(init.headers['x-api-key']).toBeUndefined()
    expect(init.headers['anthropic-version']).toBe(ANTHROPIC_VERSION)
    expect(JSON.parse(init.body).model).toBe('glm-5.3')
  })

  test('Z.ai error bodies (error.code/message and code/msg) read cleanly; the key never echoed', async () => {
    const p = provider([
      { status: 429, text: JSON.stringify({ error: { code: '1113', message: 'Insufficient balance or no resource package' } }) },
      { status: 401, text: JSON.stringify({ code: 1000, msg: `Authentication failed for ${ZKEY}`, success: false }) },
    ])
    const a = await complete(p.fetch, REQ, ANTHROPIC_ROWS.zai, ZKEY, [ZKEY])
    const b = await complete(p.fetch, REQ, ANTHROPIC_ROWS.zai, ZKEY, [ZKEY])
    expect(!a.ok && a.error.text).toBe('[provider-router] zai error 429: rate limited or out of quota: Insufficient balance or no resource package')
    expect(!b.ok && b.error.text.startsWith('[provider-router] zai error 401: authentication failed')).toBe(true)
    expect(!b.ok && b.error.text.includes(ZKEY)).toBe(false)
    expect(!b.ok && b.error.text.includes('XYZsecret99')).toBe(false)
  })

  test('effort low..max is sent as output_config.effort; the rest of the request unchanged', async () => {
    for (const effort of ['low', 'medium', 'high', 'xhigh', 'max']) {
      const p = provider([{ status: 200, text: OK_TEXT }])
      const r = await complete(p.fetch, REQ, ANTHROPIC_ROWS.zai, ZKEY, [ZKEY], effort)
      expect(r.ok).toBe(true)
      const sent = JSON.parse(p.calls[0]!.init.body)
      expect(sent).toEqual({ ...REQ, output_config: { effort } })
      // Thinking stays not requested.
      expect(sent.thinking).toBeUndefined()
    }
  })

  test('no effort, a number or an unknown string sends no output_config', async () => {
    for (const effort of [undefined, 3, 0, '', 'ultra', 'HIGH', 'minimal']) {
      const p = provider([{ status: 200, text: OK_TEXT }])
      await complete(p.fetch, REQ, ANTHROPIC_ROWS.zai, ZKEY, [ZKEY], effort)
      const sent = JSON.parse(p.calls[0]!.init.body)
      expect(sent.output_config).toBeUndefined()
      expect(sent).toEqual(REQ)
    }
  })
})

describe('anthropic row: effort', () => {
  test('the anthropic row sends no output_config, whatever the effort', async () => {
    for (const effort of ['low', 'high', 'max', 3, undefined]) {
      const p = provider([{ status: 200, text: OK_TEXT }])
      await complete(p.fetch, REQ, ANTHROPIC_ROWS.anthropic, KEY, [KEY], effort)
      expect(JSON.parse(p.calls[0]!.init.body)).toEqual(REQ)
    }
  })
})

describe('openrouterFields', () => {
  test('non-empty only gives provider.only; empty gives no provider', () => {
    expect(openrouterFields('z-ai/glm-4.6', ['z-ai', 'openai'], 'high').provider).toEqual({ only: ['z-ai', 'openai'] })
    expect('provider' in openrouterFields('z-ai/glm-4.6', [], 'high')).toBe(false)
  })

  test('a non-anthropic model sends output_config.effort for known levels only', () => {
    expect(openrouterFields('z-ai/glm-4.6', [], 'high')).toEqual({ output_config: { effort: 'high' } })
    for (const effort of [undefined, 3, 0, '', 'ultra', 'HIGH']) {
      expect(openrouterFields('z-ai/glm-4.6', [], effort)).toEqual({})
    }
  })

  test('an anthropic/ model disables thinking and sends no output_config', () => {
    expect(openrouterFields('anthropic/claude-sonnet-4.5', ['anthropic'], 'max')).toEqual({ provider: { only: ['anthropic'] }, thinking: { type: 'disabled' } })
  })

  test('the anthropic/ vendor is matched in any letter case', () => {
    for (const model of ['Anthropic/claude-sonnet-4.5', 'ANTHROPIC/Claude-Opus-4.1', 'anthropic/Claude-Haiku-4.5']) {
      expect(openrouterFields(model, [], 'high')).toEqual({ thinking: { type: 'disabled' } })
    }
    // Not a vendor match: the name only contains it.
    expect(openrouterFields('x/anthropic/claude', [], 'high')).toEqual({ output_config: { effort: 'high' } })
  })
})

describe('openrouter row', () => {
  test('URL, Bearer header; output_config appears exactly once', async () => {
    const p = provider([{ status: 200, text: OK_TEXT }])
    const extra = openrouterFields('z-ai/glm-4.6', ['z-ai'], 'high')
    const r = await complete(p.fetch, { ...REQ, model: 'z-ai/glm-4.6' }, ANTHROPIC_ROWS.openrouter, OKEY, [OKEY], undefined, extra)
    expect(r.ok).toBe(true)
    const { url, init } = p.calls[0]!
    expect(url).toBe('https://openrouter.ai/api/v1/messages')
    expect(init.headers.authorization).toBe(`Bearer ${OKEY}`)
    expect(init.headers['x-api-key']).toBeUndefined()
    expect(init.body.split('output_config').length - 1).toBe(1)
    expect(JSON.parse(init.body)).toEqual({ ...REQ, model: 'z-ai/glm-4.6', provider: { only: ['z-ai'] }, output_config: { effort: 'high' } })
  })

  test('the row has no effort flag: the generic effort path sends nothing', async () => {
    const p = provider([{ status: 200, text: OK_TEXT }])
    await complete(p.fetch, REQ, ANTHROPIC_ROWS.openrouter, OKEY, [OKEY], 'high')
    expect(JSON.parse(p.calls[0]!.init.body)).toEqual(REQ)
  })

  test('429: provider error, the key redacted', async () => {
    const p = provider([{ status: 429, text: JSON.stringify({ error: { message: `rate limited for ${OKEY}` } }) }])
    const r = await complete(p.fetch, REQ, ANTHROPIC_ROWS.openrouter, OKEY, [OKEY])
    expect(!r.ok && r.error.text.startsWith('[provider-router] openrouter error 429')).toBe(true)
    expect(!r.ok && r.error.text.includes('SECRET77')).toBe(false)
  })

  test('without extra the zai row behaves as before', async () => {
    const p = provider([{ status: 200, text: OK_TEXT }])
    await complete(p.fetch, REQ, ANTHROPIC_ROWS.zai, ZKEY, [ZKEY], 'low')
    expect(JSON.parse(p.calls[0]!.init.body)).toEqual({ ...REQ, output_config: { effort: 'low' } })
  })
})

// ---------------------------------------------------------------------------
// Routed step: shadow capture, then the adapter, through routedStep.

// Engine stand-in (tests/harness.ts) whose request also carries fields the
// router strips: metadata and thinking.
const engine = () => sharedEngine({ metadata: { user_id: 'u' }, thinking: { type: 'adaptive' } })

describe('routed step: anthropic and zai', () => {
  test('anthropic: captured request goes to the Platform; reply streamed as chunks; no shadow on the network', async () => {
    resetShadow()
    const eng = engine()
    const p = provider([{ status: 200, text: TOOL_TEXT }])
    const s = sleeper()
    const io = { fetch: p.fetch, sleep: s.sleep, signal: new AbortController().signal }
    const { chunks, result } = await drain(routedStep(step('anthropic:claude-sonnet-4-5'), eng.next, { provider: 'anthropic', model: 'claude-sonnet-4-5' }, cfg({ anthropic: KEY }), io, new Map()))
    expect(eng.seen[0].model).toBe(SHADOW_MODEL)
    expect(eng.network.length).toBe(0)
    expect(p.calls.length).toBe(1)
    const sent = JSON.parse(p.calls[0]!.init.body)
    expect(sent.model).toBe('claude-sonnet-4-5')
    expect(sent.system).toEqual([{ type: 'text', text: 'CAPTURED-SYS' }])
    expect(sent.tools[0].name).toBe('Bash')
    expect(sent.max_tokens).toBe(64000)
    expect(sent.metadata).toBeUndefined()
    expect(sent.thinking).toBeUndefined()
    expect(sent.stream).toBeUndefined()
    // The engine was answered with the reply as SSE; its chunks are the step's.
    expect(eng.answers[0].text).toContain('"id":"msg_pr_')
    expect(chunks.map(c => c.kind)).toEqual(['text', 'tool', 'input', 'stop'])
    expect(result.toolUses).toEqual([{ name: 'Bash', input: { command: 'ls' } }])
    expect(result.stopReason).toBe('tool_use')
    // The step returns the engine's zero usage; the provider's usage goes to the loop's record (register.ts).
    expect(result.usage.input_tokens).toBe(0)
    // The timer was started and stopped once the reply won.
    expect(s.calls.length).toBe(1)
    await tick()
    expect(s.calls[0]!.signal?.aborted).toBe(true)
    expect(shadowStats()).toEqual({ shadowLeaks: 0, shadowRefused: 0, pending: 0, blind: false, classifierPassed: 0, classifierRefused: 0, modelChecks: 0 })
  })

  test('zai: Bearer key, Z.ai URL, subagent loop', async () => {
    resetShadow()
    const eng = engine()
    const p = provider([{ status: 200, text: OK_TEXT }])
    const io = { fetch: p.fetch, sleep: sleeper().sleep, signal: new AbortController().signal }
    const { chunks, result } = await drain(routedStep(step('zai:glm-5.3', { agentId: 'sub-7' }), eng.next, { provider: 'zai', model: 'glm-5.3' }, cfg({ zai: ZKEY }), io, new Map()))
    expect(eng.network.length).toBe(0)
    expect(p.calls[0]!.url).toBe('https://api.z.ai/api/anthropic/v1/messages')
    expect(p.calls[0]!.init.headers.authorization).toBe(`Bearer ${ZKEY}`)
    expect(JSON.parse(p.calls[0]!.init.body).model).toBe('glm-5.3')
    expect(chunks[0]).toEqual({ kind: 'text', index: 0, text: 'Hello there' })
    expect(result.answer).toBe('Hello there')
  })

  test('missing key: error names the env variable and /config field; no shadow, no provider call', async () => {
    resetShadow()
    const eng = engine()
    const p = provider([{ status: 200, text: OK_TEXT }])
    const io = { fetch: p.fetch, sleep: sleeper().sleep, signal: new AbortController().signal }
    const { chunks, result } = await drain(routedStep(step('anthropic:claude-opus-4-6'), eng.next, { provider: 'anthropic', model: 'claude-opus-4-6' }, cfg({}), io, new Map()))
    expect(eng.seen.length).toBe(0)
    expect(p.calls.length).toBe(0)
    expect(chunks[0].text).toContain('ROUTER_ANTHROPIC_API_KEY')
    expect(chunks[0].text).toContain('anthropicApiKey')
    expect(result.stopReason).toBe('refusal')
  })

  test('provider 401: prefixed error text, key stripped', async () => {
    resetShadow()
    const p = provider([{ status: 401, text: JSON.stringify({ type: 'error', error: { type: 'authentication_error', message: `bad key ${KEY}` } }) }])
    const io = { fetch: p.fetch, sleep: sleeper().sleep, signal: new AbortController().signal }
    const { chunks, result } = await drain(routedStep(step('anthropic:claude-haiku-4-5'), engine().next, { provider: 'anthropic', model: 'claude-haiku-4-5' }, cfg({ anthropic: KEY }), io, new Map()))
    expect(result.answer.startsWith('[provider-router] anthropic error 401')).toBe(true)
    expect(JSON.stringify(chunks)).not.toContain(KEY)
    expect(JSON.stringify(result)).not.toContain(KEY)
  })

  test('network failure: error reply with the cause, key stripped', async () => {
    resetShadow()
    const fetch = async () => {
      throw new Error(`connect ECONNREFUSED (auth ${KEY})`)
    }
    const io = { fetch, sleep: sleeper().sleep, signal: new AbortController().signal }
    const { result } = await drain(routedStep(step('anthropic:claude-haiku-4-5'), engine().next, { provider: 'anthropic', model: 'claude-haiku-4-5' }, cfg({ anthropic: KEY }), io, new Map()))
    expect(result.answer).toContain('[provider-router] anthropic error')
    expect(result.answer).toContain('ECONNREFUSED')
    expect(result.answer).not.toContain(KEY)
    expect(result.stopReason).toBe('refusal')
  })

  test('timeout: the error reply says it timed out', async () => {
    resetShadow()
    const s = sleeper()
    const fetch = () => new Promise<any>(() => {})
    const io = { fetch, sleep: s.sleep, signal: new AbortController().signal, timeoutMs: 1234 }
    const g = routedStep(step('zai:glm-5.3'), engine().next, { provider: 'zai', model: 'glm-5.3' }, cfg({ zai: ZKEY }), io, new Map())
    const pending = drain(g)
    for (let i = 0; i < 10 && !s.calls.length; i++) await tick()
    expect(s.calls[0]!.ms).toBe(1234)
    s.fire()
    const { chunks, result } = await pending
    expect(chunks[0].text).toBe('[provider-router] zai error: no reply within 1234 ms (timed out)')
    expect(result.stopReason).toBe('refusal')
  })

  test('Esc before the reply: the step ends cleanly with no chunks and no error text', async () => {
    resetShadow()
    const s = sleeper()
    const ctl = new AbortController()
    const fetch = () => new Promise<any>(() => {})
    const io = { fetch, sleep: s.sleep, signal: ctl.signal }
    const pending = drain(routedStep(step('anthropic:claude-haiku-4-5'), engine().next, { provider: 'anthropic', model: 'claude-haiku-4-5' }, cfg({ anthropic: KEY }), io, new Map()))
    for (let i = 0; i < 10 && !s.calls.length; i++) await tick()
    ctl.abort()
    const { chunks, result } = await pending
    expect(chunks).toEqual([])
    expect(result.answer).toBe('')
    expect(result.toolUses).toEqual([])
    expect(result.stopReason).toBe(null)
    expect(result.usage).toBe(null)
  })
})

// ---------------------------------------------------------------------------
// Through the plugin: `$.turn.step` with the mod loaded. The test kit runs
// the mod in its own module instance and refuses `$.http.fetch` from the
// test's hooks, so a test engine cannot hand the mod a shadow request; the
// success path is covered through routedStep above. Here: the key comes from
// env through `register`, the provider row is picked, and nothing reaches
// the network.

// No resetShadow() here: the kit runs the mod in its own module instance, so
// this file's shadow state is not the mod's.
function pluginEnv($: any, on: any, envName: string | undefined, key: string) {
  on('clock.sleep', () => ({ value: undefined }) as any)
  on('env.get', (_$: any, e: any) => ({ value: e.name === envName ? key : undefined }) as any)
  const net: any[] = []
  on('http.fetch', (_$: any, e: any) => {
    net.push(e)
    return { value: { status: 200, ok: true, headers: {}, text: OK_TEXT } }
  })
  const seen: any[] = []
  on('turn.step', async function* (_$: any, e: any) {
    seen.push(e)
    yield { kind: 'text', index: 0, text: 'ENGINE-STUB-CHUNK' } as any
    yield { kind: 'stop', stopReason: 'end_turn', usage: ZERO } as any
    return { turnId: e.turnId, index: e.index, answer: 'ENGINE-STUB-CHUNK', toolUses: [] } as any
  } as any)
  return { net, seen }
}

describe('through the plugin', () => {
  for (const [model, envName, key] of [
    ['anthropic:claude-sonnet-4-5', 'ROUTER_ANTHROPIC_API_KEY', KEY],
    ['zai:glm-5.3', 'ZAI_API_KEY', ZKEY],
  ] as const) {
    const provider = model.slice(0, model.indexOf(':'))
    test(`${provider}: key from env reaches the routed step; shadow model sent to the engine; nothing on the network`, async ($, on) => {
      const t = pluginEnv($, on, envName, key)
      const { chunks, result } = await drain($.turn.step(step(model)) as any)
      expect(t.seen.length).toBe(1)
      expect(t.seen[0].model).toBe(SHADOW_MODEL)
      expect(t.net.length).toBe(0)
      expect(JSON.stringify(chunks)).not.toContain('ENGINE-STUB-CHUNK')
      // Past the key check: the kit's engine cannot send the shadow request.
      expect(result.answer).toContain(`[provider-router] ${provider} error: shadow request failed`)
      expect(JSON.stringify(result)).not.toContain(key)
    })

    test(`${provider}: no key anywhere: error names ${envName}; the engine is never asked`, async ($, on) => {
      const t = pluginEnv($, on, undefined, key)
      const { result } = await drain($.turn.step(step(model)) as any)
      expect(t.seen.length).toBe(0)
      expect(t.net.length).toBe(0)
      expect(result.answer).toContain(envName)
      expect(result.stopReason).toBe('refusal')
    })
  }
})
