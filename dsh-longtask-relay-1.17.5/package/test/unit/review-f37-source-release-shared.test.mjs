// F37/P27: when two features list the same source, approving a release from one only stops that feature delivering it;
// the item is excluded (and the confirmed exclusions hash updated) only once no feature still delivers it.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { tmpdir } from 'node:os'
import { test } from 'node:test'
import { createHost } from '../host.mjs'
import * as plugin from '../../index.js'
import { exclusionHash } from '../../lib/sources.js'

const workspace = () => { const cwd = mkdtempSync(join(tmpdir(), 'relay-f37-')); execFileSync('git', ['init', '-q'], { cwd }); return cwd }
const put = (cwd, files) => { for (const [path, text] of Object.entries(files)) { mkdirSync(dirname(join(cwd, path)), { recursive: true }); writeFileSync(join(cwd, path), text) } }

test('F37 releasing a shared source from one feature does not exclude it while another feature still delivers it; excluding happens only after the last release', async (t) => {
  const host = createHost({ plugin, config: { pluginVerify: false, independentReview: false, requireHumanFinish: false, requireAcceptance: false, cooldownMs: 0 } })
  t.after(() => host.dispose())
  const cwd = workspace()
  put(cwd, {
    'docs/prd.md': '# 支付\n# 退款\n',
    '.relay/sets/s.json': JSON.stringify({ set: 's', origin: { path: 'docs/prd.md' }, items: [
      { id: 'A1', title: 'pay', text: 'pay', bar: 'pays', section: '支付' },
      { id: 'A2', title: 'refund', text: 'refund flow', bar: 'refunds', section: '退款' },
    ] }),
  })
  const drive = host.open({ id: 's1', cwd })
  host.say('s1', 'start a chain')
  drive.step()
  const started = await host.callTool('s1', 'relay_start', { objective: 'ship docs/prd.md', sources: '.relay/sets/s.json' })
  assert.equal(started.ok, true, JSON.stringify(started))
  const { chainId } = started
  const { store } = host.engine.findChain(chainId)
  const engine = host.engine
  const features = [
    { id: 'F1', title: 'pay', acceptance: ['pays'], sources: ['A1', 'A2'] },
    { id: 'F2', title: 'refund', acceptance: ['refunds'], sources: ['A2'] },
  ]
  store.writeFeatures(chainId, { version: 1, objective: 'ship docs/prd.md', features })
  engine.confirmSources({ chainId })
  const chain = store.readChain(chainId)
  engine.proposeSourceRelease(chain, store, 's1', [{ id: 'A2', feature: 'F1', reason: 'F1 no longer delivers the refund part' }])
  const proposed = store.readChain(chainId)
  engine.proposeSourceRelease(proposed, store, 's1', [{ id: 'A2', feature: 'F2', reason: 'F2 hands it over too' }])

  const first = engine.decideSourceRelease({ chainId, key: 'F1:A2', approve: true })
  assert.equal(first.approved, true)
  let document = store.readFeatures(chainId)
  assert.deepEqual(document.features.find(feature => feature.id === 'F1').sources, ['A1'])
  assert.deepEqual(document.features.find(feature => feature.id === 'F2').sources, ['A2'])
  assert.deepEqual(document.excludedSources ?? [], [], 'A2 is not excluded while F2 still delivers it')
  let released = engine.audit(chainId, 500).filter(record => record.kind === 'sources.released').at(-1)
  assert.equal(released.detail.excluded, false)
  assert.deepEqual(released.detail.coveredBy, ['F2'])
  assert.equal(store.readChain(chainId).sources.confirmed.excludedHash, exclusionHash([]), 'the confirmed exclusion hash is unchanged')
  assert.equal(store.readChain(chainId).sourceReleases['F2:A2'] !== undefined, true, 'the other proposal is still there')

  const second = engine.decideSourceRelease({ chainId, key: 'F2:A2', approve: true })
  assert.equal(second.approved, true)
  document = store.readFeatures(chainId)
  assert.deepEqual(document.features.find(feature => feature.id === 'F2').sources ?? [], [])
  assert.deepEqual(document.excludedSources.map(entry => entry.id), ['A2'], 'now nobody delivers A2, so it is excluded')
  released = engine.audit(chainId, 500).filter(record => record.kind === 'sources.released').at(-1)
  assert.equal(released.detail.excluded, true)
  assert.equal(store.readChain(chainId).sources.confirmed.excludedHash, exclusionHash(document.excludedSources), 'the confirmed hash follows the real excluded list')
})
