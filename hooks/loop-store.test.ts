import { describe, expect, test } from 'claude-code/testing'
import { LOOP_TIMEOUT_MS, clearLoop, loadLoop, loopEntryOf, newLoopStore, saveLoop } from './loop-store.ts'
import { tick } from '../tests/harness.ts'

// A `$` stand-in with the two nouns the loop store uses: `state` (a map of
// family members, every call recorded, answers controllable per call) and
// `clock.sleep` (waits until the test fires it; aborts with its signal).
function fakeDollar(opts: { set?: (n: number) => 'ok' | 'fail' | 'hang' | Promise<void>; get?: () => 'ok' | 'fail' | 'hang' } = {}) {
  const values = new Map<string, unknown>()
  const sets: { ref: any; value: any }[] = []
  const gets: any[] = []
  const sleeps: { ms: number; fire: () => void; aborted: boolean }[] = []
  const $ = {
    state: {
      get: async (ref: any) => {
        gets.push(ref)
        const how = opts.get?.() ?? 'ok'
        if (how === 'fail') throw new Error('refused')
        if (how === 'hang') return new Promise<never>(() => {})
        return { value: values.get(ref.id), version: 1 }
      },
      set: async (ref: any, value: any) => {
        sets.push({ ref, value })
        const how = opts.set?.(sets.length) ?? 'ok'
        if (how === 'fail') throw new Error('value too large')
        if (how === 'hang') return new Promise<never>(() => {})
        if (how !== 'ok') await how
        values.set(ref.id, value)
        return { isSet: true, version: sets.length }
      },
    },
    clock: {
      sleep: (ms: number, o?: { signal?: AbortSignal }) =>
        new Promise<void>((resolve, reject) => {
          const s = { ms, fire: resolve, aborted: false }
          sleeps.push(s)
          o?.signal?.addEventListener('abort', () => {
            s.aborted = true
            reject(new Error('aborted'))
          })
        }),
    },
  }
  const fireSleeps = () => sleeps.filter(s => !s.aborted).forEach(s => s.fire())
  return { $, values, sets, gets, sleeps, fireSleeps }
}

const SYS = [{ type: 'text', text: 'x-anthropic-billing-header: cc_version=0' }, { type: 'text', text: 'You are an agent.', cache_control: { type: 'ephemeral' } }]
const TOOLS = [{ name: 'Bash', input_schema: { type: 'object' } }]

describe('loopEntryOf: only a v1 value of the right shape is used', () => {
  test('a stored system prompt (string or text blocks) and tools', () => {
    expect(loopEntryOf({ v: 1, system: SYS, tools: TOOLS })).toEqual({ system: SYS, tools: TOOLS })
    expect(loopEntryOf({ v: 1, system: 'plain', tools: [] })).toEqual({ system: 'plain', tools: [] })
  })

  test('a tombstone, another version or a bad shape reads as absent', () => {
    const bad: unknown[] = [
      undefined,
      null,
      'x',
      [],
      { v: 1, cleared: true },
      { v: 2, system: SYS, tools: TOOLS },
      { system: SYS, tools: TOOLS },
      { v: 1, tools: TOOLS },
      { v: 1, system: 7, tools: TOOLS },
      { v: 1, system: [{ type: 'image' }], tools: TOOLS },
      { v: 1, system: [{ type: 'text', text: 3 }], tools: TOOLS },
      { v: 1, system: [null], tools: TOOLS },
      { v: 1, system: SYS },
      { v: 1, system: SYS, tools: 'Bash' },
      { v: 1, system: SYS, tools: [null] },
      { v: 1, system: SYS, tools: [['Bash']] },
      { v: 1, system: SYS, tools: ['Bash'] },
    ]
    for (const v of bad) expect([v, loopEntryOf(v)]).toEqual([v, undefined])
  })
})

describe('saveLoop: per key, in order, bounded, never failing', () => {
  test('writes { v: 1, system, tools } under the loop key; tools undefined as []', async () => {
    const f = fakeDollar()
    const store = newLoopStore()
    await saveLoop(f.$, store, 'main', { system: SYS, tools: TOOLS })
    await saveLoop(f.$, store, 'ag-1', { system: 'S', tools: undefined })
    expect(f.sets).toEqual([
      { ref: { plugin: 'provider-router', key: 'loops', id: 'main' }, value: { v: 1, system: SYS, tools: TOOLS } },
      { ref: { plugin: 'provider-router', key: 'loops', id: 'ag-1' }, value: { v: 1, system: 'S', tools: [] } },
    ])
  })

  test('an unchanged entry is not written again (same objects, or equal on a new create)', async () => {
    const f = fakeDollar()
    const store = newLoopStore()
    await saveLoop(f.$, store, 'main', { system: SYS, tools: TOOLS })
    await saveLoop(f.$, store, 'main', { system: SYS, tools: TOOLS })
    await saveLoop(f.$, store, 'main', { system: structuredClone(SYS), tools: structuredClone(TOOLS) })
    expect(f.sets.length).toBe(1)
    await saveLoop(f.$, store, 'main', { system: SYS, tools: [...TOOLS, { name: 'Late' }] })
    expect(f.sets.length).toBe(2)
  })

  test('writes for one key land in order', async () => {
    let release!: () => void
    const first = new Promise<void>(r => (release = r))
    const f = fakeDollar({ set: n => (n === 1 ? first : 'ok') })
    const store = newLoopStore()
    const a = saveLoop(f.$, store, 'main', { system: 'ONE', tools: [] })
    const b = saveLoop(f.$, store, 'main', { system: 'TWO', tools: [] })
    await tick()
    expect(f.sets.map(s => s.value.system)).toEqual(['ONE'])
    release()
    await a
    await b
    expect(f.sets.map(s => s.value.system)).toEqual(['ONE', 'TWO'])
    expect(f.values.get('main')).toEqual({ v: 1, system: 'TWO', tools: [] })
  })

  test('a hung set: the save resolves after the 2 s bound and the next write for the key still runs', async () => {
    const f = fakeDollar({ set: n => (n === 1 ? 'hang' : 'ok') })
    const store = newLoopStore()
    let done = false
    const a = saveLoop(f.$, store, 'main', { system: 'ONE', tools: [] }).then(() => (done = true))
    const b = saveLoop(f.$, store, 'main', { system: 'TWO', tools: [] })
    await tick()
    expect(done).toBe(false)
    expect(f.sleeps.map(s => s.ms)).toEqual([LOOP_TIMEOUT_MS])
    expect(LOOP_TIMEOUT_MS).toBe(2000)
    f.fireSleeps()
    await a
    await b
    expect(f.sets.map(s => s.value.system)).toEqual(['ONE', 'TWO'])
    // Every bound's timer is ended once its call settled.
    expect(f.sleeps.length).toBe(2)
    expect(f.sleeps.every(s => s.aborted)).toBe(true)
  })

  test('a failing (e.g. size-rejected) set resolves; the same entry is tried again next time', async () => {
    const f = fakeDollar({ set: n => (n === 1 ? 'fail' : 'ok') })
    const store = newLoopStore()
    await saveLoop(f.$, store, 'main', { system: SYS, tools: TOOLS })
    await saveLoop(f.$, store, 'main', { system: SYS, tools: TOOLS })
    expect(f.sets.length).toBe(2)
    expect(f.values.get('main')).toEqual({ v: 1, system: SYS, tools: TOOLS })
  })

  test('no state noun at all, or a value JSON cannot hold: resolves, nothing thrown', async () => {
    const store = newLoopStore()
    await saveLoop({ clock: fakeDollar().$.clock }, store, 'main', { system: 'S', tools: [] })
    const cyclic: any = { type: 'text', text: 'x' }
    cyclic.self = cyclic
    const f = fakeDollar()
    await saveLoop(f.$, store, 'ag', { system: [cyclic], tools: [] })
    expect(f.sets.length).toBe(0)
  })
})

describe('clearLoop: a tombstone when the loop goes back to the subscription', () => {
  test('memory had an entry: one tombstone; repeated steps write no more', async () => {
    const f = fakeDollar()
    const store = newLoopStore()
    await saveLoop(f.$, store, 'main', { system: 'S', tools: [] })
    clearLoop(f.$, store, 'main', true)
    clearLoop(f.$, store, 'main', false)
    clearLoop(f.$, store, 'main', true)
    await tick()
    expect(f.sets.map(s => s.value)).toEqual([{ v: 1, system: 'S', tools: [] }, { v: 1, cleared: true }])
  })

  test('nothing written since this module load (after a reload): once per key', async () => {
    const f = fakeDollar()
    const store = newLoopStore()
    for (let i = 0; i < 3; i++) {
      clearLoop(f.$, store, 'main', false)
      clearLoop(f.$, store, 'ag-1', false)
    }
    await tick()
    expect(f.sets.map(s => [s.ref.id, s.value])).toEqual([
      ['main', { v: 1, cleared: true }],
      ['ag-1', { v: 1, cleared: true }],
    ])
  })

  test('a new value after a tombstone, then back to the subscription: another tombstone', async () => {
    const f = fakeDollar()
    const store = newLoopStore()
    clearLoop(f.$, store, 'main', false)
    await saveLoop(f.$, store, 'main', { system: 'S', tools: [] })
    clearLoop(f.$, store, 'main', true)
    await tick()
    expect(f.sets.map(s => s.value)).toEqual([{ v: 1, cleared: true }, { v: 1, system: 'S', tools: [] }, { v: 1, cleared: true }])
  })

  test('returns at once, even when its set hangs; a failing set is not retried on the next step', async () => {
    const f = fakeDollar({ set: () => 'hang' })
    const store = newLoopStore()
    expect(clearLoop(f.$, store, 'main', true)).toBe(undefined)
    const g = fakeDollar({ set: () => 'fail' })
    const s2 = newLoopStore()
    clearLoop(g.$, s2, 'main', true)
    await tick()
    clearLoop(g.$, s2, 'main', true)
    await tick()
    expect(g.sets.length).toBe(1)
    // A $ without the noun: still nothing thrown.
    clearLoop({}, newLoopStore(), 'main', true)
  })
})

describe('loadLoop: what a reload left', () => {
  test('a good value is read back for the key', async () => {
    const f = fakeDollar()
    f.values.set('main', { v: 1, system: SYS, tools: TOOLS })
    expect(await loadLoop(f.$, newLoopStore(), 'main')).toEqual({ system: SYS, tools: TOOLS })
    expect(f.gets).toEqual([{ plugin: 'provider-router', key: 'loops', id: 'main' }])
  })

  test('no value, a tombstone, a bad value, a failing or hung get: absent', async () => {
    for (const v of [undefined, { v: 1, cleared: true }, { v: 9, system: SYS, tools: TOOLS }]) {
      const f = fakeDollar()
      if (v) f.values.set('main', v)
      expect(await loadLoop(f.$, newLoopStore(), 'main')).toBe(undefined)
    }
    expect(await loadLoop(fakeDollar({ get: () => 'fail' }).$, newLoopStore(), 'main')).toBe(undefined)
    expect(await loadLoop({}, newLoopStore(), 'main')).toBe(undefined)
    const hung = fakeDollar({ get: () => 'hang' })
    const read = loadLoop(hung.$, newLoopStore(), 'main')
    await tick()
    hung.fireSleeps()
    expect(await read).toBe(undefined)
  })

  test('a tombstone written in this module load: absent without a read, also while its set is pending', async () => {
    const f = fakeDollar({ set: () => 'hang' })
    f.values.set('main', { v: 1, system: SYS, tools: TOOLS })
    const store = newLoopStore()
    clearLoop(f.$, store, 'main', true)
    expect(await loadLoop(f.$, store, 'main')).toBe(undefined)
    expect(f.gets.length).toBe(0)
  })

  test("a read waits for the key's pending write", async () => {
    let release!: () => void
    const f = fakeDollar({ set: () => new Promise<void>(r => (release = r)) })
    const store = newLoopStore()
    const w = saveLoop(f.$, store, 'ag-1', { system: 'NEW', tools: [] })
    await tick()
    const read = loadLoop(f.$, store, 'ag-1')
    await tick()
    expect(f.gets.length).toBe(0)
    release()
    await w
    expect(await read).toEqual({ system: 'NEW', tools: [] })
  })
})
