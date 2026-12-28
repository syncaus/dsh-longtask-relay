// F-05 (review F08): cluster merge order stops at the first failure, unmerged worktree groups always hold
// delegations back (autoMergeOnFinish only turns off the automatic merge), an appended splitFrom feature still
// waits for another unmerged group it depends on, the busy retry of mergeForDependents is a tracked timer, and
// untracked new source files count as dirty workspace even when a group's file scope is unknown.
import assert from 'node:assert/strict'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { cluster, commit, feature, file, group, repository, world } from './group-world.mjs'
import { trackedChanges } from '../../lib/worktree.js'

test('F08: mergePassedGroups stops merging later groups when an earlier one fails with a non-conflict error', async () => {
  const features = [feature('F1', file('a/x.js')), feature('F2', file('b/x.js'))]
  const groups = [group('one', 'F1'), group('two', 'F2')]
  const w = cluster({ features, groups })
  try {
    w.engine.proposeCluster({ agent: w.agent, groups, mergeOrder: ['one', 'two'] })
    await w.launch()
    assert.deepEqual(w.chain().launchPlan.mergeOrder, ['G1', 'G2'])
    const tree = id => w.results().find(result => result.id === id).worktree
    commit(tree('G1').path, 'a/x.js', 'one\n')
    commit(tree('G2').path, 'b/x.js', 'two\n')
    w.pass('F1', 'F2')
    // G1 fails to merge for a reason other than a conflict: its worktree has uncommitted changes.
    writeFileSync(join(tree('G1').path, 'a/x.js'), 'uncommitted\n')
    const failures = await w.engine.mergePassedGroups(w.chain(), w.store)
    assert.equal(failures.length, 1)
    assert.match(failures[0], /G1 was not merged/)
    assert.match(failures[0], /no further group was merged/)
    const results = w.results()
    assert.notEqual(results.find(result => result.id === 'G1').merge?.status, 'merged')
    assert.equal(results.find(result => result.id === 'G2').merge, undefined, 'G2 was not merged after G1 failed')
    // G2's commit never reached the workspace: the merge order was not violated.
    assert.equal(readFileSync(join(w.cwd, 'b/x.js'), 'utf8'), 'b\n')
  } finally {
    w.engine.dispose()
  }
})

test('F08: with autoMergeOnFinish off a delegation still waits for an unmerged group; only the automatic merge stops', async () => {
  const features = [feature('F1', file('a/x.js')), feature('F2', file('b/x.js')), feature('F3', { dependsOn: ['F1'] })]
  const groups = [group('one', 'F1'), group('two', 'F2')]
  const w = cluster({ features, groups, config: { autoMergeOnFinish: false } })
  try {
    await w.launch()
    w.pass('F1')
    const chain = w.chain()
    const document = w.store.readFeatures(w.chainId)
    assert.deepEqual(w.engine.delegationWait(chain, document, { features: ['F3'] }), { kind: 'merge', ids: ['G1'] })
    // mergeForDependents is the automatic merge action: with the switch off it does nothing.
    await w.engine.mergeForDependents(w.chainId)
    assert.equal(w.results().find(result => result.id === 'G1').merge, undefined)
    // A delegation for the dependent feature queues instead of opening a worker on missing code.
    const workersBefore = w.chain().sessions.filter(session => session.role === 'worker').length
    const queued = await w.engine.spawn({ agent: w.agent, features: ['F3'] })
    assert.equal(queued.queued, true)
    assert.equal(w.chain().sessions.filter(session => session.role === 'worker').length, workersBefore, 'no worker opened before the group is merged')
    assert.deepEqual(w.chain().delegationQueue[0].features, ['F3'])
    assert.equal(queued.message.includes('spawn failed'), false)
  } finally {
    w.engine.dispose()
  }
})

test('F08: unmergedGroupsOf skips the feature\'s own group but still returns another unmerged group a joined splitFrom feature depends on', async () => {
  const features = [feature('F1', file('a/x.js')), feature('F2', file('b/x.js')), feature('F1a', { dependsOn: ['F2'], splitFrom: 'F1' })]
  const groups = [group('one', 'F1'), group('two', 'F2')]
  const w = cluster({ features, groups })
  try {
    await w.launch()
    w.engine.joinSplitGroups(w.store, w.chainId, [{ id: 'F1a', splitFrom: 'F1' }])
    const chain = w.chain()
    assert.ok(chain.launchPlan.groups.find(item => item.id === 'G1').features.includes('F1a'), 'the appended feature joined G1')
    const lookup = id => w.store.readFeatures(w.chainId).features.find(item => item.id === id)
    assert.deepEqual(w.engine.unmergedGroupsOf(chain, lookup('F1')).map(result => result.id), [], 'its own unmerged group is still not waited for')
    assert.deepEqual(w.engine.unmergedGroupsOf(chain, lookup('F1a')).map(result => result.id), ['G2'], 'the other group carrying its dependency is waited for')
    assert.deepEqual(w.engine.unmergedGroupsOf(chain, lookup('F2')).map(result => result.id), [])
    // Once F2 passes on G2's branch, the joined feature still waits for G2 to be merged.
    w.pass('F2')
    const document = w.store.readFeatures(w.chainId)
    assert.deepEqual(w.engine.delegationWait(chain, document, { features: ['F1a'] }), { kind: 'merge', ids: ['G2'] })
  } finally {
    w.engine.dispose()
  }
})

/** Run mergeForDependents into its busy branch and return the timers it scheduled. */
async function captureBusyRetry(w) {
  const { chain, store } = w.engine.findChain(w.chainId)
  const clusterChain = {
    ...chain,
    mode: 'cluster',
    launchPlan: {
      groups: [{ id: 'G1', features: ['F1'] }],
      results: [{ id: 'G1', launched: true, worktree: { path: 'unused', branch: 'unused' } }],
    },
  }
  const features = [{ ...feature('F1'), passes: true }, feature('F2', { dependsOn: ['F1'] })]
  const fake = Object.assign(Object.create(store), { readChain: () => clusterChain, readFeatures: () => ({ features }) })
  const originalFind = w.engine.findChain
  const originalUnmerged = w.engine.unmergedGroupsOf
  const originalMerge = w.engine.mergeGroup
  const scheduled = []
  const realSetTimeout = globalThis.setTimeout
  w.engine.findChain = () => ({ chain: clusterChain, store: fake })
  w.engine.unmergedGroupsOf = () => [{ id: 'G1' }]
  w.engine.mergeGroup = async () => { w.engine.busyChains.add(w.chainId, 'busy test'); throw new Error('chain is busy') }
  globalThis.setTimeout = (fn, ms) => { scheduled.push({ fn, ms }); return { unref() {} } }
  try {
    await w.engine.mergeForDependents(w.chainId)
  } finally {
    globalThis.setTimeout = realSetTimeout
    w.engine.findChain = originalFind
    w.engine.unmergedGroupsOf = originalUnmerged
    w.engine.mergeGroup = originalMerge
    w.engine.busyChains.delete(w.chainId)
  }
  return scheduled
}

test('F08: mergeForDependents busy retry timer is tracked, cleared by dispose and its callback checks unloaded', async () => {
  const w = world({ features: [feature('F1'), feature('F2', { dependsOn: ['F1'] })] })
  const real = w.engine.mergeForDependents
  const scheduled = await captureBusyRetry(w)
  const key = `mergeForDependents\n${w.chainId}`
  assert.equal(scheduled.length, 1, 'the busy branch schedules one retry')
  assert.equal(scheduled[0].ms, 30_000)
  assert.ok(w.engine.groupSlotTimers.has(key), 'the retry timer is tracked for disposal')
  let calls = 0
  w.engine.mergeForDependents = async () => { calls += 1 }
  scheduled[0].fn()
  await Promise.resolve()
  assert.equal(calls, 1, 'a loaded engine retries mergeForDependents')
  assert.equal(w.engine.groupSlotTimers.has(key), false, 'a fired retry leaves the timer table')

  w.engine.mergeForDependents = real
  const again = await captureBusyRetry(w)
  assert.equal(again.length, 1)
  assert.ok(w.engine.groupSlotTimers.has(key))
  w.engine.mergeForDependents = async () => { calls += 1 }
  calls = 0
  w.engine.unloaded = true
  again[0].fn()
  await Promise.resolve()
  assert.equal(calls, 0, 'a callback that fires after unload does nothing')
  assert.equal(w.engine.groupSlotTimers.has(key), false)
  w.engine.mergeForDependents = real
  w.engine.dispose()

  const second = world({ features: [feature('F1'), feature('F2', { dependsOn: ['F1'] })] })
  const pending = await captureBusyRetry(second)
  const pendingKey = `mergeForDependents\n${second.chainId}`
  assert.equal(pending.length, 1)
  assert.ok(second.engine.groupSlotTimers.has(pendingKey))
  second.engine.dispose()
  assert.equal(second.engine.groupSlotTimers.has(pendingKey), false, 'dispose clears the pending retry timer')
  let late = 0
  second.engine.mergeForDependents = async () => { late += 1 }
  pending[0].fn()
  await Promise.resolve()
  assert.equal(late, 0, 'a timer that fires after dispose does nothing')
})

test('F08: trackedChanges counts untracked new source files when counts is undefined, filtering run outputs and ignored items', async () => {
  const cwd = repository()
  mkdirSync(join(cwd, 'src'), { recursive: true })
  writeFileSync(join(cwd, 'src', 'new.js'), 'export const n = 1\n')
  writeFileSync(join(cwd, 'shot.png'), 'not a real png')
  mkdirSync(join(cwd, 'coverage'), { recursive: true })
  writeFileSync(join(cwd, 'coverage', 'lcov.info'), 'TN:\n')
  writeFileSync(join(cwd, 'runs.log'), 'ignored log\n')
  writeFileSync(join(cwd, '.worktreeinclude'), '.env.local\n')
  mkdirSync(join(cwd, '.relay', 'chain-x'), { recursive: true })
  writeFileSync(join(cwd, '.relay', 'chain-x', 'relay.json'), '{}\n')
  assert.deepEqual(await trackedChanges(cwd, join(cwd, '.relay')), ['src/new.js'], 'the untracked source file counts; run outputs, worktree setup and ignored files do not')
  assert.deepEqual(await trackedChanges(cwd, join(cwd, '.relay'), path => path.startsWith('src/')), ['src/new.js'], 'a scoped check keeps it too')
  writeFileSync(join(cwd, 'a', 'x.js'), 'a changed\n')
  assert.deepEqual((await trackedChanges(cwd, join(cwd, '.relay'))).sort(), ['a/x.js', 'src/new.js'])
})

test('F08: a worktree launch is held back by an untracked new source file and not by run outputs', async () => {
  const cwd = repository()
  const held = cluster({ features: [feature('F1')], groups: [group('one', 'F1')], cwd })
  // Written after the chain began (DSH #6 B4: what lay there before is the person's own).
  mkdirSync(join(cwd, 'src'), { recursive: true })
  writeFileSync(join(cwd, 'src', 'fresh.js'), 'export const fresh = true\n')
  writeFileSync(join(cwd, 'shot.png'), 'png')
  try {
    await assert.rejects(held.launch(), (error) => {
      assert.match(error.message, /src\/fresh\.js/)
      assert.doesNotMatch(error.message, /shot\.png/)
      return true
    })
  } finally {
    held.engine.dispose()
  }

  const outputs = repository()
  writeFileSync(join(outputs, 'shot.png'), 'png')
  writeFileSync(join(outputs, '.worktreeinclude'), '.env.local\n')
  mkdirSync(join(outputs, 'coverage'), { recursive: true })
  writeFileSync(join(outputs, 'coverage', 'lcov.info'), 'TN:\n')
  const ok = cluster({ features: [feature('F1')], groups: [group('one', 'F1')], cwd: outputs })
  try {
    await ok.launch()
    assert.equal(ok.results()[0].launched, true, 'only run outputs left untracked do not hold the worktree back')
  } finally {
    ok.engine.dispose()
  }
})
