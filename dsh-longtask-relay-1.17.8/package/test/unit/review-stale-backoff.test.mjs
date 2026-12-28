// Stale feature reviews: a match whose files changed while the reviewer read is queued again only after a backoff
// and a quiet window, stops auto-opening sessions after the limit, and a person retrying resumes it. Planning warns
// when a feature names a whole directory in files.
import assert from 'node:assert/strict'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { renderInitializerPrompt } from '../../lib/prompts.js'
import { chainWorld, feature } from './relay-world.mjs'

const MATCH = { verdicts: [{ id: 'F001', verdict: 'match', evidence: 'src/a.js:1', setup: { data: 'real', peer: 'real' } }], summary: 'looks fine', requirementsCheck: 'checked' }

async function until(predicate, what, ms = 15000) {
  const at = Date.now()
  while (Date.now() - at < ms) {
    if (predicate()) return
    await new Promise(resolve => setTimeout(resolve, 20))
  }
  assert.fail(`timed out waiting for ${what}`)
}

async function reviewWorld(files = ['src/a.js']) {
  const world = await chainWorld({
    config: { pluginVerify: false, featureReview: true, independentReview: true, requireHumanFinish: false, requireAcceptance: false },
    features: [feature('F001', { files }), feature('F002')],
    idle: true,
  })
  const { host, engine, store, chainId, cwd } = world
  mkdirSync(join(cwd, 'src'), { recursive: true })
  writeFileSync(join(cwd, 'src', 'a.js'), 'export const a = 1\n')
  store.patchFeatures(chainId, [{ id: 'F001', passes: true, evidence: 'ran check: exit 0', coverage: 'full' }])
  world.reviewers = []
  engine.startReviewerSession = async ({ register }) => {
    const sessionId = `fr${world.reviewers.length + 1}`
    await register(sessionId)
    host.open({ id: sessionId, cwd })
    world.reviewers.push(sessionId)
    return { sessionId, native: false }
  }
  world.audit = (kind, id = 'F001') => engine.audit(chainId, 1000).filter(record => record.kind === kind && record.detail?.id === id)
  return world
}

test('stale re-review waits out the backoff and does not open while the feature files keep changing', async (t) => {
  const world = await reviewWorld()
  t.after(() => world.host.dispose())
  const { host, engine, store, chainId, cwd } = world
  engine.featureReviewStaleDelayMs = 40
  engine.featureReviewStaleDelayMaxMs = 80
  engine.featureReviewSettleMs = 60
  engine.featureReviewSettlePollMs = 10
  const lane = engine.queueFeatureReview(chainId, 'F001')
  await until(() => world.reviewers.length === 1 && engine.featureReviewWaits.has('fr1'), 'the first reviewer')
  writeFileSync(join(cwd, 'src', 'a.js'), 'export const a = 2\n')
  const stale = await host.callTool('fr1', 'relay_review', MATCH)
  assert.equal(stale.ok, true, JSON.stringify(stale))
  assert.equal(stale.outcome, 'stale', JSON.stringify(stale))
  assert.equal(world.reviewers.length, 1, 'the stale verdict does not open a second reviewer at once')
  // Writes continue past the backoff: no reviewer opens until the file holds still for the quiet window.
  const started = Date.now()
  while (Date.now() - started < 200) {
    writeFileSync(join(cwd, 'src', 'a.js'), `export const a = ${1000 + (Date.now() - started)}\n`)
    await new Promise(resolve => setTimeout(resolve, 25))
  }
  assert.equal(world.reviewers.length, 1, 'no reviewer opened while the feature file kept changing')
  assert.equal(engine.featureReviewPending.has(`${chainId}\nF001`), true, 'the queued re-review stays pending while it waits')
  assert.equal(world.audit('feature-review.stale').length, 1, 'a stale review counts once, not as a failed round')
  // Writes stop: the quiet window passes and the re-review opens on the current files.
  await until(() => world.reviewers.length === 2 && engine.featureReviewWaits.has('fr2'), 'the re-review after the files settle')
  const passed = await host.callTool('fr2', 'relay_review', MATCH)
  assert.equal(passed.ok, true, JSON.stringify(passed))
  assert.equal(passed.outcome, 'match', JSON.stringify(passed))
  assert.equal(world.audit('feature-review.passed').length, 1, 'the match on the settled files is recorded')
  assert.equal(store.readChain(chainId).reviewStaleCounts?.F001, undefined, 'a match clears the stale count')
  await until(() => engine.featureReviewLanes.get(chainId) === undefined, 'the review lane goes idle')
  await lane
})

test('three consecutive stale verdicts stop auto re-review, raise a review fault, and a person retrying resumes it', async (t) => {
  const world = await reviewWorld()
  t.after(() => world.host.dispose())
  const { host, engine, store, chainId, cwd } = world
  engine.featureReviewStaleDelayMs = 10
  engine.featureReviewStaleDelayMaxMs = 20
  engine.featureReviewSettleMs = 10
  engine.featureReviewSettlePollMs = 5
  const lane = engine.queueFeatureReview(chainId, 'F001')
  for (let round = 1; round <= 3; round += 1) {
    await until(() => world.reviewers.length === round && engine.featureReviewWaits.has(`fr${round}`), `reviewer ${round}`)
    writeFileSync(join(cwd, 'src', 'a.js'), `export const a = ${round + 1}\n`)
    const stale = await host.callTool(`fr${round}`, 'relay_review', MATCH)
    assert.equal(stale.ok, true, JSON.stringify(stale))
    assert.equal(stale.outcome, 'stale', `round ${round}: ${JSON.stringify(stale)}`)
    assert.equal(store.readChain(chainId).reviewStaleCounts?.F001, round, `the stale count after round ${round}`)
  }
  await until(() => engine.featureReviewLanes.get(chainId) === undefined, 'the lane goes idle after the limit')
  await new Promise(resolve => setTimeout(resolve, 120))
  await lane
  assert.equal(world.reviewers.length, 3, 'no fourth reviewer opens on its own')
  assert.equal(world.audit('feature-review.stale-exhausted').length, 1, 'the limit is recorded once')
  const fault = store.readChain(chainId).reviewFault
  assert.equal(fault?.what, 'the review of F001')
  assert.match(fault?.reason ?? '', /changed during 3 reviews/)
  assert.equal(store.readFeatures(chainId).features.find(item => item.id === 'F001').passes, true, 'a stale review still leaves the feature passed')
  // The count blocks auto re-review after a restart too, so the fault must stay visible across one.
  engine.startedAt = new Date(Date.now() + 60_000).toISOString()
  assert.equal(engine.liveReviewFault(store.readChain(chainId))?.what, 'the review of F001', 'the stale-exhausted fault survives a restart')
  // A second feature that ran out of stale retries waits its turn in the one fault slot.
  store.patchFeatures(chainId, [{ id: 'F002', passes: true, evidence: 'ran check: exit 0', coverage: 'full' }])
  store.update(chainId, (record) => { record.reviewStaleCounts = { ...(record.reviewStaleCounts ?? {}), F002: 3 } })
  // A human retrying clears the limit and the fault, and a fresh reviewer opens once.
  const retried = await host.remote.retryReview(chainId, 'the review of F001')
  assert.equal(retried.retried, 'the review of F001')
  assert.equal(store.readChain(chainId).reviewStaleCounts?.F001, undefined, 'the stale count clears on retry')
  assert.equal(store.readChain(chainId).reviewFault?.what, 'the review of F002', 'the next exhausted feature is raised in the fault slot')
  await until(() => world.reviewers.length === 4 && engine.featureReviewWaits.has('fr4'), 'the retried reviewer')
  const passed = await host.callTool('fr4', 'relay_review', MATCH)
  assert.equal(passed.ok, true, JSON.stringify(passed))
  assert.equal(passed.outcome, 'match', JSON.stringify(passed))
  assert.equal(world.audit('feature-review.passed').length, 1, 'the retried review passes on unchanged files')
  const retriedSecond = await host.remote.retryReview(chainId, 'the review of F002')
  assert.equal(retriedSecond.retried, 'the review of F002')
  assert.equal(store.readChain(chainId).reviewFault, null, 'no exhausted feature is left')
  await until(() => world.reviewers.length === 5 && engine.featureReviewWaits.has('fr5'), 'the second retried reviewer')
  const passedSecond = await host.callTool('fr5', 'relay_review', { verdicts: [{ id: 'F002', verdict: 'match', evidence: 'src/F002.js:1', setup: { data: 'real', peer: 'real' } }], summary: 'looks fine', requirementsCheck: 'checked' })
  assert.equal(passedSecond.ok, true, JSON.stringify(passedSecond))
  assert.equal(passedSecond.outcome, 'match', JSON.stringify(passedSecond))
  await until(() => engine.featureReviewLanes.get(chainId) === undefined, 'the review lane goes idle after the retry')
})

test('planning warns when a feature names a whole directory in files, and the schema asks for concrete files', async (t) => {
  const world = await chainWorld({
    config: { pluginVerify: false, featureReview: false, independentReview: false, requireCommandApproval: false, requireHumanFinish: false, requireAcceptance: false },
    frozen: false,
    idle: true,
  })
  t.after(() => world.host.dispose())
  const { host, engine, store, chainId } = world
  store.writeFeatures(chainId, {
    version: 1,
    objective: 'ship',
    statusCheck: '',
    verifyFast: '',
    verifyFull: 'node check.js',
    features: [
      feature('F001', { files: ['src/'] }),
      feature('F002', { files: ['src/F002.js'] }),
    ],
  })
  const froze = await host.callTool('s1', 'relay_checkpoint', { note: 'freeze the list' })
  assert.equal(froze.ok, true, JSON.stringify(froze))
  assert.deepEqual(froze.broadFiles, [{ id: 'F001', path: 'src/' }], 'only the whole-directory prefix is named')
  assert.match(froze.broadFilesNote, /whole directory/)
  const audited = engine.audit(chainId, 1000).filter(record => record.kind === 'features.files-broad')
  assert.equal(audited.length, 1, 'the planning warning is recorded once at freeze')
  assert.deepEqual(audited[0].detail.files, [{ id: 'F001', path: 'src/' }])
  const prompt = renderInitializerPrompt({ truthDir: '/t', objective: 'o' })
  assert.match(prompt, /not a whole directory prefix/)
  assert.match(prompt, /can make it stale/)
})
