// DSH #6 M5 / M6 / L6 / B1: the follow-up queue goes on after one failed write at start; a session that cannot be placed
// into its workspace is prompted all the same; a delivery cut off tells the task again; turning follow-ups on is not for
// the chains done before.
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { tmpdir } from '../tmp.mjs'
import { AftercareTrigger } from '../../lib/aftercare.js'
import { ChainClaims } from '../../lib/owner.js'

const until = async (holds, what) => {
  for (let t = 0; !holds(); t += 10) {
    if (t > 5000) assert.fail(`timed out waiting for ${what}`)
    await new Promise(resolve => setTimeout(resolve, 10))
  }
}

function world(t, { chains = [], options = {} } = {}) {
  const home = mkdtempSync(join(tmpdir(), 'relay-6-aftercare-'))
  writeFileSync(join(home, 'prompt.md'), '复盘这一条链\n')
  const calls = { creates: 0, prompts: [] }
  const controller = {
    async create() { return { sessionId: `s${calls.creates += 1}` } },
    async prompt(request) { calls.prompts.push({ sessionId: request.sessionId, text: request.content[0].text }) },
  }
  const notes = []
  const engine = {
    claims: new ChainClaims(join(home, 'owners')),
    config: { aftercarePromptFile: 'prompt.md' },
    ctx: { get: name => (name === 'sessionController' ? controller : undefined) },
    warn: () => {}, noteAftercare: (chainId, patch) => notes.push({ chainId, ...patch }), placeSession: async () => true, archiveSession: async () => {},
    chainIndex: { entries: () => chains.map(chain => ({ chainId: chain.chainId, truthDir: home })) },
    storeFor: () => ({ cwd: home, truthDir: home, readChain: id => chains.find(chain => chain.chainId === id), readAudit: () => [] }),
  }
  const file = join(home, 'trigger.json')
  const open = (more = {}) => {
    const trigger = new AftercareTrigger(engine, { home, retryMs: 20, sweepMs: 60_000, claimMs: 60_000, ...options, ...more })
    t.after(() => trigger.dispose())
    return trigger
  }
  return { home, engine, calls, notes, chains, open, read: () => JSON.parse(readFileSync(file, 'utf8')), write: state => { mkdirSync(home, { recursive: true }); writeFileSync(file, JSON.stringify({ version: 1, active: null, pending: [], triggered: {}, overdue: [], ...state })) } }
}
const queued = (chainId, extra = {}) => ({ chainId, cwd: null, truthDir: null, finishedAt: '2026-12-01T00:00:00.000Z', attempts: 0, ...extra })

test('#6 M5 重启时记录写盘失败一次：稍后再试，跟进和后面的队列照常走', async (t) => {
  const w = world(t)
  w.write({ active: { chainId: 'a', sessionId: 'old', startedAt: '2026-12-01T00:00:00.000Z' }, pending: [queued('b')], since: '2026-12-01T00:00:00.000Z' })
  const trigger = w.open()
  const save = trigger.save.bind(trigger)
  let failures = 0
  trigger.save = (state) => {
    if (failures === 0 && state?.active?.resuming !== undefined) { failures += 1; return false }
    return save(state)
  }
  await trigger.resume()
  assert.equal(w.calls.prompts.length, 0)
  await until(() => w.calls.prompts.length === 1, 'the interrupted follow-up asked again')
  assert.equal(w.calls.prompts[0].sessionId, 'old')
  await until(() => trigger.state.active?.resuming === undefined, 'its resume recorded')
  trigger.noteEvent({ id: 'old' }, { type: 'turn/end' })
  await until(() => trigger.state.active?.chainId === 'b', 'the next chain')
})

test('#6 M6 会话一直归不进工作区：第三次照样投递，不作废这条跟进', async (t) => {
  const w = world(t)
  w.engine.placeSession = async () => false
  w.write({ pending: [queued('a')], since: '2026-12-01T00:00:00.000Z' })
  const trigger = w.open()
  await trigger.resume()
  await until(() => trigger.state.active !== null, 'the follow-up running')
  assert.deepEqual([w.calls.creates, w.calls.prompts.length], [1, 1])
  assert.match(w.calls.prompts[0].text, /复盘这一条链/)
  assert.equal(w.notes.some(note => note.outcome === 'failed'), false)
})

test('#6 L6 投递到一半被打断：接手后的提示里带上完整任务，并说明已经在做就不要从头再做', async (t) => {
  const w = world(t)
  w.write({ pending: [queued('a', { sessionId: 'old', requestId: 'r1', deliveringAt: '2026-12-01T00:00:01.000Z', prompting: true, placementPending: false })], since: '2026-12-01T00:00:00.000Z' })
  await w.open().resume()
  await until(() => w.calls.prompts.length === 1, 'the prompt')
  assert.equal(w.calls.prompts[0].sessionId, 'old')
  assert.match(w.calls.prompts[0].text, /继续[^]*不要从头再做[^]*如果上面没有[^]*复盘这一条链/)
})

test('#6 B1 打开跟进只对之后完成的链生效；关掉再打开也从打开那时算起', async (t) => {
  const chains = [{ chainId: 'long-ago', status: 'done', finishedAt: '2026-01-01T00:00:00.000Z' }, { chainId: 'no-time', status: 'done' }]
  const w = world(t, { chains })
  const first = w.open()
  first.pump = async () => {}
  await first.resume()
  assert.deepEqual(first.state.pending, [])
  assert.equal(typeof w.read().since, 'string')
  chains.push({ chainId: 'after', status: 'done', finishedAt: new Date(Date.now() + 5).toISOString() })
  assert.equal(first.sweep(), 1)
  assert.deepEqual(first.state.pending.map(item => item.chainId), ['after'])
  first.dispose()

  // The same after a restart with it still on: what was done meanwhile is caught up with.
  chains.push({ chainId: 'meanwhile', status: 'done', finishedAt: new Date(Date.now() + 5).toISOString() })
  const second = w.open()
  second.pump = async () => {}
  await second.resume()
  assert.deepEqual(second.state.pending.map(item => item.chainId), ['after', 'meanwhile'])
  // While another relayd has the queue, one with follow-ups off leaves it alone.
  const elsewhere = { ...w.engine, claims: new ChainClaims(join(w.home, 'owners')) }
  AftercareTrigger.turnedOff(elsewhere, { home: w.home })
  assert.equal(typeof w.read().since, 'string')
  second.dispose()

  AftercareTrigger.turnedOff(w.engine, { home: w.home })
  assert.equal(w.read().since, undefined)
  assert.equal(w.read().pending.length, 2, 'what was queued stays')
  chains.push({ chainId: 'while-off', status: 'done', finishedAt: new Date(Date.now() - 1000).toISOString() })
  const third = w.open()
  third.pump = async () => {}
  await third.resume()
  assert.equal(third.state.pending.some(item => item.chainId === 'while-off'), false)
})
