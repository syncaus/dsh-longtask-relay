// F51: a feature whose `files` prefix is shared with other workers (docs/testing is named by nearly every feature)
// must not spin a fresh review session on every stale verdict: as with a feature that names no files (DSH #6 M1),
// once the review of this pass was dropped as stale, the next match is recorded with the code it was given on
// (codeChanged), a changed feature file does not accept partial coverage, and the final review reads it again.
import assert from 'node:assert/strict'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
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

test('F51: repeated stale verdicts on a feature with shared file prefixes are dropped once, the next changed match counts with codeChanged', async (t) => {
  const world = await chainWorld({
    config: { pluginVerify: false, featureReview: true, independentReview: true, requireHumanFinish: false, requireAcceptance: false },
    features: [feature('F001', { files: ['src/F001.js', 'docs/testing'], coverage: 'partial' })],
    idle: true,
  })
  t.after(() => world.host.dispose())
  const { host, engine, store, chainId, cwd } = world
  mkdirSync(join(cwd, 'src'), { recursive: true })
  mkdirSync(join(cwd, 'docs', 'testing'), { recursive: true })
  writeFileSync(join(cwd, 'src', 'F001.js'), 'export const f001 = 1\n')
  store.patchFeatures(chainId, [{ id: 'F001', passes: true, evidence: 'ran check: exit 0', coverage: 'partial' }])
  world.reviewers = []
  world.host.engine.startReviewerSession = async ({ register }) => {
    const sessionId = `fr${world.reviewers.length + 1}`
    await register(sessionId)
    world.host.open({ id: sessionId, cwd })
    world.reviewers.push(sessionId)
    return { sessionId, native: false }
  }
  const audit = kind => engine.audit(chainId, 1000).filter(record => record.kind === kind && record.detail?.id === 'F001')
  const lane = engine.queueFeatureReview(chainId, 'F001')
  await until(() => world.reviewers.length === 1 && engine.featureReviewWaits.has('fr1'), 'the first feature reviewer')

  // Another worker writes its own evidence doc under the shared `docs/testing` prefix while this review reads.
  writeFileSync(join(cwd, 'docs', 'testing', 'other-feature.md'), 'other feature evidence\n')
  const stale = await host.callTool('fr1', 'relay_review', MATCH)
  assert.equal(stale.ok, true, JSON.stringify(stale))
  assert.equal(stale.outcome, 'stale', JSON.stringify(stale))
  assert.equal(audit('feature-review.stale').length, 1)

  // The re-queued review opens on the new content; another shared-prefix file changes while it reads.
  await until(() => world.reviewers.length === 2 && engine.featureReviewWaits.has('fr2'), 'the re-queued feature reviewer')
  writeFileSync(join(cwd, 'docs', 'testing', 'other-feature.md'), 'other feature evidence updated\n')
  const second = await host.callTool('fr2', 'relay_review', MATCH)
  assert.equal(second.ok, true, JSON.stringify(second))
  assert.equal(second.outcome, 'match', JSON.stringify(second))

  const passed = audit('feature-review.passed')
  assert.equal(passed.length, 1, 'the second match is recorded')
  assert.equal(passed[0].detail.codeChanged, true, 'the match records that files moved since the review opened')
  await new Promise(resolve => setTimeout(resolve, 300))
  assert.equal(world.reviewers.length, 2, 'no third review session is opened for the same pass')
  assert.equal(audit('feature-review.stale').length, 1, 'no further stale verdict')
  const after = store.readFeatures(chainId).features.find(item => item.id === 'F001')
  assert.equal(after.passes, true)
  assert.notEqual(after.acceptedBy, 'review', 'partial coverage is not accepted on changed files')
  assert.equal(after.acceptedAt ?? null, null, 'no acceptance stamp is written on changed files')
  await until(() => engine.featureReviewLanes.get(chainId) === undefined, 'the review lane goes idle')
  await lane
})
