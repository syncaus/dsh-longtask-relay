// claude-longtask-relay #127 4, 7-14: the plugin asks for what can be done, says a thing once, loses no word between sessions, and a
// press never stands for something nobody did.
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { cluster, commit, feature, file, group, until, world } from './group-world.mjs'
import { tmpdir } from '../tmp.mjs'

const { registerTools } = await import('../../lib/tools.js')
const { renderFeatureReviewPrompt } = await import('../../lib/prompts.js')
const { buttonsOf } = await import('../../lib/feishu.js')
const { chainMetrics } = await import('../../scripts/relay-metrics.mjs')

/** What the head's goal rounds go on with, and what its goal is paused for (H02): the host continues the head, not the plugin. */
const next = w => w.engine.nextHeadFeature(w.chain(), w.store.readFeatures(w.chainId))?.id
const waits = w => w.engine.headWaitsFor(w.chain(), w.store)
const tool = (w, name) => {
  const tools = new Map()
  registerTools({ tools: { include: registry => { for (const item of registry.getAll()) tools.set(item.name, item); return () => {} } } }, w.engine)
  return args => tools.get(name).execute(args, { agent: w.agent })
}
/** Two worktree groups at work, G1 owning F1, G2 owning F2; F3 is the head's. */
const two = async (extra = {}, propose) => {
  const w = cluster({ features: [feature('F1', file('a/x.js')), feature('F2', file('b/x.js')), feature('F3', extra)], groups: [group('one', 'F1'), group('two', 'F2')] })
  if (propose !== undefined) w.engine.proposeCluster({ agent: w.agent, groups: [group('one', 'F1'), group('two', 'F2')], ...propose })
  await w.launch()
  w.tree = id => w.results().find(result => result.id === id).worktree
  w.done = (id, text) => { commit(w.tree(id).path, id === 'G1' ? 'a/x.js' : 'b/x.js', text); w.pass(id === 'G1' ? 'F1' : 'F2') }
  return w
}

test('8: a feature the head put off is not asked for until what it waits for is there; then the head hears once', async () => {
  const w = world({ features: [feature('F1'), feature('F2')] })
  assert.equal(next(w), 'F1')
  const result = await w.checkpoint({ hold: [{ id: 'F1', until: { feature: 'F2' }, why: '要用 F2 的表' }] })
  assert.deepEqual(result.putOff, ['F1'])
  assert.deepEqual([next(w), waits(w)], ['F2', null])
  assert.equal(w.engine.status()[0].holds[0].id, 'F1')
  await w.checkpoint({ features: [{ id: 'F2', passes: true, evidence: 'x' }] })
  const ended = () => w.told.filter(text => text.includes('<relay_hold_ended>'))
  assert.equal(ended().length, 1)
  assert.match(ended()[0], /- F1 — F1: F2 passes \(you wrote: 要用 F2 的表\)/)
  assert.equal(w.chain().holds, undefined)
  assert.equal(next(w), 'F1')
  w.engine.dispose()
})

test('8: nothing else to do: a head that put its one feature off for a group is left alone until that group is merged', async () => {
  const w = await two()
  await w.checkpoint({ hold: [{ id: 'F3', until: { group: 'G1' }, why: '等合并' }] })
  assert.deepEqual([next(w), waits(w)], [undefined, 'workers'])
  // Nothing depends on the group: the hold alone has the plugin merge it, once its features pass.
  await w.engine.mergeForDependents(w.chainId)
  assert.equal(w.results()[0].merge, undefined)
  w.done('G1', 'one\n')
  await w.engine.mergeForDependents(w.chainId)
  assert.equal(w.results()[0].merge?.status, 'merged')
  assert.match(w.told.filter(text => text.includes('<relay_hold_ended>')).join(), /F3: group G1 is merged/)
  w.engine.dispose()
})

test('8: a hold that could never end, or is not the head\'s to make, is refused', async () => {
  const w = await two({ dependsOn: ['F1'] })
  const refuse = (hold, why) => assert.rejects(w.checkpoint({ hold: [hold] }), why)
  await refuse({ id: 'F3', until: { feature: 'F9' }, why: 'x' }, /no feature F9/)
  await refuse({ id: 'F3', until: { feature: 'F1', group: 'G1' }, why: 'x' }, /exactly one/)
  await refuse({ id: 'F3', until: { group: 'G1' } }, /why is needed/)
  await refuse({ id: 'F1', until: { feature: 'F2' }, why: 'x' }, /delegated to/)
  await refuse({ id: 'F3', until: null }, /not put off/)
  // Before a verify command runs for the same checkpoint.
  const refused = await tool(w, 'relay_checkpoint')({ features: [{ id: 'F3', passes: true, evidence: 'x', verify: 'node -e "require(\'fs\').writeFileSync(\'ran\',\'\')"' }], hold: [{ id: 'F3', until: { feature: 'F9' }, why: 'x' }] })
  assert.match(refused.message, /no feature F9/)
  assert.equal(existsSync(join(w.cwd, 'ran')), false)
  w.engine.dispose()
  const single = world({ features: [feature('F1'), feature('F2', { dependsOn: ['F1'] })] })
  await assert.rejects(single.checkpoint({ hold: [{ id: 'F1', until: { feature: 'F2' }, why: 'x' }] }), /neither would ever be done/)
  single.engine.dispose()
})

test('9: a session in line for a lock is not nudged; the head hears of a worker that waits an hour, once', async () => {
  const w = await two()
  const [one, other] = w.results().map(result => result.sessionId)
  const lock = (id, action = 'acquire') => w.engine.lock({ agent: w.agentOf(id), action })
  // No memory to spare: "heavy" has one holder here.
  w.engine.gate.freeGb = () => 0
  assert.equal((await lock(one)).held, true)
  assert.equal((await lock(other)).held, false)
  w.idle(other)
  w.store.update(w.chainId, chain => { chain.status = 'active' })
  assert.equal(waits(w), null)
  assert.equal((await lock(w.headId)).held, false)
  assert.equal(waits(w), 'lock')
  await lock(w.headId, 'release')
  const entry = () => w.chain().sessions.find(session => session.sessionId === other)
  // Its goal rounds are the host's: the plugin pauses the goal meanwhile.
  const goal = { id: 'g', revision: 1, phase: 'active', activation: 'armed', roundsStarted: 0, maxGoalRounds: 5 }
  const goals = { pause: () => { goal.phase = 'paused' }, resume: () => { goal.phase = 'active' } }
  w.engine.workerGoalOf = item => (item.sessionId === other ? { goals, agent: w.agentOf(other), view: goal } : undefined)
  const look = () => w.engine.syncWorkerGoal(w.chain(), w.store, entry())
  look()
  assert.equal(goal.phase, 'paused')
  w.engine.locks.locks.get('machine:heavy').waiters[0].since -= 61 * 60_000
  look()
  look()
  assert.equal(w.told.filter(text => text.includes('<relay_worker_lock_wait>')).length, 1)
  assert.match(w.told.at(-1), new RegExp(`${other} .* has waited 61 minutes for the lock "heavy", held by ${one}`))
  await lock(one, 'release')
  assert.match(w.sent.filter(item => item.to === other).at(-1).text, /<relay_lock_granted>/)
  look()
  assert.equal(goal.phase, 'active', 'it holds the lock: it goes on like any other')
  // 7: what the lock cost is in the audit, and in the report.
  const of = kind => w.audit(`lock.${kind}`).map(record => record.detail)
  assert.equal(of('queued')[0].holder, one)
  assert.ok(of('taken').at(-1).waitedMs >= 61 * 60_000)
  assert.equal(typeof of('released')[0].heldMs, 'number')
  assert.equal(chainMetrics({ audit: w.engine.audit(w.chainId, 500).slice().sort((a, b) => a.at.localeCompare(b.at)), sessions: new Map() }).waits.lockQueueMinutes, 61)
  await lock(other, 'release')
  w.engine.dispose()
})

test('10: an option that says something was done, or that the human will do it, is sent back; an answer carries what the plugin sees', async () => {
  const w = world({ features: [feature('F1')] })
  const ask = options => tool(w, 'relay_checkpoint')({ blocker: { kind: 'decision', action: 'DSH 卡住了，怎么办', options, recommend: { option: 1, why: '最快' } } })
  for (const claim of ['我已重启 DSH，继续派工作会话', '我会清理 C 盘', '已完成部署', 'I have restarted DSH', 'I\'ll do it']) {
    const refused = await ask([claim, '先不派'])
    assert.equal(refused.ok, false, claim)
    assert.match(refused.message, /a way to go[\s\S]*「已做完，解除阻塞」/)
  }
  assert.equal(w.chain().blocker ?? null, null)
  for (const way of ['已合并的组保留，只重做 G3', '我来选别的端口', 'I have no preference, take the default']) {
    assert.equal((await ask([way, '先不派'])).ok, true, way)
    w.engine.clearBlocker({ chainId: w.chainId })
  }
  assert.equal((await ask(['重启 DSH 后继续派工作会话', '已有的会话先用着，不重启'])).ok, true)
  w.engine.answerBlocker({ chainId: w.chainId, choice: 0 })
  assert.match(w.told.at(-1), /<relay_blocker_answer>[\s\S]*What the plugin sees now: DSH runs since \d{4}-[\s\S]*GiB free[\s\S]*not what was done: check it/)
  w.engine.dispose()
})

test('11: a card of requirements the baseline lacks offers to hand them over only while the head can take them in', async () => {
  const gaps = { type: 'origin-gaps' }
  assert.deepEqual(buttonsOf({ action: gaps }).map(button => button.act), ['hand', 'dismiss'])
  assert.deepEqual(buttonsOf({ action: { ...gaps, hand: false } }).map(button => button.act), ['dismiss'])
})

test('12: a note is added to the feature\'s notes with who wrote it; a problem given to a feature is in its delegation and its review', async () => {
  const w = cluster({ features: [feature('F1', file('a/x.js')), feature('F2', file('b/x.js'))], groups: [group('one', 'F1'), group('two', 'F2')] })
  await w.launch()
  const [one] = w.results().map(result => result.sessionId)
  await w.checkpoint({ features: [{ id: 'F1', notes: '要一起修 P1' }], problems: [{ what: '金额少了两位', where: 'a/x.js pay()', evidence: '付 100 只记 1' }] })
  w.engine.checkpoint({ agent: w.agentOf(one), chainId: w.chainId, features: [{ id: 'F1', notes: '写到一半' }] })
  assert.match(w.feature('F1').notes, /^\[head [\dT:-]+\] 要一起修 P1\n\[worker worker-1 [\dT:-]+\] 写到一半$/)
  const before = w.feature('F1').notes
  w.engine.checkpoint({ agent: w.agentOf(one), chainId: w.chainId, features: [{ id: 'F1', notes: `${before}\n加了表` }] })
  assert.ok(w.feature('F1').notes.startsWith(before) && w.feature('F1').notes.split('写到一半').length === 2, w.feature('F1').notes)

  // The worker is in its turn: it hears of the problem when that ends.
  await w.checkpoint({ problemDecisions: [{ id: 'P1', verdict: 'feature', feature: 'F1' }] })
  const heard = () => w.sent.filter(item => item.to === one && item.text.includes('<relay_problem_assigned>'))
  assert.equal(heard().length, 0)
  w.idle(one)
  await w.engine.evaluate(w.agentOf(one))
  assert.match(heard()[0].text, /problem P1 to fix with it: 金额少了两位 \(where: a\/x\.js pay\(\)\) \(seen: 付 100 只记 1\)/)
  const review = renderFeatureReviewPrompt({ chain: w.chain(), truthDir: '/t', feature: w.feature('F1'), baseCommit: null })
  assert.match(review, /problem P1 to fix with it: 金额少了两位[\s\S]*one not fixed is a mismatch/)
  assert.doesNotMatch(renderFeatureReviewPrompt({ chain: w.chain(), truthDir: '/t', feature: w.feature('F2'), baseCommit: null }), /problem P1/)
  // Taken back and given to a new worker: it is in the delegation.
  w.engine.reclaimDelegation({ agent: w.agent, chainId: w.chainId, sessionId: one })
  const next = await w.engine.spawn({ agent: w.agent, chainId: w.chainId, features: ['F1'] })
  assert.match(w.sent.filter(item => item.to === next.sessionId)[0].text, /<relay_delegation>[\s\S]*problem P1 to fix with it/)
  w.engine.dispose()
})

test('13: a word for a worker in its turn waits for the turn to end, survives a restart in the record, and says whether it arrived', async () => {
  const w = await two()
  const id = w.results()[0].sessionId
  const say = note => w.engine.continueWorker({ agent: w.agent, chainId: w.chainId, sessionId: id, note })
  const got = () => w.sent.filter(item => item.to === id && item.text.includes('<relay_head_answer>')).map(item => item.text)
  assert.deepEqual([say().sent, say().reason], [false, 'already working'])
  const kept = say('先做 F1 的迁移，别动 b/')
  assert.deepEqual([kept.sent, kept.queued], [false, true])
  assert.equal(w.engine.status()[0].notesWaiting[0].to, id)
  assert.deepEqual(got(), [])
  w.pass('F1') // even one with nothing left to do hears it before it is let go
  w.idle(id)
  await w.engine.evaluate(w.agentOf(id))
  assert.match(got()[0], /先做 F1 的迁移，别动 b\//)
  assert.equal(w.engine.status()[0].notesWaiting.length, 0)
  assert.equal(w.audit('session.note-delivered')[0].detail.to, id)
  w.engine.dispose()
})

test('4: groups go in in the order the head gave, whichever is done first; a pair of groups is said again only for files not said yet', async () => {
  const planned = cluster({ features: [feature('F1', file('a/x.js'))], groups: [group('one', 'F1')] })
  assert.throws(() => planned.engine.proposeCluster({ agent: planned.agent, groups: [group('one', 'F1')], mergeOrder: ['zwei'] }), /by their title, each once; they are: one/)
  planned.engine.dispose()
  const w = await two({ dependsOn: ['F2'] }, { mergeOrder: ['one', 'two'] })
  assert.deepEqual(w.chain().launchPlan.mergeOrder, ['G1', 'G2'])
  w.done('G2', 'two\n')
  w.store.update(w.chainId, chain => { chain.status = 'active' })
  const merged = () => w.results().filter(result => result.merge?.status === 'merged').map(result => result.id)
  await w.engine.mergeForDependents(w.chainId)
  assert.deepEqual(merged(), [], 'G2 is done first and waits for G1')
  w.done('G1', 'one\n')
  await w.engine.mergeForDependents(w.chainId)
  assert.deepEqual(merged(), ['G1', 'G2'])
  assert.match(w.told.at(-1), /G1, G2/, 'in that order')
  w.engine.dispose()
})

test('4: a conflict between two branches is told with what can be done, and once per file', async () => {
  const w = await two()
  const clash = (path, id) => commit(w.tree(id).path, path, `${id}\n`)
  const told = () => w.told.filter(text => text.includes('<relay_conflict_early>'))
  clash('a/x.js', 'G1'); clash('a/x.js', 'G2')
  await w.engine.probeClusterConflicts(w.chainId)
  assert.equal(told().length, 1)
  assert.match(told()[0], /- G1 with G2: a\/x\.js\n[\s\S]*a worker cannot run `git merge` in its sandbox, so you settle/)
  clash('b/x.js', 'G1'); clash('b/x.js', 'G2')
  await w.engine.probeClusterConflicts(w.chainId)
  assert.match(told()[1], /- G1 with G2: b\/x\.js \(and 1 you were told of\)/)
  commit(w.tree('G2').path, 'b/x.js', 'again\n')
  await w.engine.probeClusterConflicts(w.chainId)
  assert.equal(told().length, 2)
  assert.deepEqual(w.chain().earlyConflicts[0].files.sort(), ['a/x.js', 'b/x.js'])
  w.engine.dispose()
})

test('8: a group that never opened is waited for until its features pass in the workspace', async () => {
  const w = await two()
  w.store.update(w.chainId, (chain) => { chain.launchPlan.results[0] = { id: 'G1', launched: false, error: 'no space' } })
  w.store.patchFeatures(w.chainId, [{ id: 'F1', assignedSessionId: null }])
  await w.checkpoint({ hold: [{ id: 'F3', until: { group: 'G1' }, why: '等合并' }] })
  assert.equal(w.engine.settleHolds(w.chainId), false)
  w.pass('F1')
  assert.equal(w.engine.settleHolds(w.chainId), true)
  w.engine.dispose()
})

test('12: notes sent back with something added are not written twice, and a running note grows in place', async () => {
  const { joinNote } = await import('../../lib/engine.js')
  const plain = notes => notes.replace(/ \d{4}-[\dT:-]+\]/g, ']')
  const one = joinNote('', '写了 a', 'head')
  assert.equal(plain(joinNote(one, '写了 a，写了 b', 'head')), '[head] 写了 a，写了 b')
  const two = joinNote(one, '接着做', 'worker 1234')
  assert.equal(plain(joinNote(two, `${one}\n又做了 c`, 'head')), '[head] 写了 a\n[worker 1234] 接着做\n[head] 又做了 c')
  assert.equal(joinNote(two, two, 'head'), two)
})

test('13: a word kept for a worker waits while the chain is paused, and does not keep a worker that is not loaded', async () => {
  const w = await two()
  const id = w.results()[0].sessionId
  w.engine.continueWorker({ agent: w.agent, chainId: w.chainId, sessionId: id, note: '先做迁移' })
  const got = () => w.sent.filter(item => item.to === id && item.text.includes('<relay_head_answer>')).length
  w.store.update(w.chainId, (chain) => { chain.status = 'paused' })
  w.idle(id)
  await w.engine.evaluate(w.agentOf(id))
  assert.equal(got(), 0)
  w.store.update(w.chainId, (chain) => { chain.status = 'active' })
  w.host.records.delete(id)
  w.engine.reclaimDelegation({ agent: w.agent, chainId: w.chainId, sessionId: id })
  const entry = w.chain().sessions.find(session => session.sessionId === id)
  if (entry.retiredAt == null) w.engine.retireIdleWorker(w.chain(), w.store, entry)
  assert.equal(typeof w.chain().sessions.find(session => session.sessionId === id).retiredAt, 'string')
  assert.deepEqual(w.chain().untold ?? [], [])
  w.engine.dispose()
})

test('13: a word held back by a pause goes to a worker with nothing left to do once the chain is resumed', async () => {
  const w = await two()
  const id = w.results()[0].sessionId
  w.engine.continueWorker({ agent: w.agent, chainId: w.chainId, sessionId: id, note: '先做迁移' })
  const got = () => w.sent.filter(item => item.to === id && item.text.includes('<relay_head_answer>')).length
  w.engine.setPaused({ chainId: w.chainId, paused: true })
  w.pass('F1')
  w.idle(id)
  await w.engine.evaluate(w.agentOf(id))
  assert.equal(got(), 0)
  w.engine.setPaused({ chainId: w.chainId, paused: false })
  assert.ok(await until(() => got() === 1))
  w.engine.dispose()
})

test('8: a hold for a group does not count the features of one already merged, or never opened, before it', async () => {
  const w = await two({}, { mergeOrder: ['one', 'two'] })
  w.store.patchFeatures(w.chainId, [{ id: 'F1', assignedSessionId: null }])
  const hold = () => w.checkpoint({ hold: [{ id: 'F1', until: { group: 'G2' }, why: '等 G2 的接口' }] })
  await assert.rejects(hold(), /waits for F1 itself/, 'G1 has to go in first, with F1')
  w.store.update(w.chainId, (chain) => { chain.launchPlan.results[0].merge = { status: 'merged', commit: 'x' } })
  await hold()
  assert.deepEqual(Object.keys(w.chain().holds), ['F1'])
  w.engine.dispose()
})
