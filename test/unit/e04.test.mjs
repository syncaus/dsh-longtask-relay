// E04a (H07, M19): DSH's round driver stops a session's goal after a model error, an output cut at max-tokens, or a
// person's stop, and queues no next round after that. The plugin resumes it (after the backoff for an error, at once for
// max-tokens, after the person's next turn for a stop), or raises a blocker the panel and Feishu show as a to-do; a
// stopped session is not woken by the plugin's notices.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { waitingItems } from '../../lib/inbox.js'
import { DRIVER_ERROR_RETRIES } from '../../lib/engine.js'
import { chainWorld, settle, texts } from './relay-world.mjs'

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

test('H07: more failed turns in a row than the retries wait for a human: a blocker the panel and Feishu list', async (t) => {
  const world = await chainWorld()
  t.after(() => world.host.dispose())
  await ready(world)
  const waits = [1, 2, 5, 15]
  for (let attempt = 1; attempt <= DRIVER_ERROR_RETRIES; attempt += 1) {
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
  await settle(3)
  await look(world, worker)
  assert.equal(goalOf(world, worker).phase, 'active')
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
