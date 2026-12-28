// F34: a stale feature review is queued again with the workspace context it was opened for (passedIn), and chooses the
// scoped or whole-workspace stale check from what was recorded when the review opened, not from files changed later.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { test } from 'node:test'
import { chainWorld, feature } from './relay-world.mjs'

const MATCH = evidence => ({ verdicts: [{ id: 'F001', verdict: 'match', evidence, setup: { data: 'real', peer: 'real' } }], summary: 'looks fine', requirementsCheck: 'checked' })
async function until(predicate, what, ms = 15000) {
  const at = Date.now()
  while (Date.now() - at < ms) {
    if (predicate()) return
    await new Promise(resolve => setTimeout(resolve, 20))
  }
  assert.fail(`timed out waiting for ${what}`)
}
async function reviewWorld(files = []) {
  const world = await chainWorld({
    config: { pluginVerify: false, featureReview: true, independentReview: true, requireHumanFinish: false, requireAcceptance: false },
    features: [feature('F001', { files })],
    idle: true,
  })
  world.engine.featureReviewStaleDelayMs = 10
  world.engine.featureReviewStaleDelayMaxMs = 20
  world.engine.featureReviewSettleMs = 10
  world.engine.featureReviewSettlePollMs = 5
  world.store.patchFeatures(world.chainId, [{ id: 'F001', passes: true, evidence: 'ran check: exit 0', coverage: 'full' }])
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
const entryOf = (world, id) => world.store.readChain(world.chainId).sessions.find(session => session.sessionId === id)

test('F34 a review that opened on a feature without files uses the whole-workspace fingerprint even when files are added while it runs', async (t) => {
  const world = await reviewWorld([])
  t.after(() => world.host.dispose())
  const { host, engine, store, chainId, cwd } = world
  const lane = engine.queueFeatureReview(chainId, 'F001')
  await until(() => world.reviewers.length === 1 && engine.featureReviewWaits.has('fr1'), 'the first feature reviewer')
  const first = entryOf(world, 'fr1')
  assert.equal(first.reviewNamesFiles, false, 'the review opened on a feature that named no files')
  assert.equal(first.reviewScope, undefined)
  assert.equal(typeof first.reviewCode, 'string')
  // Files are added to the feature while the reviewer reads, and the workspace code changes.
  mkdirSync(join(cwd, 'src'), { recursive: true })
  writeFileSync(join(cwd, 'src', 'a.js'), 'export const a = 1\n')
  const document = store.readFeatures(chainId)
  document.features.find(item => item.id === 'F001').files = ['src/a.js']
  store.writeFeatures(chainId, document)
  writeFileSync(join(cwd, 'src', 'fresh.js'), 'export const fresh = 1\n')
  const stale = await host.callTool('fr1', 'relay_review', MATCH('src/a.js:1'))
  assert.equal(stale.ok, true, JSON.stringify(stale))
  assert.equal(stale.outcome, 'stale', JSON.stringify(stale))
  const records = world.audit('feature-review.stale')
  assert.equal(records.length, 1)
  assert.equal(records[0].detail.reason, 'code-changed-during-review')
  assert.equal(records[0].detail.recorded, first.reviewCode)
  assert.equal(world.audit('feature-review.passed').length, 0, 'no match is recorded from the stale verdict')
  await until(() => world.reviewers.length === 2 && engine.featureReviewWaits.has('fr2'), 'the re-queued review')
  const second = entryOf(world, 'fr2')
  assert.equal(second.reviewNamesFiles, true, 'the re-review opened on the feature with files')
  assert.equal(typeof second.reviewScope, 'string')
  const passed = await host.callTool('fr2', 'relay_review', MATCH('src/a.js:1'))
  assert.equal(passed.outcome, 'match', JSON.stringify(passed))
  await until(() => engine.featureReviewLanes.get(chainId) === undefined, 'the review lane goes idle')
  await lane
})

test('F34 a stale review of a worktree feature passed from another workspace queues the re-review in that same workspace', async (t) => {
  const world = await reviewWorld(['app.js'])
  t.after(() => world.host.dispose())
  const { engine, store, chainId, cwd } = world
  const external = mkdtempSync(join(tmpdir(), 'relay-f34-passed-'))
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
  const lane = engine.queueFeatureReview(chainId, 'F001', { passedIn: external })
  await until(() => world.reviewers.length === 1 && engine.featureReviewWaits.has('fr1'), 'the first feature reviewer')
  const first = entryOf(world, 'fr1')
  assert.equal(first.reviewScopeCwd, resolve(external), 'the first review reads the passed-in workspace')
  writeFileSync(join(external, 'app.js'), 'export const app = 2\n')
  const stale = await world.host.callTool('fr1', 'relay_review', MATCH('app.js:1'))
  assert.equal(stale.outcome, 'stale', JSON.stringify(stale))
  await until(() => world.reviewers.length === 2 && engine.featureReviewWaits.has('fr2'), 'the re-queued review')
  const second = entryOf(world, 'fr2')
  assert.equal(second.reviewPassedIn, external)
  assert.equal(second.reviewScopeCwd, resolve(external), 'the re-review keeps the passed-in workspace, not the group worktree')
  assert.notEqual(second.reviewScopeCwd, resolve(groupDir))
  const passed = await world.host.callTool('fr2', 'relay_review', MATCH('app.js:1'))
  assert.equal(passed.outcome, 'match', JSON.stringify(passed))
  await until(() => engine.featureReviewLanes.get(chainId) === undefined, 'the review lane goes idle')
  await lane
})
