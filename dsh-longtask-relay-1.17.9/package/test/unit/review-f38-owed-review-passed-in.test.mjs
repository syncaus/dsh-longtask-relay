// F38/P28: a feature review queued for an externally passed worktree feature remembers its passedIn workspace in the
// durable reviewsOwed record, so a relayd restart requeues it against that workspace (with alsoWorktree), not groupCwd.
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

test('F38 an owed feature review keeps its passedIn workspace across a relayd restart requeue', async (t) => {
  const world = await chainWorld({
    config: { pluginVerify: false, featureReview: true, independentReview: true, requireHumanFinish: false, requireAcceptance: false },
    features: [feature('F001', { files: ['app.js'] })],
    idle: true,
  })
  t.after(() => world.host.dispose())
  const { engine, store, chainId, cwd } = world
  store.patchFeatures(chainId, [{ id: 'F001', passes: true, evidence: 'ran check: exit 0', coverage: 'full' }])
  const external = mkdtempSync(join(tmpdir(), 'relay-f38-passed-'))
  execFileSync('git', ['init', '-q'], { cwd: external })
  execFileSync('git', ['config', 'user.name', 't'], { cwd: external })
  execFileSync('git', ['config', 'user.email', 't@t'], { cwd: external })
  writeFileSync(join(external, 'app.js'), 'export const app = 1\n')
  execFileSync('git', ['add', 'app.js'], { cwd: external })
  execFileSync('git', ['commit', '-q', '-m', 'base'], { cwd: external })
  const groupDir = join(cwd, 'group-worktree')
  mkdirSync(groupDir, { recursive: true })
  store.update(chainId, record => {
    record.launchPlan = {
      groups: [{ id: 'G1', isolation: 'worktree', features: ['F001'] }],
      results: [{ id: 'G1', launched: true, worktree: { path: groupDir, branch: 'relay/G1' }, merge: { status: 'pending' } }],
    }
  })
  // The review was queued for the external workspace but the relayd restarted before it opened.
  engine.oweFeatureReview(chainId, 'F001', true, external)
  const owed = store.readChain(chainId)
  assert.deepEqual(owed.reviewsOwed, ['F001'])
  assert.deepEqual(owed.reviewsOwedPassedIn, { F001: external })
  let reviewer = null
  engine.startReviewerSession = async ({ register }) => {
    const sessionId = 'fr-restarted-1'
    await register(sessionId)
    reviewer = sessionId
    return { sessionId, native: false }
  }
  engine.requeueOwedReviews(store.readChain(chainId), store, store.readFeatures(chainId))
  await until(() => reviewer === 'fr-restarted-1' && engine.featureReviewWaits.has('fr-restarted-1'), 'the re-queued reviewer registered')
  const entry = store.readChain(chainId).sessions.find(session => session.sessionId === 'fr-restarted-1')
  assert.equal(entry.reviewPassedIn, external)
  assert.equal(entry.reviewScopeCwd, resolve(external), 'the restarted review reads the passed-in workspace, not the group worktree')
  assert.notEqual(entry.reviewScopeCwd, resolve(groupDir))
  engine.featureReviewWaits.get('fr-restarted-1')?.()
  await until(() => engine.featureReviewLanes.get(chainId) === undefined, 'the review lane goes idle')
})
