// E07a (H09): a tool result of a session on a chain reaches the model as the host gave it; the plugin no longer runs
// the host's tool-result pruner after each result (the host prunes old results itself once past its compaction line).
// E07a (M01): /relay compact calls the host's compaction.compactNow directly; the host opens the agent's maintenance
// transaction itself, so the plugin wrapping it in another runMaintenance made every call refuse as busy.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { chainWorld, feature, settle } from './relay-world.mjs'
import { loadClient } from './client-kit.mjs'
import { createRelayToolRegistry } from '../../lib/tools.js'

const BIG = Array.from({ length: 600 }, (_, at) => `line ${String(at + 1).padStart(3, '0')} ${'x'.repeat(36)}`).join('\n')

/** Wait for the trial verify run the freeze started, then run s1 until idle. */
async function ready(world) {
  for (const at = Date.now(); Date.now() - at < 30000 && world.chain().greenBeforeWork == null;) await new Promise(resolve => setTimeout(resolve, 50))
  await settle(3)
  const drive = world.host.drive('s1')
  for (let at = 0; at < 10 && drive.agent.status !== 'idle'; at += 1) {
    drive.step({ text: 'done' })
    await drive.endTurn()
    await settle(3)
  }
  assert.equal(drive.agent.status, 'idle', 's1 is idle')
}

/** A preset-only host service, as DSH web mounts toolResultPruner and compaction: only agentPresets.serviceFor finds it. */
function presetService(world, name, service) {
  const presets = world.host.services.agentPresets
  const serviceFor = presets.serviceFor.bind(presets)
  presets.serviceFor = (agent, wanted) => (wanted === name ? service : serviceFor(agent, wanted))
}

/** The /relay command handler the plugin registers with the host's command registry. */
function commandRegistry() {
  const handlers = new Map()
  return { handlers, service: { register(definition) { handlers.set(definition.name, definition.handler); return () => handlers.delete(definition.name) } } }
}

test('H09: a 26 KB tool result of a chain session is not pruned by the plugin', async () => {
  const world = await chainWorld({ idle: false })
  const pruned = []
  presetService(world, 'toolResultPruner', {
    config: { thresholdChars: 8192, headChars: 4096, tailChars: 1024 },
    measureContent: blocks => blocks.reduce((total, block) => total + (block.text?.length ?? 0), 0),
    pruneSession(session) {
      pruned.push(session.id)
      // As DSH's pruner does: keep the head and the tail of an oversized result.
      for (const event of session.events.filter(item => item.type === 'tool/result')) {
        const block = event.data.message.content[0]
        if (block.text.length > 8192) block.text = `${block.text.slice(0, 4096)}\n[pruned]\n${block.text.slice(-1024)}`
      }
      return { charsRemoved: 20000 }
    },
  })
  assert.ok(BIG.length > 26000)
  assert.equal(world.drive.agent.status, 'running')
  world.drive.step({ text: 'reading the file', toolResult: BIG })
  await settle(5)
  assert.deepEqual(pruned, [], 'the plugin does not run the pruner on a chain session')
  const results = world.drive.agent.session.events.filter(event => event.type === 'tool/result')
  assert.equal(results.at(-1)?.data.message.content[0].text, BIG, 'the result stays whole')
})

test('M01: /relay compact runs the host compaction once, without an outer maintenance transaction', async () => {
  const registry = commandRegistry()
  const world = await chainWorld({ services: { commands: registry.service } })
  const agent = world.drive.agent
  await ready(world)
  // The host's runMaintenance refuses a second transaction while one is open, as DSH's agent does.
  let open = false
  let opened = 0
  agent.runMaintenance = async (fn) => {
    if (open || agent.status !== 'idle') throw new Error(`agent "${agent.id}" already has active work`)
    open = true
    opened += 1
    try { return await fn(new AbortController().signal) } finally { open = false }
  }
  const calls = []
  presetService(world, 'compaction', {
    compactNow(target, signal, commandId) {
      calls.push({ target: target.id, signal: signal instanceof AbortSignal, commandId })
      try {
        return target.runMaintenance(async () => ({ shadowedSeqs: [1, 2, 3], shadowedTokenCount: 900, summarySeq: 4 }))
      } catch (error) {
        throw Object.assign(new Error('manual compaction requires an idle agent with no waking queued work', { cause: error }), { code: 'busy' })
      }
    },
  })
  const handler = registry.handlers.get('relay')
  assert.equal(typeof handler, 'function', 'the plugin registered /relay')
  const result = await handler({ commandId: 'cmd-1', agent, rawInput: 'compact', attachments: [], signal: new AbortController().signal })
  assert.equal(result.kind, 'success', result.text)
  assert.match(result.text, /^Compacted s1 on /)
  assert.equal(opened, 1, 'one maintenance transaction, the host\'s own')
  assert.deepEqual(calls, [{ target: 's1', signal: true, commandId: 'cmd-1' }])
})

/** The host's token meter for one window: the last request's usage and the host's own (larger) estimate. */
function meterOf(window) {
  const state = { usage: 0, estimate: 0 }
  return {
    state,
    service: {
      contextPressure: () => ({ pressureTokens: state.usage, contextWindow: window }),
      measure: () => ({ totalTokens: state.estimate }),
    },
  }
}

/** compaction-basic as DSH resolves its config (defaults: thresholdRatio 0.8, headroomTokens 65,536, auto). */
const hostCompaction = (config = {}) => ({ config: { thresholdRatio: 0.8, headroomTokens: 65_536, auto: true, modelPolicies: [], ...config } })

/** resolveCompactSpec of compaction-basic 0.3.0-rc.4: the token count the host compacts at. */
const hostLine = (window, reserve, ratio = 0.8, headroom = 65_536) => Math.floor(Math.min(window * ratio, window - reserve - headroom))

for (const [window, reserve] of [[1_048_576, 256_000], [200_000, 32_000], [128_000, 8_000]]) {
  test(`M21: on a ${window} window with ${reserve} reserved the wrap-up line is under the handoff line, the handoff line under the host's compaction line`, async (t) => {
    const meter = meterOf(window)
    const world = await chainWorld({ services: { tokenMeter: meter.service } })
    t.after(() => world.host.dispose())
    presetService(world, 'compaction', hostCompaction())
    world.drive.agent.session.requestHeader = () => ({ config: { provider: 'fake', model: 'fake-model', maxTokens: reserve } })
    const lines = world.engine.pressure(world.drive.agent.session)
    const host = hostLine(window, reserve) / window
    assert.equal(typeof lines.wrapupRatio, 'number', 'the plugin computes its wrap-up line for the session')
    assert.equal(typeof lines.handoffRatio, 'number', 'and its handoff line')
    assert.ok(lines.wrapupRatio < lines.handoffRatio, `wrap-up ${lines.wrapupRatio} < handoff ${lines.handoffRatio}`)
    assert.ok(lines.handoffRatio < host, `handoff ${lines.handoffRatio} < host compaction ${host}`)
    assert.ok(Math.abs(lines.compactRatio - host) < 1e-9, 'the host line is the host\'s formula')
  })
}

test('M21: a model policy of compaction-basic and a host that does not compact automatically are followed', async (t) => {
  const meter = meterOf(200_000)
  const world = await chainWorld({ services: { tokenMeter: meter.service } })
  t.after(() => world.host.dispose())
  const compaction = hostCompaction({ modelPolicies: [{ provider: 'fake', model: 'fake-model', thresholdRatio: 0.3 }] })
  presetService(world, 'compaction', compaction)
  world.drive.agent.session.requestHeader = () => ({ config: { provider: 'fake', model: 'fake-model', maxTokens: 8_000 } })
  const lines = world.engine.pressure(world.drive.agent.session)
  assert.ok(lines.handoffRatio < 0.3 && lines.wrapupRatio < lines.handoffRatio, JSON.stringify(lines))
  compaction.config = { ...compaction.config, auto: false }
  const off = world.engine.pressure(world.drive.agent.session)
  assert.deepEqual([off.wrapupRatio, off.handoffRatio], [0.5, 0.7], 'no automatic compaction: the configured lines')
})

test('M21: a head at 40 % of a 128k window (host compacts at 42.6 %) is wrapped up, judged on the host\'s own estimate', async (t) => {
  const meter = meterOf(128_000)
  const world = await chainWorld({ config: { cooldownMs: 0 }, services: { tokenMeter: meter.service } })
  t.after(() => world.host.dispose())
  await ready(world)
  presetService(world, 'compaction', hostCompaction())
  world.drive.agent.session.requestHeader = () => ({ config: { provider: 'fake', model: 'fake-model', maxTokens: 8_000 } })
  // The last request reported 25 % (under the wrap-up line); the host's estimate, which it compacts on, is at 40 %.
  meter.state.usage = Math.round(128_000 * 0.25)
  meter.state.estimate = Math.round(128_000 * 0.4)
  assert.ok(meter.state.estimate < hostLine(128_000, 8_000), 'still under the host compaction line')
  await world.engine.evaluate(world.drive.agent)
  await settle(5)
  const decisions = world.store.readAudit(world.chainId, 1000).filter(record => record.kind === 'supervisor.decision' && record.detail?.action === 'wrapup')
  assert.equal(decisions.length, 1, 'the wrap-up was sent before the host compacts')
  assert.equal(decisions[0].detail.by, 'pressure')
})

/** relay_spawn from the head; the worker passes its feature and, idle, is retired. Returns its id and cancel count. */
async function retiredWorker(world) {
  await ready(world)
  const spawned = await world.host.callTool('s1', 'relay_spawn', { features: ['F001'] })
  assert.notEqual(spawned.ok, false, JSON.stringify(spawned))
  await settle(3)
  const worker = world.chain().sessions.find(entry => entry.parentSessionId === 's1')?.sessionId
  assert.equal(typeof worker, 'string', 'a worker was opened')
  const drive = world.host.drive(worker)
  const cancels = []
  const cancel = drive.agent.cancel
  drive.agent.cancel = (cause, options) => { cancels.push(cause?.reason); return cancel(cause, options) }
  drive.step({ text: 'working' })
  const passed = await world.host.callTool(worker, 'relay_checkpoint', { features: [{ id: 'F001', passes: true, evidence: 'node check.js exits 0', coverage: 'full' }] })
  assert.notEqual(passed.ok, false, JSON.stringify(passed))
  await drive.endTurn()
  await settle(5)
  await world.engine.evaluate(drive.agent)
  await settle(5)
  const entry = world.chain().sessions.find(item => item.sessionId === worker)
  assert.equal(entry.retireReason, 'done', 'the worker is retired')
  return { worker, drive, cancels }
}

for (const cluster of [false, true]) {
  test(`M22: a person talking in a retired worker of a ${cluster ? 'cluster' : 'single'} chain gets whole answers; the retirement stopped it once`, async (t) => {
    const world = await chainWorld({ features: [feature('F001'), feature('F002')] })
    t.after(() => world.host.dispose())
    if (cluster) world.store.update(world.chainId, (record) => { record.mode = 'cluster' })
    const { drive, cancels } = await retiredWorker(world)
    assert.deepEqual(cancels, ['worker retired (done)'], 'the retirement stops what the worker had, once')
    for (const at of [1, 2, 3]) {
      world.host.say(drive.agent.id, `human ${at}: why did you choose a table lock?`)
      assert.equal(drive.agent.status, 'running')
      drive.step({ text: `because ${at}` })
      // Meanwhile the chain goes on: the head checkpoints and goes idle, which syncs every worker's goal.
      await world.host.callTool('s1', 'relay_checkpoint', { note: `head note ${at}` })
      await world.engine.evaluate(world.host.drive('s1').agent)
      await settle(3)
      assert.equal(drive.agent.status, 'running', `the answer to question ${at} is not cut off`)
      drive.step({ text: `the whole answer ${at}` })
      await drive.endTurn()
      await settle(3)
    }
    const ends = drive.agent.session.events.filter(event => event.type === 'turn/end').slice(-3).map(event => event.data.reason.kind)
    assert.deepEqual(ends, ['completed', 'completed', 'completed'])
    assert.deepEqual(cancels, ['worker retired (done)'], 'no later sync cancels it again')
  })
}

test('N09: a session event whose model did not change is not located on disk again', async (t) => {
  const world = await chainWorld({ idle: false })
  t.after(() => world.host.dispose())
  const engine = world.engine
  const locate = engine.locate.bind(engine)
  let fromNoteModel = 0
  engine.locate = (session) => {
    if (new Error('x').stack.includes('noteModel')) fromNoteModel += 1
    return locate(session)
  }
  world.drive.step({ text: 'one' })
  await settle(3)
  const first = fromNoteModel
  for (let at = 0; at < 5; at += 1) world.drive.step({ text: `more ${at}`, toolResult: 'ok' })
  await settle(5)
  assert.ok(first <= 1, `the first event of the session may locate it (${first})`)
  assert.equal(fromNoteModel, first, 'the same model on later events is answered from memory')
})

test('N09: the relay tool set of a session is read from its chain once per chain write, not on every lookup', async (t) => {
  const world = await chainWorld({ idle: false })
  t.after(() => world.host.dispose())
  const engine = world.engine
  const registry = createRelayToolRegistry(engine)
  for (const name of ['relay_checkpoint', 'relay_review', 'relay_status']) registry.register({ name, parameters: { type: 'object' }, execute: () => ({ ok: true }) })
  const locate = engine.locate.bind(engine)
  let located = 0
  engine.locate = (session) => { located += 1; return locate(session) }
  const scope = { session: world.drive.agent.session }
  for (let at = 0; at < 5; at += 1) registry.getAll(scope)
  assert.deepEqual(registry.getAll(scope).map(tool => tool.name), ['relay_checkpoint', 'relay_status'])
  assert.equal(located, 1, 'repeated lookups are answered from memory')
  const { chain, store } = locate(scope.session)
  store.update(chain.chainId, (record) => { record.sessions.find(entry => entry.sessionId === scope.session.id).role = 'reviewer' })
  assert.deepEqual(registry.getAll(scope).map(tool => tool.name), ['relay_review', 'relay_status'], 'a chain write is seen at once')
  assert.equal(located, 2)
})

test('N09: a step boundary of the head does not sync the workers\' goals; the head going idle does', async (t) => {
  const world = await chainWorld({ config: { cooldownMs: 0 } })
  t.after(() => world.host.dispose())
  const engine = world.engine
  const sync = engine.syncWorkerGoals.bind(engine)
  let syncs = 0
  engine.syncWorkerGoals = (...args) => { syncs += 1; return sync(...args) }
  await ready(world)
  world.host.say('s1', 'work on the features')
  assert.equal(world.drive.agent.status, 'running')
  syncs = 0
  for (let at = 0; at < 5; at += 1) {
    world.drive.step({ text: `step ${at}`, toolResult: 'ok' })
    await settle(5)
  }
  assert.equal(syncs, 0, 'no sync at step boundaries')
  await world.drive.endTurn()
  await settle(5)
  await engine.evaluate(world.drive.agent)
  assert.ok(syncs >= 1, 'the idle look syncs them')
})

test('P37: the panel colours a session at 30 % of a 128k/8k window by its own wrap-up line (about 27 %), not the configured 50 %', async (t) => {
  const meter = meterOf(128_000)
  const world = await chainWorld({ services: { tokenMeter: meter.service } })
  t.after(() => world.host.dispose())
  presetService(world, 'compaction', hostCompaction())
  world.drive.agent.session.requestHeader = () => ({ config: { provider: 'fake', model: 'fake-model', maxTokens: 8_000 } })
  meter.state.usage = Math.round(128_000 * 0.3)
  const entry = world.chain().sessions.find(item => item.sessionId === 's1')
  const snapshot = world.engine.sessionSnapshot(entry)
  const lines = world.engine.pressure(world.drive.agent.session)
  assert.equal(snapshot.wrapupRatio, Number(lines.wrapupRatio.toFixed(3)), 'the snapshot carries the session\'s wrap-up line')
  assert.equal(snapshot.handoffRatio, Number(lines.handoffRatio.toFixed(3)), 'and its handoff line')
  assert.ok(snapshot.wrapupRatio > 0.26 && snapshot.wrapupRatio < 0.28, `wrap-up line about 27 %: ${snapshot.wrapupRatio}`)
  assert.equal(snapshot.pressureRatio, 0.3)

  // The session tab's card, booted from client.js; relay/getConfig answers the configured 0.5 / 0.7.
  const rpc = endpoint => Promise.resolve({ ok: true, value: endpoint === 'relay/getConfig' ? { config: { wrapupRatio: 0.5, handoffRatio: 0.7 } } : { chains: [] } })
  const { sessionChildCard } = loadClient(['sessionChildCard'], { rpc })
  const barOf = (node) => {
    if (Array.isArray(node)) return node.map(barOf).find(Boolean)
    if (node === null || typeof node !== 'object') return undefined
    return /\brp-ws-bar\b/.test(node.props?.className ?? '') ? node.props.className : barOf(node.children)
  }
  const shown = { ...snapshot, loaded: true, running: true, retiredAt: null }
  assert.match(barOf(sessionChildCard(shown)), /\brp-warn\b/, 'at 30 % the session is past its own wrap-up line: wrap-up colour')
  // Without the session's lines the configured ones still hold.
  const { wrapupRatio, handoffRatio, ...plain } = shown
  assert.doesNotMatch(barOf(sessionChildCard(plain)), /\brp-(warn|fail|muted)\b/, 'no lines of its own: the configured 50 % line, plain')
})
