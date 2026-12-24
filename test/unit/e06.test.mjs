// E06a (H17): a handoff hands the successor what the retired head had not taken in (the plugin's held notices, a
// worker's question, a person's queued words, and a person's words of the turn the handoff cut off); a reload of the
// plugin keeps the notices it held in memory as untold, sent once the session is next idle.
// E06b (H17): a handoff waits for the idle that ends the head's turn (a git commit sent with relay_checkpoint ready is
// not cut); a successor opened before the handoff's last write failed is stopped with its goal paused; the background
// jobs the old head left running are named in the new head's brief and their end reaches the new head.
import assert from 'node:assert/strict'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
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

// ---- E06b ---------------------------------------------------------------------------------------------------------

const BRIEF = '<!-- relay:state -->\ndone: the first part\nnext action: pass F001\nverification commands: node check.js\ntraps: none known\n<!-- /relay:state -->\n\n# Handoff\n'

test('H17 batch: relay_checkpoint ready sent with a git commit in one batch hands off only after the turn ends', async (t) => {
  // No cooldown: the step boundary right after the checkpoint is judged at once, as a commit lasting longer than it is.
  const world = await chainWorld({ config: { cooldownMs: 0 } })
  t.after(() => world.host.dispose())
  await ready(world)
  writeFileSync(join(world.dir, 'HANDOFF.md'), BRIEF)
  world.host.say('s1', 'wrap up and commit')
  world.drive.step({ text: 'checkpoint and commit' })
  const result = await world.host.callTool('s1', 'relay_checkpoint', { ready: true, note: 'wrapping up' })
  assert.notEqual(result.ok, false, JSON.stringify(result))
  // The checkpoint's result lands at a step boundary while the git commit of the same batch still runs.
  world.drive.step({ text: 'checkpoint done', toolResult: 'checkpoint recorded' })
  await new Promise(resolve => setTimeout(resolve, 300))
  await settle(5)
  assert.equal(world.chain().currentSessionId, 's1', 'no handoff at the step boundary')
  assert.equal(world.drive.agent.status, 'running', 'the turn (and the commit in it) is not cut')
  assert.equal(world.host.ctx.get('goals').get(world.drive.agent)?.activation, 'disarmed', 'no goal round starts on the head after this turn')
  world.drive.step({ text: 'committed', toolResult: '[main abc123] wrap up' })
  await settle(3)
  assert.equal(world.chain().currentSessionId, 's1', 'still no handoff while the turn runs')
  await world.drive.endTurn()
  await until(() => world.chain().currentSessionId !== 's1', 'the handoff after the turn', 15000)
  assert.ok(world.engine.audit(world.chainId, 500).some(record => record.kind === 'handoff.completed'), 'the handoff completed once the head was idle')
})

test('H17 ready hold: a head that reports ready mid-turn gets no goal round before its handoff, even inside the cooldown', async (t) => {
  const world = await chainWorld()
  t.after(() => world.host.dispose())
  await ready(world)
  writeFileSync(join(world.dir, 'HANDOFF.md'), BRIEF)
  world.host.say('s1', 'wrap up')
  world.drive.step({ text: 'checkpoint' })
  world.engine.statsFor('s1').lastEvaluatedAt = Date.now()
  const result = await world.host.callTool('s1', 'relay_checkpoint', { ready: true, note: 'wrapping up' })
  assert.notEqual(result.ok, false, JSON.stringify(result))
  world.drive.step({ text: 'checkpoint done', toolResult: 'checkpoint recorded' })
  await settle(5)
  await world.drive.endTurn()
  await settle(3)
  assert.equal(world.chain().currentSessionId, 's1', 'the cooldown still holds the handoff')
  assert.equal(world.host.goalRound('s1'), false, 'no goal round starts on the head meanwhile')
  await until(() => world.chain().currentSessionId !== 's1', 'the handoff once the cooldown ends', 15000)
})

/** Make the store's write that names a successor as the head fail, as a disk refusing the rename does. */
function failHeadWrite(store) {
  const update = store.update
  store.update = (chainId, mutate) => update.call(store, chainId, (record) => {
    mutate(record)
    if (record.currentSessionId !== 's1') throw Object.assign(new Error('EPERM: operation not permitted, rename relay.json'), { code: 'EPERM' })
  })
  return () => { store.update = update }
}

test('H17 write failure: a successor opened before the last write failed is stopped with its goal paused, and after resuming only one head works', async (t) => {
  const world = await chainWorld()
  t.after(() => world.host.dispose())
  await ready(world)
  writeFileSync(join(world.dir, 'HANDOFF.md'), BRIEF)
  const restore = failHeadWrite(world.store)
  await assert.rejects(world.engine.handoff(world.chain(), world.drive.agent, 'checkpoint', world.store), /EPERM/)
  restore()
  const stopped = world.chain().pendingHandoff?.sessionId
  assert.equal(typeof stopped, 'string', 'the opened successor is on record')
  const orphan = world.host.drive(stopped)
  assert.equal(world.chain().currentSessionId, 's1')
  assert.equal(world.chain().status, 'paused')
  assert.equal(world.host.ctx.get('goals').get(orphan.agent)?.phase, 'paused', 'its goal is paused (it left the goal)')
  assert.equal(orphan.agent.status, 'idle', 'it is not working')
  assert.equal(orphan.agent.inbox.nextTurn.length + orphan.agent.inbox.nextStep.length, 0, 'its brief does not start a turn')
  assert.equal(world.host.goalRound(stopped), false, 'the round driver does not start it')
  // The human resumes the chain; the head hands off again (it reported ready) to one new successor.
  world.host.remote.setPaused(world.chainId, false)
  world.engine.statsFor('s1').ready = true
  world.engine.statsFor('s1').lastEvaluatedAt = 0
  await world.engine.evaluate(world.drive.agent)
  await until(() => !['s1', stopped].includes(world.chain().currentSessionId), 'the second handoff', 15000)
  const head = world.chain().currentSessionId
  assert.equal(world.host.ctx.get('goals').get(orphan.agent)?.phase, 'paused', 'the stopped successor stays out of its goal')
  assert.equal(world.host.goalRound(stopped), false, 'and the round driver still does not start it')
  const working = [stopped, head].filter(id => world.host.drive(id).agent.status !== 'idle' || world.host.drive(id).agent.inbox.nextTurn.length > 0)
  assert.deepEqual(working, [head], 'only the new head has work')
})

/** A native jobs registry with one job of s1 still running. */
function jobsService() {
  const listeners = []
  const job = { id: 'bash-1a2b', kind: 'bash', label: 'npm run build -- --watch=false', owner: 's1', status: 'running', startedAt: 1, output: { total: 24, earliest: 0, spillPaths: ['C:/tmp/bash-1a2b.out'] } }
  return {
    settle() {
      Object.assign(job, { status: 'completed', exitCode: 0, finishedAt: 2 })
      for (const listener of listeners) listener({ type: 'settled', job: { ...job } })
    },
    service: {
      list: caller => (job.owner === caller ? [{ ...job }] : []),
      readAt: (id, from, caller) => {
        if (caller !== job.owner) throw new Error(`job ${id} belongs to another session`)
        return { chunks: [{ at: 0, text: 'compiled 12 files\nBUILD-OK\n' }], next: 24, lossy: false }
      },
      events: { subscribe: (filter, listener) => { listeners.push(listener); return () => {} } },
    },
  }
}

test('H17 jobs: the new head\'s brief lists the background job the old head left running, and its end reaches the new head, not the old one', async (t) => {
  const jobs = jobsService()
  const world = await chainWorld({ services: { jobs: jobs.service } })
  t.after(() => world.host.dispose())
  await ready(world)
  writeFileSync(join(world.dir, 'HANDOFF.md'), BRIEF)
  const { successor, text } = await handOffAndRead(world)
  assert.match(text, /<relay_background_jobs>/)
  assert.match(text, /bash-1a2b/, 'the job id')
  assert.match(text, /npm run build -- --watch=false/, 'its command')
  assert.match(text, /C:\/tmp\/bash-1a2b\.out/, 'where its output is now')
  assert.match(text, /relay_job_settled/, 'and how its end reaches the new head')
  assert.ok(world.engine.audit(world.chainId, 500).some(record => record.kind === 'handoff.jobs'))
  const drive = world.host.drive(successor)
  for (let at = 0; at < 5 && drive.agent.status !== 'idle'; at += 1) {
    drive.step({ text: 'done' })
    await drive.endTurn()
    await settle(3)
  }
  // DSH tells the job's owner, waking the retired head; the plugin tells the new head instead.
  jobs.settle()
  world.drive.agent.followup({ id: 'job-notice', role: 'user', content: [{ type: 'text', text: 'Background job bash-1a2b completed' }], source: { kind: 'tool-jobs' } })
  await new Promise(resolve => setTimeout(resolve, 100))
  await settle(5)
  const seen = []
  for (let at = 0; at < 3 && drive.agent.status !== 'idle'; at += 1) seen.push(...drive.step({ text: 'reading' }))
  seen.push(...(world.engine.pendingNotices.get(successor) ?? []).map(item => ({ content: [{ text: item.text }] })))
  assert.match(texts(seen), /<relay_job_settled>[\s\S]*bash-1a2b[\s\S]*BUILD-OK/, 'the new head reads the job\'s end with its output')
  assert.equal(world.drive.agent.status, 'idle', 'the retired head is not woken')
  assert.equal(world.drive.agent.inbox.nextTurn.length, 0)
})
