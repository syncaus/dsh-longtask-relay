// E02 (H06, H08, M20): deliveries and goal changes happen where DSH takes them (after an event's publication), count
// only once they went in, carry the source DSH reads, and a notice DSH parks in an idle session holds nothing back.
import assert from 'node:assert/strict'
import { appendFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { chainWorld, settle, texts } from './relay-world.mjs'

/** Run s1's turns until it is idle. */
async function drain(world) {
  const { drive } = world
  for (let at = 0; at < 10 && drive.agent.status !== 'idle'; at += 1) {
    drive.step({ text: 'done' })
    await drive.endTurn()
    await settle()
  }
}

const wrapupIn = text => /<relay_wrapup>/.test(text)

test('H06: a notice held while the head works reaches its next step', async (t) => {
  const world = await chainWorld()
  t.after(() => world.host.dispose())
  await drain(world)
  world.host.say('s1', 'work on F001')
  world.drive.step({ text: 'working', toolResult: 'ran a tool' })
  assert.equal(world.engine.notifySession('s1', 'a worker reported back'), true)
  world.drive.step({ text: 'more work', toolResult: 'ran another tool' })
  await settle()
  assert.match(texts(world.drive.step({ text: 'still working' })), /a worker reported back/)
  assert.deepEqual(world.host.contained.filter(item => /reenter/.test(item.error.message)).map(item => item.error.message), [])
})

test('H06: the head\'s wrap-up decided at a step boundary reaches its next step', async (t) => {
  const world = await chainWorld()
  t.after(() => world.host.dispose())
  await drain(world)
  world.host.say('s1', 'work on F001')
  world.pressure.set('s1', 0.65)
  world.engine.statsFor('s1').lastEvaluatedAt = 0
  world.drive.step({ text: 'working', toolResult: 'a big tool result' })
  await settle(3)
  const seen = texts(world.drive.step({ text: 'next step' }))
  assert.ok(wrapupIn(seen), `the next step saw: ${seen.slice(0, 200)}`)
  assert.equal(typeof world.chain().wrapupAt, 'string')
})

test('H06: a wrap-up DSH refuses is not recorded as sent, spends no cooldown, and goes out again', async (t) => {
  const world = await chainWorld()
  t.after(() => world.host.dispose())
  await drain(world)
  // The trial verify run the freeze started tells the head its commands already pass and starts a turn; on a slow
  // machine that lands inside the retry window below, where a running head is not judged until its next step.
  for (const at = Date.now(); Date.now() - at < 30000 && world.chain().greenBeforeWork == null;) await new Promise(resolve => setTimeout(resolve, 50))
  assert.notEqual(world.chain().greenBeforeWork ?? null, null, 'the trial verify run settled')
  await settle(3)
  await drain(world)
  const agent = world.drive.agent
  const followup = agent.followup
  let refused = 0
  agent.followup = (message) => {
    if (refused === 0 && wrapupIn(texts([message]))) { refused += 1; throw new Error('session append cannot reenter while another append is being published') }
    return followup(message)
  }
  world.pressure.set('s1', 0.65)
  world.engine.statsFor('s1').lastEvaluatedAt = 0
  await world.engine.evaluate(agent)
  assert.equal(refused, 1, 'the first wrap-up was refused')
  assert.equal(world.chain().wrapupAt ?? null, null, 'not recorded as sent')
  assert.equal(world.engine.statsFor('s1').wrapupSentAt, 0)
  assert.equal(world.engine.statsFor('s1').lastEvaluatedAt, 0, 'no cooldown spent')
  await new Promise(resolve => setTimeout(resolve, 1600))
  assert.equal(typeof world.chain().wrapupAt, 'string', 'sent on the next try')
  assert.ok(agent.inbox.nextTurn.some(message => wrapupIn(texts([message]))), 'the wrap-up is in the inbox')
})

test('H06: after a blocker is cleared the goal resumes; a refused resume keeps the marker and is tried again', async (t) => {
  const world = await chainWorld()
  t.after(() => world.host.dispose())
  await drain(world)
  const { engine, host, chainId } = world
  const agent = world.drive.agent
  const result = await host.callTool('s1', 'relay_checkpoint', { blocked: true, blocker: { kind: 'external', who: 'human', action: 'grant access to the staging box' }, note: 'blocked' })
  assert.notEqual(result.ok, false, JSON.stringify(result))
  await settle(2)
  const goals = host.services.goals
  assert.notEqual(goals.get(agent).phase, 'active', 'the goal stopped for the blocker')
  assert.ok(world.chain().goalPausedByRelay != null, 'the marker says the plugin paused it')
  const resume = goals.resume
  let refusals = 0
  goals.resume = (...args) => { if (refusals === 0) { refusals += 1; throw new Error('session append cannot reenter while another append is being published') } return resume(...args) }
  engine.clearBlocker({ chainId, note: 'access granted' })
  await settle(2)
  await engine.evaluate(agent).catch(() => {})
  await drain(world)
  assert.equal(refusals, 1, 'the first resume was refused')
  for (let at = 0; at < 40 && goals.get(agent).phase !== 'active'; at += 1) {
    await new Promise(resolve => setTimeout(resolve, 100))
    await drain(world)
  }
  assert.equal(goals.get(agent).phase, 'active', 'the goal resumed on a later try')
  assert.equal(world.chain().goalPausedByRelay ?? null, null, 'the marker went with the resume')
})

test('H06: a tamper found while an event is being published still pauses the goal; adopting it resumes the chain', async (t) => {
  const world = await chainWorld()
  t.after(() => world.host.dispose())
  await drain(world)
  const { engine, host, chainId } = world
  const agent = world.drive.agent
  appendFileSync(join(world.dir, 'PLAN.md'), '\nedited by hand\n')
  host.say('s1', 'go on')
  world.drive.step({ text: 'working', toolResult: 'tool output' })
  await settle(3)
  assert.ok(engine.guard.tamperOf(chainId) !== null, 'the tamper was found')
  assert.equal(host.services.goals.get(agent).phase, 'paused', 'the goal is paused')
  engine.resolveTamper({ chainId, action: 'adopt', reason: 'my edit' })
  await settle(2)
  assert.equal(host.services.goals.get(agent).phase, 'active', 'adopting resumes the goal')
  assert.equal(engine.guard.tamperOf(chainId), null)
})

test('H08: the user\'s words sent from the panel go in with the user source and the turn runs', async (t) => {
  const world = await chainWorld()
  t.after(() => world.host.dispose())
  await drain(world)
  const result = await world.host.callTool('s1', 'relay_checkpoint', { blocker: { kind: 'external', who: 'human', action: 'deploy to production', userWords: '我授权部署' }, note: 'waiting for the user' })
  assert.notEqual(result.ok, false, JSON.stringify(result))
  await drain(world)
  world.host.remote.sayToSession(world.chainId, null, '我授权部署')
  const message = world.drive.agent.inbox.nextTurn.find(item => texts([item]).includes('我授权部署'))
  assert.equal(message?.source?.kind, 'user')
  assert.match(texts(world.drive.step({ text: 'deploying' })), /我授权部署/)
  await world.drive.endTurn()
  world.host.say('s1', 'and now?')
  assert.match(texts(world.drive.step({ text: 'answering' })), /and now\?/, 'the session still takes what the user types')
})

test('M20: a notice DSH parks in the idle head (approval policy switched) does not hold the plugin back', async (t) => {
  const world = await chainWorld()
  t.after(() => world.host.dispose())
  await drain(world)
  const agent = world.drive.agent
  agent.inject({ id: 'parked', role: 'user', content: [{ type: 'text', text: 'The user changed the approval policy.' }], source: { kind: 'user-approval' } })
  assert.equal(agent.status, 'idle')
  world.pressure.set('s1', 0.65)
  world.engine.statsFor('s1').lastEvaluatedAt = 0
  await world.engine.evaluate(agent)
  assert.equal(typeof world.chain().wrapupAt, 'string', 'the wrap-up went out past the parked notice')
})

test('M20: words of the human queued for the next step still come first', async (t) => {
  const world = await chainWorld()
  t.after(() => world.host.dispose())
  await drain(world)
  const agent = world.drive.agent
  agent.inject({ id: 'typed', role: 'user', content: [{ type: 'text', text: 'wait, one thing' }], source: { kind: 'user' } })
  world.pressure.set('s1', 0.65)
  world.engine.statsFor('s1').lastEvaluatedAt = 0
  await world.engine.evaluate(agent)
  assert.equal(world.chain().wrapupAt ?? null, null, 'nothing goes ahead of the human')
})

test('P43: notices held while the head worked reach it when it goes idle, even if DSH refuses a delivery while it publishes the idle status', async (t) => {
  const world = await chainWorld({ strictStatus: true })
  t.after(() => world.host.dispose())
  await drain(world)
  world.host.say('s1', 'work on F001')
  world.drive.step({ text: 'working' })
  await settle() // the step boundary has passed: what arrives now waits for the idle
  assert.equal(world.engine.notifySession('s1', 'a worker reported back while the head worked'), true)
  await world.drive.endTurn()
  await settle()
  assert.deepEqual(world.host.warnings.filter(line => /held notice|could not queue/.test(line)), [])
  assert.deepEqual(world.host.contained.filter(item => /reenter/.test(item.error.message)).map(item => item.error.message), [])
  assert.equal(world.drive.agent.status, 'running', 'the held notice opened the next turn')
  assert.match(texts(world.drive.step({ text: 'reading it' })), /a worker reported back while the head worked/)
})
