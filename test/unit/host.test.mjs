// The fake host keeps the real host's rules (test/host.mjs), and the plugin breaks some of them as shipped in 1.15.0.
// The cases marked todo are those breaks, red until the feature named in the todo fixes them; drop the todo then.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { createHost, NO_SOURCE, REENTER } from '../host.mjs'
import { ABSENT, AGENT_FIELDS, AGENT_METHODS, GOAL_METHODS, SESSION_CONTROLLER_METHODS, hostPackages, readHostMethods } from '../host-surface.mjs'
import { tmpdir } from '../tmp.mjs'
import * as plugin from '../../index.js'
import { relayMessage } from '../../lib/engine.js'

const message = (text, source = { kind: 'relay' }) => ({ id: `m-${Math.random()}`, role: 'user', content: [{ type: 'text', text }], ...(source === null ? {} : { source }) })
const texts = messages => messages.map(item => item.content.map(part => part.text).join('')).join('\n')
const workspace = () => {
  const cwd = mkdtempSync(join(tmpdir(), 'relay-host-ws-'))
  execFileSync('git', ['init', '-q'], { cwd })
  return cwd
}

// ---- the host's rules -------------------------------------------------------------------------------------------

test('delivering or changing a goal from inside a session/event listener throws the reentry error', () => {
  const host = createHost()
  const drive = host.open({ id: 's1' })
  const agent = drive.agent
  goalsCreate(host, agent)
  const tried = []
  host.ctx.on('session/event', (session, event) => {
    if (event.type !== 'assistant/message') return
    for (const [what, call] of [
      ['steer', () => agent.steer(message('a'))],
      ['followup', () => agent.followup(message('b'))],
      ['inject', () => agent.inject(message('c'))],
      ['goals.pause', () => { const goal = host.services.goals.get(agent); host.services.goals.pause(agent, { id: goal.id, revision: goal.revision }) }],
    ]) {
      try { call(); tried.push([what, 'went']) } catch (error) { tried.push([what, error.message]) }
    }
  })
  host.say('s1', 'go')
  drive.step()
  assert.deepEqual(tried, [['steer', REENTER], ['followup', REENTER], ['inject', REENTER], ['goals.pause', REENTER]])
  assert.equal(agent.inbox.nextStep.length, 0, 'nothing was delivered')
  assert.equal(host.services.goals.get(agent).phase, 'active', 'the goal did not change')
})

test('a listener that throws is contained and the other listeners still run', () => {
  const host = createHost()
  host.open({ id: 's1' })
  let second = 0
  host.ctx.on('session/event', () => { throw new Error('boom') })
  host.ctx.on('session/event', () => { second += 1 })
  host.say('s1', 'go')
  assert.ok(second > 0)
  assert.ok(host.contained.some(item => item.error.message === 'boom'))
})

test('a message without source.kind is refused when it is handed in', () => {
  const host = createHost()
  const { agent } = host.open({ id: 's1' })
  assert.throws(() => agent.followup(message('words', null)), { message: NO_SOURCE })
  assert.throws(() => agent.steer(message('words', {})), { message: NO_SOURCE })
  agent.followup(message('words', { kind: 'user' }))
  assert.equal(agent.inbox.nextTurn.length, 1)
})

test('the restrictable tool names are a Set, and restrict works only on an agent\'s own tools service', () => {
  const host = createHost()
  const drive = host.open({ id: 's1' })
  const names = drive.agent.ctx.get('tools').names(drive.agent)
  assert.ok(names.restrictable instanceof Set)
  assert.equal(Array.isArray(names.restrictable), false)
  assert.throws(() => host.ctx.get('tools').restrict({ allow: ['read'] }), /agent-scoped/)
  assert.throws(() => drive.tools.restrict({ allow: ['no_such_tool'] }), /not inherited/)
  assert.throws(() => drive.tools.restrict({ allow: ['run_code'] }), /run_code/)
  drive.tools.restrict({ allow: ['read'] })
  assert.deepEqual(drive.tools.getAll().map(tool => tool.name), ['read'])
})

test('a PTC session lists only run_code', () => {
  const host = createHost()
  const drive = host.open({ id: 's1', preset: 'ptc' })
  assert.deepEqual(drive.tools.getAll().map(tool => tool.name), ['run_code'])
  assert.ok(drive.tools.names().restrictable.has('read'))
})

test('plan mode is reached only through the preset', () => {
  const host = createHost()
  const { agent } = host.open({ id: 's1' })
  assert.equal(host.ctx.get('planMode'), undefined)
  assert.equal(agent.ctx.get('planMode'), undefined)
  const planMode = host.ctx.get('agentPresets').serviceFor(agent, 'planMode')
  planMode.set(agent, true)
  assert.equal(planMode.get(agent), true)
})

test('goals, sessionController and agents offer exactly the methods of DSH 0.3.0-rc.4', () => {
  const host = createHost()
  const { agent } = host.open({ id: 's1' })
  const methods = object => Object.keys(Object.getOwnPropertyDescriptors(object)).filter(key => typeof Object.getOwnPropertyDescriptor(object, key).value === 'function').sort()
  assert.deepEqual(methods(host.services.goals), [...GOAL_METHODS].sort())
  assert.deepEqual(methods(host.services.sessionController), [...SESSION_CONTROLLER_METHODS].sort())
  assert.deepEqual(Object.keys(agent).sort(), [...AGENT_METHODS, ...AGENT_FIELDS].sort())
  for (const name of ABSENT.goals) assert.equal(name in host.services.goals, false, `goals.${name}`)
  for (const name of ABSENT.sessionController) assert.equal(name in host.services.sessionController, false, `sessionController.${name}`)
  for (const name of ABSENT.agent) assert.equal(name in agent, false, `agent.${name}`)
})

test('the method lists match the installed host\'s sources', { skip: hostPackages() === undefined && 'no host installed (set DSH_LIVE_HOST, see test/live)' }, () => {
  const read = readHostMethods(hostPackages())
  assert.deepEqual([...read.goals].sort(), [...GOAL_METHODS].sort())
  assert.deepEqual([...read.sessionController].sort(), [...SESSION_CONTROLLER_METHODS].sort())
  assert.deepEqual([...read.agent].sort(), [...AGENT_METHODS].sort())
})

test('a session that is not loaded is not in agents.get; resolveAgent loads it', async () => {
  const host = createHost()
  host.open({ id: 's1' })
  host.unload('s1')
  assert.equal(host.ctx.get('agents').get('s1'), undefined)
  const created = []
  host.ctx.on('agent/created', ({ agent }) => created.push(agent.id))
  const found = await host.services.sessionController.resolveAgent('s1')
  assert.equal(found.agent.id, 's1')
  assert.deepEqual(created, ['s1'])
  assert.equal(host.ctx.get('agents').get('s1'), found.agent)
})

test('a native subagent\'s session does not come back after the host restarts', async () => {
  const host = createHost()
  host.open({ id: 'reviewer', origin: 'subagent' })
  const next = host.restart()
  assert.equal(next.ctx.get('agents').get('reviewer'), undefined)
  const found = await next.services.sessionController.resolveAgent('reviewer')
  assert.equal(found.error?.code, 'session/agent-busy')
})

test('a goal whose rounds are used up is blocked and refuses resume until maxGoalRounds is raised', async () => {
  const host = createHost()
  const drive = host.open({ id: 's1' })
  const goals = host.services.goals
  goals.create(drive.agent, { objective: 'work', maxGoalRounds: 1 })
  assert.equal(host.goalRound('s1'), true)
  drive.step()
  await drive.endTurn()
  assert.equal(host.goalRound('s1'), false)
  let goal = goals.get(drive.agent)
  assert.equal(goal.phase, 'blocked')
  assert.equal(goal.blockedReason.code, 'round-limit')
  assert.throws(() => goals.resume(drive.agent, { id: goal.id, revision: goal.revision }), /exhausted 1 goal rounds; increase maxGoalRounds/)
  assert.throws(() => goals.resume(drive.agent, { id: goal.id, revision: goal.revision - 1 }), { code: 'GOAL_STALE_REVISION' })
  goal = goals.edit(drive.agent, { id: goal.id, revision: goal.revision }, { maxGoalRounds: 3 })
  assert.equal(goals.resume(drive.agent, { id: goal.id, revision: goal.revision }).phase, 'active')
})

test('a restart disarms a goal and a goal call needs the live agent', () => {
  const host = createHost()
  const { agent } = host.open({ id: 's1' })
  goalsCreate(host, agent)
  const next = host.restart()
  const live = next.open({ id: 's1' }).agent
  assert.equal(next.services.goals.get(live).activation, 'disarmed')
  assert.throws(() => next.services.goals.get(agent), { code: 'GOAL_AGENT_NOT_LIVE' })
})

test('steering from agent/turn-stopping keeps the turn going for another step', async () => {
  const host = createHost()
  const drive = host.open({ id: 's1' })
  host.ctx.on('agent/turn-stopping', ({ agent }) => { if (agent.inbox.nextStep.length === 0) agent.steer(message('one more')) }, {})
  host.say('s1', 'go')
  drive.step()
  assert.deepEqual(await drive.endTurn(), { continued: true })
  assert.equal(texts(drive.step()), 'one more')
})

test('runMaintenance refuses while the agent is working', () => {
  const host = createHost()
  const drive = host.open({ id: 's1' })
  host.say('s1', 'go')
  assert.throws(() => drive.agent.runMaintenance(() => {}), /already has active work/)
})

function goalsCreate(host, agent) {
  return host.services.goals.create(agent, { objective: 'work' })
}

// ---- the plugin on this host: H06, H08, H13 ---------------------------------------------------------------------

/** A host with the plugin, and a chain started by session s1 through relay_start. */
async function chainHost() {
  const host = createHost({ plugin, config: { pluginVerify: false, independentReview: false, requireHumanFinish: false, requireAcceptance: false } })
  const cwd = workspace()
  const drive = host.open({ id: 's1', cwd })
  host.say('s1', 'start a chain')
  drive.step()
  const started = await host.callTool('s1', 'relay_start', { objective: 'ship the thing' })
  assert.equal(started.ok, true, JSON.stringify(started))
  return { host, drive, cwd, chainId: started.chainId }
}

test('H06: a notice held while the head works reaches it at the next step', async (t) => {
  const { host, drive } = await chainHost()
  t.after(() => host.dispose())
  assert.equal(host.engine.notifySession('s1', 'held notice'), true)
  drive.step({ text: 'working' })
  // DSH awaits between publishing one step's events and claiming the next step's inbox (the model call, the tools).
  await new Promise(resolve => setImmediate(resolve))
  assert.match(texts(drive.step({ text: 'still working' })), /held notice/)
})

test('H06 done the host\'s way: the held notice goes out after the event, and reaches the next step', async (t) => {
  const { host, drive } = await chainHost()
  t.after(() => host.dispose())
  assert.equal(host.engine.notifySession('s1', 'held notice'), true)
  drive.step({ text: 'working' })
  assert.equal(host.engine.flushNotices('s1'), true)
  assert.match(texts(drive.step({ text: 'still working' })), /held notice/)
})

/** The chain waits for the user's own words. */
async function waitingForWords() {
  const world = await chainHost()
  const result = await world.host.callTool('s1', 'relay_checkpoint', { blocker: { kind: 'external', who: 'human', action: 'deploy to production', userWords: '我授权部署' }, note: 'waiting for the user' })
  assert.notEqual(result.ok, false, JSON.stringify(result))
  await world.drive.endTurn()
  return world
}

test('H08: the user\'s words sent from the panel start a turn that runs', async (t) => {
  const { host, drive, chainId } = await waitingForWords()
  t.after(() => host.dispose())
  host.engine.sayToSession({ chainId, text: '我授权部署' })
  assert.match(texts(drive.step()), /我授权部署/)
})

test('H08 done the host\'s way: the words go in with a user source, and the turn runs', async (t) => {
  const { host, drive, chainId } = await waitingForWords()
  t.after(() => host.dispose())
  const original = host.engine.ctx
  const agents = original.get('agents')
  const withSource = agent => (agent === undefined ? undefined : Object.create(agent, {
    followup: { value: words => agent.followup(words.source === undefined ? { ...words, source: { kind: 'user' } } : words) },
  }))
  host.engine.ctx = Object.create(original, { get: { value: name => (name === 'agents' ? { ...agents, get: id => withSource(agents.get(id)) } : original.get(name)) } })
  try {
    host.engine.sayToSession({ chainId, text: '我授权部署' })
  } finally {
    host.engine.ctx = original
  }
  assert.match(texts(drive.step()), /我授权部署/)
})

/** A chain in its final review, with reviewer r1 working. */
async function reviewing() {
  const world = await chainHost()
  const { host, chainId, cwd } = world
  const { store } = host.engine.findChain(chainId)
  store.update(chainId, (record) => {
    record.status = 'reviewing'
    record.review = { sessionId: 'r1', round: 1, startedAt: new Date().toISOString() }
    record.sessions.push({ sessionId: 'r1', role: 'reviewer', index: record.sessions.length, joinedAt: new Date().toISOString(), parentSessionId: null })
  })
  host.engine.statusCache = null
  // Opened after it joined the chain, as the plugin opens its reviewers.
  const reviewer = host.open({ id: 'r1', cwd })
  reviewer.agent.followup(relayMessage('<relay_review>review it</relay_review>'))
  reviewer.step({ text: 'reading' })
  return { ...world, reviewer, store }
}

test('H13: a reviewer whose turn ends without a verdict is asked for it and takes another step', { todo: 'R01' }, async (t) => {
  const { host, reviewer } = await reviewing()
  t.after(() => host.dispose())
  const ended = await reviewer.endTurn()
  assert.ok(ended.continued || ended.nextTurn, `the reviewer stopped: ${JSON.stringify(ended)}`)
  assert.match(texts(reviewer.step()), /relay_review_due/)
})

test('H13 done the host\'s way: steering the reminder from agent/turn-stopping gives the reviewer another step', async (t) => {
  const { host, reviewer } = await reviewing()
  t.after(() => host.dispose())
  host.ctx.on('agent/turn-stopping', ({ agent }) => {
    if (agent.id === 'r1') agent.steer(relayMessage('<relay_review_due>call relay_review</relay_review_due>'))
  })
  assert.deepEqual(await reviewer.endTurn(), { continued: true })
  assert.match(texts(reviewer.step()), /relay_review_due/)
})
