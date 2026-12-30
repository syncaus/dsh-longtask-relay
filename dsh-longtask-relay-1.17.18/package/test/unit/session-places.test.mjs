// CR13: background session places. A session holds its place until its first turn starts; a handoff that waits for a
// place is seen and goes before the delegations and groups in line.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { join } from 'node:path'
import { test } from 'node:test'
import { loadClient } from './client-kit.mjs'
import { chainWorld, feature } from './relay-world.mjs'

const BRIEF = '<!-- relay:state -->\nnext action: go on with F001\nverification commands: node check.js\n<!-- /relay:state -->\n'
const TWO = [feature('F001'), feature('F002')]
// As dsh-session-title's rename: the session's log gets a session/title event.
const services = { sessionTitle: { rename: (session, title) => { session.append('session/title', { title, messageSeqs: [], source: { kind: 'user' } }) } } }
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
const until = async (what, ms = 10_000) => {
  for (const end = Date.now() + ms; Date.now() < end; await sleep(20)) if (what()) return true
  return false
}

/** A chain on a host with one session place; `created` and `prompted` are the sessions the plugin opened and briefed. */
async function place(t, features = TWO) {
  const w = await chainWorld({ config: { maxConcurrentSessions: 1, cooldownMs: 0 }, services, features })
  t.after(() => w.host.dispose())
  const controller = w.engine.ctx.get('sessionController')
  const [create, prompt] = [controller.create.bind(controller), controller.prompt.bind(controller)]
  const [created, prompted] = [[], []]
  controller.create = async (request) => { const made = await create(request); created.push(made.sessionId); return made }
  controller.prompt = async (request) => { const done = await prompt(request); prompted.push(request.sessionId); return done }
  const head = w.engine.ctx.get('agents').get('s1')
  return { ...w, controller, created, prompted, head, assigned: id => w.store.readFeatures(w.chainId).features.find(item => item.id === id).assignedSessionId }
}

/** The same, its head wrapped up while another session has the only place. `free` gives that place back. */
async function waiting(t, { queued = false } = {}) {
  const w = await place(t)
  w.engine.featureReviewRetryMs = 1000
  await w.engine.createSession(w.controller, { cwd: w.cwd })
  if (queued) assert.equal((await w.engine.spawn({ agent: w.head, features: ['F002'] })).queued, true)
  w.store.writeText(join(w.dir, 'HANDOFF.md'), BRIEF)
  w.host.say('s1', 'wrap up')
  w.drive.step({ text: 'wrapping up' })
  assert.equal((await w.host.callTool('s1', 'relay_checkpoint', { ready: true, note: 'wrapped up' })).ok, true)
  w.drive.step({ text: 'done', toolResult: 'recorded' })
  await w.drive.endTurn()
  assert.ok(await until(() => w.engine.audit(w.chainId, 200).some(record => record.kind === 'handoff.waiting') && !w.engine.busyChains.has(w.chainId)))
  const [holder] = w.created
  return {
    ...w,
    free: () => w.engine.noteActivity(holder, 'turn/start'),
    row: () => { w.engine.statusCache = null; return w.engine.status().find(item => item.chainId === w.chainId) },
    /** The head got its goal back: end the rounds it runs until the handoff went through. */
    handedOff: async () => {
      for (const end = Date.now() + 15_000; Date.now() < end; await sleep(100)) {
        if (w.chain().currentSessionId !== 's1') return true
        if (w.head.status === 'running' && !w.engine.busyChains.has(w.chainId)) { w.drive.step({ text: 'a round' }); await w.drive.endTurn() }
      }
      return false
    },
  }
}

test('CR13: a worker opening in a worktree holds its place from its creation to its first turn', async (t) => {
  const w = await place(t)
  execFileSync('git', ['add', '-A'], { cwd: w.cwd, stdio: 'pipe' })
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', 'commit', '-qm', 'base'], { cwd: w.cwd, stdio: 'pipe' })
  let looked = 0
  let open = 0
  const timer = setInterval(() => {
    if (w.created.length !== 1 || w.prompted.length !== 0) return
    looked += 1
    if (w.engine.capacityRefusal() === null) open += 1
  }, 1)
  await w.engine.openClusterGroup(w.chain(), w.store, w.head, { id: 'G1', title: 'g', features: ['F002'], isolation: 'worktree', reason: 'x' })
  clearInterval(timer)
  assert.ok(looked > 0, 'looked between its creation and its brief')
  assert.equal(open, 0, 'no place was free meanwhile')
  assert.equal(w.engine.capacityUsage().used, 1)
})

test('CR13: a session that will not start gives its place back: a refused brief, a cancelled worker', async (t) => {
  const w = await place(t)
  const prompt = w.controller.prompt
  w.controller.prompt = async () => { throw new Error('credential refused') }
  await assert.rejects(w.engine.spawn({ agent: w.head, features: ['F002'] }), /credential refused/)
  assert.equal(w.engine.capacityUsage().used, 0)
  w.controller.prompt = prompt
  const { sessionId } = await w.engine.createSession(w.controller, { cwd: w.cwd })
  assert.equal(w.engine.capacityUsage().used, 1)
  w.engine.cancelAgent(sessionId, 'taken back')
  assert.equal(w.engine.capacityUsage().used, 0)
})

test('CR13: a handoff that waits for a place says so in the status, in relay_status and in the pane, until it went through', async (t) => {
  const w = await waiting(t)
  const { handoffWaiting } = w.row()
  assert.match(handoffWaiting.reason, /maxConcurrentSessions/)
  assert.ok(Date.parse(handoffWaiting.since) <= Date.now())
  assert.deepEqual(w.engine.detail(w.chainId).chain.handoffWaiting, handoffWaiting)
  assert.deepEqual((await w.host.callTool('s1', 'relay_status', { chainId: w.chainId })).chains[0].handoffWaiting, handoffWaiting)
  const { phaseOf, rpChainStatus } = loadClient(['phaseOf', 'rpChainStatus'], { lookup: key => (key === 'rpHandoffWaitSentence' ? 'waits: {reason}' : key) })
  assert.equal(phaseOf(w.row()), 'phaseHandoffWait')
  assert.equal(rpChainStatus(w.row(), null, []).sentence, `waits: ${handoffWaiting.reason}`)
  w.free()
  assert.ok(await w.handedOff())
  assert.equal(w.row().handoffWaiting, undefined)
  assert.equal(w.created.length, 2, 'one successor')
  assert.equal(w.engine.audit(w.chainId, 200).filter(record => record.kind === 'handoff.waiting').length, 1)
})

test('CR13: a freed place goes to the waiting handoff, then to the delegation in line', async (t) => {
  const w = await waiting(t, { queued: true })
  w.free()
  await w.engine.drainDelegations(w.chainId)
  assert.equal(w.assigned('F002') ?? null, null, 'the place is the handoff\'s')
  assert.ok(await w.handedOff())
  const successor = w.chain().currentSessionId
  assert.equal(successor, w.created[1])
  assert.ok(await until(() => !w.engine.busyChains.has(w.chainId)))
  // A person stops it in its first turn: a notice that comes late (the trial run of the verify command) does not wake it.
  w.host.drive(successor).step()
  w.engine.notifySession(successor, 'a late notice')
  await w.engine.ctx.get('agents').get(successor).cancel({ kind: 'user' })
  await w.engine.drainDelegations(w.chainId)
  // The plugin's own retry may be opening it at this moment: the call above returns at once then.
  assert.ok(await until(() => w.assigned('F002') != null), JSON.stringify(w.engine.capacityUsage()))
  assert.equal(w.assigned('F002'), w.created[2])
})

test('CR13: a group leaves the place to the waiting handoff, for as long as the head\'s own turn keeps it from retrying', async (t) => {
  const w = await waiting(t)
  const group = { id: 'G1', title: 'g', features: ['F002'], isolation: 'shared', reason: 'x' }
  const open = () => w.engine.openClusterGroup(w.chain(), w.store, w.head, group)
  // The head runs a round before the place frees: no retry of the handoff comes through until it ends.
  if (w.head.status !== 'running') w.host.say('s1', 'go on')
  assert.equal(w.head.status, 'running')
  w.free()
  await assert.rejects(open(), /a handoff waits for a session place first \(maxConcurrentSessions\)/)
  // Longer than three retries.
  w.engine.slotWaiters.set(`${w.chainId}\nhandoff`, Date.now() - 60_000)
  w.engine.statsFor('s1').lastTurnEndAt = Date.now() - 70_000
  await assert.rejects(open(), /a handoff waits for a session place first/)
  // That turn ended and the handoff was not tried again (a person stopped the head): the place is anybody's.
  w.engine.statsFor('s1').lastTurnEndAt = Date.now() - 50_000
  assert.equal(w.engine.placeRefusal(), null)
  assert.equal(w.row().handoffWaiting, undefined)
})
