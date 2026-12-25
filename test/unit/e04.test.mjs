// E04a (H07, M19): DSH's round driver stops a session's goal after a model error, an output cut at max-tokens, or a
// person's stop, and queues no next round after that. The plugin resumes it (after the backoff for an error, at once for
// max-tokens, after the person's next turn for a stop), or raises a blocker the panel and Feishu show as a to-do; a
// stopped session is not woken by the plugin's notices.
// E04b (H07): a goal the model marked complete while work is open is rebuilt; a worker's goal out of rounds gets more,
// or its features go back to the head; 「继续」 puts a worker's goal back to work. The prompts say not to mark it complete.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { execFileSync } from 'node:child_process'
import { handleApprovalRequest } from '../../lib/head-approval.js'
import { waitingItems } from '../../lib/inbox.js'
import { chainWorld, feature, settle, texts } from './relay-world.mjs'

/** Wait for the trial verify run the freeze started (it notifies the head and starts a turn), then run s1 idle. */
async function ready(world) {
  for (const at = Date.now(); Date.now() - at < 30000 && world.chain().greenBeforeWork == null;) await new Promise(resolve => setTimeout(resolve, 50))
  assert.notEqual(world.chain().greenBeforeWork ?? null, null, 'the trial verify run settled')
  await settle(3)
  await drain(world)
}

/** Run a session's turns until it is idle. */
async function drain(world, id = 's1') {
  const drive = world.host.drive(id)
  for (let at = 0; at < 10 && drive.agent.status !== 'idle'; at += 1) {
    drive.step({ text: 'done' })
    await drive.endTurn()
    await settle(3)
  }
}

const goalOf = (world, id = 's1') => world.host.services.goals.get(world.host.drive(id).agent)
const audit = (world, kind) => world.store.readAudit(world.chainId, 1000).filter(record => record.kind === kind)

/** A goal round that ends the way `reason` says; the round driver disarms the goal as DSH's does on those ends. */
async function failedRound(world, reason, id = 's1') {
  const drive = world.host.drive(id)
  if (drive.agent.status === 'idle') assert.equal(world.host.goalRound(id), true, 'a goal round starts')
  drive.step({ text: 'working' })
  world.host.services.goals.disarm(drive.agent)
  await drive.endTurn({ reason })
  await settle(3)
}

/** The plugin looks at an idle session again, as a timer or the next idle does. */
async function look(world, id = 's1') {
  world.engine.statsFor(id).lastEvaluatedAt = 0
  await world.engine.evaluate(world.host.drive(id).agent)
  await settle(3)
}

/** The backoff the plugin waits for has passed. */
const backdate = (world, minutes, id = 's1') => { world.engine.statsFor(id).driverStop.at -= minutes * 60_000 + 1000 }

/** What the panel and the Feishu bot list for a human, as lib/feishu-service.js scans it. */
const todos = world => waitingItems(world.engine.status(), {
  detail: chainId => world.engine.detail(chainId),
  headGone: () => false,
  resumeOf: () => null,
  canSay: () => true,
})

const serverError = { kind: 'error', error: { code: 'SERVER', message: '503 the provider is overloaded' } }

test('H07: a model error ends the head\'s turn: its goal goes on after the backoff, not before, and no blocker', async (t) => {
  const world = await chainWorld()
  t.after(() => world.host.dispose())
  await ready(world)
  await failedRound(world, serverError)
  assert.equal(goalOf(world).activation, 'disarmed', 'not at once: the host already retried the request')
  await look(world)
  assert.equal(goalOf(world).activation, 'disarmed', 'still waiting for the backoff')
  assert.equal(world.chain().blocker ?? null, null)
  assert.ok(world.engine.timers.has('s1'), 'a look is scheduled for when the backoff ends')
  backdate(world, 1)
  await look(world)
  assert.equal(goalOf(world).phase, 'active')
  assert.equal(goalOf(world).activation, 'armed', 'the goal goes on after the backoff')
  const resumed = audit(world, 'goal.resumed').at(-1)
  assert.equal(resumed?.detail?.why, 'error')
  assert.equal(resumed?.detail?.code, 'SERVER')
  assert.equal(world.chain().blocker ?? null, null, 'a retried error raises no blocker')
})

test('H07: a notice that comes during the backoff does not wake the head; it goes in once the goal is resumed', async (t) => {
  const world = await chainWorld()
  t.after(() => world.host.dispose())
  await ready(world)
  await failedRound(world, serverError)
  const agent = world.drive.agent
  assert.equal(world.engine.notifySession('s1', '<relay_worker_report>\nF002 passed\n</relay_worker_report>'), true, 'the notice is kept')
  await settle(3)
  world.engine.flushNotices('s1')
  await look(world)
  assert.equal(agent.status, 'idle', 'nothing asks the model during the backoff')
  assert.equal(agent.inbox.nextTurn.length, 0, 'no follow-up queued')
  assert.equal(goalOf(world).activation, 'disarmed')
  backdate(world, 1)
  await look(world)
  assert.equal(goalOf(world).activation, 'armed', 'the goal goes on after the backoff')
  world.engine.flushNotices('s1')
  await settle(3)
  const first = world.drive.step({ text: 'going on' })
  await settle(3)
  const second = world.drive.step({ text: 'read the report' })
  assert.match(texts([...first, ...second]), /F002 passed/, 'the held notice goes in after the resume')
})

test('H07: more failed turns in a row than the retries wait for a human: a blocker the panel and Feishu list', async (t) => {
  const world = await chainWorld()
  t.after(() => world.host.dispose())
  await ready(world)
  const waits = [1, 2, 5, 15]
  for (let attempt = 1; attempt <= waits.length; attempt += 1) {
    await failedRound(world, serverError)
    await look(world)
    assert.equal(goalOf(world).activation, 'disarmed', `attempt ${attempt} waits first`)
    backdate(world, waits[attempt - 1])
    await look(world)
    assert.equal(goalOf(world).activation, 'armed', `attempt ${attempt} goes on after ${waits[attempt - 1]} minutes`)
    assert.equal(audit(world, 'goal.resumed').at(-1)?.detail?.attempt, attempt)
  }
  await failedRound(world, serverError)
  await look(world)
  const blocker = world.chain().blocker
  assert.equal(blocker?.kind, 'external', 'one failure more waits for a human')
  assert.match(blocker.action, /连续 5 轮报错/)
  assert.match(blocker.action, /解除阻塞/)
  assert.equal(world.chain().status, 'paused')
  assert.ok(todos(world).some(item => item.kind === 'blocker' && /连续 5 轮报错/.test(item.text)), 'the panel and Feishu list it')
  assert.equal(audit(world, 'driver.failed').at(-1)?.detail?.fatal, false)
  // The human clears it: the goal goes on.
  world.engine.clearBlocker({ chainId: world.chainId })
  await settle(3)
  await drain(world)
  await look(world)
  assert.equal(world.chain().status, 'active')
  assert.equal(goalOf(world).phase, 'active')
  assert.equal(goalOf(world).activation, 'armed', 'clearing the blocker lets the goal go on')
})

test('H07: a balance error waits for a human at once: an external blocker, a to-do, and the goal goes on once cleared', async (t) => {
  const world = await chainWorld()
  t.after(() => world.host.dispose())
  await ready(world)
  await failedRound(world, { kind: 'error', error: { code: 'QUOTA', message: 'Insufficient Balance' } })
  await look(world)
  const blocker = world.chain().blocker
  assert.equal(blocker?.kind, 'external', 'no retry: waiting does not top up the balance')
  assert.match(blocker.action, /QUOTA/)
  assert.match(blocker.action, /充值或更换密钥/)
  assert.ok(todos(world).some(item => item.kind === 'blocker' && /QUOTA/.test(item.text)), 'the panel and Feishu list it')
  assert.equal(audit(world, 'goal.resumed').length, 0)
  world.engine.clearBlocker({ chainId: world.chainId })
  await settle(3)
  await drain(world)
  await look(world)
  assert.equal(goalOf(world).activation, 'armed')
})

test('H07: an output cut at max-tokens: the goal goes on at once', async (t) => {
  const world = await chainWorld()
  t.after(() => world.host.dispose())
  await ready(world)
  await failedRound(world, { kind: 'max-tokens' })
  assert.equal(goalOf(world).activation, 'armed', 'the look at the idle resumed it')
  assert.equal(audit(world, 'goal.resumed').at(-1)?.detail?.why, 'max-tokens')
  assert.equal(world.chain().blocker ?? null, null)
})

/** A turn that is no goal round (a notice's, a person's), run to its normal end. */
async function plainTurn(world, text, id = 's1') {
  const drive = world.host.drive(id)
  drive.agent.followup({ role: 'user', content: [{ type: 'text', text }], source: { kind: 'user' } })
  await settle(3)
  assert.notEqual(drive.agent.status, 'idle', 'the turn started')
  drive.step({ text: 'read it' })
  await drive.endTurn()
  await settle(3)
}

test('H07: an output cut followed at once by a turn of its own (a queued notice): the goal still goes on', async (t) => {
  const world = await chainWorld()
  t.after(() => world.host.dispose())
  await ready(world)
  // The notice waited behind the cut turn, so its turn is over before the plugin looks at the idle head.
  const evaluate = world.engine.evaluate
  world.engine.evaluate = async () => {}
  await failedRound(world, { kind: 'max-tokens' })
  await plainTurn(world, 'a notice')
  world.engine.evaluate = evaluate
  assert.equal(goalOf(world).activation, 'disarmed', 'the driver left the goal stopped')
  await look(world)
  assert.equal(goalOf(world).activation, 'armed', 'the goal goes on')
  assert.equal(audit(world, 'goal.resumed').at(-1)?.detail?.why, 'max-tokens')
})

test('H07: a person speaks during the backoff of a model error and is answered: the goal goes on after that turn', async (t) => {
  const world = await chainWorld()
  t.after(() => world.host.dispose())
  await ready(world)
  await failedRound(world, serverError)
  await look(world)
  assert.equal(goalOf(world).activation, 'disarmed', 'waiting for the backoff')
  await plainTurn(world, 'what is the state?')
  await look(world)
  assert.equal(goalOf(world).activation, 'armed', 'the model answers again: no need to wait longer')
  assert.equal(audit(world, 'goal.resumed').at(-1)?.detail?.why, 'error')
  assert.equal(world.engine.heldForDriver('s1'), false, 'notices go in again')
})

test('H07: a worker\'s model error: its goal goes on after the backoff; a credential error gives it a blocker and a to-do', async (t) => {
  const world = await chainWorld()
  t.after(() => world.host.dispose())
  await ready(world)
  const spawned = await world.host.callTool('s1', 'relay_spawn', { features: ['F001'] })
  assert.notEqual(spawned.ok, false, JSON.stringify(spawned))
  await settle(3)
  const worker = world.chain().sessions.find(entry => entry.parentSessionId === 's1')?.sessionId
  assert.equal(typeof worker, 'string', 'a worker was opened')
  assert.equal(goalOf(world, worker)?.phase, 'active', 'the worker has its goal')
  await failedRound(world, serverError, worker)
  await look(world, worker)
  assert.equal(goalOf(world, worker).activation, 'disarmed', 'not before the backoff')
  backdate(world, 1, worker)
  await look(world, worker)
  assert.equal(goalOf(world, worker).activation, 'armed', 'the worker goes on after the backoff')
  assert.equal(audit(world, 'goal.resumed').at(-1)?.detail?.sessionId, worker)
  await failedRound(world, { kind: 'error', error: { code: 'AUTH', message: '401 invalid api key' } }, worker)
  await look(world, worker)
  const own = world.chain().sessions.find(entry => entry.sessionId === worker).blocker
  assert.equal(own?.kind, 'external', 'the worker waits for a human')
  assert.match(own.action, /AUTH/)
  assert.equal(goalOf(world, worker).phase, 'paused', 'its goal stops with its blocker')
  assert.ok(todos(world).some(item => item.kind === 'blocker' && item.text.includes('AUTH')), 'the panel and Feishu list it')
  world.engine.clearBlocker({ chainId: world.chainId })
  assert.equal(goalOf(world, worker).phase, 'active', 'cleared, its goal is on again at once, not at the next look')
  await settle(3)
  await look(world, worker)
  assert.equal(goalOf(world, worker).activation, 'armed', 'cleared, the worker goes on')
})

test('H07: a person stops the head: nothing goes on by itself; they speak, and once that turn is over the goal goes on', async (t) => {
  const world = await chainWorld()
  t.after(() => world.host.dispose())
  await ready(world)
  const agent = world.drive.agent
  assert.equal(world.host.goalRound('s1'), true)
  world.drive.step({ text: 'working' })
  world.host.services.goals.disarm(agent)
  agent.cancel({ kind: 'user' })
  await settle(3)
  assert.equal(agent.status, 'idle')
  await look(world)
  assert.equal(goalOf(world).activation, 'disarmed', 'a stopped head is not resumed')
  assert.equal(agent.status, 'idle')
  world.host.say('s1', 'what are you doing?')
  world.drive.step({ text: 'answering' })
  assert.equal(goalOf(world).activation, 'disarmed', 'not while that turn runs')
  await world.drive.endTurn()
  await settle(3)
  assert.equal(goalOf(world).activation, 'armed', 'once that turn is over the chain goes on')
  assert.equal(audit(world, 'goal.resumed').at(-1)?.detail?.why, 'talk')
})

test('M19: a stopped session keeps the plugin\'s notices; they go in with the turn the person starts', async (t) => {
  const world = await chainWorld()
  t.after(() => world.host.dispose())
  await ready(world)
  const agent = world.drive.agent
  world.host.say('s1', 'do F001')
  world.drive.step({ text: 'working' })
  agent.cancel({ kind: 'user' })
  await settle(3)
  assert.equal(world.engine.notifySession('s1', '<relay_worker_report>\nF002 passed\n</relay_worker_report>'), true, 'the notice is kept')
  await settle(3)
  assert.equal(agent.status, 'idle', 'the notice does not wake the stopped head')
  assert.equal(agent.inbox.nextTurn.length, 0)
  world.engine.flushNotices('s1')
  assert.equal(agent.status, 'idle', 'nor does the idle flush')
  world.host.say('s1', 'go on')
  const first = world.drive.step({ text: 'going on' })
  await settle(3)
  const second = world.drive.step({ text: 'read the report' })
  assert.match(texts([...first, ...second]), /F002 passed/, 'the notice goes in with the person\'s turn')
})

test('M19: a stopped worker keeps its notices until 「继续」 is pressed for it', async (t) => {
  const world = await chainWorld()
  t.after(() => world.host.dispose())
  await ready(world)
  const spawned = await world.host.callTool('s1', 'relay_spawn', { features: ['F001'] })
  assert.notEqual(spawned.ok, false, JSON.stringify(spawned))
  await settle(3)
  const worker = world.chain().sessions.find(entry => entry.parentSessionId === 's1')?.sessionId
  const drive = world.host.drive(worker)
  if (drive.agent.status === 'idle') world.host.goalRound(worker)
  drive.step({ text: 'working' })
  world.host.services.goals.disarm(drive.agent)
  drive.agent.cancel({ kind: 'user' })
  await settle(3)
  world.engine.notifySession(worker, '<relay_note>\nfrom the head\n</relay_note>')
  await look(world, worker)
  assert.equal(drive.agent.status, 'idle', 'neither the notice nor the look wakes it')
  assert.equal(goalOf(world, worker).activation, 'disarmed')
  const pressed = world.engine.continueWorker({ chainId: world.chainId, sessionId: worker })
  assert.equal(pressed.sent, true, JSON.stringify(pressed))
  const first = drive.step({ text: 'going on' })
  await settle(3)
  const second = drive.step({ text: 'read the note' })
  assert.match(texts([...first, ...second]), /from the head/, 'the held notice goes in once 「继续」 is pressed')
  await drive.endTurn()
  await settle(3)
  await look(world, worker)
  assert.equal(goalOf(world, worker).activation, 'armed', 'and its goal goes on after that turn')
})

// ---- E04c (P22): the notices that went to the session directly, past the M19 guard --------------------------------

/** A chain whose head s1 a person stopped mid-turn: it is idle and its notices are held. */
async function stoppedHead() {
  const world = await chainWorld()
  await ready(world)
  world.host.say('s1', 'do F001')
  world.drive.step({ text: 'working' })
  world.drive.agent.cancel({ kind: 'user' })
  await settle(3)
  assert.equal(world.drive.agent.status, 'idle')
  return world
}

/** The notice did not wake the stopped head; it is held and goes in with the turn the person starts. */
async function heldUntilSpoken(world, pattern) {
  await settle(3)
  const agent = world.drive.agent
  assert.equal(agent.status, 'idle', 'the notice does not wake the stopped head')
  assert.equal(agent.inbox.nextTurn.length, 0, 'nothing is queued as its next turn')
  assert.match((world.engine.pendingNotices.get('s1') ?? []).map(item => item.text).join('\n'), pattern, 'the notice is held')
  world.host.say('s1', 'go on')
  const first = world.drive.step({ text: 'going on' })
  await settle(3)
  const second = world.drive.step({ text: 'read it' })
  assert.match(texts([...first, ...second]), pattern, 'it goes in with the person\'s turn')
}

test('M19 P22 lock granted: a lock that comes to a stopped head does not wake it', async (t) => {
  const world = await stoppedHead()
  t.after(() => world.host.dispose())
  world.engine.locks.grant('s1', { name: 'heavy', scope: 'machine', expiresAt: new Date(0).toISOString() })
  await heldUntilSpoken(world, /<relay_lock_granted>/)
})

test('M19 P22 lock short: a lock skipped for memory does not wake a stopped head', async (t) => {
  const world = await stoppedHead()
  t.after(() => world.host.dispose())
  world.engine.locks.short('s1', { name: 'heavy', scope: 'machine', freeGb: 1, minFreeMemoryGb: 4 })
  await heldUntilSpoken(world, /<relay_lock_short>/)
})

test('M19 P22 finish result: a final run that outlasts its reply does not wake a stopped head with its result', async (t) => {
  const world = await stoppedHead()
  t.after(() => world.host.dispose())
  let settleFinish
  world.engine.finishVerified = () => new Promise((resolve) => { settleFinish = resolve })
  world.engine.config.finishReplyMs = 1
  const reply = await world.engine.finishForSession({ agent: world.drive.agent, chainId: world.chainId, evidence: 'all pass' })
  assert.equal(reply.status, 'finishing')
  settleFinish({ ok: false, code: 'verify_failed', message: 'F002 failed again' })
  await heldUntilSpoken(world, /<relay_finish_result>[\s\S]*F002 failed again/)
})

test('M19 P22 cleanup failed: a merged worktree that could not be removed does not wake a stopped head', async (t) => {
  const world = await stoppedHead()
  t.after(() => world.host.dispose())
  world.engine.tellCleanupFailed(world.chain(), 'G1', 'D:/x-G1', 'EBUSY: resource busy')
  await heldUntilSpoken(world, /<relay_cleanup_failed>[\s\S]*EBUSY/)
})

test('M19 P22 merge: groups merged for a dependent feature do not wake a stopped head', async (t) => {
  const world = await stoppedHead()
  t.after(() => world.host.dispose())
  const { chain, store } = world.engine.findChain(world.chainId)
  const cluster = { ...chain, mode: 'cluster', launchPlan: { groups: [{ id: 'G1', features: ['F001'] }], results: [{ id: 'G1', launched: true, worktree: { path: 'x', branch: 'x' } }] } }
  const features = [{ ...feature('F001'), passes: true }, feature('F002', { dependsOn: ['F001'] })]
  const fake = Object.assign(Object.create(store), { readChain: () => cluster, readFeatures: () => ({ features }) })
  world.engine.findChain = () => ({ chain: cluster, store: fake })
  let unmerged = true
  world.engine.unmergedGroupsOf = () => (unmerged ? [{ id: 'G1' }] : [])
  world.engine.mergeGroup = async () => { unmerged = false; return { merged: true } }
  await world.engine.mergeForDependents(world.chainId)
  await heldUntilSpoken(world, /G1/)
})

// ---- E04d (P26, P27) --------------------------------------------------------------------------------------------

/** A worker for F001 a person stopped mid-turn: idle, its goal disarmed. */
async function stoppedWorker(world) {
  const worker = await spawnWorker(world)
  const drive = world.host.drive(worker)
  if (drive.agent.status === 'idle') world.host.goalRound(worker)
  drive.step({ text: 'working' })
  world.host.services.goals.disarm(drive.agent)
  drive.agent.cancel({ kind: 'user' })
  await settle(3)
  assert.equal(drive.agent.status, 'idle')
  return { worker, drive }
}

test('M19 P26 merge regressed: a feature the merge broke does not wake its stopped worker; 「继续」 hands it in', async (t) => {
  const world = await chainWorld()
  t.after(() => world.host.dispose())
  await ready(world)
  execFileSync('git', ['init', '-q'], { cwd: world.cwd })
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '--allow-empty', '-m', 'base'], { cwd: world.cwd })
  const { worker, drive } = await stoppedWorker(world)
  const { store } = world.engine.findChain(world.chainId)
  const group = { id: 'G1', title: 'one', features: ['F001'], isolation: 'worktree' }
  store.update(world.chainId, (record) => { Object.assign(record, { mode: 'cluster', launchPlan: { groups: [group], results: [{ id: 'G1', launched: true, sessionId: worker }] } }) })
  store.patchFeatures(world.chainId, [{ id: 'F001', passes: true, evidence: 'x' }])
  world.engine.commandsOf = (id, document) => ({ commands: [{ command: document.features.find(entry => entry.id === 'F001').verify, approved: true }] })
  world.engine.runCommands = async (c, commands) => new Map(commands.map(command => [command, { at: new Date().toISOString(), exitCode: 1, outputTail: 'F001 broke in the merge' }]))
  const doc = store.readFeatures(world.chainId)
  assert.equal(doc.features.find(entry => entry.id === 'F001').assignedSessionId, worker, 'F001 is the worker\'s')
  world.engine.queueMergeCheck(store, world.chainId, group)
  assert.deepEqual((await world.engine.runMergeCheck(world.chainId)).failed.map(item => item.id), ['F001'])
  await settle(3)
  assert.equal(drive.agent.status, 'idle', 'the notice does not wake the stopped worker')
  assert.equal(drive.agent.inbox.nextTurn.length, 0, 'nothing is queued as its next turn')
  assert.match((world.engine.pendingNotices.get(worker) ?? []).map(item => item.text).join('\n'), /<relay_merge_regressed>[\s\S]*F001 broke/, 'the notice is held')
  const pressed = world.engine.continueWorker({ chainId: world.chainId, sessionId: worker })
  assert.equal(pressed.sent, true, JSON.stringify(pressed))
  const first = drive.step({ text: 'going on' })
  await settle(3)
  const second = drive.step({ text: 'read it' })
  assert.match(texts([...first, ...second]), /<relay_merge_regressed>/, 'it goes in once 「继续」 is pressed')
})

test('M19 P27 worker approval: a stopped head is not woken by a worker\'s tool call; the panel or Feishu answers it', async (t) => {
  const world = await chainWorld({ config: { headApprovesWorkers: true } })
  t.after(() => world.host.dispose())
  await ready(world)
  const worker = await spawnWorker(world)
  world.host.say('s1', 'wait')
  world.drive.step({ text: 'waiting' })
  world.drive.agent.cancel({ kind: 'user' })
  await settle(3)
  assert.equal(world.drive.agent.status, 'idle')
  const request = { agent: world.host.drive(worker).agent, toolName: 'bash', callId: 'call-1', reason: 'run the tests', signal: new AbortController().signal }
  let answerHuman
  const outcome = handleApprovalRequest(world.engine.ctx, world.engine, request, () => new Promise((resolve) => { answerHuman = resolve }))
  await settle(3)
  assert.equal(world.drive.agent.status, 'idle', 'the stopped head is not woken')
  assert.equal(world.drive.agent.inbox.nextTurn.length, 0, 'nothing is queued as its next turn')
  assert.equal(audit(world, 'approval.told-head').length, 0, 'the head is away this time')
  assert.doesNotMatch((world.engine.pendingNotices.get('s1') ?? []).map(item => item.text).join('\n'), /relay_worker_approval/, 'nor held for later: the call is the human\'s')
  assert.equal(typeof answerHuman, 'function', 'the human answerer (panel card, Feishu) is asked')
  answerHuman('allowed-once')
  assert.equal(await outcome, 'allowed-once', 'the panel or Feishu answer settles it')
})

// ---- E04b -------------------------------------------------------------------------------------------------------

/** A goal round in which the model marks its goal complete (update_goal action=complete), as DSH's goal tool does. */
async function markedComplete(world, id = 's1') {
  const drive = world.host.drive(id)
  if (drive.agent.status === 'idle') assert.equal(world.host.goalRound(id), true, 'a goal round starts')
  drive.step({ text: 'all done, I think' })
  const view = goalOf(world, id)
  world.host.services.goals.complete(drive.agent, { id: view.id, revision: view.revision })
  await drive.endTurn()
  await settle(3)
}

/** Open a worker for F001 and return its session id. */
async function spawnWorker(world) {
  const spawned = await world.host.callTool('s1', 'relay_spawn', { features: ['F001'] })
  assert.notEqual(spawned.ok, false, JSON.stringify(spawned))
  await settle(3)
  const worker = world.chain().sessions.find(entry => entry.parentSessionId === 's1')?.sessionId
  assert.equal(typeof worker, 'string', 'a worker was opened')
  return worker
}

/** A worker's goal round, after whose idle DSH's round driver finds no round left and blocks the goal (round-limit). */
async function outOfRounds(world, worker) {
  const drive = world.host.drive(worker)
  if (drive.agent.status === 'idle') assert.equal(world.host.goalRound(worker), true, 'a goal round starts')
  drive.step({ text: 'working' })
  await drive.endTurn()
  await settle(3)
  const view = goalOf(world, worker)
  world.host.services.goals.edit(drive.agent, { id: view.id, revision: view.revision }, { maxGoalRounds: view.roundsStarted })
  assert.equal(world.host.goalRound(worker), false, 'no round is left')
  // The goal change asks for a look at the worker, on a timer of 0: nothing else would look at an idle worker again.
  await new Promise(resolve => setTimeout(resolve, 50))
  await settle(3)
}

test('H07: the head marks its goal complete with features open: a fresh goal goes on; the third time in a row a human is asked', async (t) => {
  const world = await chainWorld()
  t.after(() => world.host.dispose())
  await ready(world)
  const first = goalOf(world)
  assert.match(first.objective, /Never mark this session's goal complete yourself/, 'the goal itself says not to')
  assert.doesNotMatch(first.objective, /features pass\./, 'no progress count that reads as done')
  await markedComplete(world)
  await look(world)
  const second = goalOf(world)
  assert.notEqual(second.id, first.id, 'a fresh goal')
  assert.equal(second.phase, 'active')
  assert.equal(second.activation, 'armed', 'the chain goes on')
  assert.equal(world.chain().sessions.find(entry => entry.sessionId === 's1').goalId, second.id, 'recorded as the plugin\'s')
  const rebuilt = audit(world, 'goal.rebuilt').at(-1)
  assert.equal(rebuilt?.detail?.why, 'marked-complete')
  assert.deepEqual(rebuilt.detail.open, ['F001', 'F002'])
  await markedComplete(world)
  await look(world)
  assert.equal(goalOf(world).activation, 'armed', 'the second time too')
  await markedComplete(world)
  await look(world)
  assert.equal(goalOf(world).phase, 'complete', 'the third time in a row it is not rebuilt')
  const blocker = world.chain().blocker
  assert.equal(blocker?.kind, 'external', 'a human is asked')
  assert.match(blocker.action, /连续 3 次把目标标成完成/)
  assert.ok(todos(world).some(item => item.kind === 'blocker' && /标成完成/.test(item.text)), 'the panel and Feishu list it')
  world.engine.clearBlocker({ chainId: world.chainId })
  await settle(3)
  await drain(world)
  await look(world)
  assert.equal(goalOf(world).phase, 'active')
  assert.equal(goalOf(world).activation, 'armed', 'cleared, the goal is rebuilt')
})

test('H07: a worker marks its goal complete with its feature open: a fresh goal goes on', async (t) => {
  const world = await chainWorld()
  t.after(() => world.host.dispose())
  await ready(world)
  const worker = await spawnWorker(world)
  const first = goalOf(world, worker)
  assert.match(first.objective, /Never mark this session's goal complete yourself/)
  await markedComplete(world, worker)
  await look(world, worker)
  const second = goalOf(world, worker)
  assert.notEqual(second.id, first.id, 'a fresh goal')
  assert.equal(second.activation, 'armed', 'the worker goes on')
  assert.equal(world.chain().sessions.find(entry => entry.sessionId === worker).goalId, second.id)
  assert.equal(audit(world, 'goal.rebuilt').at(-1)?.detail?.sessionId, worker)
})

test('H07: the head and worker prompts say not to mark the goal complete', async () => {
  const prompts = await import('../../lib/prompts.js')
  const chain = { chainId: 'c1', objective: 'o', sessions: [], launchPlan: null }
  const rendered = {
    start: prompts.renderInitializerPrompt({ truthDir: '/t', objective: 'o' }),
    handoff: prompts.renderHandoffPrompt({ truthDir: '/t', chain, features: { features: [] }, handoff: '', progress: '' }),
    delegation: prompts.renderDelegationPrompt({ truthDir: '/t', chain, parentSessionId: 's1', features: [], note: '' }),
    launched: prompts.renderClusterLaunchedNotice({ truthDir: '/t', chainId: 'c1', groups: [], kept: [] }),
  }
  for (const [name, text] of Object.entries(rendered)) assert.match(text, /Never mark this session's goal complete yourself \(update_goal action=complete\)/, name)
})

test('H07: a worker out of rounds gets more and goes on; after two extensions with nothing passing its feature goes back to the head', async (t) => {
  const world = await chainWorld()
  t.after(() => world.host.dispose())
  await ready(world)
  const worker = await spawnWorker(world)
  for (let extension = 1; extension <= 2; extension += 1) {
    await outOfRounds(world, worker)
    const view = goalOf(world, worker)
    assert.equal(view.phase, 'active', `extension ${extension}: the goal is resumed by itself`)
    assert.equal(view.activation, 'armed')
    assert.equal(view.maxGoalRounds, view.roundsStarted + 16, 'goalRoundsPerHandoff more rounds')
    assert.equal(audit(world, 'goal.resumed').at(-1)?.detail?.why, 'round-limit')
  }
  await outOfRounds(world, worker)
  assert.equal(goalOf(world, worker).phase, 'blocked', 'no third extension')
  const document = JSON.parse(readFileSync(join(world.dir, 'features.json'), 'utf8'))
  assert.equal(document.features.find(feature => feature.id === 'F001').assignedSessionId ?? null, null, 'F001 is the head\'s again')
  const returned = audit(world, 'delegation.returned').at(-1)
  assert.equal(returned?.detail?.why, 'rounds')
  assert.deepEqual(returned.detail.features, ['F001'])
  assert.notEqual(world.chain().sessions.find(entry => entry.sessionId === worker).retiredAt ?? null, null, 'the worker is retired')
  const told = world.drive.step({ text: 'reading' })
  assert.match(texts(told), /relay_worker_out_of_rounds/, 'the head is told')
})

test('H07: 「继续」 on a worker out of rounds gives its goal more rounds, so it runs on round after round', async (t) => {
  const world = await chainWorld()
  t.after(() => world.host.dispose())
  await ready(world)
  const worker = await spawnWorker(world)
  const drive = world.host.drive(worker)
  if (drive.agent.status === 'idle') world.host.goalRound(worker)
  drive.step({ text: 'working' })
  await drive.endTurn()
  await settle(3)
  // At the limit of extensions, out of rounds: by itself it would go back to the head; a person presses 「继续」 first.
  const stats = world.engine.statsFor(worker)
  stats.roundExtensions = 2
  stats.extendMark = 0
  const view = goalOf(world, worker)
  world.host.services.goals.edit(drive.agent, { id: view.id, revision: view.revision }, { maxGoalRounds: view.roundsStarted })
  assert.equal(world.host.goalRound(worker), false)
  const pressed = world.engine.continueWorker({ chainId: world.chainId, sessionId: worker })
  assert.equal(pressed.sent, true, JSON.stringify(pressed))
  assert.equal(goalOf(world, worker).phase, 'active', 'the press resumes its goal')
  assert.equal(goalOf(world, worker).activation, 'armed')
  drive.step({ text: 'going on' })
  await drive.endTurn()
  await settle(3)
  for (let round = 1; round <= 3; round += 1) {
    assert.equal(world.host.goalRound(worker), true, `round ${round} after the press`)
    drive.step({ text: `round ${round}` })
    await drive.endTurn()
    await settle(3)
  }
  assert.equal(world.chain().sessions.find(entry => entry.sessionId === worker).retiredAt ?? null, null, 'still the worker\'s')
})
