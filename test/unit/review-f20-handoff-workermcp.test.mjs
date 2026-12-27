// F20: a worker's handoff successor keeps the worker's workerMcp snapshot, and the policy is applied after the
// successor's session record (with that snapshot) is published so the tool policy actually sees it.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { feature, file, world } from './group-world.mjs'
import { applyNativeToolPolicy } from '../../lib/dsh-tool-policy.js'

const NAMES = ['read', 'write', 'relay_status', 'mcp__playwright__browser_click', 'mcp__other__do']
function spawnable(config = {}) {
  const features = ['F1', 'F2', 'F3'].map(id => feature(id, file(`${id}.js`)))
  const w = world({ features, config })
  let next = 0
  w.host.controller.create = async (request) => {
    const id = `worker-${next += 1}`
    w.host.seen({ id, cwd: request.cwd })
    // Like the plugin's agent/created listener: the new session is looked up before its record exists, recording a miss.
    w.engine.misses.add(id)
    return { sessionId: id }
  }
  w.host.controller.prompt = async () => {}
  return w
}
function toolAgent(world, id) {
  const filters = []
  const guards = []
  const agent = {
    id,
    session: { id, header: { cwd: world.cwd } },
    ctx: { get: name => (name === 'tools' ? {
      getAll: () => NAMES.map(name => ({ name })),
      names: () => ({ restrictable: NAMES }),
      restrict: filter => { filters.push(filter); return () => {} },
      guard: guard => { guards.push(guard); return () => {} },
    } : undefined) },
  }
  return { agent, filters, guards }
}
const mcpHidden = view => view.filters.some(filter => Array.isArray(filter.deny) && filter.deny.includes('mcp__other__do'))
  && view.guards.some(guard => typeof guard({ name: 'mcp__other__do' }) === 'string')
const policySeesMcp = (engine, w, sessionId) => {
  const view = toolAgent(w, sessionId)
  applyNativeToolPolicy(engine.ctx, engine, view.agent)
  return mcpHidden(view) ? 'hidden' : 'visible'
}

test('F20 worker handoff copies the relay snapshot and applies the policy after the successor record exists', async () => {
  const w = spawnable({ workerMcp: 'relay' })
  try {
    const opened = await w.engine.spawn({ agent: w.agent, features: ['F1'] })
    const workerId = opened.sessionId
    w.store.update(w.chainId, record => { record.workerMcp = 'all' })
    w.engine.config.workerMcp = 'all'
    const observed = []
    w.engine.applyToolPolicy = agent => {
      const entry = w.store.readChain(w.chainId).sessions.find(session => session.sessionId === agent.id)
      const view = toolAgent(w, agent.id)
      applyNativeToolPolicy(w.engine.ctx, w.engine, view.agent)
      observed.push({ id: agent.id, workerMcp: entry?.workerMcp, parent: entry?.parentSessionId, sees: mcpHidden(view) ? 'hidden' : 'visible' })
    }
    const workerAgent = w.host.records.get(workerId).agent
    w.host.records.get(workerId).status = 'idle'
    const handed = await w.engine.handoff(w.chain(), workerAgent, 'checkpoint', w.store)
    assert.equal(typeof handed.newSessionId, 'string', JSON.stringify(handed))
    const successor = w.chain().sessions.find(entry => entry.sessionId === handed.newSessionId)
    assert.equal(successor.workerMcp, 'relay', 'the successor keeps the delegation snapshot, not the later chain value')
    assert.equal(typeof successor.parentSessionId, 'string')
    assert.deepEqual(observed.find(item => item.id === handed.newSessionId), { id: handed.newSessionId, workerMcp: 'relay', parent: successor.parentSessionId, sees: 'hidden' }, 'the native policy ran at handoff time, located the successor and hid its MCP tools')
    assert.equal(policySeesMcp(w.engine, w, handed.newSessionId), 'hidden', 'the successor policy hides MCP tools while the chain and config say all')
  } finally {
    w.engine.dispose()
  }
})

test('F20 a legacy worker record without workerMcp has the effective config value frozen into its successor', async () => {
  const w = spawnable({ workerMcp: 'relay' })
  try {
    const opened = await w.engine.spawn({ agent: w.agent, features: ['F1'] })
    w.store.update(w.chainId, record => {
      const entry = record.sessions.find(session => session.sessionId === opened.sessionId)
      delete entry.workerMcp
    })
    const observed = []
    w.engine.applyToolPolicy = agent => {
      const entry = w.store.readChain(w.chainId).sessions.find(session => session.sessionId === agent.id)
      const view = toolAgent(w, agent.id)
      applyNativeToolPolicy(w.engine.ctx, w.engine, view.agent)
      observed.push({ id: agent.id, workerMcp: entry?.workerMcp, sees: mcpHidden(view) ? 'hidden' : 'visible' })
    }
    const workerAgent = w.host.records.get(opened.sessionId).agent
    w.host.records.get(opened.sessionId).status = 'idle'
    const handed = await w.engine.handoff(w.chain(), workerAgent, 'checkpoint', w.store)
    const successor = w.chain().sessions.find(entry => entry.sessionId === handed.newSessionId)
    assert.equal(successor.workerMcp, 'relay', 'the missing snapshot is fixed from the effective value in force')
    assert.equal(observed.find(item => item.id === handed.newSessionId)?.workerMcp, 'relay')
    assert.equal(observed.find(item => item.id === handed.newSessionId)?.sees, 'hidden', 'the policy hid MCP tools at handoff time for the legacy worker successor too')
  } finally {
    w.engine.dispose()
  }
})
