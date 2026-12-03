// Built-in per-model limits for routed models: context window (for
// compaction, context.ts) and max output tokens (request.ts). One table,
// matched by prefix on the prefixed model id; the first matching row wins, so
// specific rows come before general ones. `openrouter:` rows repeat the
// direct families under the vendor/model id; other vendors have no row.
// `custom:` models have no row: their window comes from the contextWindows
// option, their output limit is the default.

type Limits = { window: number; maxOutput: number }

const MODEL_LIMITS: [string, Limits][] = [
  ['openai:gpt-5-chat', { window: 128000, maxOutput: 16384 }],
  ['openai:gpt-5', { window: 400000, maxOutput: 128000 }],
  ['openai:gpt-4.1', { window: 1047576, maxOutput: 32768 }],
  ['openai:gpt-4o', { window: 128000, maxOutput: 16384 }],
  ['openai:o1-mini', { window: 128000, maxOutput: 65536 }],
  ['openai:o1', { window: 200000, maxOutput: 100000 }],
  ['openai:o3', { window: 200000, maxOutput: 100000 }],
  ['openai:o4-mini', { window: 200000, maxOutput: 100000 }],
  ['anthropic:claude-fable', { window: 1000000, maxOutput: 128000 }],
  ['anthropic:claude-opus', { window: 200000, maxOutput: 32000 }],
  ['anthropic:claude-sonnet', { window: 200000, maxOutput: 64000 }],
  ['anthropic:claude-haiku', { window: 200000, maxOutput: 64000 }],
  ['zai:glm-4.5', { window: 128000, maxOutput: 32768 }],
  ['zai:glm', { window: 200000, maxOutput: 32768 }],
  // xAI: specific families first. The 32768 output limits are assumptions
  // (xAI publishes no maximum); see the README.
  ['xai:grok-build', { window: 256000, maxOutput: 32768 }],
  ['xai:grok-4.20', { window: 1000000, maxOutput: 32768 }],
  ['xai:grok-4.3', { window: 1000000, maxOutput: 32768 }],
  ['xai:grok-4', { window: 500000, maxOutput: 32768 }],
  // OpenRouter: the same families under `openrouter:<vendor>/<model>`, copied
  // from the direct rows above (specific first). Other vendors have no row.
  ['openrouter:anthropic/claude-fable', { window: 1000000, maxOutput: 128000 }],
  ['openrouter:anthropic/claude-opus', { window: 200000, maxOutput: 32000 }],
  ['openrouter:anthropic/claude-sonnet', { window: 200000, maxOutput: 64000 }],
  ['openrouter:anthropic/claude-haiku', { window: 200000, maxOutput: 64000 }],
  ['openrouter:z-ai/glm-4.5', { window: 128000, maxOutput: 32768 }],
  ['openrouter:z-ai/glm', { window: 200000, maxOutput: 32768 }],
  ['openrouter:openai/gpt-5-chat', { window: 128000, maxOutput: 16384 }],
  ['openrouter:openai/gpt-5', { window: 400000, maxOutput: 128000 }],
  ['openrouter:openai/gpt-4.1', { window: 1047576, maxOutput: 32768 }],
  ['openrouter:openai/gpt-4o', { window: 128000, maxOutput: 16384 }],
  ['openrouter:openai/o1-mini', { window: 128000, maxOutput: 65536 }],
  ['openrouter:openai/o1', { window: 200000, maxOutput: 100000 }],
  ['openrouter:openai/o3', { window: 200000, maxOutput: 100000 }],
  ['openrouter:openai/o4-mini', { window: 200000, maxOutput: 100000 }],
  ['openrouter:x-ai/grok-build', { window: 256000, maxOutput: 32768 }],
  ['openrouter:x-ai/grok-4.20', { window: 1000000, maxOutput: 32768 }],
  ['openrouter:x-ai/grok-4.3', { window: 1000000, maxOutput: 32768 }],
  ['openrouter:x-ai/grok-4', { window: 500000, maxOutput: 32768 }],
]

// Output limit for ids without a row (every custom: model): small enough for
// servers that reject a max_tokens above their model's limit.
export const DEFAULT_MAX_TOKENS = 8192

// `openrouter:` ids are matched in any letter case, as openrouterFields
// (providers/anthropic.ts) matches the vendor; other ids as written.
function limitsOf(model: string): Limits | undefined {
  const id = model.startsWith('openrouter:') ? model.toLowerCase() : model
  for (const [p, l] of MODEL_LIMITS) if (id.startsWith(p)) return l
  return undefined
}

export function maxOutputTokens(model: string): number {
  return limitsOf(model)?.maxOutput ?? DEFAULT_MAX_TOKENS
}

// The context window of a prefixed model id: a contextWindows entry (exact
// id) first, then the built-in table; undefined when unknown.
export function windowFor(model: string, configured: ReadonlyMap<string, number>): number | undefined {
  return configured.get(model) ?? limitsOf(model)?.window
}
