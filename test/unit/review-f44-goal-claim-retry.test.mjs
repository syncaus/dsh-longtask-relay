// F44/P38: when claim-writing goalId fails during a backfill, the goalClaiming marker must survive so a later
// backfill still recognises and claims the existing plugin goal instead of abandoning it.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { feature, file, world } from './group-world.mjs'

test('F44 a failed claim write keeps goalClaiming and the next backfill still claims the existing plugin goal', async () => {
  const w = world({ features: [feature('F1', file('F1.js'))] })
  try {
    const sessionId = 'worker-goal-retry'
    w.host.seen({ id: sessionId, cwd: w.cwd })
    w.store.update(w.chainId, record => {
      record.sessions.push({ sessionId, role: 'worker', index: record.sessions.length, joinedAt: new Date().toISOString(), compactions: 0, parentSessionId: 'head' })
    })
    w.store.patchFeatures(w.chainId, [{ id: 'F1', assignedSessionId: sessionId }])
    const goals = new Map()
    let creates = 0
    const goalsApi = {
      create(agent, options) {
        creates += 1
        const view = { id: `goal-${creates}`, revision: 1, phase: 'active', activation: 'armed', roundsStarted: 0, maxGoalRounds: options.maxGoalRounds, objective: options.objective }
        goals.set(agent.id, view)
        return view
      },
      get(agent) { return goals.get(agent.id) },
    }
    const originalGet = w.engine.ctx.get
    w.engine.ctx.get = name => (name === 'goals' ? goalsApi : originalGet(name))
    const originalUpdate = w.store.update
    let calls = 0
    w.store.update = function (chainId, mutate) {
      calls += 1
      if (calls === 2) throw Object.assign(new Error('ENOSPC writing goalId'), { code: 'ENOSPC' })
      return originalUpdate.call(this, chainId, mutate)
    }
    const group = { title: 'group G1', features: ['F1'] }
    w.engine.seedClusterWorkerGoal(w.store.readChain(w.chainId), w.store, sessionId, group)
    let entry = w.store.readChain(w.chainId).sessions.find(item => item.sessionId === sessionId)
    assert.equal(creates, 1)
    assert.equal(entry.goalClaiming, true)
    assert.equal(entry.goalId, undefined)
    // First backfill attempt: claiming store.update fails too. The marker must stay.
    let claimAttempts = 0
    w.store.update = function (chainId, mutate) {
      claimAttempts += 1
      if (claimAttempts === 1) throw Object.assign(new Error('EIO writing goalId'), { code: 'EIO' })
      return originalUpdate.call(this, chainId, mutate)
    }
    w.engine.seedClusterWorkerGoal(w.store.readChain(w.chainId), w.store, sessionId, group)
    entry = w.store.readChain(w.chainId).sessions.find(item => item.sessionId === sessionId)
    assert.equal(creates, 1, 'the existing plugin goal is not re-created')
    assert.equal(entry.goalClaiming, true, 'a failed claim write must not delete the pending marker')
    assert.equal(entry.goalId, undefined)
    // Second backfill: now the claim write succeeds.
    w.store.update = originalUpdate
    w.engine.seedClusterWorkerGoal(w.store.readChain(w.chainId), w.store, sessionId, group)
    entry = w.store.readChain(w.chainId).sessions.find(item => item.sessionId === sessionId)
    assert.equal(creates, 1)
    assert.equal(entry.goalId, 'goal-1')
    assert.equal(entry.goalSeeded, true)
    assert.equal(entry.goalClaiming, undefined)
    assert.equal(w.engine.workerGoalOf(entry)?.view.id, 'goal-1')
  } finally {
    w.engine.dispose()
  }
})

test('F52/D a cluster-group goal created with a group is still claimed by the production backfill that passes group undefined', async () => {
  const w = world({ features: [feature('F1', file('F1.js'))] })
  try {
    const sessionId = 'worker-group-backfill'
    w.host.seen({ id: sessionId, cwd: w.cwd })
    w.store.update(w.chainId, record => {
      record.sessions.push({ sessionId, role: 'worker', index: record.sessions.length, joinedAt: new Date().toISOString(), compactions: 0, parentSessionId: 'head' })
    })
    w.store.patchFeatures(w.chainId, [{ id: 'F1', assignedSessionId: sessionId }])
    const goals = new Map()
    let creates = 0
    const goalsApi = {
      create(agent, options) {
        creates += 1
        const view = { id: `goal-${creates}`, revision: 1, phase: 'active', activation: 'armed', roundsStarted: 0, maxGoalRounds: options.maxGoalRounds, objective: options.objective }
        goals.set(agent.id, view)
        return view
      },
      get(agent) { return goals.get(agent.id) },
    }
    const originalGet = w.engine.ctx.get
    w.engine.ctx.get = name => (name === 'goals' ? goalsApi : originalGet(name))
    const originalUpdate = w.store.update
    let calls = 0
    w.store.update = function (chainId, mutate) {
      calls += 1
      if (calls === 2) throw Object.assign(new Error('ENOSPC writing goalId'), { code: 'ENOSPC' })
      return originalUpdate.call(this, chainId, mutate)
    }
    // Creation uses the real spawn-shaped group object; the backfill below passes group undefined like syncWorkerGoal.
    w.engine.seedClusterWorkerGoal(w.store.readChain(w.chainId), w.store, sessionId, { title: 'group G1', features: ['F1'], more: true })
    let entry = w.store.readChain(w.chainId).sessions.find(item => item.sessionId === sessionId)
    assert.equal(creates, 1)
    assert.equal(entry.goalClaiming, true)
    assert.equal(entry.goalId, undefined)
    w.store.update = originalUpdate
    w.engine.seedClusterWorkerGoal(w.store.readChain(w.chainId), w.store, sessionId, undefined)
    entry = w.store.readChain(w.chainId).sessions.find(item => item.sessionId === sessionId)
    assert.equal(creates, 1, 'the existing cluster goal was claimed, not recreated')
    assert.equal(entry.goalId, 'goal-1')
    assert.equal(entry.goalSeeded, true)
    assert.equal(entry.goalClaiming, undefined)
    assert.equal(w.engine.workerGoalOf(entry)?.view.id, 'goal-1')
  } finally {
    w.engine.dispose()
  }
})
