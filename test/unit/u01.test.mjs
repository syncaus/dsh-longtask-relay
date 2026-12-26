// U01: one list of what waits for a person (lib/inbox.js inboxScan), for the panel, its badge, Feishu and the webhook.
// Each case is named after the source item it proves (H18, M34, M36, M37, M38 of .relay/sets/review-1.15.0.md).
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync } from 'node:fs'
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
const press = (host, item, act, reason) => host.remote.inboxAct(item.key, act ?? item.action.type, reason)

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
  // H05: the plugin loads the head itself once DSH publishes its session controller; until then the head is not loaded.
  const host = world.host.restart({ hold: ['sessionController'] })
  t.after(() => host.dispose())
  assert.equal(ofKind(inboxScan(host.engine).filter(item => item.chainId === world.chainId), 'head-gone').length, 0, 'not before the grace')
  host.engine.inboxSince.clear()
  const [item] = ofKind(scan(host, world.chainId), 'head-gone')
  assert.ok(item, 'an unloaded head is a to-do after the grace')
  assert.equal(item.action.type, 'open-head')
  host.publish('sessionController')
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
  // Planning last: pressing the raise there puts the new cap into the running settings (P38), under which 500 is no longer at it.
  for (const status of ['reviewing', 'planning']) {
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

test('H18 P14 工作区整个被删、宿主不重启：直接出「目录不见了」带删除按钮，不出「在插件外被改」', async (t) => {
  const { host, drive, cwd, chainId } = await chainHost(t)
  const goal = host.services.goals.get(drive.agent)
  if (goal?.phase === 'active') host.services.goals.pause(drive.agent, { id: goal.id, revision: goal.revision })
  for (let i = 0; i < 5; i += 1) {
    const ended = await drive.endTurn()
    if (ended.continued !== true && ended.nextTurn !== true) break
    drive.step()
  }
  assert.equal(drive.agent.status, 'idle', 'the turn of the head is over (a chain is deleted only then)')
  const { rmSync } = await import('node:fs')
  rmSync(cwd, { recursive: true, force: true, maxRetries: 5 })
  host.engine.statusCache = null
  const items = scan(host, chainId)
  assert.deepEqual(items.map(item => item.key), [`tamper:${chainId}:gone`], JSON.stringify(items))
  assert.equal(items[0].action.type, 'delete-chain')
  await press(host, items[0])
  host.engine.statusCache = null
  assert.equal(scan(host, chainId).length, 0, 'deleting it takes the item away')
})

test('H18 评审中预算到顶停掉了评审：出「调高上限」，不出必再停的「重新开评审」；调高后才出重开', async (t) => {
  const { host, chainId, change } = await chainHost(t, { maxChainTokens: 100 })
  change((record) => { record.status = 'paused'; record.pausedBy = 'review-failed'; record.tokens = 500; record.lastError = 'the review session ended without a verdict (aborted by a hook: maxChainTokens)' })
  const items = scan(host, chainId)
  assert.deepEqual(items.map(item => `${item.kind}:${item.action?.type}`), ['budget:raise-budget'], JSON.stringify(items))
  assert.match(items[0].text, /评审中/)
  host.engine.config.maxChainTokens = 1000
  host.engine.statusCache = null
  assert.deepEqual(scan(host, chainId).map(item => `${item.kind}:${item.action?.type}`), ['review:restart-review'])
})

test('H18 评审没开起来：写明怎么修，按钮是重开那次评审（不是必被拒的「重新审查」）', async (t) => {
  const { host, chainId, change } = await chainHost(t, { independentReview: true })
  change((record) => { record.reviewFault = { what: 'the mapping review', reason: 'no session place', at: new Date().toISOString(), count: 2 } })
  const [item] = ofKind(scan(host, chainId), 'review-fault')
  assert.ok(item)
  assert.equal(item.action.type, 'retry-review')
  assert.match(item.text, /重开评审/)
  let asked = null
  host.engine.maybeStartMappingReview = (id) => { asked = id; host.engine.mappingRuns.add(id); return { status: 'running' } }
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

// ---- U01b: the webhook and the notify command tell the same items, through createInboxWatch ----------------------

const settle = async () => { for (let i = 0; i < 5; i += 1) await new Promise(resolve => setImmediate(resolve)) }
/** A notification watch over a chain's engine, with a notifier and a clock the test holds. */
async function notifyWorld(t, outcome = () => 'sent') {
  const world = await chainHost(t)
  world.host.engine.config.notifyWebhook = 'https://example.invalid/hook'
  const sent = []
  const clock = { at: Date.parse('2026-12-24T08:00:00Z') }
  const notifier = { deliver: async (notice) => { sent.push(notice); return outcome(notice) } }
  const { startNotificationWatch } = await import('../../lib/notify-watch.js')
  const stop = startNotificationWatch(world.host.ctx, world.host.engine, mkdtempSync(join(tmpdir(), 'relay-u01-notify-')), { now: () => clock.at, notifier })
  t.after(() => stop())
  const run = async () => { world.host.engine.statusCache = null; stop.run(); await settle() }
  return { ...world, sent, clock, run }
}
const awaiting = submittedAt => (record) => { record.status = 'awaiting_acceptance'; record.review = { summary: 'all good', submittedAt } }

test('H18 Webhook 和通知命令扫的是 inboxScan 的同一份条目', async (t) => {
  const { host, change } = await chainHost(t)
  change(awaiting('2026-12-24T08:00:00Z'))
  change((record) => { record.reviewFault = null; record.status = 'paused'; record.pausedBy = 'handoff-failed'; record.lastError = 'x' })
  const { attentionItems } = await import('../../lib/notify-watch.js')
  const keys = inboxScan(host.engine).map(item => item.key)
  assert.ok(keys.length > 0)
  assert.deepEqual(attentionItems(host.engine).map(item => item.key), keys)
})

test('H18 notify-8 驳回后马上再次交付，Webhook 和通知命令再通知一次', async (t) => {
  const { change, sent, run } = await notifyWorld(t)
  change(awaiting('2026-12-24T08:00:00Z'))
  await run()
  assert.equal(sent.filter(notice => notice.kind === 'accept').length, 1)
  change((record) => { record.status = 'active'; record.review = null })
  await run()
  change(awaiting('2026-12-24T08:05:00Z'))
  await run()
  assert.equal(sent.filter(notice => notice.kind === 'accept').length, 2, 'the second delivery is told too')
})

/** The watch over the real notifier (its 30-minute hold by key), posting to a recorded webhook. */
async function realNotifyWorld(t) {
  const world = await chainHost(t)
  world.host.engine.config.notifyWebhook = 'https://example.invalid/hook'
  const posts = []
  const clock = { at: Date.parse('2026-12-24T08:00:00Z') }
  const { createNotifier } = await import('../../lib/notify.js')
  const notifier = createNotifier({
    config: () => world.host.engine.config, warn: () => {}, now: () => clock.at,
    fetchImpl: async (url, init) => { posts.push(JSON.parse(init.body)); return { ok: true, status: 200, json: async () => ({}) } },
  })
  const { startNotificationWatch } = await import('../../lib/notify-watch.js')
  const stop = startNotificationWatch(world.host.ctx, world.host.engine, mkdtempSync(join(tmpdir(), 'relay-u01-notify-')), { now: () => clock.at, notifier })
  t.after(() => stop())
  const run = async () => { world.host.engine.statusCache = null; stop.run(); await settle() }
  return { ...world, posts, clock, run }
}

test('H18 notify-8 评审关着时驳回后 1 分钟再交付（验收条目 key 不变），真通知器仍再发一次', async (t) => {
  const { change, posts, clock, run } = await realNotifyWorld(t)
  // lib/engine.js settleUnreviewed with independentReview off: no submittedAt, no summary: the same key each delivery.
  const unreviewed = (record) => { record.status = 'awaiting_acceptance'; record.review = { round: 1, failedRounds: 0, skipped: 'disabled', outcome: null, evidence: 'all pass' } }
  change(unreviewed)
  await run()
  assert.equal(posts.filter(post => post.kind === 'accept').length, 1)
  change((record) => { record.status = 'active'; record.review = null })
  clock.at += 30_000
  await run()
  change(unreviewed)
  clock.at += 30_000
  await run()
  assert.equal(posts.filter(post => post.kind === 'accept').length, 2, 'the second delivery reaches the webhook within the 30-minute hold')
})

test('H18 notify-8 同一条阻塞清掉后几分钟又挂上，真通知器再发一次', async (t) => {
  const { change, posts, clock, run } = await realNotifyWorld(t)
  const raise = (record) => { record.status = 'paused'; record.pausedBy = 'blocked'; record.blocker = { kind: 'code', who: 'human', action: 'unplug the cache', at: '2026-12-24T08:00:00Z' } }
  change(raise)
  await run()
  assert.equal(posts.filter(post => post.kind === 'blocker').length, 1)
  change((record) => { record.status = 'active'; record.pausedBy = null; record.blocker = null })
  clock.at += 60_000
  await run()
  change(raise)
  clock.at += 60_000
  await run()
  assert.equal(posts.filter(post => post.kind === 'blocker').length, 2, 'the blocker raised again is told again')
  clock.at += 60_000
  await run()
  assert.equal(posts.filter(post => post.kind === 'blocker').length, 2, 'but only once while it stays')
})

test('H18 X05 状态读取抛错时本次跳过，不清已通知记录、不重发', async (t) => {
  const { host, change, sent, run } = await notifyWorld(t)
  change(awaiting('2026-12-24T08:00:00Z'))
  await run()
  assert.equal(sent.length, 1)
  const status = host.engine.status
  host.engine.status = () => { throw new Error('disk busy') }
  await run()
  host.engine.status = status
  await run()
  assert.equal(sent.length, 1, 'nothing told again after the failed read')
})

test('H18 M39 失败按 15 秒起倍增到 30 分钟退避；held 不算失败', async (t) => {
  const { change, sent, clock, run } = await notifyWorld(t, () => 'failed')
  change(awaiting('2026-12-24T08:00:00Z'))
  await run()
  assert.equal(sent.length, 1)
  const start = clock.at
  const at = async (ms) => { clock.at = start + ms; await run() }
  await at(14_000)
  assert.equal(sent.length, 1, 'not before 15 s')
  await at(15_000)
  assert.equal(sent.length, 2)
  await at(15_000 + 29_000)
  assert.equal(sent.length, 2, 'then 30 s')
  await at(15_000 + 30_000)
  assert.equal(sent.length, 3)
  let elapsed = 45_000
  for (let wait = 60_000; wait < 30 * 60_000; wait *= 2) { elapsed += wait; await at(elapsed) }
  const before = sent.length
  await at(elapsed + 30 * 60_000 - 1)
  assert.equal(sent.length, before, 'never more than 30 min apart, and not sooner')
  await at(elapsed + 30 * 60_000)
  assert.equal(sent.length, before + 1)
})

test('H18 M39 held（同一条刚发过）不算失败，不再重试', async (t) => {
  const { change, sent, clock, run } = await notifyWorld(t, () => 'held')
  change(awaiting('2026-12-24T08:00:00Z'))
  await run()
  clock.at += 60 * 60_000
  await run()
  assert.equal(sent.length, 1)
})

// ---- U01c: the panel's cards and its badge come from the host's inbox ---------------------------------------------

const { loadClient } = await import('./client-kit.mjs')
const client = loadClient(['rpBuildItems', 'attentionStateOf', 'rpReviewEndText', 'rpAcceptCard'])
const panelChain = extra => ({ chainId: 'chain-p', title: 'p', status: 'active', cwd: 'D:/w', sessionsDetail: [], waitingOn: [], ...extra })
const hostItem = (kind, action, extra = {}) => ({ key: `${kind}:chain-p:${action?.sessionId ?? ''}`, kind, chainId: 'chain-p', text: `${kind} text\nmore`, action, buttons: [{ act: action?.type ?? 'x', label: 'go' }], ...extra })
const badge = (chains, decisions, inbox) => client.attentionStateOf(chains, decisions, inbox).total
const cards = (chains, inbox, decisions = []) => client.rpBuildItems(chains, {}, decisions, inbox)

test('H18 面板待办由 host 的 inbox 得出：认得的用富卡片，其余用通用卡带按钮；角标数同一份', () => {
  const chains = [panelChain({ blocker: { kind: 'decision', who: 'human', action: 'pick' } })]
  const inbox = [
    hostItem('blocker', { type: 'clear-blocker' }),
    hostItem('head-gone', { type: 'open-head', sessionId: 's1' }),
    hostItem('handoff-failed', { type: 'resume' }),
    hostItem('stalled', { type: 'resume-goal', sessionId: 'w1' }),
    hostItem('budget', { type: 'raise-budget', field: 'maxChainTokens', to: 10 }),
  ]
  const items = cards(chains, inbox)
  assert.equal(items.map(item => item.kind).sort().join(','), 'blocker,inbox,inbox,inbox,inbox')
  const generic = items.filter(item => item.kind === 'inbox')
  assert.ok(generic.every(item => item.hostItems.length === 1 && item.hostItems[0].buttons.length > 0), 'each generic card carries its buttons')
  assert.equal(badge(chains, [], inbox), items.length)
  assert.equal(badge(chains, [], []), 0, 'no host item, no badge (the chain\'s own fields count for nothing)')
})

test('H18 M38 面板：模型自己处理的阻塞、仍在评审的部分覆盖，host 不报就不出卡、不计角标', () => {
  const chains = [panelChain({ blocker: { kind: 'code', who: 'model', action: 'retry' }, waitingOn: ['coverage'], sessionsDetail: [{ sessionId: 'w1', blocker: { kind: 'code', who: 'model', action: 'mine' } }] })]
  assert.equal(cards(chains, []).length, 0)
  assert.equal(badge(chains, [], []), 0)
})

test('M36 完成的链里没确认的裁定：面板有卡、角标计数；确认后（host 不再报）都消失', () => {
  const chains = [panelChain({ status: 'done', rulingsPending: 1, rulingsPendingUserVisible: 1 })]
  const inbox = [hostItem('rulings', { type: 'rulings', ids: ['R1'], pending: ['R1'], confirmOnly: true })]
  assert.equal(cards(chains, inbox).length, 1)
  assert.equal(badge(chains, [], inbox), 1)
  assert.equal(badge(chains, [], []), 0)
})

test('H18 评审连续不通过到上限：面板待办卡写最后一次没通过，不写「评审已通过」', () => {
  const review = { limitReached: true, failedRounds: 3, round: 3 }
  const chains = [panelChain({ status: 'awaiting_acceptance', review })]
  const [item] = cards(chains, [hostItem('review', { type: 'accept' })])
  assert.equal(item.kind, 'accept')
  assert.equal(item.summary, client.rpReviewEndText(review))
  assert.notEqual(item.summary, client.rpReviewEndText(null))
  const ctx = { chainsById: new Map(chains.map(chain => [chain.chainId, chain])), details: {}, busy: false, openChain: () => {} }
  const text = JSON.stringify(client.rpAcceptCard({ ...item, _ctx: ctx }, ctx))
  assert.ok(!text.includes('rpAcceptQuestion'), 'the card does not ask as after a passed review')
  assert.ok(text.includes('rpStatReviewLimit'), 'its chip says the last round did not pass')
})

test('H18 新动作都能经网关调用：每个 Remote 方法的参数是网关认得的普通标识符（无默认值、解构、剩余参数）', async () => {
  const { METHODS, RelayRemote } = await import('../../lib/remote.js')
  for (const name of ['inboxAct', 'openHead', 'resumeGoal', 'retryReview', 'raiseBudget', 'answerPlanning']) assert.ok(METHODS.includes(name), name)
  for (const name of METHODS) {
    const source = Function.prototype.toString.call(RelayRemote.prototype[name])
    const body = source.slice(source.indexOf('(') + 1, source.indexOf(')')).trim()
    for (const part of body === '' ? [] : body.split(',').map(entry => entry.trim())) assert.match(part, /^[$A-Z_a-z][$\w]*$/, `${name}: ${part}`)
  }
})

test('H18 评审连续不通过到上限：验收页的评审关写最后一次没通过，不写「第 N 轮通过」', () => {
  const { rpReviewGateResult } = loadClient(['rpReviewGateResult'])
  const limited = rpReviewGateResult({ limitReached: true, failedRounds: 3, round: 3, outcome: 'failed' })
  assert.ok(limited.includes('rpStatReviewLimit') && !limited.includes('rpReviewPassedRound'), limited)
  assert.ok(rpReviewGateResult({ round: 2, outcome: 'passed' }).includes('rpReviewPassedRound'))
  const source = readFileSync(new URL('../../client.js', import.meta.url), 'utf8')
  assert.ok(source.includes('gate2Result = rpReviewGateResult(review)'), 'the acceptance tab uses it')
})

test('H18 评审到上限或跳过：验收页页头副标题与第 3 关说明不写「评审已通过」', () => {
  const { rpAcceptanceTab } = loadClient(['rpAcceptanceTab'])
  const ctx = {
    act: () => {}, busy: false, busyFor: () => false, chainsById: new Map(), details: {}, finishEvidence: '', modal: null,
    openSession: () => {}, openTab: () => {}, say: () => {}, setDrawer: () => {}, setFinishEvidence: () => {}, setModal: () => {},
    statusOf: () => ({ pill: 'act', label: 'awaiting' }),
  }
  const render = review => JSON.stringify(rpAcceptanceTab(ctx, { chainId: 'chain-x', status: 'awaiting_acceptance', featuresTotal: 1, featuresDone: 1, review }, { features: [{ id: 'A', passes: true, coverage: 'full' }] }))
  for (const review of [{ limitReached: true, failedRounds: 3, round: 3, outcome: 'failed' }, { skipped: 'disabled' }]) {
    const text = render(review)
    assert.ok(text.includes('rpAcceptanceAwaitSubUnreviewed'), `the subtitle says the review did not pass: ${JSON.stringify(review)}`)
    assert.ok(!text.includes('"rpAcceptanceAwaitSub"') && !text.includes('rpAcceptanceAwaitSub"'), `no "the review passed" subtitle: ${JSON.stringify(review)}`)
    assert.ok(!text.includes('rpFinalPassedDesc') && text.includes('rpFinalRerunDesc'), `gate 3 does not say "after the review passed": ${JSON.stringify(review)}`)
    assert.ok(!text.includes('rpReviewPassedRound'), `gate 2 does not say a round passed: ${JSON.stringify(review)}`)
  }
  const passed = render({ round: 2, outcome: 'passed' })
  assert.ok(passed.includes('rpAcceptanceAwaitSub') && !passed.includes('rpAcceptanceAwaitSubUnreviewed') && passed.includes('rpFinalPassedDesc'), 'a passed review keeps its wording')
})
