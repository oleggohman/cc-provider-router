// The session values this plugin keeps in `$.state` (loop-store.ts): per
// loop key, the loop's system prompt and effective tools, or a tombstone once
// the loop went back to the subscription. Version 1; any other shape read
// back is treated as absent.

export type LoopValue = { v: 1; system?: unknown; tools?: unknown[] } | { v: 1; cleared: true }

declare module 'claude-code' {
  interface PluginState {
    'provider-router': { loops: StateFamily<LoopValue> }
  }
}
