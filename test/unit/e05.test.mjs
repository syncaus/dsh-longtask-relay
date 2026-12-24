// E05a (H05): after a DSH restart nobody opens the sessions of a chain at work, and DSH loads only those whose turn it
// cut. The plugin loads the head and its workers not retired through sessionController.resolveAgent and their goals go
// on; a load that fails leaves a to-do with the Host's reason and what to press; the panel's 「继续」 on a worker that is
// not loaded loads it first instead of answering `not loaded`.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { waitingItems } from '../../lib/inbox.js'
import { chainWorld, settle } from './relay-world.mjs'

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
function restart(world) {
  const host = world.host.restart()
  const { store } = host.engine.findChain(world.chainId)
  return { ...world, host, engine: host.engine, store, chain: () => store.readChain(world.chainId) }
}

const goalOf = (world, id) => world.host.services.goals.get(world.host.drive(id).agent)
const audit = (world, kind) => world.store.readAudit(world.chainId, 1000).filter(record => record.kind === kind)
const todos = world => waitingItems(world.engine.status(), { detail: chainId => world.engine.detail(chainId), headGone: () => false, resumeOf: () => null, canSay: () => true })

async function withWorker(world) {
  const spawned = await world.host.callTool('s1', 'relay_spawn', { features: ['F001'] })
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
  assert.match(blocker.action, /「已处理，解除阻塞」/, 'what to press')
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
