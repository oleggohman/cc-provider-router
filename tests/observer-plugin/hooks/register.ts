// Test-only observer: one JSON line per `http.fetch` request this hook sees,
// then `next(e)` untouched. Loaded beneath provider-router (see README.md)
// it records what actually left the router: the router's own provider calls
// and every engine request the router passed on.
//
// The file is the plugin option `logFile`, else env FETCH_OBSERVER_LOG; with
// neither the hook only passes requests on. `$.fs` has no append, so the
// lines are kept in memory and the file is rewritten per request (what the
// file held before this module loaded is kept in front).
//
// Header values are never written, only header names: names that carry a
// credential are listed with `redacted: true`. The one exception is the
// classifier token of `anthropic-beta` (`classifierBeta`): only a token that
// matches CLASSIFIER_BETA is copied, never the rest of the header.
//
// A body's `data_flow` value is recorded as its shape only (`dataFlow`, see
// `shapeOf`): types, field names, string lengths, never a value.

import type { Register } from 'claude-code'

const SECRET_NAME = /authorization|api-key|apikey|cookie|token|secret|credential|signature/i
const CLASSIFIER_BETA = /^auto-mode-classifier-\d{4}-\d{2}-\d{2}$/
const SHADOW_MODEL = 'provider-router-shadow'
// A router-prefixed id inside a string (as hooks/shadow.ts checks it).
const PREFIXED = /(?:^|[^A-Za-z0-9_.-])(?:anthropic|openai|zai|xai|openrouter|custom):/
const FIELD_NAME = /^[a-z][a-z0-9_]{0,63}$/

// The shape of a JSON value, with no value in it: `null`, `boolean`,
// `number`, `string:<length>` (`string:<length>:names-id` when the string
// names the shadow model or a router-prefixed id), `{ array: [shapes] }`,
// `{ object: { field: shape } }`. A field name not matching FIELD_NAME
// (hooks/shadow.ts FLOW_KEY: no `:` or `-`, so no prefixed id or shadow
// model fits in it) is written as `?<n>`; past depth 8 a value is `deep`.
function shapeOf(v: unknown, depth = 0): unknown {
  if (depth > 8) return 'deep'
  if (v === null) return 'null'
  if (typeof v === 'boolean' || typeof v === 'number') return typeof v
  if (typeof v === 'string') return `string:${v.length}${v.includes(SHADOW_MODEL) || PREFIXED.test(v) ? ':names-id' : ''}`
  if (Array.isArray(v)) return { array: v.map(x => shapeOf(x, depth + 1)) }
  if (typeof v === 'object') {
    const fields: Record<string, unknown> = {}
    let n = 0
    for (const [k, x] of Object.entries(v as Record<string, unknown>)) fields[FIELD_NAME.test(k) ? k : `?${n++}`] = shapeOf(x, depth + 1)
    return { object: fields }
  }
  return 'other'
}

// The `anthropic-beta` token that marks an auto-mode classifier request, or
// null. Nothing else of the header is returned.
function classifierBeta(headers: Record<string, unknown>): string | null {
  for (const name of Object.keys(headers)) {
    if (name.toLowerCase() !== 'anthropic-beta') continue
    const value = headers[name]
    if (typeof value !== 'string') continue
    for (const token of value.split(',')) {
      const t = token.trim()
      if (CLASSIFIER_BETA.test(t)) return t
    }
  }
  return null
}

type Sink = { path?: string; resolved: boolean; prefix: string; lines: string[]; chain: Promise<unknown> }

function describe(e: any, origin: unknown, seq: number): string {
  const init = e?.init ?? {}
  const headers: Record<string, unknown> = init.headers && typeof init.headers === 'object' ? init.headers : {}
  let model: unknown
  let keys: string[] | undefined
  let dataFlow: unknown
  if (typeof init.body === 'string') {
    try {
      const body = JSON.parse(init.body)
      if (body && typeof body === 'object' && !Array.isArray(body)) {
        model = body.model
        keys = Object.keys(body).sort()
        if (Object.hasOwn(body, 'data_flow')) dataFlow = shapeOf(body.data_flow)
      }
    } catch {
      // not JSON: no model, no keys
    }
  }
  return JSON.stringify({
    t: Date.now(),
    seq,
    url: String(e?.url),
    method: init.method ?? 'GET',
    model,
    bodyKeys: keys,
    bodyType: init.body === undefined ? 'none' : typeof init.body,
    origin,
    headers: Object.keys(headers)
      .sort()
      .map(name => (SECRET_NAME.test(name) || headers[name] === '[redacted]' ? { name: name.toLowerCase(), redacted: true } : { name: name.toLowerCase() })),
    agent: Object.keys(headers).some(k => k.toLowerCase() === 'x-claude-code-agent-id') ? 'subagent' : 'main',
    classifierBeta: classifierBeta(headers),
    dataFlow,
  })
}

async function record($: any, sink: Sink, option: unknown, line: string): Promise<void> {
  sink.lines.push(line)
  if (!sink.resolved) {
    sink.resolved = true
    sink.path = (typeof option === 'string' && option) || (await $.env.get('FETCH_OBSERVER_LOG')) || undefined
    if (sink.path) {
      try {
        sink.prefix = await $.fs.read(sink.path)
      } catch {
        sink.prefix = ''
      }
    }
  }
  const path = sink.path
  if (!path) return
  sink.chain = sink.chain.then(() => $.fs.write(path, sink.prefix + sink.lines.join('\n') + '\n')).catch(() => undefined)
  await sink.chain
}

export const register: Register = (on, options) => {
  const sink: Sink = { resolved: false, prefix: '', lines: [], chain: Promise.resolve() }
  let seq = 0
  on('http.fetch', async ($, e, next) => {
    try {
      await record($, sink, (options as any)?.logFile, describe(e, next.origin, ++seq))
    } catch {
      // the observer never stands in a request's way
    }
    return next(e)
  })
}
