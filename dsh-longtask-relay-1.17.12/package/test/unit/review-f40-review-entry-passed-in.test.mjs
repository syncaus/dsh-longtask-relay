// F40/P30/P31: the passedIn workspace recorded when a feature review opened is kept by the two remaining requeue
// entries: an orphaned reviewer re-queued after a restart (syncWorkerGoals) and the human retryReview action.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { test } from 'node:test'
import { chainWorld, feature } from './relay-world.mjs'

async function until(predicate, what, ms = 15000) {
  const at = Date.now()
  while (Date.now() - at < ms) {
    if (predicate()) return
    await new Promise(resolve => setTimeout(resolve, 20))
  }
  assert.fail(`timed out waiting for ${what}`)
}
function externalRepo() {
  const external = mkdtempSync(join(tmpdir(), 'relay-f40-passed-'))
  execFileSync('git', ['init', '-q'], { cwd: external })
  execFileSync('git', ['config', 'user.name', 't'], { cwd: external })
  execFileSync('git', ['config', 'user.email', 't@t'], { cwd: external })
  writeFileSync(join(external, 'app.js'), 'export const app = 1\n')
  execFileSync('git', ['add', 'app.js'], { cwd: external })
  execFileSync('git', ['commit', '-q', '-m', 'base'], { cwd: external })
  return external
}
async function reviewWorld() {
  const world = await chainWorld({
    config: { pluginVerify: false, featureReview: true, independentReview: true, requireHumanFinish: false, requireAcceptance: false },
    features: [feature('F001', { files: ['app.js'] })],
    idle: true,
  })
  world.store.patchFeatures(world.chainId, [{ id: 'F001', passes: true, evidence: 'ran check: exit 0', coverage: 'full' }])
  const external = externalRepo()
  const groupDir = join(world.cwd, 'group-worktree')
  mkdirSync(groupDir, { recursive: true })
  world.store.update(world.chainId, record => {
    record.launchPlan = {
      groups: [{ id: 'G1', isolation: 'worktree', features: ['F001'] }],
      results: [{ id: 'G1', launched: true, worktree: { path: groupDir, branch: 'relay/G1' }, merge: { status: 'pending' } }],
    }
  })
  let count = 0
  const opened = []
  world.engine.startReviewerSession = async ({ register }) => {
    count += 1
    const sessionId = `fr-restarted-${count}`
    await register(sessionId)
    opened.push(sessionId)
    return { sessionId, native: false }
  }
  return { world, external, groupDir, opened }
}

test('F40 an orphaned reviewer re-queued by syncWorkerGoals keeps its recorded passedIn workspace', async (t) => {
  const { world, external, groupDir, opened } = await reviewWorld()
  t.after(() => world.host.dispose())
  const { engine, store, chainId } = world
  store.update(chainId, record => {
    record.sessions.push({ sessionId: 'orphan-review', role: 'reviewer', featureReview: 'F001', reviewPassedIn: external, reviewScopeCwd: resolve(external), index: record.sessions.length, joinedAt: new Date().toISOString(), compactions: 0, parentSessionId: null })
  })
  engine.syncWorkerGoals(store.readChain(chainId), store)
  await until(() => opened.length === 1 && engine.featureReviewWaits.has('fr-restarted-1'), 'the orphaned review is queued again')
  const entry = store.readChain(chainId).sessions.find(session => session.sessionId === 'fr-restarted-1')
  assert.equal(entry.reviewPassedIn, external)
  assert.equal(entry.reviewScopeCwd, resolve(external), 'the orphan requeue reads the external workspace')
  assert.notEqual(entry.reviewScopeCwd, resolve(groupDir))
  engine.featureReviewWaits.get('fr-restarted-1')?.()
  await until(() => engine.featureReviewLanes.get(chainId) === undefined, 'the review lane goes idle')
})

test('F40 retryReview keeps the passedIn workspace recorded by the previous reviewer session or owed entry', async (t) => {
  const { world, external, groupDir, opened } = await reviewWorld()
  t.after(() => world.host.dispose())
  const { engine, store, chainId } = world
  store.update(chainId, record => {
    record.sessions.push({ sessionId: 'old-review', role: 'reviewer', featureReview: 'F001', reviewPassedIn: external, reviewScopeCwd: resolve(external), retiredAt: new Date().toISOString(), retireReason: 'feature-review-failed', index: record.sessions.length, joinedAt: new Date().toISOString(), compactions: 0, parentSessionId: null })
  })
  const retried = await world.host.remote.retryReview(chainId, 'the review of F001')
  assert.equal(retried.retried, 'the review of F001')
  await until(() => opened.length === 1 && engine.featureReviewWaits.has('fr-restarted-1'), 'retryReview opens the review again')
  const entry = store.readChain(chainId).sessions.find(session => session.sessionId === 'fr-restarted-1')
  assert.equal(entry.reviewPassedIn, external)
  assert.equal(entry.reviewScopeCwd, resolve(external), 'the retried review reads the external workspace')
  assert.notEqual(entry.reviewScopeCwd, resolve(groupDir))
  engine.featureReviewWaits.get('fr-restarted-1')?.()
  await until(() => engine.featureReviewLanes.get(chainId) === undefined, 'the review lane goes idle')
})
