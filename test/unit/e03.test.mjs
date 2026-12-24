// E03 (H02, M18): a head with nothing of its own to do pauses its goal instead of spending rounds, and goes on once what
// it waits for comes; a session that pauses its own chain stops its goal too.
import assert from 'node:assert/strict'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { chainWorld, feature, settle } from './relay-world.mjs'

/** Run s1's turns until it is idle. */
async function drain(world, id = 's1') {
  const drive = world.host.drive(id)
  for (let at = 0; at < 10 && drive.agent.status !== 'idle'; at += 1) {
    drive.step({ text: 'done' })
    await drive.endTurn()
    await settle()
  }
}

const goalOf = (world, id = 's1') => world.host.services.goals.get(world.host.drive(id).agent)

/** The head goes idle once more and the plugin looks at it. */
async function idleLook(world) {
  await settle()
  await drain(world)
  world.engine.statsFor('s1').lastEvaluatedAt = 0
  await world.engine.evaluate(world.drive.agent)
  await settle(2)
}

test('H02: a head whose features are all with workers pauses its goal, and goes on once they are back', async (t) => {
  const world = await chainWorld()
  t.after(() => world.host.dispose())
  await drain(world)
  const spawned = await world.host.callTool('s1', 'relay_spawn', { features: ['F001', 'F002'] })
  assert.notEqual(spawned.ok, false, JSON.stringify(spawned))
  await settle(3)
  const worker = world.chain().sessions.find(entry => entry.parentSessionId === 's1')?.sessionId
  assert.equal(typeof worker, 'string', 'a worker was opened')
  await idleLook(world)
  assert.equal(goalOf(world).phase, 'paused', 'the waiting head spends no rounds')
  assert.equal(world.host.goalRound('s1'), false)
  assert.equal(world.chain().blocker ?? null, null, 'no blocker for a wait')
  assert.equal(world.chain().sessions.find(entry => entry.sessionId === worker).userInterruptedAt ?? null, null, 'the worker was not interrupted')
  // A second look while still waiting changes nothing.
  await idleLook(world)
  assert.equal(goalOf(world).phase, 'paused')
  // The worker passes both features; the head is looked at again with no one speaking.
  for (const id of ['F001', 'F002']) {
    const passed = await world.host.callTool(worker, 'relay_checkpoint', { features: [{ id, passes: true, evidence: 'node check.js exits 0', coverage: 'full' }] })
    assert.notEqual(passed.ok, false, JSON.stringify(passed))
  }
  await idleLook(world)
  assert.equal(goalOf(world).phase, 'active', 'the goal goes on once the head has something to do')
  assert.equal(goalOf(world).activation, 'armed')
})

test('H02: a head whose only feature waits for a human to approve its command pauses its goal; approving goes on', async (t) => {
  const world = await chainWorld({ config: { requireCommandApproval: true }, features: [feature('F001')] })
  t.after(() => world.host.dispose())
  await drain(world)
  const passed = await world.host.callTool('s1', 'relay_checkpoint', { features: [{ id: 'F001', passes: true, evidence: 'node check.js exits 0', coverage: 'full' }] })
  assert.equal(passed.ok, false, 'the pass waits for approval')
  await idleLook(world)
  assert.equal(goalOf(world).phase, 'paused', 'waiting for the approval spends no rounds')
  const commands = world.engine.commandsOf(world.chainId, world.store.readFeatures(world.chainId)).commands.filter(entry => !entry.approved)
  assert.ok(commands.length > 0, 'a command waits for approval')
  world.engine.approveCommands({ chainId: world.chainId, commands: commands.map(entry => entry.command) })
  await new Promise(resolve => setTimeout(resolve, 3000))
  await idleLook(world)
  assert.notEqual(world.chain().goalPausedByRelay?.why, 'idle', 'the head no longer waits')
})

test('H02: a head waiting on a decision only a human makes pauses its goal; the answer releases it', async (t) => {
  const world = await chainWorld({ features: [feature('F001')] })
  t.after(() => world.host.dispose())
  await drain(world)
  const asked = await world.host.callTool('s1', 'relay_checkpoint', { note: 'need a choice', blocker: { kind: 'decision', who: 'human', action: 'Which currency?', options: ['CNY', 'USD'], recommend: { option: 1, why: 'the market' } } })
  assert.notEqual(asked.ok, false, JSON.stringify(asked))
  assert.equal(world.chain().status, 'active', 'a decision does not pause the chain')
  await idleLook(world)
  assert.equal(goalOf(world).phase, 'paused', 'waiting for the decision spends no rounds')
  world.engine.answerBlocker({ chainId: world.chainId, choice: 0 })
  await settle(3)
  await idleLook(world)
  assert.equal(goalOf(world).phase, 'active', 'the answer lets the head go on')
})

test('H02: a head whose last feature waits for a human to accept partial coverage pauses its goal; accepting goes on', async (t) => {
  const world = await chainWorld({ features: [feature('F001')] })
  t.after(() => world.host.dispose())
  await drain(world)
  const passed = await world.host.callTool('s1', 'relay_checkpoint', { features: [{ id: 'F001', passes: true, evidence: 'node check.js exits 0', coverage: 'partial', rest: { what: 'windows', kind: 'deferred', ref: 'issue 1' } }] })
  assert.notEqual(passed.ok, false, JSON.stringify(passed))
  await idleLook(world)
  assert.equal(goalOf(world).phase, 'paused', 'waiting for the acceptance spends no rounds')
  world.engine.acceptCoverage({ chainId: world.chainId, featureId: 'F001', accepted: true })
  await settle(3)
  await idleLook(world)
  assert.notEqual(world.chain().goalPausedByRelay?.why, 'idle', 'the head no longer waits')
})

test('H02: a head with a feature of its own keeps its goal running', async (t) => {
  const world = await chainWorld()
  t.after(() => world.host.dispose())
  await idleLook(world)
  assert.equal(goalOf(world).phase, 'active')
  assert.equal(world.host.goalRound('s1'), true)
})

test('H02: the waiting head\'s goal is paused as the head itself (the round driver cancels no turn for it)', async (t) => {
  const world = await chainWorld({ features: [feature('F001')] })
  t.after(() => world.host.dispose())
  await drain(world)
  await world.host.callTool('s1', 'relay_checkpoint', { note: 'need a choice', blocker: { kind: 'decision', who: 'human', action: 'Which currency?', options: ['CNY', 'USD'], recommend: { option: 1, why: 'the market' } } })
  const goals = world.host.services.goals
  const pause = goals.pause
  const initiators = []
  goals.pause = (agent, ref) => { initiators.push(world.host.services.agents.currentInitiator()?.id ?? null); return pause(agent, ref) }
  await idleLook(world)
  assert.deepEqual(initiators, ['s1'])
})

test('M18: a session that pauses its own chain stops its goal; resuming the chain resumes it', async (t) => {
  const world = await chainWorld()
  t.after(() => world.host.dispose())
  await drain(world)
  const paused = await world.host.callTool('s1', 'relay_control', { action: 'pause', reason: 'waiting for the vendor to answer; resume once they do' })
  assert.notEqual(paused.ok, false, JSON.stringify(paused))
  assert.equal(world.chain().status, 'paused')
  assert.equal(goalOf(world).phase, 'paused', 'the goal stops with the chain')
  assert.equal(world.host.goalRound('s1'), false)
  const resumed = await world.host.callTool('s1', 'relay_control', { action: 'resume' })
  assert.notEqual(resumed.ok, false, JSON.stringify(resumed))
  assert.equal(goalOf(world).phase, 'active', 'the goal goes on with the chain')
})

/** The goal round driver runs s1 until DSH blocks its goal on the round limit. */
async function spendRounds(world) {
  for (let at = 0; at < 10 && world.host.goalRound('s1'); at += 1) await drain(world)
  await settle(3)
  assert.equal(goalOf(world).blockedReason?.code, 'round-limit', 'the goal ran out of rounds')
}

const fresh = world => writeFileSync(join(world.dir, 'HANDOFF.md'), '<!-- relay:state -->\nnext action: go on with F001\nverification commands: node check.js\n<!-- /relay:state -->\n')

test('H02: a head out of goal rounds with work left is handed off at once, with no blocker and no false record', async (t) => {
  const world = await chainWorld({ config: { goalRoundsPerHandoff: 2 } })
  t.after(() => world.host.dispose())
  await drain(world)
  fresh(world)
  await spendRounds(world)
  for (let at = 0; at < 30 && world.chain().currentSessionId === 's1'; at += 1) await new Promise(resolve => setTimeout(resolve, 100))
  assert.notEqual(world.chain().currentSessionId, 's1', 'the chain went to a successor')
  assert.equal(world.chain().blocker ?? null, null, 'no blocker')
  assert.notEqual(world.chain().status, 'paused')
  assert.doesNotMatch(readFileSync(join(world.dir, 'decisions.md'), 'utf8'), /blocked \(external/, 'decisions.md holds no false record')
  assert.equal(world.engine.audit(world.chainId, 200).filter(record => record.kind === 'supervisor.decision' && record.detail?.reason === 'goal-blocked').length, 0)
})

test('H02: with automatic handoff off, a head out of rounds leaves one to-do that says how to go on; a question to it hands nothing off', async (t) => {
  const world = await chainWorld({ config: { goalRoundsPerHandoff: 2, autoHandoff: false } })
  t.after(() => world.host.dispose())
  await drain(world)
  fresh(world)
  await spendRounds(world)
  await idleLook(world)
  const blocker = world.chain().blocker
  assert.match(blocker?.action ?? '', /立即交接/, 'the to-do names the panel action that moves the chain')
  assert.doesNotMatch(blocker.action, /Resume or clear the goal/, 'not an action DSH refuses')
  world.host.say('s1', 'what are you doing?')
  await idleLook(world)
  assert.equal(world.chain().currentSessionId, 's1', 'a question hands nothing off')
  const handed = await world.engine.handoffNow({ chainId: world.chainId })
  assert.notEqual(handed?.ok, false, JSON.stringify(handed))
  assert.notEqual(world.chain().currentSessionId, 's1', 'doing what it says moves the chain')
  const successor = world.host.drive(world.chain().currentSessionId)
  await world.engine.evaluate(successor.agent)
  await settle(2)
  assert.equal(world.chain().blocker ?? null, null, 'the to-do went with the handoff')
})
