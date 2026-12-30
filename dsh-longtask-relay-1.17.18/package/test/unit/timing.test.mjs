// Time tracking: a feature records when the plugin marks it passed, reopening clears it, and a chain records when it
// reaches done. Older chains without the durable fields read the same facts from the audit.
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { tmpdir } from '../tmp.mjs'
import { ChainStore } from '../../lib/chain-store.js'
import { feature, world } from './group-world.mjs'

test('feature completedAt is stamped on pass, kept by later edits, cleared on reopen and stamped again on the next pass', async () => {
  const cwd = mkdtempSync(join(tmpdir(), 'relay-timing-store-'))
  const store = new ChainStore(join(cwd, '.relay'))
  const chain = store.create({ objective: 'timing', cwd })
  store.writeFeatures(chain.chainId, { version: 1, objective: 'timing', features: [{ id: 'F001', title: 'one', verify: 'node -e 0' }] })
  const read = () => store.readFeatures(chain.chainId).features[0]
  assert.equal(read().completedAt, undefined, 'an open feature has no end time')
  assert.equal(store.patchFeatures(chain.chainId, [{ id: 'F001', passes: false }]).done, 0)
  const before = Date.now()
  assert.equal(store.patchFeatures(chain.chainId, [{ id: 'F001', passes: true, notes: 'done' }]).done, 1)
  const first = read().completedAt
  assert.equal(typeof first, 'string', 'passing stamps completedAt')
  assert.ok(Date.parse(first) >= before - 1000 && Date.parse(first) <= Date.now() + 1000, 'the stamp is the current time')
  store.patchFeatures(chain.chainId, [{ id: 'F001', notes: 'a later note' }])
  assert.equal(read().completedAt, first, 'an unrelated edit keeps the end time')
  store.patchFeatures(chain.chainId, [{ id: 'F001', passes: true }])
  assert.equal(read().completedAt, first, 'passing again without reopening keeps the first end time')
  store.patchFeatures(chain.chainId, [{ id: 'F001', passes: false }])
  assert.equal(read().completedAt, undefined, 'reopening clears the end time')
  await new Promise(resolve => setTimeout(resolve, 5))
  store.patchFeatures(chain.chainId, [{ id: 'F001', passes: true }])
  const second = read().completedAt
  assert.equal(typeof second, 'string')
  assert.ok(Date.parse(second) >= Date.parse(first), 'passing after a reopen stamps a new end time')
  const persisted = JSON.parse(readFileSync(store.paths(chain.chainId).features, 'utf8')).features[0]
  assert.equal(persisted.completedAt, second, 'features.json holds the same end time')
})

test('chain finishedAt is recorded once at done and exposed by status and detail with per-feature completedAt', () => {
  const w = world({ features: [feature('F001'), feature('F002')] })
  try {
    w.store.patchFeatures(w.chainId, [{ id: 'F001', passes: true, notes: 'done' }])
    const before = Date.now()
    w.engine.completeChain(w.chain(), w.store, 'human', 'verified')
    const saved = w.chain().finishedAt
    assert.equal(typeof saved, 'string', 'done stamps finishedAt on the chain')
    assert.ok(Date.parse(saved) >= before - 1000 && Date.parse(saved) <= Date.now() + 1000, 'the stamp is the current time')
    const status = w.engine.status().find(item => item.chainId === w.chainId)
    assert.equal(status.finishedAt, saved, 'status exposes the chain end time')
    const detail = w.engine.detail(w.chainId)
    assert.equal(detail.chain.finishedAt, saved, 'detail exposes the chain end time')
    assert.equal(detail.features.find(item => item.id === 'F001').completedAt, w.feature('F001').completedAt, 'detail exposes the feature end time')
    assert.equal(detail.features.find(item => item.id === 'F002').completedAt, null, 'an open feature has no end time')
    const audit = w.engine.audit(w.chainId, 50).findLast(entry => entry.kind === 'chain.finished')
    assert.ok(audit !== undefined, 'the completion audit record exists')
    assert.equal(w.chain().finishedAt, saved, 'later reads keep the stored completion instant')
  } finally {
    w.engine.dispose()
  }
})

test('an older chain without finishedAt or feature completedAt falls back to its audit records', () => {
  const w = world({ features: [feature('F001')] })
  try {
    const featurePath = w.store.paths(w.chainId).features
    const raw = JSON.parse(readFileSync(featurePath, 'utf8'))
    raw.features[0].passes = true
    delete raw.features[0].completedAt
    w.store.writeRaw(featurePath, `${JSON.stringify(raw, null, 2)}\n`)
    w.engine.record(w.store, w.chainId, { kind: 'feature.passed', actor: 'session-old', detail: { id: 'F001', coverage: 'full' } })
    w.engine.record(w.store, w.chainId, { kind: 'chain.finished', actor: 'human', detail: { featuresTotal: 1 } })
    const audit = w.engine.audit(w.chainId, 100)
    const passedAt = audit.findLast(entry => entry.kind === 'feature.passed').at
    const finishedAt = audit.findLast(entry => entry.kind === 'chain.finished').at
    const old = w.chain()
    old.status = 'done'
    delete old.finishedAt
    old.updatedAt = '2000-01-01T00:00:00.000Z'
    w.store.writeChain(old)
    const detail = w.engine.detail(w.chainId)
    assert.equal(detail.chain.finishedAt, finishedAt, 'the old chain end time comes from the completion audit, not updatedAt')
    assert.equal(detail.features.find(item => item.id === 'F001').completedAt, passedAt, 'the old feature end time comes from its pass audit')
  } finally {
    w.engine.dispose()
  }
})

test('a running chain exposes its finish estimate in the status summary; paused and finished chains do not', () => {
  const w = world({ features: [feature('F001'), feature('F002'), feature('F003')] })
  try {
    for (const id of ['F001', 'F002']) {
      w.engine.record(w.store, w.chainId, { kind: 'feature.assigned', actor: 'head-eta', detail: { id, to: 'head-eta' } })
      w.store.patchFeatures(w.chainId, [{ id, passes: true, evidence: 'ok' }])
      w.engine.record(w.store, w.chainId, { kind: 'feature.passed', actor: 'head-eta', detail: { id } })
    }
    const summary = w.engine.status().find(item => item.chainId === w.chainId)
    const detail = w.engine.detail(w.chainId)
    assert.equal(typeof detail.estimate?.finishAt, 'string', 'the detail computes a finish estimate once there are enough samples and open features')
    assert.equal(typeof detail.estimate.features.F003?.finishAt, 'string', 'the open feature has its own projected finish time')
    assert.equal(detail.chain.estimateFinishAt, detail.estimate.finishAt, 'the detail chain summary exposes the same estimate')
    assert.equal(typeof summary.estimateFinishAt, 'string', 'the status summary exposes the finish estimate')
    assert.ok(Math.abs(Date.parse(summary.estimateFinishAt) - Date.parse(detail.estimate.finishAt)) < 5000, 'the list and detail estimates agree')

    for (const status of ['paused', 'planning', 'awaiting_acceptance', 'done', 'failed']) {
      w.store.update(w.chainId, (chain) => { chain.status = status; chain.pausedBy = status === 'paused' ? 'human' : null })
      assert.equal(w.engine.status().find(item => item.chainId === w.chainId).estimateFinishAt, null, `a ${status} chain carries no finish estimate in the list`)
      const stopped = w.engine.detail(w.chainId)
      assert.equal(stopped.chain.estimateFinishAt, null, `a ${status} chain carries no finish estimate in its detail summary`)
      assert.equal(typeof stopped.estimate.finishAt, 'string', `the raw detail estimate stays available after a ${status} status for a later resume`)
    }
  } finally {
    w.engine.dispose()
  }
})

test('a chain without enough samples or open features has no finish estimate', () => {
  const w = world({ features: [feature('F001'), feature('F002')] })
  try {
    const detail = w.engine.detail(w.chainId)
    assert.equal(detail.estimate.finishAt, null, 'fewer than two passed features give no estimate')
    assert.equal(detail.estimate.features.F001?.finishAt, undefined, 'open features carry no projected finish without samples')
    w.engine.record(w.store, w.chainId, { kind: 'feature.assigned', actor: 'head-eta', detail: { id: 'F001', to: 'head-eta' } })
    w.store.patchFeatures(w.chainId, [{ id: 'F001', passes: true, evidence: 'ok' }])
    w.engine.record(w.store, w.chainId, { kind: 'feature.passed', actor: 'head-eta', detail: { id: 'F001' } })
    w.engine.record(w.store, w.chainId, { kind: 'feature.assigned', actor: 'head-eta', detail: { id: 'F002', to: 'head-eta' } })
    w.store.patchFeatures(w.chainId, [{ id: 'F002', passes: true, evidence: 'ok' }])
    w.engine.record(w.store, w.chainId, { kind: 'feature.passed', actor: 'head-eta', detail: { id: 'F002' } })
    assert.equal(w.engine.detail(w.chainId).estimate.finishAt, null, 'no open features means nothing to project')
    assert.equal(w.engine.status().find(item => item.chainId === w.chainId).estimateFinishAt, null, 'the status summary also carries none')
  } finally {
    w.engine.dispose()
  }
})
