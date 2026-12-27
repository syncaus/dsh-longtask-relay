// F27: a note/ready-only checkpoint does not rewrite features.json, so an old excludedSources entry still in the file
// (even when a feature now covers that source) is judged as persisted: it cannot be sealed as confirmed unless a human
// confirmed the list actually on disk.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import { createHost } from '../host.mjs'
import { tmpdir } from '../tmp.mjs'
import * as plugin from '../../index.js'
import { exclusionHash } from '../../lib/sources.js'
import { ChainStore } from '../../lib/chain-store.js'

const workspace = () => {
  const cwd = mkdtempSync(join(tmpdir(), 'relay-f27-'))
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

test('F27 an old covered exclusion left on disk is not sealed by a note-only checkpoint until the human confirms it', async (t) => {
  const host = createHost({ plugin, config: { pluginVerify: false, independentReview: false, requireHumanFinish: false, requireAcceptance: false, cooldownMs: 0 } })
  t.after(() => host.dispose())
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
  const engine = host.engine
  // The human confirms the baseline when there are no exclusions yet.
  store.writeFeatures(chainId, { version: 1, objective: 'ship docs/prd.md', features: [{ id: 'F1', title: 'pay', acceptance: ['pays'], sources: ['A1'] }] })
  engine.confirmSources({ chainId })
  // A hand-written features.json now lists A2 as an old exclusion and also has F1 deliver A2 (an irregular file that
  // writeFeatures stores as given; note/ready checkpoints never rewrite it).
  store.writeFeatures(chainId, {
    version: 1,
    objective: 'ship docs/prd.md',
    features: [{ id: 'F1', title: 'pay', acceptance: ['pays'], sources: ['A1', 'A2'] }],
    excludedSources: [{ id: 'A2', reason: 'old drop' }],
  })
  assert.deepEqual(store.readFeatures(chainId).excludedSources.map(entry => entry.id), ['A2'], 'the old exclusion is still in the file')
  const chain = store.readChain(chainId)
  assert.equal(engine.sourcesConfirmation(chain, engine.baselineFor(chain).baseline, store.readFeatures(chainId)), 'exclusions', 'the hash does not match the persisted list')
  const gate = engine.sourcesCheckpoint(chain, store, { freezing: true, aboutFeatures: true })
  assert.equal(gate.defer, true, JSON.stringify(gate))
  assert.equal(gate.pending, 'exclusions', 'the gate judges the list on disk, not the covered-filtered copy')
  assert.match(gate.message, /A2/)
  assert.equal(engine.sourcesAllowFreeze(chain, store), false)
  // A note-only checkpoint must not freeze the list while that old exclusion is unconfirmed.
  const noted = await host.callTool('s1', 'relay_checkpoint', { note: 'list ready' })
  assert.equal(noted.ok, true, JSON.stringify(noted))
  assert.equal(noted.frozen, false)
  assert.match(String(noted.listNotFrozen), /wait for a human to confirm the list/)
  assert.equal(engine.fingerprints.get(chainId), undefined, 'nothing was sealed')
  assert.deepEqual(store.readFeatures(chainId).excludedSources.map(entry => entry.id), ['A2'], 'the file still lists the old exclusion')
  // The human confirms the list as it is on disk; then the note-only checkpoint can freeze it.
  engine.confirmSources({ chainId })
  assert.equal(store.readChain(chainId).sources.confirmed.excludedHash, exclusionHash(store.readFeatures(chainId).excludedSources))
  const confirmed = await host.callTool('s1', 'relay_checkpoint', { note: 'list ready after confirmation' })
  assert.equal(confirmed.ok, true, JSON.stringify(confirmed))
  assert.notEqual(confirmed.frozen, false, 'the confirmed list freezes')
  assert.notEqual(engine.fingerprints.get(chainId), undefined)
})

test('F27 adding an exclusion drops an older exclusion already covered by a feature source in the persisted list', async () => {
  const host = createHost({ plugin, config: { pluginVerify: false, independentReview: false, requireHumanFinish: false, requireAcceptance: false, cooldownMs: 0 } })
  try {
    const cwd = workspace()
    mkdirSync(join(cwd, '.relay'), { recursive: true })
    const store = ChainStore.forCwd(cwd)
    const chainId = 'chain-00000000-0000-4000-8000-000000000027'
    mkdirSync(join(cwd, '.relay', chainId), { recursive: true })
    store.writeFeatures(chainId, {
      version: 1,
      objective: 'ship docs/prd.md',
      features: [{ id: 'F1', title: 'pay', acceptance: ['pays'], sources: ['A1'] }],
      excludedSources: [{ id: 'A1', reason: 'old covered' }, { id: 'A2', reason: 'old' }],
    })
    const list = store.excludeSources(chainId, [{ id: 'A3', reason: 'new' }])
    assert.deepEqual(list.map(entry => entry.id), ['A2', 'A3'], 'a covered item is never kept as an exclusion by an exclusion write either')
    assert.deepEqual(store.readFeatures(chainId).excludedSources.map(entry => entry.id), ['A2', 'A3'])
  } finally {
    host.dispose()
  }
})
