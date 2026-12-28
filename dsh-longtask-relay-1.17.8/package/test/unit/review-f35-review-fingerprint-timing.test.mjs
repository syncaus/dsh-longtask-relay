// F35: the fingerprints a review opens on (reviewCode/reviewScope/reviewHead/reviewLoose) are sampled when the reviewer
// session is registered, after any wait for a session place, not before the wait.
import assert from 'node:assert/strict'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { gitWorld as baseWorld } from './verify-world.mjs'
import { chainWorld, feature } from './relay-world.mjs'

const lib = name => import(new URL(`../../lib/${name}`, import.meta.url).href)
const { reviewedAt, scopedFingerprintAsync } = await lib('verify.js')

async function until(predicate, what, ms = 15000) {
  const at = Date.now()
  while (Date.now() - at < ms) {
    if (predicate()) return
    await new Promise(resolve => setTimeout(resolve, 20))
  }
  assert.fail(`timed out waiting for ${what}`)
}
const reviewConfig = {
  requireHumanAcceptedCoverage: false, pluginVerify: false, independentReview: true, featureReview: false,
  requireCommandApproval: false, requireHumanFinish: false, requireAcceptance: false,
}
function deferred() {
  let resolve
  const promise = new Promise(done => { resolve = done })
  return { promise, resolve }
}

test('F35 feature review fingerprints are taken at registration after the wait for a session place', async () => {
  const world = baseWorld({
    files: { '.gitignore': '.relay/\n', 'src/a.js': 'one\n' },
    document: { features: [{ id: 'F1', title: 'a', verify: 'node check.mjs', files: ['src/a.js'] }] },
    config: { ...reviewConfig, featureReview: true },
  })
  world.engine.fingerprints.set(world.chainId, [{ id: 'F1', title: 'a' }])
  world.local.patchFeatures(world.chainId, [{ id: 'F1', passes: true, evidence: 'ran node check.mjs for F1: exit 0', coverage: 'full' }])
  const gate = deferred()
  let waiting = false
  let opened = null
  world.engine.startReviewerSession = async ({ register }) => {
    waiting = true
    await gate.promise
    await register('fr-1')
    opened = 'fr-1'
    return { sessionId: 'fr-1', native: false }
  }
  try {
    const lane = world.engine.queueFeatureReview(world.chainId, 'F1')
    await until(() => waiting, 'the review waits for a session place')
    writeFileSync(join(world.cwd, 'src', 'a.js'), 'changed while waiting for a place\n')
    writeFileSync(join(world.cwd, 'src', 'new.js'), 'new during wait\n')
    gate.resolve()
    await until(() => opened === 'fr-1', 'the reviewer registered')
    const entry = world.local.readChain(world.chainId).sessions.find(session => session.sessionId === 'fr-1')
    const expected = reviewedAt(world.cwd, world.local.truthDir)
    assert.equal(entry.reviewHead, expected.reviewHead, 'the recorded head is the one at registration')
    assert.deepEqual(entry.reviewLoose, expected.reviewLoose, 'the loose files are the ones at registration')
    assert.ok(Object.keys(entry.reviewLoose).includes('src/new.js'), 'a file created during the wait is in the loose record')
    assert.equal(entry.reviewScope, await scopedFingerprintAsync(world.cwd, ['src/a.js']), 'the scoped fingerprint is of the post-wait content')
    world.engine.featureReviewWaits.get('fr-1')?.()
    await lane
  } finally {
    gate.resolve()
    world.engine.dispose?.()
  }
})

test('F35 final review fingerprints are taken at registration after the wait for a session place', async () => {
  const world = baseWorld({
    files: { '.gitignore': '.relay/\n', 'src/a.js': 'one\n', 'README.md': 'readme\n' },
    document: { features: [{ id: 'F1', title: 'a', verify: 'node check.mjs', files: ['src'] }], verifyFull: 'node full.mjs' },
    config: reviewConfig,
  })
  world.engine.fingerprints.set(world.chainId, [{ id: 'F1', title: 'a' }])
  world.local.patchFeatures(world.chainId, [{ id: 'F1', passes: true, evidence: 'node check.mjs -> exit 0, 3/3 passed', coverage: 'full' }])
  try {
    const finish = await world.engine.finish({ agent: world.head, chainId: world.chainId, evidence: 'done', reviewFirst: true })
    assert.equal(finish.status, 'reviewing', JSON.stringify(finish))
    const gate = deferred()
    let waiting = false
    world.engine.startReviewerSession = async ({ register }) => {
      waiting = true
      await gate.promise
      await register('rev-final-1')
      return { sessionId: 'rev-final-1', native: false }
    }
    const started = world.engine.startReview(world.chainId)
    await until(() => waiting, 'the final review waits for a session place')
    writeFileSync(join(world.cwd, 'src', 'a.js'), 'changed while the final review waited\n')
    writeFileSync(join(world.cwd, 'src', 'new.js'), 'new during the final wait\n')
    gate.resolve()
    assert.equal((await started).started, true)
    const entry = world.local.readChain(world.chainId).sessions.find(session => session.sessionId === 'rev-final-1')
    const expected = reviewedAt(world.cwd, world.local.truthDir)
    assert.equal(entry.reviewHead, expected.reviewHead, 'the final reviewer records the head at registration')
    assert.deepEqual(entry.reviewLoose, expected.reviewLoose, 'the final reviewer records the loose files at registration')
    assert.ok(Object.keys(entry.reviewLoose).includes('src/new.js'))
  } finally {
    world.engine.dispose?.()
  }
})

test('F35 part review fingerprints are taken at registration after the wait for a session place', async () => {
  const world = baseWorld({
    files: { '.gitignore': '.relay/\n', 'src/a.js': 'one\n' },
    document: { features: [{ id: 'F1', title: 'a', files: ['src/a.js'] }] },
    config: reviewConfig,
  })
  world.engine.fingerprints.set(world.chainId, [{ id: 'F1', title: 'a' }])
  world.local.patchFeatures(world.chainId, [{ id: 'F1', passes: true, evidence: 'ran check: exit 0', coverage: 'full' }])
  world.local.update(world.chainId, record => {
    record.status = 'reviewing'
    record.review = { round: 1, sessionId: 'main-rev', evidence: 'x', parts: [{ index: 0, features: ['F1'], sessionId: null }] }
  })
  const gate = deferred()
  let waiting = false
  world.engine.startReviewerSession = async ({ register }) => {
    waiting = true
    await gate.promise
    await register('rev-part-1')
    return { sessionId: 'rev-part-1', native: false }
  }
  try {
    const opening = world.engine.openReviewPart(world.chainId, 1, 'main-rev', 0, world.head)
    await until(() => waiting, 'the part review waits for a session place')
    writeFileSync(join(world.cwd, 'src', 'a.js'), 'changed while the part review waited\n')
    writeFileSync(join(world.cwd, 'src', 'new.js'), 'new during the part wait\n')
    gate.resolve()
    await opening
    const entry = world.local.readChain(world.chainId).sessions.find(session => session.sessionId === 'rev-part-1')
    const expected = reviewedAt(world.cwd, world.local.truthDir)
    assert.equal(entry.reviewHead, expected.reviewHead, 'the part reviewer records the head at registration')
    assert.deepEqual(entry.reviewLoose, expected.reviewLoose, 'the part reviewer records the loose files at registration')
    assert.ok(Object.keys(entry.reviewLoose).includes('src/new.js'))
  } finally {
    gate.resolve()
    world.engine.dispose?.()
  }
})

test('F35 a file changed to intermediate content while waiting and reverted to the original after registration still makes the match stale', async (t) => {
  const world = await chainWorld({
    config: { pluginVerify: false, featureReview: true, independentReview: true, requireHumanFinish: false, requireAcceptance: false },
    features: [feature('F001', { files: ['src/a.js'] })],
    idle: true,
  })
  t.after(() => world.host.dispose())
  const { host, engine, store, chainId, cwd } = world
  engine.featureReviewStaleDelayMs = 10
  engine.featureReviewStaleDelayMaxMs = 20
  engine.featureReviewSettleMs = 10
  engine.featureReviewSettlePollMs = 5
  mkdirSync(join(cwd, 'src'), { recursive: true })
  writeFileSync(join(cwd, 'src', 'a.js'), 'export const a = "original"\n')
  store.patchFeatures(chainId, [{ id: 'F001', passes: true, evidence: 'ran check: exit 0', coverage: 'full' }])
  const gate = deferred()
  let waiting = false
  let reviewer = null
  let count = 0
  engine.startReviewerSession = async ({ register }) => {
    waiting = true
    await gate.promise
    count += 1
    const sessionId = `fr${count}`
    await register(sessionId)
    host.open({ id: sessionId, cwd })
    reviewer = sessionId
    return { sessionId, native: false }
  }
  const lane = engine.queueFeatureReview(chainId, 'F001')
  await until(() => waiting, 'the feature review waits for a session place')
  // Changed during the wait (registered on this), then reverted to the original content before the verdict.
  writeFileSync(join(cwd, 'src', 'a.js'), 'export const a = "intermediate-during-wait"\n')
  gate.resolve()
  await until(() => reviewer === 'fr1' && engine.featureReviewWaits.has('fr1'), 'the first reviewer registered')
  const entryOf = id => store.readChain(chainId).sessions.find(session => session.sessionId === id)
  const first = entryOf('fr1')
  assert.equal(first.reviewScope, await scopedFingerprintAsync(cwd, ['src/a.js']), 'the registration recorded the intermediate content the reviewer read')
  writeFileSync(join(cwd, 'src', 'a.js'), 'export const a = "original"\n')
  const match = { verdicts: [{ id: 'F001', verdict: 'match', evidence: 'src/a.js:1', setup: { data: 'real', peer: 'real' } }], summary: 'looks fine', requirementsCheck: 'checked' }
  const stale = await host.callTool('fr1', 'relay_review', match)
  assert.equal(stale.outcome, 'stale', JSON.stringify(stale))
  const records = engine.audit(chainId, 1000).filter(record => record.kind === 'feature-review.stale' && record.detail?.id === 'F001')
  assert.equal(records.length, 1)
  assert.equal(records[0].detail.reason, 'files-changed-during-review')
  assert.equal(records[0].detail.recorded, first.reviewScope)
  assert.notEqual(records[0].detail.current, first.reviewScope, 'the reverted content differs from the registered intermediate content')
  await until(() => reviewer === 'fr2' && engine.featureReviewWaits.has('fr2'), 'the re-queued reviewer registered on the reverted content')
  const second = entryOf('fr2')
  assert.notEqual(second.reviewScope, first.reviewScope)
  const passed = await host.callTool('fr2', 'relay_review', match)
  assert.equal(passed.outcome, 'match', JSON.stringify(passed))
  await until(() => engine.featureReviewLanes.get(chainId) === undefined, 'the review lane goes idle')
  await lane
})
