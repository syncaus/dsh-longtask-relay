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
    warn: () => {}, noteAftercare: (chainId, patch, fresh, level) => notes.push({ chainId, ...patch, level: level ?? 'normal' }), placeSession: async () => true, archiveSession: async () => {},
    chainIndex: { entries: () => chains.map(chain => ({ chainId: chain.chainId, truthDir: home })) },
    storeFor: () => ({ cwd: home, truthDir: home, readChain: id => chains.find(chain => chain.chainId === id), readAudit: () => [] }),
  }
  const file = join(home, 'trigger.json')
  const open = (more = {}) => {
    const trigger = new AftercareTrigger(engine, { home, retryMs: 20, requestMs: 60_000, claimMs: 60_000, ...options, ...more })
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

test('手动复盘：启动与恢复不再补排已完成链，只有手动触发才入队', async (t) => {
  const chains = [{ chainId: 'long-ago', status: 'done', finishedAt: '2026-01-01T00:00:00.000Z' }, { chainId: 'no-time', status: 'done' }]
  const w = world(t, { chains })
  const first = w.open()
  first.pump = async () => {}
  await first.resume()
  await new Promise(resolve => setTimeout(resolve, 80))
  assert.deepEqual(first.state.pending, [], 'done chains are not queued by resume or the periodic timer')
  const store = { cwd: w.home, truthDir: w.home }
  assert.equal(first.submit(chains[0], store, 'manual evidence'), 'queued')
  assert.deepEqual(first.state.pending.map(item => item.chainId), ['long-ago'])
  assert.equal(first.submit(chains[0], store, 'again'), 'already')
  assert.equal(w.read().pending.length, 1, 'the manually triggered chain is persisted in the queue')
  // Chains finished while the plugin was off are still not picked up by a later start.
  chains.push({ chainId: 'while-off', status: 'done', finishedAt: new Date(Date.now() - 1000).toISOString() })
  const second = w.open()
  second.pump = async () => {}
  await second.resume()
  assert.equal(second.state.pending.some(item => item.chainId === 'while-off'), false)
  assert.equal(second.state.pending.some(item => item.chainId === 'long-ago'), true, 'the pending queue survives a reload')
})

test('深度代码审查档：自带多维度提示词，与普通复盘各自去重，共用串行队列', async (t) => {
  const w = world(t)
  const chain = { chainId: 'a', status: 'done', finishedAt: new Date().toISOString() }
  const store = { cwd: w.home, truthDir: w.home }
  const trigger = w.open()
  /** A transient state write failure is retryable; the tier must still queue once the write goes through. */
  const submit = (...args) => {
    for (let attempt = 0; attempt < 5; attempt += 1) {
      const result = trigger.submit(...args)
      if (result !== 'failed') return result
    }
    return 'failed'
  }
  assert.equal(trigger.submit(chain, store, 'evidence'), 'queued')
  await until(() => w.calls.prompts.length === 1, 'the normal follow-up prompt')
  assert.match(w.calls.prompts[0].text, /复盘这一条链/)
  assert.doesNotMatch(w.calls.prompts[0].text, /多维度深度代码审查/)
  assert.match(w.calls.prompts[0].text, /插件目录:/)
  assert.match(w.calls.prompts[0].text, /复盘数据目录:/)
  assert.equal(submit(chain, store, 'evidence', 'deep'), 'queued')
  await new Promise(resolve => setTimeout(resolve, 20))
  assert.equal(w.calls.creates, 1, 'the deep review waits while the normal follow-up runs')
  assert.equal(trigger.submit(chain, store, 'again', 'deep'), 'already')
  trigger.noteEvent({ id: 's1' }, { type: 'turn/end' })
  await until(() => w.calls.prompts.length === 2, 'the deep review prompt after the normal one ends')
  assert.equal(w.calls.creates, 2)
  assert.equal(w.calls.prompts[1].sessionId, 's2')
  assert.match(w.calls.prompts[1].text, /深度代码审查与性能优化/)
  assert.match(w.calls.prompts[1].text, /多维度审查插件源码/)
  assert.match(w.calls.prompts[1].text, /不要改原任务工作区的业务代码/)
  const saved = w.read()
  assert.equal(saved.triggered.a.sessionId, 's1')
  assert.equal(saved.triggered.a.level, 'normal')
  assert.equal(saved.triggered['a:deep'].sessionId, 's2')
  assert.equal(saved.triggered['a:deep'].level, 'deep')
  assert.equal(trigger.submit(chain, store, 'again', 'normal'), 'already')
  assert.equal(trigger.submit(chain, store, 'again', 'deep'), 'already')
  assert.equal(w.notes.filter(note => note.level === 'normal' && note.outcome === 'running').length, 1)
  assert.equal(w.notes.filter(note => note.level === 'deep' && note.outcome === 'running').length, 1)
})

test('深度代码审查档：可配置独立提示词文件；上一次深度审查失败后可以单独重试，不影响普通档记录', async (t) => {
  const w = world(t)
  writeFileSync(join(w.home, 'deep.md'), '自定义深度审查提示\n')
  w.engine.config.aftercareDeepPromptFile = 'deep.md'
  const chain = { chainId: 'a', status: 'done', finishedAt: new Date().toISOString() }
  const store = { cwd: w.home, truthDir: w.home }
  const trigger = w.open()
  /** A transient state write failure is retryable; the tier must still queue once the write goes through. */
  const submit = (...args) => {
    for (let attempt = 0; attempt < 5; attempt += 1) {
      const result = trigger.submit(...args)
      if (result !== 'failed') return result
    }
    return 'failed'
  }
  assert.equal(submit(chain, store, 'evidence', 'deep'), 'queued')
  await until(() => w.calls.prompts.length === 1, 'the configured deep prompt')
  assert.match(w.calls.prompts[0].text, /自定义深度审查提示/)
  assert.doesNotMatch(w.calls.prompts[0].text, /多维度审查插件源码/)
  // A failed deep run can be triggered again on its own; the normal tier stays untouched.
  trigger.state.triggered.a = { sessionId: 's-normal', triggeredAt: new Date().toISOString() }
  trigger.state.triggered['a:deep'] = { sessionId: 's1', failedAt: new Date().toISOString() }
  trigger.state.active = null
  assert.equal(trigger.save(), true)
  assert.equal(submit(chain, store, 'retry', 'deep'), 'queued')
  await until(() => w.calls.prompts.length === 2, 'the deep retry prompt')
  assert.equal(w.calls.prompts[1].text.includes('自定义深度审查提示'), true)
  assert.equal(trigger.state.triggered['a:deep'].sessionId, 's2')
  assert.equal(trigger.state.triggered.a.sessionId, 's-normal', 'the normal tier record is untouched')
})
