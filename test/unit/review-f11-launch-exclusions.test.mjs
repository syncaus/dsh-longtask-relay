// F-02/F-11: a cluster launch freezes the feature list, so the launch gate must refuse while the "not in this chain"
// excluded source list differs from what a human confirmed (confirmed.excludedHash), name the excluded items and the
// human confirmation it waits for, and let the launch go once a human confirmed the list.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import { createHost } from '../host.mjs'
import { tmpdir } from '../tmp.mjs'
import * as plugin from '../../index.js'

const workspace = () => {
  const cwd = mkdtempSync(join(tmpdir(), 'relay-f11-'))
  execFileSync('git', ['init', '-q'], { cwd })
  return cwd
}
const put = (cwd, files) => {
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(cwd, path)), { recursive: true })
    writeFileSync(join(cwd, path), text)
  }
}
const ITEMS = [
  { id: 'A1', title: 'pay', text: 'pay', bar: 'pays', section: '支付' },
  { id: 'A2', title: 'refund', text: 'refund flow', bar: 'refunds', section: '退款' },
]
const setFile = items => JSON.stringify({ set: 's', origin: { path: 'docs/prd.md' }, items })
const group = { title: 'one', features: ['F1'], isolation: 'shared', reason: 'own file' }

/** A planning cluster chain, its baseline imported and auto-confirmed at the start. */
async function planningHost(sources, objective = 'ship docs/prd.md') {
  const host = createHost({ plugin, config: { pluginVerify: false, independentReview: false, requireHumanFinish: false, requireAcceptance: false, cooldownMs: 0, requireCommandApproval: false } })
  // These cases are about the source gate: the planning head is past plan approval and the plan is not auto-launched.
  host.engine.planActive = () => false
  host.engine.maybeAutoLaunch = async () => false
  const cwd = workspace()
  put(cwd, { 'docs/prd.md': '# 支付\n# 退款\n', '.relay/sets/s.json': setFile(ITEMS) })
  const drive = host.open({ id: 's1', cwd })
  host.say('s1', 'start a cluster chain')
  drive.step()
  const started = await host.callTool('s1', 'relay_start', { objective, mode: 'cluster', ...(sources === undefined ? {} : { sources }) })
  assert.equal(started.ok, true, JSON.stringify(started))
  return { host, drive, cwd, chainId: started.chainId }
}

test('F11: launchIssues and previewCluster refuse an unconfirmed excludedSources list, and pass after a human confirms it', async (t) => {
  const { host, drive, chainId } = await planningHost('.relay/sets/s.json')
  t.after(() => host.dispose())
  const { store, chain } = host.engine.findChain(chainId)
  assert.equal(store.readChain(chainId).sources?.confirmed?.excludedHash !== undefined, true, 'the start confirmed the baseline and the empty exclusion list')
  store.writeFeatures(chainId, {
    version: 1,
    objective: 'ship docs/prd.md',
    features: [{ id: 'F1', title: 'pay', acceptance: ['works'], files: ['src/pay.js'], sources: ['A1'], verify: 'node -e 0' }],
    excludedSources: [{ id: 'A2', reason: 'out of scope for this chain' }],
  })
  const proposed = host.engine.proposeCluster({ agent: drive.agent, groups: [group] })
  assert.equal(proposed.groups.length, 1)
  assert.ok((proposed.launchIssues ?? []).some(message => /confirm the excluded source items \(A2\)/.test(message)), JSON.stringify(proposed))

  const chainNow = store.readChain(chainId)
  const issues = host.engine.launchIssues(chainNow, store)
  assert.deepEqual(issues.map(issue => issue.code), ['sources-unconfirmed'], JSON.stringify(issues))
  assert.match(issues[0].message, /excluded source items \(A2\)/)
  assert.match(issues[0].message, /human in the relay panel/)
  assert.match(issues[0].message, /not in this chain/)

  const preview = await host.engine.previewCluster({ chainId })
  assert.deepEqual(preview.issues, issues, 'previewCluster lists the same issue')
  assert.deepEqual([preview.conflicts, preview.waiting], [[], []])
  await assert.rejects(() => host.engine.launchCluster({ chainId }), /confirm the excluded source items \(A2\)/)

  // A human confirms the excluded list as it stands: the launch gate lets the plan through.
  host.engine.confirmSources({ chainId })
  const confirmed = store.readChain(chainId)
  assert.notEqual(confirmed.sources.confirmed.excludedHash, chain.sources.confirmed.excludedHash, 'the confirmation recorded the excluded list as it stands')
  assert.deepEqual(confirmed.sources.confirmed.excluded, ['A2'])
  assert.deepEqual(host.engine.launchIssues(confirmed, store), [])
  const after = await host.engine.previewCluster({ chainId })
  assert.deepEqual(after.issues, [], 'the confirmed exclusions no longer hold the launch')
})

test('F11: a chain without a baseline, or one whose confirmation is current, has no exclusion issue', async (t) => {
  const bare = await planningHost(undefined, 'ship the product')
  t.after(() => bare.host.dispose())
  const bareStore = bare.host.engine.findChain(bare.chainId).store
  bareStore.writeFeatures(bare.chainId, {
    version: 1,
    objective: 'no baseline',
    features: [{ id: 'F1', title: 'pay', acceptance: ['works'], files: ['src/pay.js'], verify: 'node -e 0' }],
  })
  bare.host.engine.proposeCluster({ agent: bare.drive.agent, groups: [group] })
  assert.deepEqual(bare.host.engine.launchIssues(bareStore.readChain(bare.chainId), bareStore).map(issue => issue.code), [])
  assert.deepEqual((await bare.host.engine.previewCluster({ chainId: bare.chainId })).issues, [])

  const normal = await planningHost('.relay/sets/s.json')
  t.after(() => normal.host.dispose())
  const normalStore = normal.host.engine.findChain(normal.chainId).store
  normalStore.writeFeatures(normal.chainId, {
    version: 1,
    objective: 'ship docs/prd.md',
    features: [{ id: 'F1', title: 'pay', acceptance: ['works'], files: ['src/pay.js'], sources: ['A1', 'A2'], verify: 'node -e 0' }],
  })
  normal.host.engine.proposeCluster({ agent: normal.drive.agent, groups: [group] })
  assert.deepEqual(normal.host.engine.launchIssues(normalStore.readChain(normal.chainId), normalStore).map(issue => issue.code), [])
  assert.deepEqual((await normal.host.engine.previewCluster({ chainId: normal.chainId })).issues, [])

  // With a confirmed exclusion list that matches, the gate is open too.
  normalStore.writeFeatures(normal.chainId, {
    version: 1,
    objective: 'ship docs/prd.md',
    features: [{ id: 'F1', title: 'pay', acceptance: ['works'], files: ['src/pay.js'], sources: ['A1'], verify: 'node -e 0' }],
    excludedSources: [{ id: 'A2', reason: 'out of scope' }],
  })
  normal.host.engine.proposeCluster({ agent: normal.drive.agent, groups: [group] })
  assert.deepEqual(normal.host.engine.launchIssues(normalStore.readChain(normal.chainId), normalStore).map(issue => issue.code), ['sources-unconfirmed'])
  normal.host.engine.confirmSources({ chainId: normal.chainId })
  assert.deepEqual(normal.host.engine.launchIssues(normalStore.readChain(normal.chainId), normalStore), [])
  assert.deepEqual((await normal.host.engine.previewCluster({ chainId: normal.chainId })).issues, [])
})
