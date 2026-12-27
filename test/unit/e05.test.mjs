// E05a (H05): after a DSH restart nobody opens the sessions of a chain at work, and DSH loads only those whose turn it
// cut. The plugin loads the head and its workers not retired through sessionController.resolveAgent and their goals go
// on; a load that fails leaves a to-do with the Host's reason and what to press; the panel's 「继续」 on a worker that is
// not loaded loads it first instead of answering `not loaded`.
import assert from 'node:assert/strict'
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import * as plugin from '../../index.js'
import { createHost } from '../host.mjs'
import { waitingItems } from '../../lib/inbox.js'
import { BASE_CONFIG, chainWorld, feature, pressureService, settle, texts, usageService, workspace } from './relay-world.mjs'

/** Wait for the trial verify run the freeze started, then run s1 idle. */
async function ready(world) {
  for (const at = Date.now(); Date.now() - at < 30000 && world.chain().greenBeforeWork == null;) await new Promise(resolve => setTimeout(resolve, 50))
  assert.notEqual(world.chain().greenBeforeWork ?? null, null, 'the trial verify run settled')
  await settle(3)
  const drive = world.host.drive('s1')
  for (let at = 0; at < 10 && drive.agent.status !== 'idle'; at += 1) {
    drive.step({ text: 'done' })
    await drive.endTurn()
    await settle(3)
  }
}

/** Wait until `test` holds (the plugin's loads and looks run on timers). */
async function until(test, what, ms = 8000) {
  for (const at = Date.now(); Date.now() - at < ms;) {
    if (test()) return
    await new Promise(resolve => setTimeout(resolve, 50))
  }
  assert.fail(`timed out waiting for ${what}`)
}

/** The host process ends and starts again over the same data; the plugin is loaded again and nobody opens a session. */
function restart(world, options) {
  const host = world.host.restart(options)
  const { store } = host.engine.findChain(world.chainId)
  return { ...world, host, engine: host.engine, store, chain: () => store.readChain(world.chainId) }
}

const goalOf = (world, id) => world.host.services.goals.get(world.host.drive(id).agent)
const audit = (world, kind) => world.store.readAudit(world.chainId, 1000).filter(record => record.kind === kind)
const todos = world => waitingItems(world.engine.status(), { detail: chainId => world.engine.detail(chainId), headGone: () => false, resumeOf: () => null, canSay: () => true })

async function withWorker(world, more = {}) {
  const spawned = await world.host.callTool('s1', 'relay_spawn', { features: ['F001'], ...more })
  assert.notEqual(spawned.ok, false, JSON.stringify(spawned))
  await settle(3)
  const worker = world.chain().sessions.find(entry => entry.parentSessionId === 's1')?.sessionId
  assert.equal(typeof worker, 'string', 'a worker was opened')
  return worker
}

test('H05: after a restart the head nobody opens is loaded and its goal goes on', async (t) => {
  const before = await chainWorld()
  t.after(() => before.host.dispose())
  await ready(before)
  const world = restart(before)
  t.after(() => world.host.dispose())
  await until(() => world.host.drive('s1') !== undefined, 'the head is loaded')
  await until(() => goalOf(world, 's1')?.activation === 'armed', 'the head goal is re-armed')
  assert.equal(goalOf(world, 's1').phase, 'active')
  assert.equal(audit(world, 'session.revived').at(-1)?.detail?.role, 'head')
  assert.equal(world.chain().blocker ?? null, null)
})

test('H05: after a restart a worker not retired is loaded and its goal goes on; a retired one is not', async (t) => {
  const before = await chainWorld()
  t.after(() => before.host.dispose())
  await ready(before)
  const worker = await withWorker(before)
  before.host.open({ id: 'old-worker', cwd: before.cwd })
  before.store.update(before.chainId, (record) => {
    record.sessions.push({ ...record.sessions.find(entry => entry.sessionId === worker), sessionId: 'old-worker', retiredAt: new Date().toISOString(), retireReason: 'returned' })
  })
  const world = restart(before)
  t.after(() => world.host.dispose())
  await until(() => world.host.drive(worker) !== undefined, 'the worker is loaded')
  await until(() => goalOf(world, worker)?.activation === 'armed', 'the worker goal is re-armed')
  assert.equal(goalOf(world, worker).phase, 'active')
  assert.ok(audit(world, 'session.revived').some(record => record.detail?.sessionId === worker && record.detail.role === 'worker'))
  assert.equal(world.host.drive('old-worker'), undefined, 'a retired worker stays unloaded')
})

const words = (id, text) => ({ id, role: 'user', content: [{ type: 'text', text }], source: { kind: 'user' } })

test('#5: what a person said while a turn ran is taken up after a restart, once and in order, and the goal goes on', async (t) => {
  const before = await chainWorld()
  t.after(() => before.host.dispose())
  await ready(before)
  const worker = await withWorker(before)
  const running = (drive) => { if (!drive.turnActive) drive.step(); assert.equal(drive.agent.status, 'running') }
  before.host.say('s1', 'go')
  running(before.host.drive('s1'))
  before.host.drive('s1').agent.followup(words('w1', 'first the README'))
  before.host.drive('s1').agent.followup(words('w2', 'then the tests'))
  if (before.host.drive(worker).agent.status === 'idle') before.host.say(worker, 'go')
  running(before.host.drive(worker))
  // A word meant for the turn under way, which never came to its next step.
  before.host.drive(worker).agent.steer(words('w3', 'use tabs'))
  const world = restart(before)
  t.after(() => world.host.dispose())
  for (const [id, ids] of [['s1', ['w1', 'w2']], [worker, ['w3']]]) {
    await until(() => world.host.drive(id)?.agent.status === 'running', `${id} starts on what was queued`)
    const drive = world.host.drive(id)
    assert.deepEqual([...drive.agent.inbox.nextTurn, ...drive.agent.inbox.nextStep].map(message => message.id), ids)
    assert.equal(audit(world, 'session.queue-started').filter(record => record.detail.sessionId === id).length, 1)
    drive.step()
    await drive.endTurn()
    await until(() => goalOf(world, id)?.activation === 'armed', `the goal of ${id} is re-armed`)
  }
})

test('#5: a session a person stopped, and one of a paused chain, keep what was queued without starting', async (t) => {
  const before = await chainWorld()
  t.after(() => before.host.dispose())
  await ready(before)
  before.store.update(before.chainId, (record) => { record.sessions.find(entry => entry.sessionId === 's1').userInterruptedAt = new Date().toISOString() })
  before.host.drive('s1').agent.inbox.nextTurn.push(words('w1', 'later'))
  const stopped = restart(before)
  await until(() => stopped.host.drive('s1') !== undefined, 'the head is loaded')
  await new Promise(resolve => setTimeout(resolve, 2500))
  assert.equal(stopped.host.drive('s1').agent.status, 'idle')
  stopped.store.update(stopped.chainId, (record) => {
    delete record.sessions.find(entry => entry.sessionId === 's1').userInterruptedAt
    record.status = 'paused'
  })
  const paused = restart(stopped)
  t.after(() => paused.host.dispose())
  paused.host.open({ id: 's1', cwd: before.cwd })
  await new Promise(resolve => setTimeout(resolve, 2500))
  assert.equal(paused.host.drive('s1').agent.status, 'idle')
  assert.deepEqual(paused.host.drive('s1').agent.inbox.nextTurn.map(message => message.id), ['w1'])
  assert.equal(audit(paused, 'session.queue-started').length, 0)
})

test('H05: a head that cannot be loaded leaves a to-do with the Host\'s reason and the press; clearing it loads it again', async (t) => {
  const before = await chainWorld()
  t.after(() => before.host.dispose())
  await ready(before)
  const kept = before.host.stored.get('s1')
  before.host.stored.delete('s1')
  const world = restart(before)
  t.after(() => world.host.dispose())
  await until(() => world.chain().blocker != null, 'a blocker for the failed load')
  const blocker = world.chain().blocker
  assert.equal(blocker.kind, 'external')
  assert.match(blocker.action, /session\/not-found/, 'the Host\'s reason')
  assert.match(blocker.action, /「已做完，解除阻塞」/, 'what to press')
  const todo = todos(world).find(item => item.kind === 'blocker')
  assert.ok(todo, 'the panel and the Feishu bot list it')
  assert.match(todo.text, /没能恢复链头会话 s1/)
  assert.equal(audit(world, 'session.revive-failed').at(-1)?.detail?.sessionId, 's1')
  world.host.stored.set('s1', kept)
  world.engine.clearBlocker({ chainId: world.chainId, workers: false })
  await until(() => world.host.drive('s1') !== undefined, 'the head is loaded after the clear')
  assert.equal(audit(world, 'session.revived').at(-1)?.detail?.sessionId, 's1')
  // It takes up the <relay_blocker_cleared> it was told; the goal goes on once that turn is over.
  const drive = world.host.drive('s1')
  await until(() => drive.agent.status !== 'idle', 'the head takes up the notice')
  drive.step({ text: 'going on' })
  await drive.endTurn()
  await until(() => goalOf(world, 's1')?.activation === 'armed', 'the head goal goes on')
})

test('H05: a worker that cannot be loaded gets its own to-do with the reason', async (t) => {
  const before = await chainWorld()
  t.after(() => before.host.dispose())
  await ready(before)
  const worker = await withWorker(before)
  before.store.update(before.chainId, (record) => { record.tokenMarks = { ...record.tokenMarks, [worker]: { tokens: 1000 } } }) // it was at work
  before.host.stored.delete(worker)
  const world = restart(before)
  t.after(() => world.host.dispose())
  await until(() => world.chain().sessions.find(entry => entry.sessionId === worker)?.blocker != null, 'the worker\'s blocker')
  const own = world.chain().sessions.find(entry => entry.sessionId === worker).blocker
  assert.equal(own.kind, 'external')
  assert.match(own.action, /没能恢复工作会话/)
  assert.match(own.action, /session\/not-found/)
  assert.ok(todos(world).some(item => item.kind === 'blocker' && item.text.includes(worker.slice(0, 8))), 'listed as a to-do')
})

test('#3: a worker DSH stopped before it saved, and that never asked the model, is replaced by a new one without a to-do', async (t) => {
  const before = await chainWorld()
  t.after(() => before.host.dispose())
  await ready(before)
  const worker = await withWorker(before, { agentPreset: 'ptc', note: 'mind the edge' })
  assert.equal(before.chain().tokenMarks?.[worker], undefined, 'it never asked the model')
  before.host.stored.delete(worker)
  const world = restart(before)
  t.after(() => world.host.dispose())
  const owner = () => world.store.readFeatures(world.chainId).features.find(item => item.id === 'F001').assignedSessionId
  await until(() => typeof owner() === 'string' && owner() !== worker, 'F001 to go to a new worker', 30000)
  const workers = world.chain().sessions.filter(entry => entry.role === 'worker')
  assert.deepEqual(workers.map(entry => [entry.sessionId, entry.blocker ?? null]), [[owner(), null]], 'the lost one is no worker of the chain')
  assert.deepEqual(audit(world, 'delegation.created').at(-1).detail.childSessionId, owner(), 'it got the brief')
  assert.deepEqual(audit(world, 'delegation.created').map(({ detail }) => [detail.agentPreset, detail.note]), [['ptc', 'mind the edge'], ['ptc', 'mind the edge']])
  assert.deepEqual(audit(world, 'worker.lost').map(record => record.detail), [{ sessionId: worker, features: ['F001'] }])
  assert.equal(audit(world, 'blocker.set').length, 0)
  assert.equal(world.chain().delegationQueue, undefined)
})

// ---- E05b: reviews, the final run and a rejection across a restart -------------------------------------------------

/**
 * DSH's native subagents, as the plugin opens reviewers: the child's session is marked origin=subagent, so after a
 * restart sessionController.resolveAgent refuses it (session/agent-busy) and it never comes back. `end(id)` ends a
 * child's activation as its last turn ending does.
 */
function nativeSubagents() {
  const children = new Map()
  const service = {
    host: undefined,
    children,
    async startActivation({ childId, prompt, cwd }) {
      service.host.open({ id: childId, cwd, origin: 'subagent' })
      service.host.drive(childId).agent.followup({ id: `spawn-${childId}`, role: 'user', content: prompt, source: { kind: 'user' } })
      let end
      const result = new Promise((resolve) => { end = resolve })
      children.set(childId, { end })
      return { result, dispose: () => {} }
    },
    end(id, stopReason = 'completed') { children.get(id)?.end({ stopReason }) },
  }
  return service
}

/** A chain world whose reviewers are native subagents; `restart` keeps the service pointed at the new host. */
async function reviewWorld(config = {}) {
  const subagents = nativeSubagents()
  const world = await chainWorld({ config: { independentReview: true, ...config }, services: { subagents } })
  subagents.host = world.host
  return { ...world, subagents }
}

function restartReviewWorld(world, options) {
  const next = restart(world, options)
  world.subagents.host = next.host
  return { ...next, subagents: world.subagents }
}

/** Pass every feature, as the head does, and have it call relay_finish. */
async function passAll(world) {
  for (const id of ['F001', 'F002']) {
    const result = await world.host.callTool('s1', 'relay_checkpoint', { features: [{ id, passes: true, evidence: `ran node check.js for ${id}: exit 0`, coverage: 'full' }] })
    assert.notEqual(result.ok, false, JSON.stringify(result))
  }
}

/**
 * A reviewer the plugin opened as a separate session (beside a head that drives its goal) is DSH's native child on the
 * real host when the head is idle; marked so, it does not come back after the restart either.
 */
function asNative(world, sessionId) {
  world.host.stored.get(sessionId).header.origin = 'subagent'
  return sessionId
}

const reviewOf = world => world.chain().review ?? {}
const finalVerdicts = { verdicts: [{ id: 'F001', verdict: 'match', evidence: 'check.js:1' }, { id: 'F002', verdict: 'match', evidence: 'check.js:1' }], requirementsCheck: 'PLAN.md asks to do the features one by one: F001 and F002 are both in the list, each read in check.js', summary: 'the delivery matches the plan' }

test('H05 restart-review final: a final review open when DSH restarts is opened again and its verdict settles the chain', async (t) => {
  const before = await reviewWorld()
  t.after(() => before.host.dispose())
  await ready(before)
  await passAll(before)
  void before.host.callTool('s1', 'relay_finish', { evidence: 'every feature passes' })
  await until(() => typeof reviewOf(before).sessionId === 'string' && before.subagents.children.has(reviewOf(before).sessionId), 'a native final reviewer', 30000)
  const lost = reviewOf(before).sessionId
  const world = restartReviewWorld(before)
  t.after(() => world.host.dispose())
  await until(() => typeof reviewOf(world).sessionId === 'string' && reviewOf(world).sessionId !== lost && world.host.drive(reviewOf(world).sessionId) !== undefined, 'the review is opened again', 30000)
  assert.ok(audit(world, 'review.resumed').length > 0, 'the audit says it was opened again')
  assert.equal(world.chain().sessions.find(entry => entry.sessionId === lost)?.retiredAt != null, true, 'the lost reviewer is retired')
  const submitted = await world.host.callTool(reviewOf(world).sessionId, 'relay_review', finalVerdicts)
  assert.notEqual(submitted.ok, false, JSON.stringify(submitted))
  await until(() => ['awaiting_acceptance', 'done'].includes(world.chain().status), 'the chain settles after the verdict', 30000)
})

test('H05 #124 7.3: a final reviewer that ends while the task files are changed is opened again once that is settled', async (t) => {
  const world = await reviewWorld()
  t.after(() => world.host.dispose())
  await ready(world)
  await passAll(world)
  void world.host.callTool('s1', 'relay_finish', { evidence: 'every feature passes' })
  await until(() => typeof reviewOf(world).sessionId === 'string' && world.subagents.children.has(reviewOf(world).sessionId), 'a native final reviewer', 30000)
  const lost = reviewOf(world).sessionId
  appendFileSync(join(world.dir, 'PLAN.md'), '\nOne more line, typed by hand.\n')
  world.host.say('s1', 'I added a line to the plan')
  world.drive.step({ text: 'noted' })
  await world.drive.endTurn()
  await settle(3)
  assert.deepEqual(world.engine.guard.tamperOf(world.chainId)?.files, ['PLAN.md'], 'the change is caught')
  // The native reviewer's last turn ends meanwhile, and DSH lets its child go.
  world.subagents.end(lost)
  world.host.unload(lost)
  await settle(5)
  world.engine.resolveTamper({ chainId: world.chainId, action: 'restore' })
  await until(() => typeof reviewOf(world).sessionId === 'string' && reviewOf(world).sessionId !== lost && world.host.drive(reviewOf(world).sessionId) !== undefined, 'the review is opened again', 30000)
  assert.equal(world.chain().status, 'reviewing')
  const submitted = await world.host.callTool(reviewOf(world).sessionId, 'relay_review', finalVerdicts)
  assert.notEqual(submitted.ok, false, JSON.stringify(submitted))
  await until(() => ['awaiting_acceptance', 'done'].includes(world.chain().status), 'the chain settles after the verdict', 30000)
})

test('H05 restart-final after review: a final run cut by the restart runs again by itself and the chain settles', async (t) => {
  const before = await reviewWorld()
  t.after(() => before.host.dispose())
  await ready(before)
  await passAll(before)
  // The final run after the review is still going when DSH stops.
  const run = before.engine.finishVerified.bind(before.engine)
  before.engine.finishVerified = input => (input.afterReview ? new Promise(() => {}) : run(input))
  void before.host.callTool('s1', 'relay_finish', { evidence: 'every feature passes' })
  await until(() => typeof reviewOf(before).sessionId === 'string' && before.host.drive(reviewOf(before).sessionId) !== undefined, 'a final reviewer', 30000)
  const submitted = await before.host.callTool(reviewOf(before).sessionId, 'relay_review', finalVerdicts)
  assert.notEqual(submitted.ok, false, JSON.stringify(submitted))
  await until(() => reviewOf(before).outcome === 'passed', 'the review passed')
  assert.equal(before.chain().status, 'reviewing', 'the final run is going on')
  const world = restartReviewWorld(before)
  t.after(() => world.host.dispose())
  await until(() => ['awaiting_acceptance', 'done'].includes(world.chain().status), 'the final run runs again and the chain settles', 30000)
})

test('H05 restart-final without review: a final run cut by the restart leaves the head going on to finish again', async (t) => {
  const before = await chainWorld()
  t.after(() => before.host.dispose())
  await ready(before)
  await passAll(before)
  before.engine.finishVerified = () => new Promise(() => {})
  before.engine.config.finishReplyMs = 1
  const replied = await before.host.callTool('s1', 'relay_finish', { evidence: 'every feature passes' })
  assert.equal(replied.status, 'finishing', JSON.stringify(replied))
  const world = restart(before)
  t.after(() => world.host.dispose())
  await until(() => world.host.drive('s1') !== undefined, 'the head is loaded')
  const drive = world.host.drive('s1')
  // The head does what it is told: it calls relay_finish when its prompt says so.
  for (const at = Date.now(); Date.now() - at < 20000 && !['awaiting_acceptance', 'done'].includes(world.chain().status);) {
    if (drive.agent.status !== 'idle') {
      const seen = texts(drive.step({ text: 'reading' }))
      if (/relay_finish_ready/.test(seen)) await world.host.callTool('s1', 'relay_finish', { evidence: 'every feature passes' })
      if (drive.turnActive) await drive.endTurn()
    } else world.host.goalRound('s1')
    await new Promise(resolve => setTimeout(resolve, 100))
  }
  assert.ok(['awaiting_acceptance', 'done'].includes(world.chain().status), `the chain settles (${world.chain().status}; audit ${audit(world, 'chain.done').length})`)
})

test('H05 restart-reject: a delivery rejected after a restart, with the head not loaded: the reason is kept as untold and reaches the head', async (t) => {
  const before = await chainWorld({ config: { requireHumanFinish: true } })
  t.after(() => before.host.dispose())
  await ready(before)
  await passAll(before)
  const finished = await before.host.callTool('s1', 'relay_finish', { evidence: 'every feature passes' })
  assert.equal(before.chain().status, 'awaiting_acceptance', JSON.stringify(finished))
  const world = restart(before)
  t.after(() => world.host.dispose())
  await settle(5)
  const reason = 'the export button writes an empty file'
  // Kept while the head is not there to hear it.
  const unload = world.engine.reviveSession.bind(world.engine)
  let held = true
  world.engine.reviveSession = (...args) => (held ? Promise.resolve({ ok: false, reason: 'held by the test' }) : unload(...args))
  world.engine.rejectChain({ chainId: world.chainId, reason })
  assert.equal(world.chain().status, 'active')
  assert.ok((world.chain().untold ?? []).some(item => item.to === 'head' && item.text.includes(reason)), 'the reason is kept as untold')
  held = false
  world.engine.reviveSessions(world.chainId)
  await until(() => world.host.drive('s1') !== undefined, 'the head is loaded')
  const drive = world.host.drive('s1')
  await until(() => drive.agent.status !== 'idle' || world.host.goalRound('s1'), 'the head gets a turn')
  const first = texts(drive.step({ text: 'reading' }))
  assert.match(first, new RegExp(reason), 'the head hears the reason first')
  assert.doesNotMatch(first, /relay_finish_ready/, 'and is not told to finish the same code again')
  await until(() => (world.chain().untold ?? []).length === 0, 'nothing is left untold')
})

test('H05 restart-review feature: a feature review open when DSH restarts is opened again and takes its verdict', async (t) => {
  const before = await reviewWorld({ featureReview: true })
  t.after(() => before.host.dispose())
  await ready(before)
  const passed = await before.host.callTool('s1', 'relay_checkpoint', { features: [{ id: 'F001', passes: true, evidence: 'ran node check.js for F001: exit 0', coverage: 'full' }] })
  assert.notEqual(passed.ok, false, JSON.stringify(passed))
  const reviewerOf = world => world.chain().sessions.find(entry => entry.featureReview === 'F001' && entry.retiredAt == null)?.sessionId
  await until(() => reviewerOf(before) !== undefined, 'a feature reviewer', 15000)
  const lost = asNative(before, reviewerOf(before))
  const world = restartReviewWorld(before)
  t.after(() => world.host.dispose())
  await until(() => { const id = reviewerOf(world); return id !== undefined && id !== lost && world.host.drive(id) !== undefined }, 'the feature review is opened again', 30000)
  const reviewer = reviewerOf(world)
  const submitted = await world.host.callTool(reviewer, 'relay_review', { verdicts: [{ id: 'F001', verdict: 'match', evidence: 'check.js:1 exits 0', setup: { data: 'real', peer: 'real' } }], summary: 'matches' })
  assert.notEqual(submitted.ok, false, JSON.stringify(submitted))
  await until(() => (world.chain().reviewsOwed ?? []).length === 0, 'no review is owed any more', 15000)
  assert.equal(world.store.readFeatures(world.chainId).features.find(item => item.id === 'F001').passes, true, 'F001 still passes')
})

/** A chain started on a source baseline: its freeze runs the mapping review, whose reviewer is a native subagent. */
async function sourcedWorld() {
  const subagents = nativeSubagents()
  const host = createHost({ plugin, config: { ...BASE_CONFIG, independentReview: true }, services: { subagents, sessionProjections: usageService().service, tokenMeter: pressureService().service } })
  subagents.host = host
  const cwd = workspace()
  mkdirSync(join(cwd, '.relay', 'sets'), { recursive: true })
  writeFileSync(join(cwd, '.relay', 'sets', 'demo.md'), '- [S1] first thing\n  do the first thing\n  bar: it is done\n- [S2] second thing\n  do the second thing\n  bar: it is done\n')
  const drive = host.open({ id: 's1', cwd })
  host.say('s1', 'start a chain')
  drive.step()
  const started = await host.callTool('s1', 'relay_start', { objective: 'ship the thing', sources: '.relay/sets/demo.md' })
  assert.equal(started.ok, true, JSON.stringify(started))
  const chainId = started.chainId
  const { store } = host.engine.findChain(chainId)
  const dir = join(store.truthDir, chainId)
  const doc = JSON.parse(readFileSync(join(dir, 'features.json'), 'utf8'))
  writeFileSync(join(dir, 'features.json'), JSON.stringify({ ...doc, verifyFull: 'node check.js', features: [feature('F001', { sources: ['S1'] }), feature('F002', { sources: ['S2'] })] }, null, 2))
  writeFileSync(join(dir, 'PLAN.md'), '# Plan\n\nDo the features one by one.\n')
  const froze = await host.callTool('s1', 'relay_checkpoint', { note: 'freeze the list' })
  assert.equal(froze.mappingReview?.status, 'running', JSON.stringify(froze))
  await drive.endTurn()
  return { host, drive, cwd, chainId, store, dir, engine: host.engine, subagents, chain: () => store.readChain(chainId) }
}

test('H05 restart-review mapping: a mapping review open when DSH restarts is opened again and its verdict freezes the list, also when DSH publishes its session services late', async (t) => {
  const before = await sourcedWorld()
  t.after(() => before.host.dispose())
  const mapping = world => world.chain().mappingReview ?? {}
  await until(() => typeof mapping(before).sessionId === 'string', 'a mapping reviewer', 15000)
  const lost = asNative(before, mapping(before).sessionId)
  // As on the real host: sessionController and subagents come after the plugin started.
  const world = restartReviewWorld(before, { hold: ['sessionController', 'subagents'] })
  t.after(() => world.host.dispose())
  await new Promise(resolve => setTimeout(resolve, 1500))
  assert.notEqual(mapping(world).status, 'skipped', 'not skipped for want of a way to open a session')
  world.host.publish('sessionController')
  world.host.publish('subagents')
  await until(() => typeof mapping(world).sessionId === 'string' && mapping(world).sessionId !== lost && world.host.drive(mapping(world).sessionId) !== undefined, 'the mapping review is opened again', 30000)
  const submitted = await world.host.callTool(mapping(world).sessionId, 'relay_review', { verdicts: [{ id: 'F001', verdict: 'match' }, { id: 'F002', verdict: 'match' }], summary: 'each feature carries its item' })
  assert.notEqual(submitted.ok, false, JSON.stringify(submitted))
  await until(() => mapping(world).status === 'passed', 'the mapping review passed', 15000)
})

test('H05: the panel\'s 「继续」 on a worker that is not loaded loads it and sends the prompt, not `not loaded`', async (t) => {
  const world = await chainWorld()
  t.after(() => world.host.dispose())
  await ready(world)
  const worker = await withWorker(world)
  const drive = world.host.drive(worker)
  for (let at = 0; at < 10 && drive.agent.status !== 'idle'; at += 1) {
    drive.step({ text: 'done' })
    await drive.endTurn()
    await settle(3)
  }
  world.host.unload(worker)
  assert.equal(world.host.drive(worker), undefined)
  const result = await world.host.remote.continueWorker(world.chainId, worker)
  assert.notEqual(result.reason, 'not loaded in the DSH Host')
  assert.equal(result.sent, true, JSON.stringify(result))
  assert.notEqual(world.host.drive(worker), undefined, 'the worker is loaded')
})
