// F-06 / F41: cluster crash recovery and cleanup: a multi-batch opening resumes with its briefed worker and reattaches
// queued batches; a merged group whose leftover folder failed to delete is retried; a worker goal created before its
// goalId write failed is claimed again on backfill.
import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { cluster, feature, file, group, repository, until, world } from './group-world.mjs'

test('F41 a multi-batch worktree opening stopped after the brief resumes the same worker and reattaches the later batch', async () => {
  const features = ['F1', 'F2', 'F3', 'F4', 'F5'].map(id => feature(id, file(`${id}.js`)))
  const w = cluster({
    cwd: repository(),
    features,
    groups: [group('G1', ...features.map(item => item.id))],
    config: { worktreeRoot: mkdtempSync(join(tmpdir(), 'relay-f41-trees-')), worktreeReserveGiB: 0, worktreeBudgetGiB: 0.1 },
  })
  try {
    const real = Object.getPrototypeOf(w.engine).spawnWorker
    w.engine.spawnWorker = async function (...args) {
      await real.apply(this, args)
      return new Promise(() => {}) // the host stops after the brief is accepted, before queueBatches runs
    }
    const launch = w.launch()
    launch.catch(() => {})
    assert.equal(await until(() => w.audit('delegation.created').length > 0), true, 'the first worker got its brief')
    const firstSession = w.audit('delegation.created')[0].detail.childSessionId
    assert.equal((w.chain().delegationQueue ?? []).length, 0, 'the later batch was not queued yet')
    const opening = w.chain().launchPlan.partial.find(item => item.id === 'G1').opening
    assert.deepEqual(opening.first, ['F1', 'F2', 'F3'])
    assert.deepEqual(opening.batches, [['F4', 'F5']])
    assert.equal(opening.sessionId, firstSession)
    // Restart: the half-done launch is taken over with the recorded opening.
    delete w.engine.spawnWorker
    w.engine.busyChains.delete(w.chainId)
    const launched = await w.engine.launchCluster({ chainId: w.chainId })
    assert.equal(launched.status, 'active')
    const result = w.chain().launchPlan.results.find(item => item.id === 'G1')
    assert.equal(result.launched, true)
    assert.equal(result.sessionId, firstSession, 'the briefed worker keeps the group even though only its first batch is assigned')
    assert.equal(w.audit('delegation.created').filter(entry => entry.detail.childSessionId === firstSession).length, 1, 'no second worker was created')
    assert.equal(w.audit('cluster.group-resumed').some(entry => entry.detail.took === 'session'), true)
    const queued = (w.chain().delegationQueue ?? []).flatMap(entry => entry.features)
    const f5 = w.feature('F5')
    assert.ok(queued.includes('F5') || typeof f5.assignedSessionId === 'string', 'F5 is either waiting in the reattached batch or already delegated')
    assert.ok(w.audit('cluster.batches-queued').some(entry => (entry.detail.batches ?? []).flat().includes('F4') && (entry.detail.batches ?? []).flat().includes('F5')), 'the later batch was queued again on resume')
  } finally {
    w.engine.dispose()
  }
})

test('F41 a merged group with only merge.leftover left is picked up by the next cleanup pass and retried until the folder is gone', async () => {
  const w = world({ features: [feature('F1', file('F1.js'))] })
  try {
    const folder = join(tmpdir(), `relay-f41-leftover-${Date.now()}`)
    w.store.update(w.chainId, record => {
      record.mode = 'cluster'
      record.launchPlan = { groups: [], results: [{ id: 'G1', launched: true, worktree: { path: folder, branch: 'relay/G1', base: 'x' }, merge: { status: 'merged', cleaned: true, leftover: folder } }] }
    })
    w.engine.remember(w.store.readChain(w.chainId), w.store)
    let calls = 0
    w.engine.removeFolder = async () => { calls += 1; return calls >= 2 }
    await w.engine.lookAfterGroups(w.chain(), w.store)
    await w.engine.droppingFolders.get(folder)
    assert.equal(calls, 1, 'the first pass tried to delete the leftover')
    const still = w.store.readChain(w.chainId).launchPlan.results.find(item => item.id === 'G1')
    assert.equal(still.merge.leftover, folder, 'a failed deletion keeps the leftover for another pass')
    w.store.update(w.chainId, record => { record.status = 'done' })
    await w.engine.lookAfterFinishedChains()
    await w.engine.droppingFolders.get(folder)
    assert.equal(calls, 2, 'a cleaned group with leftover is no longer skipped by the cleanup predicate')
    const done = w.store.readChain(w.chainId).launchPlan.results.find(item => item.id === 'G1')
    assert.equal(done.merge.leftover, undefined, 'the retry cleared the leftover once deletion succeeded')
  } finally {
    w.engine.dispose()
  }
})

test('F41 a worker goal created before the goalId write failed is claimed on the next backfill instead of being left unowned', async () => {
  const w = world({ features: [feature('F1', file('F1.js'))] })
  try {
    const sessionId = 'worker-goal-1'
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
    w.engine.seedClusterWorkerGoal(w.store.readChain(w.chainId), w.store, sessionId, { title: 'group G1', features: ['F1'] })
    assert.equal(creates, 1, 'the native goal was created')
    assert.equal(w.store.readChain(w.chainId).sessions.find(entry => entry.sessionId === sessionId).goalId, undefined, 'the first attempt failed to record the id')
    assert.equal(w.store.readChain(w.chainId).sessions.find(entry => entry.sessionId === sessionId).goalClaiming, true, 'the pending claim marker stayed after the goalId write failed')
    w.store.update = originalUpdate
    w.engine.seedClusterWorkerGoal(w.store.readChain(w.chainId), w.store, sessionId, { title: 'group G1', features: ['F1'] })
    assert.equal(creates, 1, 'the existing plugin goal is claimed, not created a second time')
    const entry = w.store.readChain(w.chainId).sessions.find(item => item.sessionId === sessionId)
    assert.equal(entry.goalId, 'goal-1')
    assert.equal(entry.goalSeeded, true)
    assert.equal(w.engine.workerGoalOf(entry)?.view.id, 'goal-1', 'workerGoalOf now recognises the recovered goal')
  } finally {
    w.engine.dispose()
  }
})
