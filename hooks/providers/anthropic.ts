// Adapter for Anthropic-compatible Messages APIs: the Claude Platform
// (`anthropic:`, `x-api-key`), Z.ai (`zai:`, `Authorization: Bearer`) and
// OpenRouter (`openrouter:`, Bearer; its provider filter and effort fields
// come from `openrouterFields`, passed to `complete` as `extra`).
// No format translation: the built request is sent as is (non-streaming),
// only the base URL and the auth header differ per provider row. A further
// Anthropic-compatible service is one more row.
//
// Never uses `$.session.authorize()` / `init.auth`: these routes bill the
// configured key, never the signed-in subscription.

import type { AdapterResult, Fetch } from '../call.ts'
import { type Reply, type ReplyBlock, type Usage, normalizeStop, num } from '../chunks.ts'
import { localError, providerError } from '../errors.ts'
import type { ProviderRequest } from '../request.ts'

export const ANTHROPIC_VERSION = '2023-06-01'

// `effort`: the row sends Claude Code's effort as `output_config.effort`.
export type AnthropicRow = { label: string; baseUrl: string; auth: 'x-api-key' | 'bearer'; effort?: boolean }

export const ANTHROPIC_ROWS = {
  anthropic: { label: 'anthropic', baseUrl: 'https://api.anthropic.com', auth: 'x-api-key' },
  zai: { label: 'zai', baseUrl: 'https://api.z.ai/api/anthropic', auth: 'bearer', effort: true },
  // No `effort` flag: `openrouterFields` decides per model (via `extra`).
  openrouter: { label: 'openrouter', baseUrl: 'https://openrouter.ai/api', auth: 'bearer' },
} as const satisfies Record<string, AnthropicRow>

// Effort levels sent as is; Z.ai maps them onto its own (GLM-5.4 / 5.3:
// low, high, max). A number or any other string sends nothing.
const EFFORTS: ReadonlySet<unknown> = new Set(['low', 'medium', 'high', 'xhigh', 'max'])

function usageOf(u: any): Usage {
  return {
    input_tokens: num(u?.input_tokens),
    output_tokens: num(u?.output_tokens),
    cache_read_input_tokens: num(u?.cache_read_input_tokens),
    cache_creation_input_tokens: num(u?.cache_creation_input_tokens),
  }
}

// A Messages API reply as a Reply, or null when the body is not one.
// Only text and tool_use blocks are kept: thinking (not requested, and the
// engine records only signed thinking it received itself) and server tool
// blocks are dropped.
export function parseMessage(text: string, fallbackModel: string): Reply | null {
  let j: any
  try {
    j = JSON.parse(text)
  } catch {
    return null
  }
  if (!j || typeof j !== 'object' || !Array.isArray(j.content)) return null
  const content: ReplyBlock[] = []
  for (const b of j.content) {
    // Empty text blocks are dropped: stored in the thread, Anthropic rejects them.
    if (b?.type === 'text' && typeof b.text === 'string' && b.text) content.push({ type: 'text', text: b.text })
    else if (b?.type === 'tool_use' && typeof b.id === 'string' && typeof b.name === 'string') content.push({ type: 'tool_use', id: b.id, name: b.name, input: b.input ?? {} })
  }
  const callsTools = content.some(b => b.type === 'tool_use')
  return {
    model: typeof j.model === 'string' && j.model ? j.model : fallbackModel,
    content,
    stopReason: normalizeStop(j.stop_reason, callsTools),
    usage: usageOf(j.usage),
  }
}

// The auth header of a row (also used by /providers models).
export function authHeader(auth: AnthropicRow['auth'], key: string): Record<string, string> {
  return auth === 'bearer' ? { authorization: `Bearer ${key}` } : { 'x-api-key': key }
}

// The OpenRouter-specific body fields: `provider.only` when a host filter is
// set; for `anthropic/*` models thinking is disabled (they may reason by
// default) and no effort is sent; any other model gets `output_config.effort`
// for a known level only. The vendor is matched in any letter case: a miss
// would send effort to a Claude model with thinking left on.
export function openrouterFields(model: string, only: readonly string[], effort?: string | number): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  if (only.length > 0) out.provider = { only: [...only] }
  if (model.toLowerCase().startsWith('anthropic/')) out.thinking = { type: 'disabled' }
  else if (EFFORTS.has(effort)) out.output_config = { effort }
  return out
}

// The id as OpenRouter names it. The Anthropic-format list wraps a
// non-Anthropic model (`anthropic/amazon/ergo-1.0[1m]`): when the `anthropic/`
// prefix is followed by another `/`, both the prefix and a trailing `[1m]` are
// dropped. Anthropic's own ids (`anthropic/claude-*[1m]`) stay as listed, since
// `[1m]` may select the 1M variant there.
export function openrouterListId(id: string): string {
  if (!id.toLowerCase().startsWith('anthropic/')) return id
  const rest = id.slice('anthropic/'.length)
  if (!rest.includes('/')) return id
  return rest.endsWith('[1m]') ? rest.slice(0, -'[1m]'.length) : rest
}

// `secrets`: every configured key, redacted from error text. `effort`: the
// step's effort, sent only on a row with `effort: true`. `extra`: body fields
// merged last (see `openrouterFields`).
export async function complete(fetch: Fetch, req: ProviderRequest, row: AnthropicRow, key: string, secrets: readonly string[], effort?: string | number, extra?: Record<string, unknown>): Promise<AdapterResult> {
  const headers: Record<string, string> = { 'content-type': 'application/json', 'anthropic-version': ANTHROPIC_VERSION, ...authHeader(row.auth, key) }
  const base = row.effort && EFFORTS.has(effort) ? { ...req, output_config: { effort } } : req
  const body = extra ? { ...base, ...extra } : base
  const res = await fetch(`${row.baseUrl}/v1/messages`, { method: 'POST', headers, body: JSON.stringify(body) })
  if (!res.ok) return { ok: false, error: providerError(row.label, res.status, res.text, secrets) }
  const reply = parseMessage(res.text, req.model)
  if (reply) return { ok: true, reply }
  const message = errorBodyMessage(res.text)
  if (message) return { ok: false, error: localError(row.label, `the provider answered an error (status ${res.status}): ${message}`, secrets) }
  return { ok: false, error: localError(row.label, `unreadable reply (status ${res.status}, not a Messages API message)`, secrets) }
}

// The message of an error body sent with a success status
// (`{"type":"error","error":{"message":...}}`, as a gateway relays an
// upstream failure), or undefined. Only for a body that is not a message.
function errorBodyMessage(text: string): string | undefined {
  try {
    const m = JSON.parse(text)?.error?.message
    return typeof m === 'string' && m.trim() ? m.trim() : undefined
  } catch {
    return undefined
  }
}
