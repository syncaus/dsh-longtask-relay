// F05: a feature review of a feature that names no files still goes stale when the workspace code changes while the
// reviewer reads it (re-queued, never recorded as passed, not a failed round); an unchanged workspace passes as before;
// and the inbox's partial-coverage to-do uses the same acceptedBy + acceptedAt rule as the coverage gate.
import assert from 'node:assert/strict'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { coverageAccepted, featureProgress } from '../../lib/chain-store.js'
import { inboxScan, waitingItems } from '../../lib/inbox.js'
import { chainWorld, feature } from './relay-world.mjs'

const MATCH = { verdicts: [{ id: 'F001', verdict: 'match', evidence: 'src/F001.js:1', setup: { data: 'real', peer: 'real' } }], summary: 'looks fine', requirementsCheck: 'checked' }

async function until(predicate, what, ms = 15000) {
  const at = Date.now()
  while (Date.now() - at < ms) {
    if (predicate()) return
    await new Promise(resolve => setTimeout(resolve, 20))
  }
  assert.fail(`timed out waiting for ${what}`)
}

/** A chain whose F001 names no files and passes; each feature reviewer the engine opens is a session of the fake host. */
async function namelessFeatureWorld(config = {}) {
  const world = await chainWorld({
    config: { pluginVerify: false, featureReview: true, independentReview: true, requireHumanFinish: false, requireAcceptance: false, ...config },
    features: [feature('F001', { files: [] }), feature('F002')],
    idle: true,
  })
  world.engine.featureReviewStaleDelayMs = 10
  world.engine.featureReviewStaleDelayMaxMs = 20
  world.engine.featureReviewSettleMs = 10
  world.engine.featureReviewSettlePollMs = 5
  world.store.patchFeatures(world.chainId, [{ id: 'F001', passes: true, evidence: 'ran node check.js for F001: exit 0', coverage: 'full' }])
  world.reviewers = []
  world.host.engine.startReviewerSession = async ({ register }) => {
    const sessionId = `fr${world.reviewers.length + 1}`
    await register(sessionId)
    world.host.open({ id: sessionId, cwd: world.cwd })
    world.reviewers.push(sessionId)
    return { sessionId, native: false }
  }
  world.audit = (kind, id = 'F001') => world.engine.audit(world.chainId, 1000).filter(record => record.kind === kind && record.detail?.id === id)
  return world
}

test('F05: a match on a feature with no files goes stale when workspace code changed during the review, re-queues and passes on the next review of the same code', async (t) => {
  const world = await namelessFeatureWorld()
  t.after(() => world.host.dispose())
  const { host, engine, store, chainId, cwd } = world
  const doc = store.readFeatures(chainId)
  assert.equal(doc.features.find(item => item.id === 'F001').files, undefined, 'F001 names no files')

  const lane = engine.queueFeatureReview(chainId, 'F001')
  await until(() => world.reviewers.length === 1 && engine.featureReviewWaits.has('fr1'), 'the first feature reviewer')
  const entry = store.readChain(chainId).sessions.find(session => session.sessionId === 'fr1')
  assert.equal(typeof entry.reviewCode, 'string', 'the review recorded the whole-workspace code fingerprint it opened on')
  assert.equal(entry.reviewScope, undefined, 'a feature with no files has no scoped fingerprint')

  // Code changes in the workspace while the reviewer reads: a new source file (and an edit to a tracked one).
  writeFileSync(join(cwd, 'src-fresh.js'), 'export const fresh = 1\n')
  const stale = await host.callTool('fr1', 'relay_review', MATCH)
  assert.equal(stale.ok, true, JSON.stringify(stale))
  assert.equal(stale.outcome, 'stale', JSON.stringify(stale))

  const staleRecords = world.audit('feature-review.stale')
  assert.equal(staleRecords.length, 1)
  assert.equal(staleRecords[0].actor, 'fr1')
  assert.equal(staleRecords[0].detail.reason, 'code-changed-during-review')
  assert.equal(staleRecords[0].detail.recorded, entry.reviewCode)
  assert.notEqual(staleRecords[0].detail.current, entry.reviewCode, 'the current whole fingerprint differs')
  assert.equal(world.audit('feature-review.passed').length, 0, 'no passed verdict is recorded from the stale review')
  assert.equal(world.audit('feature.reopened').length, 0, 'the feature is not sent back')
  assert.equal(world.audit('feature-review.failed').length, 0, 'a stale review is not a failed review')
  assert.equal(store.readChain(chainId).attempts?.F001?.reviews ?? 0, 0, 'it does not count as a failed round')
  assert.equal(store.readFeatures(chainId).features.find(item => item.id === 'F001').passes, true, 'the feature stays passed')

  // The stale verdict queued a fresh review; code does not change again, and its match is recorded as usual.
  await until(() => world.reviewers.length === 2 && engine.featureReviewWaits.has('fr2'), 'the re-queued feature reviewer')
  const second = store.readChain(chainId).sessions.find(session => session.sessionId === 'fr2')
  assert.notEqual(second.reviewCode, entry.reviewCode, 'the new review opened on the changed code')
  const passed = await host.callTool('fr2', 'relay_review', { verdicts: [{ id: 'F001', verdict: 'match', evidence: 'src/F001.js:1', setup: { data: 'real', peer: 'real' } }], summary: 'matches now', requirementsCheck: 'checked' })
  assert.equal(passed.ok, true, JSON.stringify(passed))
  assert.equal(passed.outcome, 'match', JSON.stringify(passed))
  assert.equal(world.audit('feature-review.passed').length, 1)
  assert.equal(world.audit('feature-review.stale').length, 1, 'no further stale verdict')
  assert.equal(store.readFeatures(chainId).features.find(item => item.id === 'F001').passes, true)
  await until(() => engine.featureReviewLanes.get(chainId) === undefined, 'the review lane goes idle')
  await lane
})

test('F05: a match on a feature with no files passes as before when the code did not change during the review', async (t) => {
  const world = await namelessFeatureWorld()
  t.after(() => world.host.dispose())
  const { host, engine, store, chainId } = world
  const lane = engine.queueFeatureReview(chainId, 'F001')
  await until(() => world.reviewers.length === 1 && engine.featureReviewWaits.has('fr1'), 'the feature reviewer')
  const passed = await host.callTool('fr1', 'relay_review', MATCH)
  assert.equal(passed.ok, true, JSON.stringify(passed))
  assert.equal(passed.outcome, 'match', JSON.stringify(passed))
  assert.equal(world.audit('feature-review.passed').length, 1, 'the match is recorded')
  assert.equal(world.audit('feature-review.stale').length, 0, 'no stale verdict when nothing changed')
  assert.equal(world.audit('feature.reopened').length, 0)
  assert.equal(store.readFeatures(chainId).features.find(item => item.id === 'F001').passes, true)
  await until(() => engine.featureReviewLanes.get(chainId) === undefined, 'the review lane goes idle')
  await lane
})

test('F05: inbox partial-coverage to-dos use the same acceptedBy + acceptedAt rule as the coverage gate (a hand-written acceptedBy does not count)', async (t) => {
  const world = await chainWorld({
    config: { pluginVerify: false, featureReview: false, independentReview: false, requireHumanAcceptedCoverage: true },
    features: [feature('F001'), feature('F002'), feature('F003'), feature('F004'), feature('F005')],
    idle: true,
  })
  t.after(() => world.host.dispose())
  const { engine, store, chainId } = world
  // F001/F003 carry only a hand-written acceptedBy (no acceptedAt stamp): not accepted. F002/F004 were stamped by the plugin.
  store.patchFeatures(chainId, [
    { id: 'F001', passes: true, coverage: 'partial', acceptedBy: 'human' },
    { id: 'F002', passes: true, coverage: 'partial', acceptedBy: 'human', acceptedAt: '2026-12-27T00:00:00.000Z' },
    { id: 'F003', passes: true, coverage: 'partial', acceptedBy: 'review' },
    { id: 'F004', passes: true, coverage: 'partial', acceptedBy: 'review', acceptedAt: '2026-12-27T00:00:00.000Z' },
    { id: 'F005', passes: true, coverage: 'partial', acceptedBy: 'someone', acceptedAt: '2026-12-27T00:00:00.000Z' },
  ])
  engine.statusCache = null
  const detail = engine.detail(chainId)
  const chain = store.readChain(chainId)
  const pendingIds = ['F001', 'F003', 'F005']
  for (const item of detail.features) {
    assert.equal(coverageAccepted(item), !pendingIds.includes(item.id), `${item.id}: coverageAccepted agrees with the stamped rule`)
  }
  // Feature page/progress and finish gate count the same three as waiting for a person.
  const progress = featureProgress(detail)
  assert.equal(progress.partial, pendingIds.length, 'featureProgress counts only unaccepted partial coverage')
  assert.equal(engine.humanWaits(chain, detail).includes('coverage'), true, 'the finish gate waits for partial coverage')
  const statusRow = engine.status().find(row => row.chainId === chainId)
  assert.equal(statusRow.coveragePartial, pendingIds.length)

  // Inbox to-do: exactly the unaccepted features, listed for the person to accept.
  const items = inboxScan(engine, { chains: engine.status(), sayElsewhere: () => false })
  const coverage = items.find(item => item.kind === 'coverage')
  assert.ok(coverage, 'the partial coverage to-do is listed')
  assert.deepEqual(coverage.action.features, pendingIds)
  assert.ok(coverage.text.includes('3 个功能只验证了一部分'))
  assert.equal(coverage.text.includes('F002'), false)
  assert.equal(coverage.text.includes('F004'), false)

  // Once only stamped features remain, both the inbox and the gate are satisfied.
  store.patchFeatures(chainId, [{ id: 'F001', passes: false }, { id: 'F003', passes: false }, { id: 'F005', passes: false }])
  engine.statusCache = null
  const after = engine.detail(chainId)
  assert.equal(featureProgress(after).partial, 0)
  assert.equal(engine.humanWaits(store.readChain(chainId), after).includes('coverage'), false, 'the finish gate releases stamped coverage')
  const remaining = waitingItems(engine.status(), { detail: id => engine.detail(id), held: () => false, config: engine.config })
  assert.equal(remaining.some(item => item.kind === 'coverage'), false, 'no inbox to-do is left for stamped coverage')
})
