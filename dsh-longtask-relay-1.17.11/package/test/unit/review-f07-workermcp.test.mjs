// F-04 (review F07): workerMcp is a snapshot of each worker session, not a live reading of the chain field:
// spawn, queued delegations and proposed cluster groups each keep their own value, and re-applying the tool
// policy (after a reload, or after another spawn changed the chain field) never changes an old worker's MCP tools.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { cluster, engineOn, feature, file, world } from './group-world.mjs'
import { applyNativeToolPolicy } from '../../lib/dsh-tool-policy.js'

const NAMES = ['read', 'write', 'relay_status', 'mcp__playwright__browser_click', 'mcp__other__do']

/** A chain world whose session controller can open relay workers. */
function spawnable(config = {}) {
  const features = ['F1', 'F2', 'F3'].map(id => feature(id, file(`${id}.js`)))
  const w = world({ features, config })
  let next = 0
  w.host.controller.create = async (request) => {
    const id = `worker-${next += 1}`
    w.host.seen({ id, cwd: request.cwd })
    return { sessionId: id }
  }
  w.host.controller.prompt = async () => {}
  return w
}

/** A live agent whose scoped tools service records what the native policy installs on it. */
function toolAgent(world, id) {
  const filters = []
  const guards = []
  const agent = {
    id,
    session: { id, header: { cwd: world.cwd } },
    ctx: {
      get: name => (name === 'tools' ? {
        getAll: () => NAMES.map(name => ({ name })),
        names: () => ({ restrictable: NAMES }),
        restrict: filter => { filters.push(filter); return () => {} },
        guard: guard => { guards.push(guard); return () => {} },
      } : undefined),
    },
  }
  return { agent, filters, guards }
}

const mcpHidden = view => view.filters.some(filter => Array.isArray(filter.deny) && filter.deny.includes('mcp__other__do'))
  && view.guards.some(guard => typeof guard({ name: 'mcp__other__do' }) === 'string')
const mcpVisible = view => !view.filters.some(filter => Array.isArray(filter.deny) && filter.deny.includes('mcp__other__do'))
  && view.guards.every(guard => guard({ name: 'mcp__other__do' }) === undefined)

const workerEntry = (w, sessionId) => w.chain().sessions.find(entry => entry.sessionId === sessionId)

/** Apply the native policy to a fresh view of one worker and answer whether MCP tools are visible through it. */
function policySeesMcp(engine, w, sessionId) {
  const view = toolAgent(w, sessionId)
  applyNativeToolPolicy(engine.ctx, engine, view.agent)
  if (mcpHidden(view)) return 'hidden'
  if (mcpVisible(view)) return 'visible'
  return 'mixed'
}

test('F07: spawn writes the effective workerMcp into the worker\'s own session record', async () => {
  const configured = spawnable({ workerMcp: 'relay' })
  const first = await configured.engine.spawn({ agent: configured.agent, features: ['F1'] })
  assert.equal(configured.chain().workerMcp, undefined, 'spawn without a value leaves the chain field unset')
  assert.equal(workerEntry(configured, first.sessionId).workerMcp, 'relay', 'the setting in force at spawn is snapshotted')
  configured.engine.dispose()

  const w = spawnable({ workerMcp: 'relay' })
  const relay = await w.engine.spawn({ agent: w.agent, features: ['F1'], workerMcp: 'relay' })
  const all = await w.engine.spawn({ agent: w.agent, features: ['F2'], workerMcp: 'all' })
  const inherited = await w.engine.spawn({ agent: w.agent, features: ['F3'] })
  assert.deepEqual([workerEntry(w, relay.sessionId).workerMcp, workerEntry(w, all.sessionId).workerMcp, workerEntry(w, inherited.sessionId).workerMcp], ['relay', 'all', 'all'])
  assert.equal(w.chain().workerMcp, 'all', 'the chain field still shows the last value for the detail view')
  w.engine.dispose()
})

test('F07: mixed relay/all workers keep their MCP visibility through reapply and reload', async () => {
  const relayFirst = spawnable()
  const relay = await relayFirst.engine.spawn({ agent: relayFirst.agent, features: ['F1'], workerMcp: 'relay' })
  const all = await relayFirst.engine.spawn({ agent: relayFirst.agent, features: ['F2'], workerMcp: 'all' })
  assert.equal(relayFirst.chain().workerMcp, 'all')
  assert.equal(policySeesMcp(relayFirst.engine, relayFirst, relay.sessionId), 'hidden')
  assert.equal(policySeesMcp(relayFirst.engine, relayFirst, all.sessionId), 'visible')
  // Re-applying on the same engine changes nothing, whichever way the chain field moved.
  relayFirst.store.update(relayFirst.chainId, record => { record.workerMcp = 'relay' })
  assert.equal(policySeesMcp(relayFirst.engine, relayFirst, relay.sessionId), 'hidden')
  assert.equal(policySeesMcp(relayFirst.engine, relayFirst, all.sessionId), 'visible')
  relayFirst.store.update(relayFirst.chainId, record => { record.workerMcp = 'all' })
  assert.equal(policySeesMcp(relayFirst.engine, relayFirst, relay.sessionId), 'hidden')
  assert.equal(policySeesMcp(relayFirst.engine, relayFirst, all.sessionId), 'visible')
  // A reload is a new engine over the same persisted record and a different plugin setting.
  for (const configured of ['all', 'relay']) {
    const reloaded = engineOn(relayFirst.home, { config: { workerMcp: configured } }).engine
    try {
      assert.equal(policySeesMcp(reloaded, relayFirst, relay.sessionId), 'hidden', `relay worker after reload with the setting ${configured}`)
      assert.equal(policySeesMcp(reloaded, relayFirst, all.sessionId), 'visible', `all worker after reload with the setting ${configured}`)
    } finally {
      reloaded.dispose()
    }
  }
  relayFirst.engine.dispose()

  // The other order: all first, then relay. The old all worker stays visible though the chain now says relay.
  const allFirst = spawnable()
  const old = await allFirst.engine.spawn({ agent: allFirst.agent, features: ['F1'], workerMcp: 'all' })
  const later = await allFirst.engine.spawn({ agent: allFirst.agent, features: ['F2'], workerMcp: 'relay' })
  assert.equal(allFirst.chain().workerMcp, 'relay')
  assert.equal(policySeesMcp(allFirst.engine, allFirst, old.sessionId), 'visible')
  assert.equal(policySeesMcp(allFirst.engine, allFirst, later.sessionId), 'hidden')
  allFirst.engine.dispose()
})

test('F07: a session record without a snapshot falls back to the chain field, then to the setting', async () => {
  const w = spawnable({ workerMcp: 'all' })
  const legacy = (id, extra = {}) => {
    w.store.update(w.chainId, (record) => {
      record.sessions.push({ sessionId: id, role: 'worker', index: record.sessions.length, joinedAt: new Date().toISOString(), parentSessionId: 'parent-old', ...extra })
    })
    w.engine.members.set(id, { chainId: w.chainId, truthDir: w.store.truthDir })
  }
  legacy('legacy-chain')
  w.store.update(w.chainId, record => { record.workerMcp = 'relay' })
  assert.equal(policySeesMcp(w.engine, w, 'legacy-chain'), 'hidden', 'no snapshot: the old chain value decides')

  w.store.update(w.chainId, record => { delete record.workerMcp })
  legacy('legacy-setting-all')
  assert.equal(policySeesMcp(w.engine, w, 'legacy-setting-all'), 'visible', 'no snapshot, no chain value: the setting decides')

  w.engine.config.workerMcp = 'relay'
  legacy('legacy-setting-relay')
  assert.equal(policySeesMcp(w.engine, w, 'legacy-setting-relay'), 'hidden')
  w.engine.dispose()
})

test('F07: queued delegations keep the workerMcp each asked for and open with it', async () => {
  const w = spawnable()
  w.engine.capacityRefusal = () => 'every background session place is taken'
  const queuedRelay = await w.engine.spawn({ agent: w.agent, features: ['F1'], workerMcp: 'relay' })
  const queuedAll = await w.engine.spawn({ agent: w.agent, features: ['F2'], workerMcp: 'all' })
  assert.equal(queuedRelay.queued, true)
  assert.equal(queuedAll.queued, true)
  assert.deepEqual(w.chain().delegationQueue.map(entry => entry.workerMcp), ['relay', 'all'], 'each queued entry carries its own request')
  assert.equal(w.chain().workerMcp, 'all', 'the chain field belongs to the last spawn')
  w.engine.capacityRefusal = () => null
  await w.engine.drainDelegations(w.chainId)
  assert.equal(w.chain().delegationQueue ?? undefined, undefined, 'both queued delegations opened')
  const opened = w.chain().sessions.filter(entry => entry.role === 'worker')
  assert.deepEqual(opened.map(entry => entry.workerMcp), ['relay', 'all'])
  assert.equal(policySeesMcp(w.engine, w, opened[0].sessionId), 'hidden')
  assert.equal(policySeesMcp(w.engine, w, opened[1].sessionId), 'visible')
  w.engine.dispose()
})

test('F07: proposeCluster fixes the workerMcp of every group, its first and later-batch workers, against a later chain value', async () => {
  const features = Array.from({ length: 9 }, (_, at) => feature(`F${at + 1}`, file(`F${at + 1}.js`)))
  const groups = [
    { title: 'one', features: ['F1', 'F2', 'F3', 'F4', 'F5', 'F6', 'F7', 'F8'], isolation: 'shared', reason: 'own files' },
    { title: 'two', features: ['F9'], isolation: 'shared', reason: 'own file' },
  ]
  const c = cluster({ features, groups })
  try {
    c.engine.proposeCluster({ agent: c.agent, groups, workerMcp: 'relay' })
    assert.deepEqual(c.chain().launchPlan.groupWorkerMcp, { G1: 'relay', G2: 'relay' }, 'each group is pinned at proposal')
    // Another spawn for the chain would move the chain field; the proposed groups must not follow it.
    c.store.update(c.chainId, record => { record.workerMcp = 'all' })
    await c.launch()
    const opened = c.chain().sessions.filter(entry => entry.role === 'worker')
    assert.deepEqual(opened.map(entry => entry.sessionId), ['worker-1', 'worker-2'])
    assert.deepEqual(opened.map(entry => entry.workerMcp), ['relay', 'relay'])
    const batch = c.chain().delegationQueue?.find(entry => entry.batch === true)
    assert.ok(batch, 'G1 has a later batch in line')
    assert.equal(batch.workerMcp, 'relay', 'the queued batch carries the group\'s pinned value')
    // The later batch opens as a worker with the pinned value too.
    c.pass('F1', 'F2', 'F3', 'F4')
    c.idle('worker-1')
    await c.engine.drainDelegations(c.chainId)
    const batchWorker = c.chain().sessions.find(entry => entry.role === 'worker' && entry.sessionId !== 'worker-1' && entry.sessionId !== 'worker-2')
    assert.ok(batchWorker, 'the queued batch opened its worker')
    assert.equal(batchWorker.workerMcp, 'relay')
    assert.equal(policySeesMcp(c.engine, c, 'worker-1'), 'hidden')
    assert.equal(policySeesMcp(c.engine, c, batchWorker.sessionId), 'hidden')
    assert.equal(policySeesMcp(c.engine, c, 'worker-2'), 'hidden')
  } finally {
    c.engine.dispose()
  }
})
