// Test-only probe: records the request `/model <id>` sends to check a model
// id it does not know, and answers it locally, so nothing leaves the machine.
// Re-run it after a Claude Code release to see whether the shape that
// `isModelCheckRequest` (hooks/shadow.ts) accepts still holds.
//
// usage (load it ALONE, without provider-router, so this hook sees the
// request first):
//   DIR="$(scripts/model-check-probe.sh)"
//   MODEL_PROBE_LOG="$TMPDIR/model-probe.jsonl" MODEL_PROBE_ANSWER=stub \
//     claude --plugin-dir "$DIR" --setting-sources project,local
//   then type `/model openrouter:vendor/model`
//
// WARNING: a successful `/model` saves the id as the default `model` in
// ~/.claude/settings.json. Save that value before the run and put it back
// after (an absent key stays absent).
//
// Environment:
//   MODEL_PROBE_LOG     JSON-lines file, one record per matching request
//   MODEL_PROBE_ANSWER  `stub` answers 200 (the switch happens); anything
//                       else, the default, answers 400 (`model not changed`)
//
// A record holds the URL, the host-set origin, every header NAME, the values
// of the non-secret headers in KEEP only, and the body with string values
// truncated (`metadata` and `data_flow` as key names only). Only requests
// whose body names an `openrouter:` model are touched; all others pass on.
import type { Register } from 'claude-code'

const KEEP = /^(x-claude-code-request-class|x-claude-1p-request-class|anthropic-beta|x-app|anthropic-version|accept|content-type)$/i
const MAX_STRING = 80

async function log($: any, path: string, lines: string[], line: string): Promise<void> {
  lines.push(line)
  await $.fs.write(path, lines.join('\n') + '\n')
}

function short(v: unknown): unknown {
  if (typeof v === 'string') return v.length > MAX_STRING ? v.slice(0, MAX_STRING) + `...(${v.length})` : v
  if (Array.isArray(v)) return v.map(short)
  if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, short(x)]))
  return v
}

const keysOf = (v: unknown): string[] | undefined => (v && typeof v === 'object' ? Object.keys(v) : undefined)

export const register: Register = on => {
  const lines: string[] = []
  on('http.fetch', async ($, e, next) => {
    const init: any = (e as any).init ?? {}
    let body: any
    try { body = typeof init.body === 'string' ? JSON.parse(init.body) : undefined } catch { body = undefined }
    if (!body || typeof body.model !== 'string' || !body.model.startsWith('openrouter:')) return next(e)
    const headers: Record<string, unknown> = init.headers ?? {}
    const kept = Object.fromEntries(Object.entries(headers).filter(([k]) => KEEP.test(k)))
    const path = (await $.env.get('MODEL_PROBE_LOG')) || ''
    const mode = (await $.env.get('MODEL_PROBE_ANSWER')) || 'refuse'
    if (path) {
      const record = {
        url: (e as any).url,
        method: init.method,
        origin: next.origin,
        headerNames: Object.keys(headers),
        headers: kept,
        body: short({ ...body, metadata: keysOf(body.metadata), data_flow: keysOf(body.data_flow) }),
      }
      await log($, path, lines, JSON.stringify(record))
    }
    if (mode === 'stub') {
      return { value: { status: 200, ok: true, headers: { 'content-type': 'application/json' }, text: JSON.stringify({ id: 'msg_probe', type: 'message', role: 'assistant', model: body.model, content: [{ type: 'text', text: 'ok' }], stop_reason: 'end_turn', stop_sequence: null, usage: { input_tokens: 0, output_tokens: 0 } }) } } as any
    }
    return { value: { status: 400, ok: false, headers: { 'content-type': 'application/json', 'x-should-retry': 'false' }, text: JSON.stringify({ type: 'error', error: { type: 'invalid_request_error', message: 'model-check-probe refused' } }) } } as any
  })
}
