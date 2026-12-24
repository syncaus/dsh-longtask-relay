// U01: one list of what waits for a person (lib/inbox.js inboxScan), for the panel, its badge, Feishu and the webhook.
// Each case is named after the source item it proves (H18, M34, M36, M37, M38 of .relay/sets/review-1.15.0.md).
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { createHost } from '../host.mjs'
import { tmpdir } from '../tmp.mjs'
import * as plugin from '../../index.js'
import { HELD_MS, inboxScan, waitingItems } from '../../lib/inbox.js'

const BASE = { pluginVerify: false, independentReview: false, requireHumanFinish: false, requireAcceptance: false }
const workspace = () => {
  const cwd = mkdtempSync(join(tmpdir(), 'relay-u01-ws-'))
  execFileSync('git', ['init', '-q'], { cwd })
  return cwd
}

/** A host with the plugin and a chain started by s1. */
async function chainHost(t, config = {}, services = {}) {
  const host = createHost({ plugin, config: { ...BASE, ...config }, services })
  t.after(() => host.dispose())
  const cwd = workspace()
  const drive = host.open({ id: 's1', cwd })
  host.say('s1', 'start a chain')
  drive.step()
  const started = await host.callTool('s1', 'relay_start', { objective: 'ship the thing' })
  assert.equal(started.ok, true, JSON.stringify(started))
  const { store } = host.engine.findChain(started.chainId)
  const change = (fn) => { store.update(started.chainId, fn); host.engine.statusCache = null }
  return { host, drive, cwd, chainId: started.chainId, store, change }
}

/** The items of one chain; a first scan a grace ago, so the states that wait for it count now. */
function scan(host, chainId) {
  inboxScan(host.engine, { now: Date.now() - HELD_MS - 1 })
  return inboxScan(host.engine).filter(item => item.chainId === chainId)
}
const ofKind = (items, kind) => items.filter(item => item.kind === kind)
const press = (host, item, act, reason) => host.remote.inboxAct(item.key, act ?? item.action.type, reason === undefined ? {} : { reason })

test('H18 链头一轮出错后停住：过了宽限才出待办，「恢复目标并继续」之后目标在跑、待办消失', async (t) => {
  const world = await chainHost(t)
  const { host, drive, chainId } = world
  await drive.endTurn()
  world.change((record) => { record.status = 'active' })
  drive.agent.cancel({ kind: 'user' })
  const goals = host.services.goals
  if (goals.get(drive.agent) == null) goals.create(drive.agent, { objective: 'work' })
  goals.disarm(drive.agent)
  assert.equal(ofKind(inboxScan(host.engine).filter(item => item.chainId === chainId), 'stalled').length, 0, 'not before the grace')
  host.engine.inboxSince.clear()
  const [item] = ofKind(scan(host, chainId), 'stalled')
  assert.ok(item, 'a stopped head is a to-do after the grace')
  assert.equal(item.action.type, 'resume-goal')
  assert.ok(host.remote.listChains().inbox.some(entry => entry.key === item.key && entry.buttons.some(button => button.act === 'resume-goal')), 'the panel gets it with its button')
  await press(host, item)
  assert.equal(goals.get(drive.agent).activation, 'armed')
  assert.equal(ofKind(scan(host, chainId), 'stalled').length, 0)
})

test('H18 重启后链头没加载：过了宽限出「链头不在」，「打开链头」后加载、待办消失', async (t) => {
  const world = await chainHost(t)
  const host = world.host.restart()
  t.after(() => host.dispose())
  assert.equal(ofKind(inboxScan(host.engine).filter(item => item.chainId === world.chainId), 'head-gone').length, 0, 'not before the grace')
  host.engine.inboxSince.clear()
  const [item] = ofKind(scan(host, world.chainId), 'head-gone')
  assert.ok(item, 'an unloaded head is a to-do after the grace')
  assert.equal(item.action.type, 'open-head')
  await press(host, item)
  assert.ok(host.services.agents.get('s1'), 'the head is loaded')
  assert.equal(ofKind(scan(host, world.chainId), 'head-gone').length, 0)
})

test('H18 工作会话轮次用完：出待办，「恢复目标并继续」先调高轮数再恢复', async (t) => {
  const { host, drive, cwd, chainId, store, change } = await chainHost(t)
  await drive.endTurn()
  change((record) => { record.status = 'active' })
  const document = store.readFeatures(chainId) ?? { features: [] }
  store.writeFeatures(chainId, { ...document, features: [...(document.features ?? []), { id: 'F1', title: 'one', passes: false, assignedSessionId: 'w1' }] })
  change((record) => { record.sessions.push({ sessionId: 'w1', role: 'worker', index: record.sessions.length, joinedAt: new Date().toISOString(), parentSessionId: 's1' }) })
  const worker = host.open({ id: 'w1', cwd })
  const goals = host.services.goals
  const goal = goals.get(worker.agent) ?? goals.create(worker.agent, { objective: 'work', maxGoalRounds: 2 })
  host.stored.get('w1').roundsStarted = goal.maxGoalRounds
  if (goals.get(worker.agent).phase !== 'blocked') goals.block(worker.agent, { id: goals.get(worker.agent).id, revision: goals.get(worker.agent).revision }, { code: 'round-limit', message: 'used up' })
  host.engine.statusCache = null
  const [item] = ofKind(scan(host, chainId), 'stalled').filter(entry => entry.action.sessionId === 'w1')
  assert.ok(item, 'a worker out of rounds is a to-do')
  await press(host, item)
  const after = goals.get(worker.agent)
  assert.equal(after.phase, 'active')
  assert.ok(after.maxGoalRounds > goal.maxGoalRounds, 'its rounds were raised')
})

test('H18 规划中、评审中预算到顶：出待办，「调高上限」写进设置', async (t) => {
  const saved = []
  const configEditor = { entries: () => [{ options: { id: 'longtask-relay' } }], edit: async (_entry, fn) => { saved.push(fn()) } }
  const { host, chainId, change } = await chainHost(t, { maxChainTokens: 100 }, { configEditor })
  for (const status of ['planning', 'reviewing']) {
    change((record) => { record.status = status; record.tokens = 500 })
    const [item] = ofKind(scan(host, chainId), 'budget')
    assert.ok(item, `${status}: the reached cap is a to-do`)
    assert.equal(item.action.type, 'raise-budget')
    assert.equal(item.action.field, 'maxChainTokens')
    if (status === 'planning') {
      await press(host, item)
      assert.equal(saved.at(-1).maxChainTokens, item.action.to)
    }
  }
})

test('H18 换棒失败：出一条待办（不再另出一条报错），「继续」后链恢复', async (t) => {
  const { host, chainId, change } = await chainHost(t)
  change((record) => { record.status = 'paused'; record.pausedBy = 'handoff-failed'; record.lastError = 'could not open the next session' })
  const items = scan(host, chainId)
  assert.equal(ofKind(items, 'error').length, 0)
  const [item] = ofKind(items, 'handoff-failed')
  assert.ok(item)
  await press(host, item)
  assert.equal(host.engine.findChain(chainId).chain.status, 'active')
  assert.equal(ofKind(scan(host, chainId), 'handoff-failed').length, 0)
})

test('H18 规划中的链报 blocked=true：出待办，答复发给链头并清掉', async (t) => {
  const { host, chainId, change } = await chainHost(t)
  change((record) => { record.status = 'planning' })
  const result = await host.callTool('s1', 'relay_checkpoint', { blocked: true, note: 'which database?' })
  assert.notEqual(result.ok, false, JSON.stringify(result))
  host.engine.statusCache = null
  const items = scan(host, chainId)
  assert.equal(ofKind(items, 'error').length, 0)
  const [item] = ofKind(items, 'planning-blocked')
  assert.ok(item)
  await press(host, item, 'planning-note', 'use sqlite')
  assert.equal(host.engine.findChain(chainId).chain.lastError, null)
  assert.equal(ofKind(scan(host, chainId), 'planning-blocked').length, 0)
})

test('P2 规划中链的其他 lastError（换棒失败）出报错条目，不当成链头卡住', async (t) => {
  const { host, chainId, change } = await chainHost(t)
  change((record) => { record.status = 'planning'; record.lastError = 'handoff failed: no session place' })
  const items = scan(host, chainId)
  assert.equal(ofKind(items, 'planning-blocked').length, 0)
  assert.equal(ofKind(items, 'error').length, 1)
})

test('H18 任务文件目录不见了：出待办，按钮删掉这条链', async (t) => {
  const { host, chainId } = await chainHost(t)
  const chain = { ...host.engine.status().find(entry => entry.chainId === chainId), truthMissing: true }
  const [item] = waitingItems([chain], { detail: () => null })
  assert.equal(item.action.type, 'delete-chain')
  let deleted = null
  host.engine.deleteChain = (id) => { deleted = id; return { chainId: id } }
  const { actOnCard } = await import('../../lib/feishu-actions.js')
  await actOnCard(host.remote, item, 'delete-chain')
  assert.equal(deleted, chainId)
})

test('H18 评审没开起来：写明怎么修，按钮是重开那次评审（不是必被拒的「重新审查」）', async (t) => {
  const { host, chainId, change } = await chainHost(t, { independentReview: true })
  change((record) => { record.reviewFault = { what: 'the mapping review', reason: 'no session place', at: new Date().toISOString(), count: 2 } })
  const [item] = ofKind(scan(host, chainId), 'review-fault')
  assert.ok(item)
  assert.equal(item.action.type, 'retry-review')
  assert.match(item.text, /重开评审/)
  let asked = null
  host.engine.maybeStartMappingReview = (id) => { asked = id; return null }
  await press(host, item)
  assert.equal(asked, chainId)
})

test('M34 换棒次数到顶只出一条「调高上限」，不再另出一条阻塞', async (t) => {
  const { host, chainId, change } = await chainHost(t)
  change((record) => {
    Object.assign(record, { status: 'paused', pausedBy: 'handoff-limit', maxHandoffs: 3, handoffCount: 3, lastError: 'handoff limit reached' })
    record.blocker = { kind: 'external', who: 'human', action: 'raise maxHandoffs above 3, then resume the chain', since: new Date().toISOString() }
  })
  const items = scan(host, chainId)
  assert.equal(ofKind(items, 'blocker').length, 0)
  assert.equal(ofKind(items, 'error').length, 0)
  assert.equal(ofKind(items, 'handoff-limit').length, 1)
  assert.equal(ofKind(items, 'handoff-limit')[0].action.type, 'raise-handoff-limit')
})

test('M36 完成的链里没确认的裁定：有待办可确认，确认后不再计数', async (t) => {
  const { host, chainId, change } = await chainHost(t)
  change((record) => {
    record.status = 'done'
    record.rulings = { R1: { id: 'R1', summary: 'used sqlite', status: 'pending', userVisible: true, at: new Date().toISOString() } }
  })
  const [item] = ofKind(scan(host, chainId), 'rulings')
  assert.ok(item, 'a finished chain\'s pending ruling is a to-do')
  const listed = host.remote.listChains().inbox.find(entry => entry.key === item.key)
  assert.deepEqual(listed.buttons.map(button => button.act), ['confirm'], 'confirm only: no head is left to rework')
  await press(host, item, 'confirm')
  assert.equal(ofKind(scan(host, chainId), 'rulings').length, 0)
})

test('M38 模型自己处理的阻塞不算待办，重启后也不算', async (t) => {
  const world = await chainHost(t)
  const result = await world.host.callTool('s1', 'relay_checkpoint', { blocker: { kind: 'code', who: 'model', action: 'retry the flaky build' }, note: 'trying again' })
  assert.notEqual(result.ok, false, JSON.stringify(result))
  assert.ok(world.host.engine.findChain(world.chainId).chain.blocker, 'the blocker is recorded')
  assert.equal(ofKind(scan(world.host, world.chainId), 'blocker').length, 0)
  const host = world.host.restart()
  t.after(() => host.dispose())
  assert.equal(ofKind(scan(host, world.chainId), 'blocker').length, 0)
})

const look = { detail: () => null, held: () => false }
const planning = extra => ({ chainId: 'chain-a', status: 'planning', sessionsDetail: [], ...extra })

test('M38 映射评审没过的启动方案不算待办；评审通过后才算', () => {
  for (const status of ['running', 'failed', 'unopened', 'interrupted']) {
    assert.equal(ofKind(waitingItems([planning({ launchPending: true, mappingReview: { status } })], look), 'launch').length, 0, status)
  }
  assert.equal(ofKind(waitingItems([planning({ launchPending: true, mappingReview: { status: 'passed' } })], look), 'launch').length, 1)
})

test('M37 仍在评审的部分覆盖不算待办；评审完才算', () => {
  const chain = { chainId: 'chain-a', status: 'active', sessionsDetail: [], coveragePartial: 1 }
  const feature = { id: 'F1', passes: true, coverage: 'partial', acceptedBy: null }
  assert.equal(ofKind(waitingItems([chain], { ...look, detail: () => ({ features: [{ ...feature, reviewPending: true }] }) }), 'coverage').length, 0)
  assert.equal(ofKind(waitingItems([chain], { ...look, detail: () => ({ features: [{ ...feature, reviewPending: false }] }) }), 'coverage').length, 1)
})
