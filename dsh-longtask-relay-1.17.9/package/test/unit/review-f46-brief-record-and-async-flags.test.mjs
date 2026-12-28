// F46 (round-3 review P43/P44): the brief's durable delegation.created record is written immediately after the prompt
// is accepted, before goal seeding; othersInTheWay on the failed-verify path uses async git (no sync git on the loop).
import assert from 'node:assert/strict'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { cluster, feature, file, group, repository, world } from './group-world.mjs'
import { gitCounts } from '../../lib/git.js'

test('F46 delegation.created is recorded before worker goal seeding when a spawn prompt is accepted', async () => {
  const w = cluster({ cwd: repository(), features: [feature('F1', file('F1.js'))], groups: [group('G1', 'F1')] })
  try {
    let auditAtSeed = null
    const realSeed = w.engine.seedClusterWorkerGoal
    w.engine.seedClusterWorkerGoal = function (chain, store, sessionId, ...rest) {
      auditAtSeed = store.readAudit(chain.chainId, 5000).some(record => record.kind === 'delegation.created' && record.detail?.childSessionId === sessionId)
      return realSeed.call(this, chain, store, sessionId, ...rest)
    }
    await w.engine.launchCluster({ chainId: w.chainId })
    assert.equal(auditAtSeed, true, 'the brief record was already durable when goal seeding began')
    assert.equal(w.audit('delegation.created').length, 1)
  } finally {
    w.engine.dispose()
  }
})

test('F46 othersInTheWay on a failed shared-workspace verify runs no synchronous git', async () => {
  const w = world({ features: [feature('F1', file('mine.js')), feature('F2', file('other.js'))] })
  try {
    w.store.patchFeatures(w.chainId, [{ id: 'F2', assignedSessionId: 'worker-other' }])
    w.store.update(w.chainId, record => {
      record.sessions.push({ sessionId: 'worker-other', role: 'worker', index: record.sessions.length, joinedAt: new Date().toISOString(), compactions: 0, parentSessionId: w.chain().currentSessionId })
    })
    writeFileSync(join(w.cwd, 'other.js'), 'export const other = 1\n')
    const chain = w.store.readChain(w.chainId)
    const before = gitCounts.sync
    const blocked = await w.engine.othersInTheWay(chain, w.store, { sessionId: chain.currentSessionId }, undefined, ['F1'], w.store.readFeatures(w.chainId), 'ReferenceError at other.js:1')
    assert.deepEqual(blocked, ['other.js'], 'the other live session owns the file named by the failure')
    assert.equal(gitCounts.sync, before, 'uncommittedFilesAsync/trackedUnderAsync used gitAsync only')
  } finally {
    w.engine.dispose()
  }
})
