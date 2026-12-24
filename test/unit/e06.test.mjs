// E06a (H17): a handoff hands the successor what the retired head had not taken in (the plugin's held notices, a
// worker's question, a person's queued words, and a person's words of the turn the handoff cut off); a reload of the
// plugin keeps the notices it held in memory as untold, sent once the session is next idle.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { relayMessage } from '../../lib/engine.js'
import { chainWorld, settle, texts } from './relay-world.mjs'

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

/** The head s1 at work on a person's message: it has started answering it. */
async function headAtWork(world) {
  world.host.say('s1', 'please do F001 first')
  world.drive.step({ text: 'on it' })
  await settle(3)
  assert.equal(world.drive.agent.status, 'running')
}

/**
 * Hand off as the supervisor does when the head reports ready mid-turn (decideHandoff at a step); return what the
 * successor reads in its first steps.
 */
async function handOffAndRead(world) {
  const handed = await world.engine.handoff(world.chain(), world.drive.agent, 'checkpoint', world.store)
  assert.equal(typeof handed?.newSessionId, 'string', JSON.stringify(handed))
  const successor = world.chain().currentSessionId
  assert.notEqual(successor, 's1', 'the chain has a new head')
  const drive = world.host.drive(successor)
  const seen = []
  for (let at = 0; at < 3 && drive.agent.status !== 'idle'; at += 1) {
    seen.push(...drive.step({ text: 'reading' }))
    await settle(3)
  }
  return { successor, text: texts(seen) }
}

test('H17 held notice: a worker\'s question held while the head worked goes to the new head', async (t) => {
  const world = await chainWorld()
  t.after(() => world.host.dispose())
  await ready(world)
  await headAtWork(world)
  world.engine.notifySession('s1', '<relay_worker_blocked>\nWorker w-9 asks: which port does the dev server use?\n</relay_worker_blocked>')
  assert.equal((world.engine.pendingNotices.get('s1') ?? []).length, 1, 'held for the busy head')
  const { text } = await handOffAndRead(world)
  assert.match(text, /which port does the dev server use/, 'the successor reads the worker\'s question')
  assert.equal(world.engine.audit(world.chainId, 500).filter(record => record.kind === 'handoff.carried').length, 1)
})

test('H17 notice in the cut turn: a notice the head took in at a step of the turn the handoff cuts goes to the new head', async (t) => {
  const world = await chainWorld()
  t.after(() => world.host.dispose())
  await ready(world)
  await headAtWork(world)
  world.engine.notifySession('s1', '<relay_worker_blocked>\nWorker w-9 asks: which branch do I merge into?\n</relay_worker_blocked>')
  world.drive.step({ text: 'still on it' })
  await settle(3)
  world.drive.agent.steer(relayMessage('<relay_wrapup>\nWRAP-UP PROMPT\n</relay_wrapup>'))
  const seen = world.drive.step({ text: 'reading the notice' })
  assert.match(texts(seen), /which branch do I merge into/, 'the head took it in at its next step')
  assert.equal((world.engine.pendingNotices.get('s1') ?? []).length, 0)
  const { text } = await handOffAndRead(world)
  assert.match(text, /which branch do I merge into/, 'the successor reads it too')
  assert.match(texts(seen), /WRAP-UP PROMPT/, 'a prompt of the plugin\'s own went in at that step too')
  assert.doesNotMatch(text.slice(text.indexOf('<relay_handoff_carried>')), /WRAP-UP PROMPT/, 'it is not handed on')
})

test('H17 queued words: what a person said to the head that it had not read yet goes to the new head', async (t) => {
  const world = await chainWorld()
  t.after(() => world.host.dispose())
  await ready(world)
  await headAtWork(world)
  world.host.say('s1', 'and do not touch the README')
  assert.equal(world.drive.agent.inbox.nextTurn.length, 1, 'queued in the head\'s inbox')
  const { text } = await handOffAndRead(world)
  assert.match(text, /had not read it yet: and do not touch the README/, 'the successor reads the person\'s queued words')
})

test('H17 answering words: what a person said that the head was answering when the handoff cut it off goes to the new head', async (t) => {
  const world = await chainWorld()
  t.after(() => world.host.dispose())
  await ready(world)
  await headAtWork(world)
  const { text } = await handOffAndRead(world)
  assert.match(text, /was answering it when it was retired: please do F001 first/, 'the successor reads the words the cut turn answered')
})

test('H17 answered words: words the head answered in a finished turn are not handed on', async (t) => {
  const world = await chainWorld()
  t.after(() => world.host.dispose())
  await ready(world)
  await headAtWork(world)
  await world.drive.endTurn()
  await settle(3)
  for (let at = 0; at < 5 && world.drive.agent.status !== 'idle'; at += 1) {
    world.drive.step({ text: 'done' })
    await world.drive.endTurn()
    await settle(3)
  }
  const { text } = await handOffAndRead(world)
  assert.doesNotMatch(text, /please do F001 first/, 'nothing answered already is handed on')
  assert.equal(world.engine.audit(world.chainId, 500).filter(record => record.kind === 'handoff.carried').length, 0)
})

test('H17 reload: a notice the plugin held in memory is kept across a reload and reaches the head when it is next idle', async (t) => {
  const before = await chainWorld()
  t.after(() => before.host.dispose())
  await ready(before)
  await headAtWork(before)
  before.engine.notifySession('s1', '<relay_worker_blocked>\nWorker w-9 asks: may I bump the lockfile?\n</relay_worker_blocked>')
  assert.equal((before.engine.pendingNotices.get('s1') ?? []).length, 1, 'held for the busy head')
  const host = before.host.restart()
  t.after(() => host.dispose())
  const { store } = host.engine.findChain(before.chainId)
  assert.match(JSON.stringify(store.readChain(before.chainId).untold ?? []), /may I bump the lockfile/, 'kept as untold for the head')
  await until(() => host.drive('s1') !== undefined, 'the head is loaded')
  const drive = host.drive('s1')
  const seen = []
  for (let at = 0; at < 6; at += 1) {
    if (drive.agent.status === 'idle') {
      await host.engine.evaluate(drive.agent)
      await settle(3)
      if (drive.agent.status === 'idle') break
    }
    seen.push(...drive.step({ text: 'working' }))
    await drive.endTurn()
    await settle(3)
  }
  assert.match(texts(seen), /may I bump the lockfile/, 'the head reads it after the reload')
  assert.doesNotMatch(JSON.stringify(store.readChain(before.chainId).untold ?? []), /may I bump the lockfile/, 'and it leaves the untold list')
})
