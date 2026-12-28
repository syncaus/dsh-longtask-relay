// F02: an excludeSources entry added by a checkpoint waits for a human to confirm the exclusion list before the list is
// frozen, and the review prompts only say "a human confirmed the list" once it really is.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import { createHost } from '../host.mjs'
import { tmpdir } from '../tmp.mjs'
import * as plugin from '../../index.js'
import { exclusionHash } from '../../lib/sources.js'
import { renderMappingReviewPrompt, renderReviewPrompt } from '../../lib/prompts.js'
import { feature as groupFeature, world as groupWorld } from './group-world.mjs'

const workspace = () => {
  const cwd = mkdtempSync(join(tmpdir(), 'relay-f02-'))
  execFileSync('git', ['init', '-q'], { cwd })
  return cwd
}
const put = (cwd, files) => {
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(cwd, path)), { recursive: true })
    writeFileSync(join(cwd, path), text)
  }
}
const BASELINE = items => JSON.stringify({ set: 's', origin: { path: 'docs/prd.md' }, items })

/** A chain started over a source baseline, a human having confirmed it as imported (no exclusions yet). */
async function sourcesChain() {
  const host = createHost({ plugin, config: { pluginVerify: false, independentReview: false, requireHumanFinish: false, requireAcceptance: false, cooldownMs: 0 } })
  const cwd = workspace()
  put(cwd, {
    'docs/prd.md': '# 支付\n# 退款\n',
    '.relay/sets/s.json': BASELINE([
      { id: 'A1', title: 'pay', text: 'pay', bar: 'pays', section: '支付' },
      { id: 'A2', title: 'refund', text: 'refund flow', bar: 'refunds', section: '退款' },
    ]),
  })
  const drive = host.open({ id: 's1', cwd })
  host.say('s1', 'start a chain')
  drive.step()
  const started = await host.callTool('s1', 'relay_start', { objective: 'ship docs/prd.md', sources: '.relay/sets/s.json' })
  assert.equal(started.ok, true, JSON.stringify(started))
  const { chainId } = started
  const { store } = host.engine.findChain(chainId)
  host.engine.confirmSources({ chainId })
  store.writeFeatures(chainId, {
    version: 1,
    objective: 'ship docs/prd.md',
    features: [{ id: 'F1', title: 'pay', acceptance: ['pays'], sources: ['A1'] }],
  })
  return { host, chainId, store, cwd }
}

test('F02: a checkpoint adding excludeSources does not freeze or start a mapping review until a human confirms the list', async (t) => {
  const { host, chainId, store } = await sourcesChain()
  t.after(() => host.dispose())
  const engine = host.engine
  const chainOf = () => store.readChain(chainId)
  const frozen = () => engine.fingerprints.get(chainId) !== undefined || engine.guard.armed(chainId)
  assert.equal(engine.sourcesAllowFreeze(chainOf(), store), false, 'A2 is not mapped yet')
  // One checkpoint adds the exclusion for A2. It is written so a human has a list to confirm, but the list stays unfrozen.
  const added = await host.callTool('s1', 'relay_checkpoint', { excludeSources: [{ id: 'A2', reason: 'done in another chain' }] })
  assert.equal(added.ok, true, JSON.stringify(added))
  assert.equal(added.frozen, false, 'the list is not frozen on an exclusion no human confirmed')
  assert.match(String(added.listNotFrozen), /wait for a human to confirm the list/)
  assert.equal(frozen(), false, 'nothing is sealed or armed')
  assert.equal(chainOf().mappingReview, undefined, 'no mapping review is started on an unconfirmed exclusion list')
  assert.deepEqual(store.readFeatures(chainId).excludedSources.map(entry => entry.id), ['A2'], 'the exclusion is recorded for the human to confirm')
  // The gate itself says why it holds.
  const gate = engine.sourcesCheckpoint(chainOf(), store, { freezing: true, aboutFeatures: true })
  assert.equal(gate.defer, true, JSON.stringify(gate))
  assert.equal(gate.pending, 'exclusions')
  assert.match(gate.message, /wait for a human to confirm the list/)
  assert.equal(engine.sourcesConfirmation(chainOf(), engine.baselineFor(chainOf()).baseline, store.readFeatures(chainId)), 'exclusions')
  assert.equal(engine.sourcesAllowFreeze(chainOf(), store), false)
  // A later note-only checkpoint still cannot freeze it.
  const noted = await host.callTool('s1', 'relay_checkpoint', { note: 'list ready' })
  assert.equal(noted.ok, true, JSON.stringify(noted))
  assert.equal(noted.frozen, false)
  assert.match(String(noted.listNotFrozen), /wait for a human to confirm the list/)
  assert.equal(frozen(), false)
  // A human confirms the exclusion list; only then may the list freeze.
  engine.confirmSources({ chainId })
  const confirmed = chainOf()
  assert.equal(confirmed.sources.confirmed.excludedHash, exclusionHash(store.readFeatures(chainId).excludedSources))
  assert.equal(engine.sourcesConfirmation(confirmed, engine.baselineFor(confirmed).baseline, store.readFeatures(chainId)), null)
  assert.equal(engine.sourcesAllowFreeze(confirmed, store), true)
  const released = await host.callTool('s1', 'relay_checkpoint', { note: 'list ready after confirmation' })
  assert.equal(released.ok, true, JSON.stringify(released))
  assert.notEqual(released.frozen, false, 'the list freezes once the exclusion list is confirmed')
  assert.equal(frozen(), true)
})

test('F02: the mapping and final review prompts do not claim a human confirmed the exclusion list before they did', () => {
  const baseline = { file: '.relay/sets/s.json', set: 's', items: [{ id: 'A1', title: 'pay' }, { id: 'A2', title: 'refund' }] }
  const excluded = [{ id: 'A2', reason: 'done in another chain' }]
  const sources = { baseline, byId: new Map(baseline.items.map(item => [item.id, item])) }
  const chainFor = confirmedHash => ({
    chainId: 'c1',
    objective: 'ship docs/prd.md',
    status: 'active',
    sources: { file: '.relay/sets/s.json', confirmed: { hash: 'baseline-hash', excludedHash: confirmedHash } },
  })
  const features = [{ id: 'F1', title: 'pay', acceptance: ['pays'], sources: ['A1'], files: ['src'] }]
  const mapping = confirmedHash => renderMappingReviewPrompt({ chain: chainFor(confirmedHash), truthDir: '/t', round: 1, features, excludedSources: excluded, sources })
  const finalReview = confirmedHash => renderReviewPrompt({
    chain: chainFor(confirmedHash), truthDir: '/t', round: 1, features, carried: [], parts: [], unreviewed: [], evidence: '', guardFiles: [], sources, excludedSources: excluded, mappingGaps: undefined,
  })
  // Before a human confirms the exclusion list (the confirmation knows no exclusions, or another list).
  for (const prompt of [mapping(exclusionHash([])), finalReview(exclusionHash([])), mapping('some-other-list'), finalReview(undefined)]) {
    assert.match(prompt, /A2/, 'the proposed exclusion is still shown to the reviewer')
    assert.doesNotMatch(prompt, /a human confirmed the list/)
    assert.match(prompt, /not yet confirmed by a human/)
  }
  // Once the human confirmed exactly this list, both prompts say so.
  for (const prompt of [mapping(exclusionHash(excluded)), finalReview(exclusionHash(excluded))]) {
    assert.match(prompt, /a human confirmed the list/)
    assert.doesNotMatch(prompt, /not yet confirmed by a human/)
  }
  // A confirmation that names an exclusion no longer in the list is not a confirmation of this list.
  assert.doesNotMatch(mapping(exclusionHash([{ id: 'A2', reason: 'done in another chain' }, { id: 'A3', reason: 'more' }])), /a human confirmed the list/)
})

test('F08 (engine.js part carried by G1 F02): the head waits for unmerged worktree groups even with autoMergeOnFinish off; split parts still join their group', async () => {
  const w = groupWorld({
    features: [
      groupFeature('F1', { passes: true }),
      groupFeature('F2', { passes: true }),
      groupFeature('F3', { dependsOn: ['F2'] }),
      groupFeature('F4', { passes: true }),
    ],
    config: { autoMergeOnFinish: false },
  })
  w.store.update(w.chainId, (record) => {
    record.launchPlan = {
      groups: [
        { id: 'G1', title: 'A', features: ['F2'], isolation: 'worktree' },
        { id: 'G2', title: 'B', features: ['F4'], isolation: 'worktree' },
      ],
      results: [
        { id: 'G1', launched: true, worktree: { path: join(w.cwd, '.wt-g1'), branch: 'relay/G1', sessionCwd: join(w.cwd, '.wt-g1') } },
        { id: 'G2', launched: true, worktree: { path: join(w.cwd, '.wt-g2'), branch: 'relay/G2', sessionCwd: join(w.cwd, '.wt-g2') } },
      ],
    }
  })
  const next = () => w.engine.nextHeadFeature(w.chain(), w.store.readFeatures(w.chainId))?.id
  // F3 depends on F2, whose code is still on G1's unmerged branch. With autoMergeOnFinish off the head still does not
  // start F2's dependent on code that is not in the workspace, and idles waiting for the merge.
  assert.equal(next(), undefined, 'a dependent of an unmerged worktree group is not the head\'s to start')
  assert.equal(w.engine.headWaitsFor(w.chain(), w.store), 'workers', 'the idle head waits for the merge rather than spinning')
  // Once the group is merged (by hand here), its dependent is the head's work again and nothing holds the head.
  w.store.update(w.chainId, (record) => { record.launchPlan.results[0].merge = { status: 'merged' } })
  assert.equal(next(), 'F3', 'the dependents are open once the group is merged')
  assert.equal(w.engine.headWaitsFor(w.chain(), w.store), null)
  // A part appended with splitFrom joins its feature's open group, so the group's merge waits for it and its work stays there.
  w.engine.checkpoint({ agent: w.agent, chainId: w.chainId, addFeatures: [{ ...groupFeature('F4a', { splitFrom: 'F4' }), verify: 'node -e 0' }], reason: 'F4 was split' })
  assert.deepEqual(w.chain().launchPlan.groups.find(group => group.id === 'G2').features, ['F4', 'F4a'])
  w.engine.dispose()
})
