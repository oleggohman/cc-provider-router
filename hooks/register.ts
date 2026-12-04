// The plugin's hooks module: registers the `http.fetch` shadow capture, the
// routed `turn.step`, compaction on `turn.complete`, and `/providers`; and
// `routedStep`, one routed step: the engine's request answered in place with
// the provider's reply, then the delivery decision.

import type { Register } from 'claude-code'
import { answerShadow, outboundRefusal, providerSend, type AnswerJob } from './answer.ts'
import { DEFAULT_TIMEOUT_MS, type Fetch, type FetchSide, type Sleep } from './call.ts'
import type { Reply } from './chunks.ts'
import {
  CONFIG_FILE_TIMEOUT_MS,
  buildConfig,
  classifierOn,
  loadEnv,
  newConfigFile,
  refreshWithin,
  secretsOf,
  withFileUnchecked,
  type Config,
  type ConfigFile,
  type EnvPart,
} from './config.ts'
import { maybeCompact, recordUsage, type UsageMap } from './context.ts'
import { PREFIX, errorChunks, localError, sanitize } from './errors.ts'
import { clearLoop, loadLoop, newLoopStore, saveLoop, type LoopEntry, type LoopStore } from './loop-store.ts'
import { providersCommand } from './providers-command.ts'
import { ID_FORMS, classifyModel, prefixOf, routeLabel, type ModelKind, type Route } from './route.ts'
import {
  SHADOW_MODEL,
  closeShadow,
  endShadow,
  latestJob,
  loopKeyOf,
  noteStep,
  openShadow,
  shadowFetch,
  shadowFetchFailed,
  shadowStats,
  type OpenedShadow,
  type ShadowError,
  type ShadowHandler,
  type ModelCheck,
  type ShadowOptions,
  type ShadowStepEvent,
} from './shadow.ts'
import { sameDelivery } from './sse.ts'
import { dropBase, recordStep, type Recovery, type Threads } from './thread.ts'
import { checkCurl, curlFetch, fallbackFetch, selectTransport, type Spawn, type TransportCache, type TransportKind } from './transport.ts'

// What the router keeps per loop between steps.
export type LoopState = { usage: UsageMap; threads: Threads }

type StepEvent = ShadowStepEvent & { turnId: string; index: number; effort?: string | number }

// What a routed step needs from `$` and `next`; tests pass stand-ins (the
// test kit refuses `$.http.fetch` from a test's own hooks). `history` reads
// the loop's conversation from the session (see thread.ts Recovery);
// `agents` the session's agents, to tell a fork from a subagent;
// `saveLoop` / `loadLoop` the loop store in the session's state
// (loop-store.ts), which survives a reload of this module.
export type StepIO = {
  fetch: Fetch
  sleep: Sleep
  signal: AbortSignal
  timeoutMs?: number
  history?: () => Promise<any[] | undefined>
  agents?: () => Promise<AgentRef[] | undefined>
  saveLoop?: (key: string, entry: LoopEntry) => Promise<void>
  loadLoop?: (key: string) => Promise<LoopEntry | undefined>
}

// What forkedLoop reads of a `$.agent.list()` entry.
export type AgentRef = { id: string; type?: string; parentId?: string }

// Back on the subscription: the engine tracks this loop's context and thread.
// `clear` asks the loop store for a tombstone (detached, never awaited: the
// step goes on to `next` at once), told whether memory had an entry.
export function onUnprefixedStep(s: LoopState, agentId: string | undefined, clear?: (key: string, hadMemory: boolean) => void): void {
  const key = loopKeyOf(agentId)
  const hadMemory = s.threads.has(key)
  s.usage.delete(key)
  s.threads.delete(key)
  try {
    clear?.(key, hadMemory)
  } catch {
    // Memory only.
  }
}

// A subagent's turn ended: its usage and conversation (the large part, images
// included) are freed. Its system prompt and tools stay, so a resumed agent's
// continue can be rebuilt from the session history.
export function onSubagentTurnEnd(s: LoopState, agentId: string): void {
  const key = loopKeyOf(agentId)
  s.usage.delete(key)
  dropBase(s.threads, key)
}

// Notes a step of any loop for the session flags of the autoModeClassifier
// opt-out (shadow.ts): an id with a router prefix, malformed included, counts
// as routed.
export function markStep(model: ModelKind): void {
  noteStep(model.kind !== 'unprefixed')
}

// The loop's conversation in Messages API form, for rebuilding a continue the
// router has no conversation for; undefined when the session cannot say.
async function readHistory($: any, agentId: string | undefined): Promise<any[] | undefined> {
  try {
    const r = await $.session.messages(agentId ? { as: 'api', agentId } : { as: 'api' })
    return Array.isArray(r) ? r : undefined
  } catch {
    return undefined
  }
}

// The session's agents (`$.agent.list()`); undefined when it cannot say.
async function readAgents($: any): Promise<AgentRef[] | undefined> {
  try {
    const r = await $.agent.list()
    return Array.isArray(r) ? r : undefined
  } catch {
    return undefined
  }
}

// The config: the env part loaded once per module load (a rejected load is
// not kept: the next call loads again, e.g. after an env read was refused
// once), the config file's state (config.ts, re-checked only by freshConfig
// and classifierAllowed), and the merged config built from both, rebuilt when
// either changed.
type ConfigCache = { env?: Promise<EnvPart>; file?: ConfigFile; built?: { env: EnvPart; version: number; config: Config } }

function fileOf(cache: ConfigCache): ConfigFile {
  cache.file ??= newConfigFile()
  return cache.file
}

function envOf($: any, options: Parameters<Register>[1], cache: ConfigCache): Promise<EnvPart> {
  cache.env ??= loadEnv($, options).catch(err => {
    cache.env = undefined
    throw err
  })
  return cache.env
}

// The merged config as last checked: no file system call.
async function cachedConfig($: any, options: Parameters<Register>[1], cache: ConfigCache): Promise<Config> {
  const env = await envOf($, options, cache)
  const file = fileOf(cache)
  const b = cache.built
  if (b && b.env === env && b.version === file.version) return b.config
  const config = buildConfig(env, options, file)
  cache.built = { env, version: file.version, config }
  return config
}

// The config after an mtime-checked re-read of the config file (bounded at
// 1 s; a timed-out check leaves the last state, except for the openrouter
// filter, which is then undetermined for this call: withFileUnchecked), with
// the fetch hook's cached classifier value updated in the same step. Env
// keys are kept (the env part is loaded first, so a failed env read fails
// the step as before).
async function freshConfig($: any, options: Parameters<Register>[1], cache: ConfigCache, shadowOptions: ShadowOptions): Promise<Config> {
  return (await freshState($, options, cache, shadowOptions)).cfg
}

// freshConfig, with `fresh`: whether the file check finished within its bound.
async function freshState($: any, options: Parameters<Register>[1], cache: ConfigCache, shadowOptions: ShadowOptions): Promise<{ cfg: Config; fresh: boolean }> {
  await envOf($, options, cache)
  const file = fileOf(cache)
  const done = await refreshWithin($, file, CONFIG_FILE_TIMEOUT_MS)
  shadowOptions.autoModeClassifier = classifierOn(options, file)
  const cfg = await cachedConfig($, options, cache)
  return { cfg: done ? cfg : withFileUnchecked(cfg, options), fresh: done }
}

// The config after `/providers config set` / `unset` wrote the file: a check
// still in flight is awaited first (it may hold the old text), the cached
// mtime is cleared (a write the stat cannot tell apart from the last
// version must still be re-read), then freshState re-reads the file. The
// wait is bounded at 1 s (refreshWithin shares the check in flight): past
// it the last known config is returned as unchecked, `fresh` false, and the
// mtime is cleared once that check ends, so the next check re-reads the file.
async function configAfterWrite($: any, options: Parameters<Register>[1], cache: ConfigCache, shadowOptions: ShadowOptions): Promise<{ cfg: Config; fresh: boolean }> {
  const file = fileOf(cache)
  const pending = file.pending
  if (pending && !(await refreshWithin($, file, CONFIG_FILE_TIMEOUT_MS))) {
    const forget = () => {
      file.mtimeMs = undefined
    }
    void pending.then(forget, forget)
    return { cfg: withFileUnchecked(await cachedConfig($, options, cache), options), fresh: false }
  }
  file.mtimeMs = undefined
  return freshState($, options, cache, shadowOptions)
}

// Rule 3's question for a request that matches the classifier predicate: the
// merged switch after an mtime-checked re-read, bounded at 1 s. A check that
// did not finish in time is off; the fetch hook's cached value follows the
// file's state. Never rejects (shadow.ts treats a rejection as off anyway).
async function classifierAllowed($: any, options: Parameters<Register>[1], cache: ConfigCache, shadowOptions: ShadowOptions): Promise<boolean> {
  try {
    const file = fileOf(cache)
    const done = await refreshWithin($, file, CONFIG_FILE_TIMEOUT_MS)
    const on = classifierOn(options, file)
    shadowOptions.autoModeClassifier = on
    return done && on
  } catch {
    return false
  }
}

// shadow.ts's model check for a config: whether the router could route
// `model`, from the same rules a routed step applies (key, custom endpoint,
// host and model filters, the shadow model). Nothing is ever sent:
// providerSend only builds its adapter closure, and `send` is never called;
// the fetch handed to it rejects as a guard against a later change. A message
// leaves redacted.
export function modelCheckOf(model: string, cfg: Config): ModelCheck {
  const secrets = secretsOf(cfg)
  const no = (message: string): ModelCheck => ({ ok: false, message: sanitize(message, secrets) })
  const kind = classifyModel(model)
  if (kind.kind === 'malformed') return no(`malformed model id "${model}": use ${ID_FORMS}`)
  if (kind.kind !== 'route') return no(`${model} is not a routed model id`)
  const never: Fetch = () => Promise.reject(new Error('model check: nothing is sent'))
  const target = providerSend(kind.route, cfg, undefined, never)
  if (!target.ok) return no(target.message)
  const refusal = outboundRefusal(kind.route, target.baseUrl)
  return refusal ? no(refusal) : { ok: true }
}

// The model check with the config as a routed step sees it (file re-checked
// by mtime, bounded). A throw is the plain refusal in shadow.ts.
async function modelCheck($: any, options: Parameters<Register>[1], cache: ConfigCache, shadowOptions: ShadowOptions, model: string): Promise<ModelCheck> {
  return modelCheckOf(model, await freshConfig($, options, cache, shadowOptions))
}

// The provider transport this module load uses: curl when `curl --version`
// runs (checked once, cached in `transport`), else `$.http.fetch`.
async function transportOf($: any, transport: TransportCache, signal?: AbortSignal): Promise<TransportKind> {
  const spawn: Spawn = req => $.process.spawn(req)
  return selectTransport(transport, () => checkCurl(spawn, signal))
}

// What the `http.fetch` hook hands a captured shadow request's handler: the
// provider transport built from that hook's own `$`, so a curl child dies
// with that hook's dispatch (Esc, abandonment) or when the call's loop ends
// (timeout, overflow; transport.ts). On curl a start failure falls back to
// `$.http.fetch` (nothing was sent); any later failure is the call's error.
export async function fetchSide($: any, signal: AbortSignal, transport: TransportCache, cache: ConfigCache, options: Parameters<Register>[1]): Promise<FetchSide> {
  const sleep: Sleep = (ms, opts) => $.clock.sleep(ms, opts)
  const httpFetch: Fetch = (url, init) => $.http.fetch(url, init)
  const kind = await transportOf($, transport, signal)
  if (kind === 'fetch') return { fetch: httpFetch, sleep, signal, transport: 'fetch' }
  const secrets = secretsOf(await cachedConfig($, options, cache))
  const spawn: Spawn = req => $.process.spawn(req)
  const curl = curlFetch(spawn, { signal, timeoutMs: DEFAULT_TIMEOUT_MS, sleep, secrets })
  return { fetch: fallbackFetch(curl, httpFetch, transport), sleep, signal, transport: 'curl' }
}

// Provider router: routes each model request by its model id's prefix.
// Unprefixed models go to the engine untouched (the signed-in subscription).
// Config comes from `options` (a /config change reloads this module), env,
// read on the first routed step (a failed read is retried on the next one),
// and the plugin's config file, re-checked by mtime without a reload
// (config.ts).
export const register: Register = (on, options) => {
  const cache: ConfigCache = {}
  const transport: TransportCache = {}
  const state: LoopState = { usage: new Map(), threads: new Map() }
  // The loop store's write chains and last writes, per module load.
  const loops: LoopStore = newLoopStore()
  // The merged classifier switch as last checked, read by the fetch hook's
  // `.catch`: off until the config file was first checked (an unchecked file
  // is off); updated after every check (freshConfig, classifierAllowed).
  const shadowOptions: ShadowOptions = { autoModeClassifier: classifierOn(options, fileOf(cache)) }

  // Shadow capture: answers the engine's shadow requests locally and refuses
  // every request that could be one, or that names a router-prefixed model;
  // lets the auto-mode classifier through per the merged option (see
  // shadow.ts), checked against the config file for that request alone.
  // Fail closed: a guard that fails is otherwise skipped and the request goes on.
  // A captured request's handler gets this hook's provider transport.
  on('http.fetch', async ($, e, next) => {
    const opts: ShadowOptions = { autoModeClassifier: shadowOptions.autoModeClassifier, classifierAllowed: () => classifierAllowed($, options, cache, shadowOptions), modelCheck: m => modelCheck($, options, cache, shadowOptions, m) }
    return shadowFetch(e, next, opts, () => fetchSide($, next.signal, transport, cache, options)) as any
  }).catch((_$, e, next) => shadowFetchFailed(e, next, shadowOptions) as any)

  on('turn.step', async function* ($, e, next) {
    const model = classifyModel(e.model)
    markStep(model)
    if (model.kind === 'unprefixed') {
      onUnprefixedStep(state, e.agentId, (key, hadMemory) => clearLoop($, loops, key, hadMemory))
      return yield* next(e)
    }
    // From here on the step never reaches the engine with its own model id:
    // any failure becomes a local error reply.
    const key = loopKeyOf(e.agentId)
    let secrets: string[] = []
    try {
      if (model.kind === 'malformed') {
        dropBase(state.threads, key)
        return yield* errorChunks(e, localError(model.prefix, `malformed model id "${e.model}": use ${ID_FORMS}`))
      }
      const cfg = await freshConfig($, options, cache, shadowOptions)
      secrets = secretsOf(cfg)
      const io: StepIO = {
        fetch: (url, init) => $.http.fetch(url, init),
        sleep: (ms, opts) => $.clock.sleep(ms, opts),
        signal: next.signal,
        history: () => readHistory($, e.agentId),
        agents: () => readAgents($),
        saveLoop: (k, entry) => saveLoop($, loops, k, entry),
        loadLoop: k => loadLoop($, loops, k),
      }
      return yield* routedStep(e, next, model.route, cfg, io, state.threads, state.usage)
    } catch (err) {
      dropBase(state.threads, key)
      return yield* errorChunks(e, localError(prefixOf(e.model), `internal error: ${String(err)}`, secrets))
    }
  }).catch(async function* (_$, e, next) {
    // The hook itself failed (threw past its own catch, or overran): a routed
    // model still never reaches the engine.
    const model = classifyModel(e.model)
    markStep(model)
    if (model.kind === 'unprefixed') return yield* next(e)
    return yield* errorChunks(e, localError(prefixOf(e.model), `internal error: ${next.error.message ?? next.error.kind}`))
  })

  // Compaction for routed main-loop turns: scheduled after the turn has
  // ended, never inside this hook (compact rejects while a turn runs).
  on('turn.complete', async ($, e, next) => {
    const result = await next(e)
    if (e.agentId) {
      onSubagentTurnEnd(state, e.agentId)
      return result
    }
    if (!state.usage.has(loopKeyOf(undefined))) return result
    try {
      const cfg = await cachedConfig($, options, cache)
      maybeCompact(state.usage, cfg.contextWindows, {
        after: (ms, fn) => $.clock.after(ms, fn),
        compact: () => $.session.compact(),
      })
    } catch {
      // Config unavailable: no compaction this turn.
    }
    return result
  })

  on('session.start', async ($, e, next) => {
    try {
      await $.command.register({ name: 'providers', description: 'Provider router: configured providers, keys, shadow counters; /providers models lists models; /providers config shows and edits the config file', argumentHint: '[models | config]' })
    } catch {
      // Registration refused (e.g. a mode without commands): the router still works.
    }
    return next(e)
  })

  on('command.run', { command: 'providers' }, async ($, e) => {
    let secrets: string[] = []
    try {
      const cfg = await freshConfig($, options, cache, shadowOptions)
      secrets = secretsOf(cfg)
      let kind: TransportKind | undefined
      try {
        kind = await transportOf($, transport)
      } catch {
        kind = undefined
      }
      const text = await providersCommand(e.args ?? '', cfg, (url, init) => $.http.fetch(url, init), shadowStats(), (ms, opts) => $.clock.sleep(ms, opts), kind, {
        options,
        file: fileOf(cache),
        io: { stat: p => $.fs.stat(p), exists: p => $.fs.exists(p), read: p => $.fs.read(p), write: (p, t) => $.fs.write(p, t) },
        refresh: () => configAfterWrite($, options, cache, shadowOptions),
      })
      return { text }
    } catch (err) {
      return { text: sanitize(`${PREFIX} /providers failed: ${String(err)}`, secrets) }
    }
  })
}

// The step ended by Esc: no chunks, no error text, no response.
function cancelled(e: { turnId: string; index: number }) {
  return { turnId: e.turnId, index: e.index, answer: '', toolUses: [], stopReason: null, usage: null }
}

// The loop a never-seen loop forks, by `$.agent.list()`: an id the list does
// not name is an engine fork (compaction, memory) of the main loop; a listed
// `fork` forks its parent. Any other listed agent is a real subagent with its
// own system prompt and tools, and so is every id when the list cannot be
// read: undefined, no fork.
async function forkedLoop(agentId: string, io: StepIO): Promise<string | undefined> {
  let agents: AgentRef[] | undefined
  try {
    agents = await io.agents?.()
  } catch {
    agents = undefined
  }
  if (!Array.isArray(agents)) return undefined
  const self = agents.find(a => a?.id === agentId)
  if (!self) return loopKeyOf(undefined)
  return self.type === 'fork' ? loopKeyOf(self.parentId) : undefined
}

// A loop memory holds nothing for (after a reload of this module): its system
// prompt and tools from the loop store, kept in memory without a
// conversation once read. A failed or absent read leaves memory as it was.
async function hydrate(key: string, threads: Threads, io: StepIO): Promise<void> {
  if (threads.has(key) || !io.loadLoop) return
  let entry: LoopEntry | undefined
  try {
    entry = await io.loadLoop(key)
  } catch {
    entry = undefined
  }
  if (entry && !threads.has(key)) threads.set(key, { system: entry.system, tools: entry.tools, base: undefined })
}

// For a continue the loop holds no conversation for: the session history and,
// for a fork the router has no state for, the forked loop's state. A loop
// (or a fork's parent) memory holds nothing for is read from the loop store
// first; whether a loop is a fork is decided by `$.agent.list()` alone.
async function recoveryFor(body: any, agentId: string | undefined, threads: Threads, io: StepIO): Promise<Recovery> {
  const key = loopKeyOf(agentId)
  if (body?.thread?.type !== 'continue' || threads.get(key)?.base) return {}
  await hydrate(key, threads, io)
  let history: any[] | undefined
  try {
    history = await io.history?.()
  } catch {
    history = undefined
  }
  if (!agentId || threads.has(key)) return { history }
  const forked = await forkedLoop(agentId, io)
  if (forked !== undefined) await hydrate(forked, threads, io)
  return { history, fallback: forked === undefined ? undefined : threads.get(forked) }
}

// Mirrors the loop's system prompt and tools after a recorded step, awaited
// within the store's bound; a failure is memory only.
async function persistLoop(threads: Threads, key: string, io: StepIO): Promise<void> {
  const s = threads.get(key)
  if (!s || !io.saveLoop) return
  try {
    await io.saveLoop(key, { system: s.system, tools: s.tools })
  } catch {
    // Memory only.
  }
}

// The engine's result reflects the staged reply (sse.ts sameDelivery); a
// result of any other shape does not.
function delivered(result: any, reply: Reply): boolean {
  if (!result || typeof result !== 'object' || typeof result.answer !== 'string' || !Array.isArray(result.toolUses)) return false
  return sameDelivery(result, reply)
}

// A routed step, answered in place: the step registers a job for its loop
// whose handler (answer.ts answerShadow, run by the `http.fetch` hook) answers
// the engine's shadow request with the provider's reply as SSE; the engine's
// own chunks flow up from here; after the stream the step decides delivery
// from the job and the engine's result.
//
// Chunks the engine yields before the job was handed its answer are held:
// sent on once the answer is the reply, dropped when it is the empty stub (an
// error: the error chunks follow; Esc: nothing) or never came.
//
// Delivery (thread-state invariants, thread.ts). The handler keeps the step's
// system prompt and effective tools on the loop at capture, without its
// conversation, so any step cut short after capture has already dropped it.
// Then: a handed reply whose result matches (answer trimmed, tool arguments
// in any key order, the stop reason) with no Esc is recorded, the minted id
// bound as an anchor; a mismatch keeps it dropped. A handed error is recorded
// with its error text once the error chunks were read to the end without
// Esc. Esc records nothing (before capture the loop is left as it was). A
// step never captured, or captured but never handed, drops the conversation.
// A job is ended by the stream's `finally` or, when the dispatch is
// abandoned without one (the hook's budget), by the signal's abort listener;
// a late continuation touches the loop's state only while its job is the
// loop's newest.
//
// Loop store (loop-store.ts). The system prompt and tools kept at capture are
// mirrored in the session's state once the answer is handed (detached), and
// again after a recorded step when they changed (awaited within its 2 s
// bound); a continue memory knows nothing of (after a reload) reads them back
// for the loop, or for a fork its parent, before rebuilding from history.
//
// Usage (context.ts). The SSE answer reports zero usage, so the engine's
// result carries zeros. The provider's real usage is recorded for the loop
// from the job, only for a delivered reply: an error step keeps the previous
// record, a dropped or cancelled step records nothing.
export async function* routedStep<E extends StepEvent>(
  e: E,
  next: (e: E) => AsyncIterable<unknown>,
  route: Route,
  cfg: Config,
  io: StepIO,
  threads: Threads,
  usage?: UsageMap,
): AsyncGenerator<any, any, unknown> {
  const secrets = secretsOf(cfg)
  const name = routeLabel(route)
  const key = loopKeyOf(e.agentId)
  const early = (message: string) => {
    dropBase(threads, key)
    return errorChunks(e, localError(name, message, secrets))
  }
  // Check the key / endpoint before the shadow step: no engine work for a
  // step that cannot be answered.
  const target = providerSend(route, cfg, e.effort, io.fetch)
  if (!target.ok) return yield* early(target.message)
  let job: AnswerJob | undefined
  // Called by the `http.fetch` hook for the captured request, with that
  // hook's transport (`side`); the step's own io stands in without one.
  const handler: ShadowHandler = (body, side) =>
    answerShadow(job!, body, { event: e, route, config: cfg, threads }, {
      fetch: side?.fetch ?? io.fetch,
      sleep: side?.sleep ?? io.sleep,
      signal: side?.signal ?? io.signal,
      timeoutMs: io.timeoutMs,
      recovery: b => recoveryFor(b, e.agentId, threads, io),
      transport: side?.transport ?? 'fetch',
      saveLoop: io.saveLoop,
    })
  let opened: OpenedShadow
  try {
    opened = openShadow(key, { messageCount: e.messageCount, handler })
  } catch (err) {
    return yield* early(`shadow request failed: ${String(err)}`)
  }
  const current = opened.job as AnswerJob
  job = current
  const newest = () => latestJob(key) === current.id
  // Abandoned without a `finally` (Esc, the hook's budget, the dispatch
  // given up): the job ends here and a late answer is discarded.
  const onAbort = () => {
    if (current.phase !== 'handed') current.phase = 'abandoned'
    endShadow(key, current.id)
  }
  io.signal.addEventListener('abort', onAbort, { once: true })
  const handed = () => (current.phase === 'handed' ? current.outcome : undefined)
  const it = next({ ...e, model: SHADOW_MODEL })[Symbol.asyncIterator]()
  const held: unknown[] = []
  let result: any
  let failure: unknown
  let ended = false
  let uncaptured: ShadowError | undefined
  try {
    while (true) {
      const s = await it.next()
      if (s.done) {
        result = s.value
        break
      }
      const outcome = handed()
      if (outcome?.kind === 'reply') {
        yield* held.splice(0)
        yield s.value
      } else if (!outcome) held.push(s.value)
    }
    ended = true
  } catch (err) {
    failure = err
    ended = true
  } finally {
    io.signal.removeEventListener('abort', onAbort)
    if (!ended) {
      // Closed or left mid-stream: the engine's stream is closed too.
      try {
        await it.return?.()
      } catch {
        // The engine's own close failing changes nothing here.
      }
    }
    if (current.phase !== 'handed') current.phase = 'abandoned'
    uncaptured = closeShadow(key, opened, { aborted: io.signal.aborted, failure })
  }
  const outcome = handed()
  if (io.signal.aborted) {
    // Esc: nothing recorded. A reply already flowing ends as the engine says.
    return outcome?.kind === 'reply' && !failure ? result : cancelled(e)
  }
  if (uncaptured) {
    if (newest()) dropBase(threads, key)
    return yield* errorChunks(e, localError(name, `shadow request failed: ${String(uncaptured)}`, secrets))
  }
  if (!outcome) {
    if (newest()) dropBase(threads, key)
    const why = failure ? `the engine's stream failed: ${String(failure)}` : 'the reply was not handed to Claude Code (its request ended first)'
    return yield* errorChunks(e, localError(name, why, secrets))
  }
  if (outcome.kind === 'cancelled') {
    // The fetch hook's dispatch ended without Esc here: an empty answer, so
    // the step says so instead of ending silently.
    if (newest()) dropBase(threads, key)
    return yield* errorChunks(e, localError(name, 'the request was cancelled before the reply arrived', secrets))
  }
  if (outcome.kind === 'error') {
    const out = yield* errorChunks(e, outcome.error)
    // Recorded once the error chunks were read to the end, without Esc.
    if (newest()) {
      if (!failure && !io.signal.aborted && current.sent !== undefined) {
        recordStep(threads, key, current.sent, [{ type: 'text', text: outcome.error.text }], current.anchors ?? {})
        await persistLoop(threads, key, io)
      } else dropBase(threads, key)
    }
    return out
  }
  if (failure || !delivered(result, outcome.reply)) {
    if (newest()) dropBase(threads, key)
    if (failure) return yield* errorChunks(e, localError(name, `the engine's stream failed: ${String(failure)}`, secrets))
    return result
  }
  if (newest()) {
    const sent = current.sent
    const length = (Array.isArray(sent?.messages) ? sent.messages.length : 0) + 1
    recordStep(threads, key, sent, outcome.reply.content, { ...current.anchors, [outcome.messageId]: length })
    if (usage) recordUsage(usage, key, e.model, outcome.reply.usage)
    await persistLoop(threads, key, io)
  }
  return result
}
