// R06: the sessions the plugin opens sit in the workspace of the chain and leave the sidebar once let go (L01, native-17);
// the follow-up after a finished chain never holds the queue for good, and what went wrong with it is a to-do (L04,
// native-20). Each case is named after the review item it covers.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, realpathSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { test } from 'node:test'
import { createHost } from '../host.mjs'
import { tmpdir } from '../tmp.mjs'
import * as plugin from '../../index.js'
import { waitingItems } from '../../lib/inbox.js'
import { attentionItems } from '../../lib/notify-watch.js'

const workspace = (name = 'ws') => {
  const cwd = realpathSync(mkdtempSync(join(tmpdir(), `relay-r06-${name}-`)))
  execFileSync('git', ['init', '-q'], { cwd })
  return cwd
}
const baseConfig = { pluginVerify: false, independentReview: false, requireHumanFinish: false, requireAcceptance: false, workerApproval: 'inherit' }

/**
 * The Host's workspace registry as dsh-workspace keeps it: a workspace owns one canonical path and attaches only a
 * session whose cwd is that path; archiving writes the archive set and, with stopActivity, stops the session's work.
 */
function fakeRegistry(sessionCwd) {
  const workspaces = new Map()
  const archived = []
  const calls = []
  const make = (path) => {
    const entity = {
      path,
      sessionIds: [],
      async attachSession(sessionId) {
        const cwd = sessionCwd(sessionId)
        if (cwd === undefined || resolve(cwd) !== path) throw new Error(`cannot attach session '${sessionId}' to workspace '${path}': its cwd resolves to '${cwd}'`)
        calls.push(['attach', path, sessionId])
        if (!entity.sessionIds.includes(sessionId)) entity.sessionIds.unshift(sessionId)
      },
    }
    workspaces.set(path, entity)
    return entity
  }
  const registry = {
    async resolveByPath(path) { return workspaces.get(resolve(path)) },
    async create(path) { calls.push(['create', resolve(path)]); return workspaces.get(resolve(path)) ?? make(resolve(path)) },
    async archiveSession(sessionId, options = {}) {
      calls.push(['archive', sessionId, options])
      if (!archived.includes(sessionId)) archived.push(sessionId)
    },
    get archivedSessionIds() { return archived },
  }
  return { registry, workspaces, archived, calls, make }
}

/** A frozen two-feature chain started by s1, a session the person opened in a workspace of its own directory. */
async function chainInWorkspace(config = {}) {
  let host
  const fake = fakeRegistry(id => host.stored.get(id)?.header?.cwd)
  host = createHost({ plugin, config: { ...baseConfig, ...config }, services: { workspaceRegistry: fake.registry } })
  const cwd = workspace()
  const ws = fake.make(cwd)
  const drive = host.open({ id: 's1', cwd })
  await ws.attachSession('s1')
  host.say('s1', 'start a chain')
  drive.step()
  const started = await host.callTool('s1', 'relay_start', { objective: 'ship the thing' })
  assert.equal(started.ok, true, JSON.stringify(started))
  const chainId = started.chainId
  const { store } = host.engine.findChain(chainId)
  const doc = store.readFeatures(chainId)
  writeFileSync(join(store.truthDir, chainId, 'features.json'), JSON.stringify({ ...doc, verifyFull: 'node -e 0', features: ['F001', 'F002'].map(id => ({ id, title: id, priority: 1, passes: false, evidence: null, verify: 'node -e 0', coverage: 'full', acceptance: ['it runs'], notes: '' })) }, null, 2))
  writeFileSync(join(store.truthDir, chainId, 'PLAN.md'), '# Plan\n\nTwo features.\n')
  assert.equal((await host.callTool('s1', 'relay_checkpoint', { note: 'freeze the list' })).ok, true)
  return { host, drive, cwd, chainId, store, ws, fake }
}
const settle = () => new Promise(done => setTimeout(done, 20))
// Wider wait under a loaded full-unit run; successful paths normally settle in well under a second.
const until = async (test, ms = 10000) => {
  for (const end = Date.now() + ms; Date.now() < end;) {
    if (test()) return true
    await new Promise(done => setTimeout(done, 10))
  }
  return test()
}
const sessionsOf = (store, chainId) => store.readChain(chainId).sessions
const workerOf = (store, chainId) => sessionsOf(store, chainId).find(session => session.role === 'worker')?.sessionId
const brief = (store, chainId) => writeFileSync(join(store.truthDir, chainId, 'HANDOFF.md'), '<!-- relay:state -->\ndone: part one\nnext action: pass F002\nverification commands: node -e 0\n<!-- /relay:state -->\n')

// ---- L01: grouped in the chain's workspace, archived once let go ------------------------------------------------

test('L01: a worker the head delegates to joins the workspace of the chain, not "Ungrouped"', async (t) => {
  const { host, chainId, store, ws, fake } = await chainInWorkspace()
  t.after(() => host.dispose())
  const spawned = await host.callTool('s1', 'relay_spawn', { features: ['F001'] })
  assert.equal(spawned.ok, true, JSON.stringify(spawned))
  const worker = workerOf(store, chainId)
  assert.ok(await until(() => ws.sessionIds.includes(worker)), JSON.stringify(fake.calls))
  assert.equal(fake.calls.filter(call => call[0] === 'create').length, 0, 'the chain workspace existed: no second one')
})

test('L01: a successor joins the workspace of the chain; the session the person started the chain in is not archived', async (t) => {
  const { host, drive, chainId, store, ws, fake } = await chainInWorkspace()
  t.after(() => host.dispose())
  brief(store, chainId)
  const first = await host.engine.handoff(store.readChain(chainId), drive.agent, 'manual', store)
  const successor = first.newSessionId
  assert.ok(typeof successor === 'string' && successor !== 's1', JSON.stringify(first))
  assert.ok(await until(() => ws.sessionIds.includes(successor)), JSON.stringify(fake.calls))
  await settle()
  assert.deepEqual(fake.archived, [], 'the person\'s own head stays where they put it')
  // The successor the plugin opened is archived when it hands off in turn, stopped with it.
  brief(store, chainId)
  const second = await host.engine.handoff(store.readChain(chainId), host.ctx.agents.get(successor), 'manual', store)
  assert.ok(await until(() => fake.archived.includes(successor)), JSON.stringify(fake.calls))
  assert.deepEqual(fake.calls.find(call => call[0] === 'archive' && call[1] === successor)[2], { stopActivity: true })
  assert.ok(await until(() => ws.sessionIds.includes(second.newSessionId)))
  // Still listed in the chain detail (the panel opens it from there).
  assert.ok(host.remote.chainDetail(chainId).sessions.some(session => session.sessionId === successor && session.retiredAt !== null))
})

test('L01: a reviewer opened as a separate session joins the workspace, and is archived once let go', async (t) => {
  const { host, drive, chainId, store, cwd, ws, fake } = await chainInWorkspace()
  t.after(() => host.dispose())
  const opened = await host.engine.startReviewerSession({
    chain: store.readChain(chainId), store, head: drive.agent, cwd, prompt: '<relay_review>review it</relay_review>', requestId: 'r06', label: 'review',
    register: (sessionId) => {
      store.update(chainId, (record) => { record.sessions.push({ sessionId, role: 'reviewer', featureReview: 'F001', index: record.sessions.length, joinedAt: new Date().toISOString(), parentSessionId: null }) })
      host.engine.members.set(sessionId, { chainId, truthDir: store.truthDir })
    },
    unregister: () => {},
    shouldPrompt: () => false,
  })
  assert.ok(await until(() => ws.sessionIds.includes(opened.sessionId)), JSON.stringify(fake.calls))
  host.engine.retireFeatureReviewer(store, chainId, opened.sessionId, 'feature-review-timeout')
  assert.ok(await until(() => fake.archived.includes(opened.sessionId)), JSON.stringify(fake.calls))
  assert.ok(host.remote.chainDetail(chainId).sessions.some(session => session.sessionId === opened.sessionId && session.role === 'reviewer'))
})

test('L01: a worker in a worktree directory no workspace owns gets a workspace of that directory', async (t) => {
  const { host, drive, chainId, store, fake } = await chainInWorkspace()
  t.after(() => host.dispose())
  const tree = workspace('tree')
  const chain = store.readChain(chainId)
  const features = store.readFeatures(chainId).features.filter(feature => feature.id === 'F002')
  const created = await host.engine.spawnWorker(chain, store, drive.agent, features, { actor: 's1', cwd: tree })
  const worker = created?.sessionId ?? workerOf(store, chainId)
  assert.ok(await until(() => fake.workspaces.get(tree)?.sessionIds.includes(worker)), JSON.stringify(fake.calls))
  assert.deepEqual(fake.calls.filter(call => call[0] === 'create').map(call => call[1]), [tree])
})

test('L01: a worker that finished its features is archived when retired, and the chain detail still lists it', async (t) => {
  const { host, chainId, store, fake } = await chainInWorkspace()
  t.after(() => host.dispose())
  assert.equal((await host.callTool('s1', 'relay_spawn', { features: ['F001'] })).ok, true)
  const worker = workerOf(store, chainId)
  const answer = await host.callTool(worker, 'relay_checkpoint', { features: [{ id: 'F001', passes: true, evidence: 'ran node -e 0 for F001: exit 0', coverage: 'full' }] })
  assert.equal(answer.ok, true, JSON.stringify(answer))
  // Its turn ends: an idle worker whose features all pass is let go.
  const drive = host.drive(worker)
  drive.step()
  await drive.endTurn()
  host.engine.syncWorkerGoals(store.readChain(chainId), store)
  assert.ok(sessionsOf(store, chainId).find(session => session.sessionId === worker).retiredAt, 'the worker is retired')
  assert.ok(await until(() => fake.archived.includes(worker)), JSON.stringify(fake.calls))
  assert.ok(host.remote.chainDetail(chainId).sessions.some(session => session.sessionId === worker && session.retiredAt !== null))
})

// ---- the follow-up after the finish ----------------------------------------------------------------------------

/** A chain finished in a workspace, with aftercare on and its prompt file written. */
async function finished(config = {}) {
  const prompt = join(mkdtempSync(join(tmpdir(), 'relay-r06-prompt-')), 'prompt.md')
  writeFileSync(prompt, '复盘这条链\n')
  const world = await chainInWorkspace({ aftercareEnabled: true, aftercarePromptFile: prompt, ...config })
  const done = (chainId) => {
    world.store.update(chainId, (record) => { record.status = 'done' })
    world.host.engine.aftercare.enqueue(world.store.readChain(chainId), world.store, 'all passed')
  }
  const another = () => {
    const second = world.store.create({ objective: 'second chain', cwd: world.cwd, maxHandoffs: 4 })
    return second.chainId
  }
  return { ...world, done, another, aftercare: world.host.engine.aftercare }
}
const activeOf = aftercare => aftercare.state.active

test('L01: the follow-up session joins the workspace of the finished chain, and is archived when its turn ends', async (t) => {
  const { host, chainId, store, ws, fake, done, aftercare } = await finished()
  t.after(() => host.dispose())
  done(chainId)
  assert.ok(await until(() => activeOf(aftercare) !== null))
  const followUp = activeOf(aftercare).sessionId
  assert.ok(await until(() => ws.sessionIds.includes(followUp)), JSON.stringify(fake.calls))
  assert.ok(host.remote.chainDetail(chainId).sessions.some(session => session.sessionId === followUp && session.role === 'aftercare' && session.retiredAt === null))
  aftercare.noteEvent({ id: followUp }, { type: 'turn/end' })
  assert.ok(await until(() => fake.archived.includes(followUp)), JSON.stringify(fake.calls))
  const listed = host.remote.chainDetail(chainId).sessions.find(session => session.sessionId === followUp)
  assert.equal(listed.retireReason, 'aftercare-done')
  assert.ok(listed.retiredAt !== null)
})

test('L04: a follow-up still running when its time is up lets the next finished chain start, and leaves a to-do until dismissed', async (t) => {
  const { host, chainId, store, done, another, aftercare } = await finished()
  t.after(() => host.dispose())
  aftercare.timeoutMs = 600
  done(chainId)
  assert.ok(await until(() => activeOf(aftercare)?.chainId === chainId))
  const stuck = activeOf(aftercare).sessionId
  const second = another()
  done(second)
  await settle()
  assert.equal(activeOf(aftercare).chainId, chainId, 'the second waits while the first runs within its time')
  // The first never ends its turn (a pending approval, a question nobody answers).
  assert.ok(await until(() => activeOf(aftercare)?.chainId === second), 'the second chain starts once the first is overdue')
  assert.equal(store.readChain(chainId).aftercare.outcome, 'timeout')
  assert.equal(store.readChain(chainId).aftercare.sessionId, stuck)
  const items = waitingItems(host.engine.status(), { detail: () => null, headGone: () => false })
  const item = items.find(entry => entry.kind === 'aftercare' && entry.chainId === chainId)
  assert.ok(item, JSON.stringify(items))
  assert.match(item.text, /还没结束/)
  assert.equal(item.action.type, 'dismiss-aftercare')
  assert.ok(attentionItems(host.engine).some(entry => entry.kind === 'aftercare' && entry.chainId === chainId))
  assert.equal(host.remote.dismissAftercare(chainId).dismissed, true)
  assert.equal(waitingItems(host.engine.status(), { detail: () => null, headGone: () => false }).filter(entry => entry.kind === 'aftercare').length, 0)
})

test('L04: a chain whose follow-up cannot be opened goes to the back, then is given up with a to-do, and does not hold the next chain', async (t) => {
  const { host, chainId, store, done, another, aftercare } = await finished()
  t.after(() => host.dispose())
  aftercare.retryMs = 10
  const controller = host.ctx.get('sessionController')
  const create = controller.create.bind(controller)
  const second = another()
  const tried = []
  // Every create for the first chain fails; the second chain is not held behind its retries.
  controller.create = async (request) => {
    const entry = aftercare.state.pending[0]
    tried.push(entry?.chainId)
    if (entry?.chainId === chainId) throw new Error('no capacity')
    return create(request)
  }
  done(chainId)
  done(second)
  assert.ok(await until(() => activeOf(aftercare)?.chainId === second), JSON.stringify({ tried, state: aftercare.state }))
  aftercare.noteEvent({ id: activeOf(aftercare).sessionId }, { type: 'turn/end' })
  assert.ok(await until(() => store.readChain(chainId).aftercare?.outcome === 'failed'), JSON.stringify(aftercare.state))
  assert.equal(store.readChain(chainId).aftercare.attempts, 3)
  assert.equal(aftercare.state.pending.length, 0, 'given up: not tried again')
  const item = waitingItems(host.engine.status(), { detail: () => null, headGone: () => false }).find(entry => entry.kind === 'aftercare' && entry.chainId === chainId)
  assert.ok(item)
  assert.match(item.text, /没能开始（试了 3 次）：no capacity/)
})


test('L04: a follow-up a Host restart cut off is told to go on; one that cannot be reached becomes a to-do and frees the queue', async (t) => {
  const { host, chainId, done, another, aftercare } = await finished()
  t.after(() => host.dispose())
  done(chainId)
  assert.ok(await until(() => activeOf(aftercare) !== null))
  const followUp = activeOf(aftercare).sessionId
  // The Host stops while it runs: its turn end never comes, and the restarted plugin finds the slot taken.
  const restarted = host.restart()
  t.after(() => restarted.dispose())
  const { store: again } = restarted.engine.findChain(chainId)
  assert.ok(await until(() => typeof again.readChain(chainId).aftercare?.resumedAt === 'string'), JSON.stringify(again.readChain(chainId).aftercare))
  assert.equal(again.readChain(chainId).aftercare.outcome, 'running')
  assert.equal(activeOf(restarted.engine.aftercare)?.sessionId, followUp, 'it runs on and holds the slot again')
  const told = restarted.drive(followUp).step()
  assert.ok(told.some(message => /宿主重启打断了这次跟进/.test(JSON.stringify(message.content))), JSON.stringify(told))
  // A session the Host no longer has cannot be told: the queue goes on and the person hears about it.
  const second = another()
  again.update(second, (record) => { record.status = 'done' })
  restarted.engine.aftercare.enqueue(again.readChain(second), again, 'all passed')
  await settle()
  assert.equal(activeOf(restarted.engine.aftercare).chainId, chainId, 'the second waits behind the running one')
  restarted.engine.aftercare.state.active = { ...activeOf(restarted.engine.aftercare), sessionId: 'session-gone' }
  restarted.engine.aftercare.save()
  const third = restarted.restart()
  t.after(() => third.dispose())
  const { store: last } = third.engine.findChain(chainId)
  assert.ok(await until(() => last.readChain(chainId).aftercare?.outcome === 'interrupted'), JSON.stringify(last.readChain(chainId).aftercare))
  assert.ok(await until(() => activeOf(third.engine.aftercare)?.chainId === second))
  const item = waitingItems(third.engine.status(), { detail: () => null, headGone: () => false }).find(entry => entry.kind === 'aftercare' && entry.chainId === chainId)
  assert.ok(item)
  assert.match(item.text, /宿主重启打断了/)
})

// ---- P28: a follow-up that timed out is still archived once it ends -------------------------------------------------

/** One chain's follow-up runs past its time and the second chain's follow-up starts. */
async function overdue() {
  const world = await finished()
  world.aftercare.timeoutMs = 300
  world.done(world.chainId)
  assert.ok(await until(() => activeOf(world.aftercare)?.chainId === world.chainId))
  const stuck = activeOf(world.aftercare).sessionId
  world.host.drive(stuck).step()
  const second = world.another()
  world.done(second)
  assert.ok(await until(() => activeOf(world.aftercare)?.chainId === second), 'the second chain starts once the first is overdue')
  assert.equal(world.store.readChain(world.chainId).aftercare.outcome, 'timeout')
  return { ...world, stuck, second, next: activeOf(world.aftercare).sessionId }
}

test('L01 P28: a follow-up that timed out is archived when its turn ends later, and the next chain\'s follow-up runs on', async (t) => {
  const { host, chainId, store, fake, aftercare, stuck, second, next } = await overdue()
  t.after(() => host.dispose())
  assert.equal(fake.archived.includes(stuck), false)
  await host.drive(stuck).endTurn()
  assert.ok(await until(() => fake.archived.includes(stuck)), JSON.stringify(fake.calls))
  assert.equal(activeOf(aftercare)?.chainId, second, 'the follow-up of the next chain still holds the slot')
  assert.equal(activeOf(aftercare).sessionId, next)
  assert.equal(fake.archived.includes(next), false)
  assert.equal(store.readChain(second).aftercare.outcome, 'running')
  const listed = host.remote.chainDetail(chainId).sessions.find(session => session.sessionId === stuck)
  assert.ok(listed, 'the chain detail still lists it')
  assert.equal(listed.retireReason, 'aftercare-done')
  assert.ok(listed.retiredAt !== null)
  assert.equal(waitingItems(host.engine.status(), { detail: () => null, headGone: () => false }).filter(entry => entry.kind === 'aftercare' && entry.chainId === chainId).length, 0, 'the timeout to-do is gone once it ended')
  assert.deepEqual(aftercare.state.overdue, [])
})

test('L01 P28: the timed-out follow-up is still known after a restart and archived on its running→idle', async (t) => {
  const { host, chainId, aftercare, fake, stuck, second } = await overdue()
  assert.deepEqual(aftercare.state.overdue.map(entry => entry.sessionId), [stuck])
  const restarted = host.restart()
  t.after(() => restarted.dispose())
  const again = restarted.engine.aftercare
  assert.deepEqual(again.state.overdue.map(entry => entry.sessionId), [stuck], 'the timed-out session is in the saved state')
  assert.ok(await until(() => activeOf(again)?.chainId === second))
  again.noteStatus({ id: stuck }, 'running')
  again.noteStatus({ id: stuck }, 'idle')
  assert.ok(await until(() => fake.archived.includes(stuck)), JSON.stringify(fake.calls))
  assert.equal(activeOf(again)?.chainId, second, 'the next chain\'s follow-up is not ended by it')
  assert.equal(restarted.engine.findChain(chainId).store.readChain(chainId).aftercare.outcome, 'done')
})
