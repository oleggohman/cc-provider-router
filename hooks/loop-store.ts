// The loop store: each loop's system prompt and effective tools (what the
// router's memory keeps per loop, thread.ts) mirrored in `$.state`, which the
// host holds for the session across a hot reload of this module. After a
// reload memory is empty, and a `thread: continue` carries only the billing
// header and no tools; a good value read back here lets the conversation be
// rebuilt from the session history (register.ts recoveryFor). Memory stays
// the primary copy; nothing here ever fails a step.
//
// Values (state-contract.d.ts): `{ v: 1, system, tools }`, or the tombstone
// `{ v: 1, cleared: true }` once the loop went back to the subscription.
// Anything read back that is not a v1 value with `system` a string or an
// array of text blocks and `tools` an array of objects is absent. `state.get`
// and `state.set` are hookable: a plugin above this one can rewrite what is
// stored, as it can rewrite `turn.step` itself (README).
//
// Writes are serialized per key: one promise chain per key, per module load,
// with no `ifVersion` (this plugin is the only writer). Each link is the call
// raced against a 2 s timer, so a hung `set` delays later writes of the key
// by at most that bound. A failed, timed-out or size-rejected write leaves
// memory-only behaviour (a later continue after a reload answers LOST).

import type { LoopValue } from './state-contract.d.ts'

export const LOOP_TIMEOUT_MS = 2000

// What memory keeps of a loop besides its conversation.
export type LoopEntry = { system: unknown; tools: any[] | undefined }

// What this module load last wrote per key (or a tombstone), and the pending
// write chain per key.
type Written = { cleared: true } | { cleared?: false; system: unknown; tools: unknown; json: string }
export type LoopStore = { chains: Map<string, Promise<void>>; last: Map<string, Written> }

export function newLoopStore(): LoopStore {
  return { chains: new Map(), last: new Map() }
}

function isObject(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === 'object' && !Array.isArray(v)
}

function isSystem(v: unknown): boolean {
  if (typeof v === 'string') return true
  return Array.isArray(v) && v.every(b => isObject(b) && b.type === 'text' && typeof b.text === 'string')
}

// The entry a stored value holds; undefined for a tombstone, another version
// or any other shape.
export function loopEntryOf(value: unknown): LoopEntry | undefined {
  if (!isObject(value) || value.v !== 1 || 'cleared' in value) return undefined
  if (!isSystem(value.system)) return undefined
  if (!Array.isArray(value.tools) || !value.tools.every(isObject)) return undefined
  return { system: value.system, tools: value.tools }
}

// The call raced against the 2 s timer; the timer ends with the call.
async function bounded<T>($: any, call: () => Promise<T>): Promise<T> {
  const stop = new AbortController()
  const timer = Promise.resolve()
    .then(() => $.clock.sleep(LOOP_TIMEOUT_MS, { signal: stop.signal }))
    .then(() => {
      throw new Error(`no answer within ${LOOP_TIMEOUT_MS} ms`)
    })
  timer.catch(() => {})
  try {
    return await Promise.race([Promise.resolve().then(call), timer])
  } finally {
    stop.abort()
  }
}

// Appends one bounded `set` to the key's chain; the returned link never
// rejects. `failed` runs when the write did not land.
function enqueue($: any, store: LoopStore, key: string, value: LoopValue, failed: () => void): Promise<void> {
  const prev = store.chains.get(key) ?? Promise.resolve()
  const link = prev
    .then(() => bounded($, () => $.state.set({ plugin: 'provider-router', key: 'loops', id: key }, value)))
    .then(
      () => {},
      () => failed(),
    )
  store.chains.set(key, link)
  link.then(() => {
    if (store.chains.get(key) === link) store.chains.delete(key)
  })
  return link
}

// Mirrors a loop's entry; resolves once the write settled (landed, failed or
// timed out), at once when nothing changed. Change detection: the same system
// and tools objects as the last write, else (a new create) the same JSON. An
// unchanged entry whose write is still pending is checked again once the
// key's chain settled, so a write that did not land is retried.
export function saveLoop($: any, store: LoopStore, key: string, entry: LoopEntry): Promise<void> {
  try {
    const last = store.last.get(key)
    const pending = store.chains.get(key)
    const again = () => (pending ? pending.then(() => saveLoop($, store, key, entry)) : Promise.resolve())
    if (last && !last.cleared && last.system === entry.system && last.tools === entry.tools) return again()
    const value: LoopValue = { v: 1, system: entry.system, tools: entry.tools ?? [] }
    const json = JSON.stringify(value)
    if (last && !last.cleared && last.json === json) {
      // The same record, so a pending write's failure still clears it.
      last.system = entry.system
      last.tools = entry.tools
      return again()
    }
    const written: Written = { system: entry.system, tools: entry.tools, json }
    store.last.set(key, written)
    // A write that did not land is tried again with the next change check.
    return enqueue($, store, key, value, () => {
      if (store.last.get(key) === written) store.last.delete(key)
    })
  } catch {
    // A value JSON cannot hold: memory only.
    return Promise.resolve()
  }
}

// The loop went back to the subscription: a tombstone, written only when
// needed (memory had an entry, or nothing was written for the key since this
// module load) and never twice in a row. Detached: returns at once, the write
// runs in the key's chain; a failed tombstone is not retried this load.
export function clearLoop($: any, store: LoopStore, key: string, hadMemory: boolean): void {
  try {
    const last = store.last.get(key)
    if (last?.cleared) return
    if (!hadMemory && last) return
    store.last.set(key, { cleared: true })
    enqueue($, store, key, { v: 1, cleared: true }, () => {}).catch(() => {})
  } catch {
    // Nothing recorded: memory only.
  }
}

// The loop's entry as stored; undefined when absent, a tombstone, of a bad
// shape, or when the read fails or times out. A tombstone this module load
// wrote answers absent without a read; a pending write of the key is waited
// for first.
export async function loadLoop($: any, store: LoopStore, key: string): Promise<LoopEntry | undefined> {
  try {
    if (store.last.get(key)?.cleared) return undefined
    await store.chains.get(key)
    if (store.last.get(key)?.cleared) return undefined
    const read = await bounded($, () => $.state.get({ plugin: 'provider-router', key: 'loops', id: key }))
    return loopEntryOf((read as any)?.value)
  } catch {
    return undefined
  }
}
