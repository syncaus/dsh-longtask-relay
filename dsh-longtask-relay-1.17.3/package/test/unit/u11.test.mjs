// claude-longtask-relay #126: a group's features reach its workers in batches; what a batch waits for, what a worker that ran out gives
// back and where it goes in the line, and the estimate over groups.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { cluster, engineOn, feature, file, group, until, world } from './group-world.mjs'

const { cutBatches, featureWeight } = await import('../../lib/engine-delegation.js')
const { estimateChain } = await import('../../lib/estimate.js')
const { sourceLines } = await import('../../lib/prompts.js')

const ids = list => list.map(item => item.id)
const some = (from, to, extra = {}) => Array.from({ length: to - from + 1 }, (_, at) => feature(`F${from + at}`, file(`F${from + at}.js`, extra)))
/** A launched cluster of one group over `own` (all of `features` by default), its sessions' context set by `ratios`. */
async function launched(features, { isolation = 'worktree', own = features } = {}) {
  const w = cluster({ features, groups: [{ ...group('one', ...ids(own)), isolation }], config: { wrapupRatio: 0.5, handoffRatio: 0.7 } })
  w.engine.featureReviewRetryMs = 20
  const ratios = {}
  w.engine.pressure = session => ({ tokens: 0, window: 0, wrapupRatio: 0.5, handoffRatio: 0.7, ratio: ratios[session.id] ?? 0.4 })
  await w.launch()
  return {
    ...w, ratios,
    line: () => (w.chain().delegationQueue ?? []).map(entry => entry.features),
    worker: () => w.results()[0].sessionId,
    owned: id => w.store.readFeatures(w.chainId).features.filter(entry => entry.assignedSessionId === id && !entry.passes).map(entry => entry.id),
    prompt: id => w.sent.filter(item => item.to === id).map(item => item.text),
    /** The session's turn is over. */
    end: async (id) => { w.idle(id); await w.engine.evaluate(w.agentOf(id)) },
    /** Its context ran out: the wrap-up is sent in the turn, `during` is what it does in it, and the turn ends. */
    runOut: async (id, during = () => {}) => {
      ratios[id] = 0.6
      await w.engine.evaluate(w.agentOf(id), { step: true })
      during(w.agentOf(id))
      w.idle(id)
      await w.engine.evaluate(w.agentOf(id))
    },
    settled: () => new Promise(resolve => setTimeout(resolve, 120)),
  }
}

test('features are cut into even batches by weight, what they depend on first', () => {
  const cut = (features, limit = 4) => cutBatches(features, limit).map(ids)
  assert.deepEqual(cut(some(1, 8)), [['F1', 'F2', 'F3', 'F4'], ['F5', 'F6', 'F7', 'F8']])
  assert.deepEqual(cut(some(1, 5)), [['F1', 'F2', 'F3'], ['F4', 'F5']])
  assert.deepEqual(cut(some(1, 3)), [['F1', 'F2', 'F3']])
  const heavy = some(1, 4).map(item => ({ ...item, files: ['a', 'b', 'c', 'd', 'e', 'f'] }))
  assert.deepEqual(cut(heavy), [['F1', 'F2'], ['F3', 'F4']])
  assert.deepEqual([featureWeight(feature('F1')), featureWeight(feature('F1', { acceptance: Array(8).fill('x') })), featureWeight(feature('F1', { keepWhole: 'one file format' }))], [1, 3, 4])
  const [one, two, three] = some(1, 3)
  assert.deepEqual(cut([{ ...one, dependsOn: ['F3'] }, two, three], 2), [['F2', 'F3'], ['F1']])
})

for (const isolation of ['worktree', 'shared']) {
  test(`1: a ${isolation} group of eight opens with its first four; the rest waits in line and opens in the same place once that worker is done`, async () => {
    const w = await launched(some(1, 8), { isolation })
    const first = w.worker()
    assert.deepEqual([w.owned(first), w.line()], [['F1', 'F2', 'F3', 'F4'], [['F5', 'F6', 'F7', 'F8']]])
    assert.doesNotMatch(w.prompt(first)[0], /Git hooks are missing/, 'the /dev/null of the plugin\'s own git is not the project\'s')
    assert.match(w.prompt(first)[0], /Read only the code your own features need/)
    assert.match(w.prompt(first)[0], /Group G1 has 1 more batch after this one \(F5, F6, F7, F8\)/)
    const launch = w.told.find(text => text.includes('<relay_cluster_launched>'))
    assert.match(launch, /in 2 batches/)
    assert.doesNotMatch(launch, /- F5:/, 'the head does not keep what waits')
    assert.equal(w.engine.status()[0].groups[0].batchesWaiting, 1)
    w.pass('F1', 'F2', 'F3', 'F4')
    w.engine.kickDelegations(w.chainId)
    await w.settled()
    assert.equal(w.worker(), first, 'its last turn (a commit, its notes) is not over')
    await w.end(first)
    assert.ok(await until(() => w.worker() !== first))
    const second = w.worker()
    assert.deepEqual([w.owned(second), w.line()], [['F5', 'F6', 'F7', 'F8'], []])
    assert.equal(w.host.records.get(second).cwd, w.host.records.get(first).cwd)
    assert.equal(w.told.some(text => text.includes('<relay_delegation_opened>')), false, 'the head was told at the launch')
    w.engine.dispose()
  })
}

test('1a: a worker that finished with little context used takes the next batch itself', async () => {
  const w = await launched(some(1, 8))
  const first = w.worker()
  w.ratios[first] = 0.2
  w.pass('F1', 'F2', 'F3', 'F4')
  await w.end(first)
  assert.deepEqual([w.owned(first), w.line()], [['F5', 'F6', 'F7', 'F8'], []])
  assert.equal(w.chain().sessions.find(entry => entry.sessionId === first).retiredAt ?? null, null)
  const prompt = w.prompt(first).at(-1)
  assert.match(prompt, /<relay_next_batch>/)
  assert.match(prompt, /- F5 — F5[\s\S]*acceptance: F5/)
  w.engine.dispose()
})

test('1b: the size counts the workers that finished too, and never goes under two', async () => {
  const w = world({ features: some(1, 9) })
  const size = () => w.engine.delegationSize(w.chain(), w.store).limit
  assert.equal(size(), 4)
  const ended = (id, kind, passed, detail = {}) => {
    w.store.patchFeatures(w.chainId, passed.map(entry => ({ id: entry, passes: true, evidence: 'x', assignedSessionId: id })))
    w.store.appendAudit(w.chainId, { kind, detail: { sessionId: id, passed: passed.length, ...detail } })
  }
  ended('w1', 'worker.returned', [])
  ended('w2', 'worker.returned', ['F1'])
  assert.equal(size(), 2, 'one ran out with nothing, one with one: not one')
  ended('w3', 'worker.retired', ['F2', 'F3', 'F4', 'F5', 'F6'], { reason: 'done' })
  ended('w4', 'worker.retired', ['F7'], { reason: 'done' })
  assert.equal(size(), 3, '0, 1, 5, and one given a single feature: it shows no less than the usual four')
  w.engine.dispose()
})

test('2: what a worker had not started goes back in line as it was, what only needs verifying too; the head splits the rest, and the line waits for that', async () => {
  const w = await launched(some(1, 8))
  const first = w.worker()
  w.pass('F1')
  await w.runOut(first, (agent) => {
    assert.match(w.prompt(first).at(-1), /returning: \{ notStarted: \[/)
    assert.throws(() => w.engine.checkpoint({ agent, chainId: w.chainId, returning: { notStarted: ['F5'] } }), /not delegated to this worker/)
    w.engine.checkpoint({ agent, chainId: w.chainId, returning: { notStarted: ['F4'], onlyVerify: ['F3'] } })
  })
  assert.deepEqual(w.line(), [['F3'], ['F4'], ['F5', 'F6', 'F7', 'F8']])
  const told = w.told.filter(text => text.includes('<relay_worker_returned>'))
  assert.equal(told.length, 1)
  assert.match(told[0], /before finishing: F2\./)
  assert.match(told[0], /F3, F4 went back in line/)
  await w.settled()
  assert.equal(w.worker(), first, 'nothing opens on a half-done F2')
  assert.deepEqual(w.engine.status()[0].delegationQueue[0].wait, { kind: 'rework', ids: ['F2'], group: 'G1' })
  // The head splits it: the parts go before the batches.
  w.engine.checkpoint({ agent: w.agent, chainId: w.chainId, addFeatures: [{ id: 'F2a', title: 'part', verify: 'node -e 0', acceptance: ['a'], splitFrom: 'F2', files: ['F2.js'] }], reason: 'split' })
  await w.engine.spawn({ agent: w.agent, features: ['F2a'] })
  const queued = await w.engine.spawn({ agent: w.agent, features: ['F2'] })
  assert.deepEqual([queued.queued, queued.position], [true, 1])
  assert.deepEqual(w.line(), [['F2'], ['F3'], ['F4'], ['F5', 'F6', 'F7', 'F8']])
  for (const [done, next] of [['F2a', 'F2'], ['F2', 'F3']]) {
    const worker = w.worker()
    w.pass(done)
    await w.end(worker)
    assert.ok(await until(() => w.worker() !== worker))
    assert.deepEqual(w.owned(w.worker()), [next])
  }
  assert.match(w.prompt(w.worker())[0], /The code of these is written/)
  w.engine.dispose()
})

test('2: without a word from the worker the first open feature counts as started, and a feature goes back unchanged only so often', async () => {
  const w = await launched(some(1, 4))
  await w.runOut(w.worker())
  assert.deepEqual(w.line(), [['F2', 'F3', 'F4']])
  const returned = w.audit('worker.returned')[0].detail
  assert.deepEqual([returned.features, returned.notStarted], [['F1', 'F2', 'F3', 'F4'], ['F2', 'F3', 'F4']])
  w.store.appendAudit(w.chainId, { kind: 'worker.returned', detail: { sessionId: 'other', features: ['F3'], notStarted: ['F3'] } })
  const again = w.engine.sortReturned(w.chain(), w.store, { sessionId: 'x', returning: { notStarted: ['F3', 'F4'], onlyVerify: [] } }, ['F3', 'F4'].map(w.feature))
  assert.deepEqual([ids(again.split), ids(again.notStarted)], [['F3'], ['F4']])
  w.engine.dispose()
})

test('2: a batch is cut again when this chain\'s workers have since finished less', async () => {
  const w = await launched(some(1, 8))
  const first = w.worker()
  for (const id of ['a', 'b', 'c']) w.store.appendAudit(w.chainId, { kind: 'worker.returned', detail: { sessionId: id, features: [], passed: 0 } })
  w.pass('F1', 'F2', 'F3', 'F4')
  await w.end(first)
  assert.ok(await until(() => w.worker() !== first))
  assert.deepEqual([w.owned(w.worker()), w.line()], [['F5', 'F6'], [['F7', 'F8']]])
  w.engine.dispose()
})

test('5: a worker finishing its last feature after the wrap-up is stopped at the hand-off line, once', async () => {
  const w = await launched(some(1, 2))
  const first = w.worker()
  const stops = () => w.prompt(first).filter(text => text.startsWith('<relay_worker_stop>')).length
  const step = () => w.engine.evaluate(w.agentOf(first), { step: true })
  w.ratios[first] = 0.6
  await step()
  await step()
  assert.match(w.prompt(first).at(-1), /<relay_worker_wrapup>/)
  assert.equal(stops(), 0)
  w.ratios[first] = 0.72
  await step()
  await step()
  assert.equal(stops(), 1)
  w.engine.dispose()
})

test('7: what an earlier batch wrote for its group is in the next one\'s prompt; a cut source text says where all of it is', async () => {
  const w = await launched(some(1, 8))
  const first = w.worker()
  // As a worker hands it in; what others wrote around it is not part of it.
  w.engine.checkpoint({ agent: w.agentOf(first), chainId: w.chainId, decisions: ['## Conventions of group G1\n\nEvery helper takes the store first.\n\n### Names\n\nTables are plural.\n\n## Something else\n\nnot this'] })
  w.store.appendLedger(w.chainId, 'decisions', '- [2026-12-25T10:00:00.000Z] problem P1: not_real')
  w.pass('F1', 'F2', 'F3', 'F4')
  await w.end(first)
  assert.ok(await until(() => w.worker() !== first))
  const prompt = w.prompt(w.worker())[0]
  assert.match(prompt, /Conventions the earlier batches of group G1[\s\S]*Every helper takes the store first\./)
  assert.match(prompt, /### Names[\s\S]*Tables are plural\./)
  assert.doesNotMatch(prompt, /not this|problem P1/)
  w.engine.dispose()
  const sources = { file: '.relay/sets/a.json', byId: new Map([['S1', { title: 't', text: 'x'.repeat(900), bar: '' }], ['S2', { title: 't', text: 'short', bar: '' }]]) }
  assert.match(sourceLines({ sources: ['S1'] }, sources, 800).join('\n'), /cut at 800 characters: read all of item S1 in \.relay\/sets\/a\.json/)
  assert.doesNotMatch(sourceLines({ sources: ['S2'] }, sources, 800).join('\n'), /cut at/)
})

test('8: a feature a review sent back goes before the group\'s next batch', async () => {
  const w = await launched(some(1, 8))
  const first = w.worker()
  w.pass('F1', 'F2', 'F3', 'F4')
  w.store.patchFeatures(w.chainId, [{ id: 'F2', passes: false, assignedSessionId: null }])
  await w.end(first)
  await w.settled()
  assert.equal(w.worker(), first, 'the batch waits')
  const { sessionId } = await w.engine.spawn({ agent: w.agent, features: ['F2'] })
  assert.deepEqual([w.owned(sessionId), w.line()], [['F2'], [['F5', 'F6', 'F7', 'F8']]])
  w.engine.dispose()
})

test('9: a delegation waits for what it depends on, one behind it opens, and the first follows once that passes', async () => {
  const own = some(1, 3)
  const w = await launched([...own, feature('F9', file('F9.js', { dependsOn: ['F8'] })), feature('F8', file('F8.js')), feature('F7', file('F7.js'))], { own })
  const waits = await w.engine.spawn({ agent: w.agent, features: ['F9'] })
  assert.equal(waits.queued, true)
  assert.match(waits.message, /it depends on F8, not passing yet/)
  const other = await w.engine.spawn({ agent: w.agent, features: ['F7'] })
  assert.equal(typeof other.sessionId, 'string', 'it does not stand in the way of one that can open')
  await w.settled()
  assert.deepEqual(w.line(), [['F9']])
  w.pass('F8')
  assert.ok(await until(() => w.line().length === 0))
  assert.equal(typeof w.feature('F9').assignedSessionId, 'string')
  assert.ok(w.told.some(text => text.includes('<relay_delegation_opened>')))
  w.engine.dispose()
})

test('9: a batch does not wait for something with the head that waits for the batch itself', async () => {
  const features = some(1, 8)
  features[1].dependsOn = ['F8']
  const w = await launched(features)
  assert.ok(w.line().flat().includes('F2'))
  w.store.update(w.chainId, (record) => { record.delegationQueue = record.delegationQueue.map(entry => ({ ...entry, features: entry.features.filter(id => id !== 'F2') })) })
  const first = w.worker()
  w.pass(...w.owned(first))
  await w.end(first)
  assert.ok(await until(() => w.worker() !== first), 'F2 is with the head and waits for F8 of this batch')
  w.engine.dispose()
})

test('10: the head takes a waiting delegation back or moves it first; a human does, and the head hears', async () => {
  const w = await launched(some(1, 12))
  assert.deepEqual(w.line(), [['F5', 'F6', 'F7', 'F8'], ['F9', 'F10', 'F11', 'F12']])
  assert.deepEqual(w.engine.changeQueue({ agent: w.agent, chainId: w.chainId, features: ['F9'], first: true }).queue, [['F9', 'F10', 'F11', 'F12'], ['F5', 'F6', 'F7', 'F8']])
  const { features } = w.engine.changeQueue({ chainId: w.chainId, id: w.chain().delegationQueue[0].id })
  assert.deepEqual([features, w.line()], [['F9', 'F10', 'F11', 'F12'], [['F5', 'F6', 'F7', 'F8']]])
  assert.match(w.told.at(-1), /<relay_delegation_withdrawn>[\s\S]*F9, F10, F11, F12/)
  assert.throws(() => w.engine.changeQueue({ agent: w.agent, chainId: w.chainId, features: ['F1'] }), /no delegation in line has F1; waiting: F5, F6, F7, F8/)
  assert.throws(() => w.engine.changeQueue({ agent: w.agentOf(w.worker()), chainId: w.chainId, features: ['F5'] }), /worker/)
  w.engine.dispose()
})

test('the line survives a plugin restart, and opens once', async () => {
  const w = await launched(some(1, 8))
  const first = w.worker()
  w.pass('F1', 'F2', 'F3', 'F4')
  w.engine.dispose()
  const next = engineOn(w.home)
  next.engine.featureReviewRetryMs = 20
  w.wire(next.host)
  next.host.seen({ id: w.headId, cwd: w.cwd })
  next.engine.attach(w.store)
  next.engine.syncWorkerGoals(w.chain(), w.store)
  assert.ok(await until(() => w.line().length === 0))
  await w.settled()
  const opened = w.chain().sessions.filter(entry => entry.sessionId !== first && typeof entry.parentSessionId === 'string')
  assert.equal(opened.length, 1)
  assert.deepEqual(w.owned(opened[0].sessionId), ['F5', 'F6', 'F7', 'F8'])
  next.engine.dispose()
})

test('13: the estimate runs a group\'s batches one after the other beside the head, delegated or not', () => {
  const at = minutes => new Date(Date.UTC(2026, 0, 1, 0, minutes)).toISOString()
  const audit = ['P1', 'P2'].flatMap(id => [
    { kind: 'feature.assigned', at: at(0), actor: 'x', detail: { id } }, { kind: 'feature.passed', at: at(10), actor: `s-${id}`, detail: { id } },
  ])
  const open = (id, assignedSessionId = null) => ({ id, passes: false, assignedSessionId })
  const features = [{ id: 'P1', passes: true }, { id: 'P2', passes: true }, open('A1', 'wa'), ...['A2', 'A3', 'A4', 'B1', 'B2', 'B3', 'B4', 'H1', 'Q1'].map(id => open(id))]
  const plan = {
    groups: [{ id: 'G1', features: ['A1', 'A2', 'A3', 'A4'] }, { id: 'G2', features: ['B1', 'B2', 'B3', 'B4'] }],
    results: [{ id: 'G1', launched: true, sessionId: 'wa' }, { id: 'G2', launched: false, waiting: true }],
  }
  const queue = [{ features: ['A3', 'A4'], batch: true }, { features: ['A2'], batch: true }, { features: ['Q1'] }]
  const { finishAt, lanes, features: when } = estimateChain({ features, audit, now: Date.parse(at(20)), plan, queue })
  assert.equal(finishAt, at(60), 'four of ten minutes each, not ten in a row')
  assert.deepEqual(lanes.map(lane => [lane.group ?? null, lane.sessionId, lane.count]), [['G1', 'wa', 4], ['G2', undefined, 4], [null, null, 1], [null, undefined, 1]])
  assert.ok(when.A4.finishAt < when.A2.finishAt, 'in the order of the line')
})

test('8: what the head put off, or what waits for something in the line, does not hold the line', async () => {
  const w = await launched(some(1, 12))
  const first = w.worker()
  w.pass('F1', 'F2', 'F3', 'F4')
  w.store.patchFeatures(w.chainId, [{ id: 'F2', passes: false, assignedSessionId: null }])
  const wait = (at) => { const chain = w.chain(); return w.engine.delegationWait(chain, w.store.readFeatures(w.chainId), chain.delegationQueue[at], { except: first }) }
  assert.equal(wait(0).kind, 'rework')
  await w.checkpoint({ hold: [{ id: 'F2', until: { feature: 'F5' }, why: '要用 F5 的接口' }] })
  assert.equal(wait(0), null)
  await w.checkpoint({ hold: [{ id: 'F2', until: null }] })
  w.engine.checkpoint({ agent: w.agent, chainId: w.chainId, addFeatures: [{ id: 'F2b', title: 'part', verify: 'node -e 0', acceptance: ['a'], splitFrom: 'F2', files: ['F2.js'], dependsOn: ['F9'] }], reason: 'split' })
  w.pass('F2')
  assert.equal(wait(0), null, 'F2b waits for F9 of the batch after this one')
  w.engine.dispose()
})

test('2: what a worker of no group gives back is worked one part after the other', async () => {
  const w = await launched([...some(1, 1), feature('A', file('a.js')), feature('B', file('a.js'))], { own: some(1, 1) })
  const { sessionId } = await w.engine.spawn({ agent: w.agent, features: ['A', 'B'] })
  await w.runOut(sessionId, agent => w.engine.checkpoint({ agent, chainId: w.chainId, returning: { onlyVerify: ['A'], notStarted: ['B'] } }))
  assert.ok(await until(() => w.line().length === 1))
  await w.settled()
  const next = w.feature('A').assignedSessionId
  assert.ok(typeof next === 'string' && next !== sessionId)
  assert.deepEqual([w.line(), w.engine.status()[0].delegationQueue[0].wait.kind], [[['B']], 'earlier'])
  w.pass('A')
  await w.end(next)
  assert.ok(await until(() => w.line().length === 0))
  w.engine.dispose()
})
