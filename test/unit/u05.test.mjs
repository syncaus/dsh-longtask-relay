// U05: notification logs and the metrics script. Each case is named after the source item it proves (M40, L18, X04,
// X05, X06 of .relay/sets/review-1.15.0.md).
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdtempSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { createHost } from '../host.mjs'
import { tmpdir } from '../tmp.mjs'
import * as plugin from '../../index.js'

const BASE = { pluginVerify: false, independentReview: false, requireHumanFinish: false, requireAcceptance: false }

/** A host with the plugin and a chain started by s1. */
async function chainHost(t, config = {}) {
  const host = createHost({ plugin, config: { ...BASE, ...config } })
  t.after(() => host.dispose())
  const cwd = mkdtempSync(join(tmpdir(), 'relay-u05-ws-'))
  execFileSync('git', ['init', '-q'], { cwd })
  const drive = host.open({ id: 's1', cwd })
  host.say('s1', 'start a chain')
  drive.step()
  const started = await host.callTool('s1', 'relay_start', { objective: 'ship the thing' })
  assert.equal(started.ok, true, JSON.stringify(started))
  const { store } = host.engine.findChain(started.chainId)
  const change = (fn) => { store.update(started.chainId, fn); host.engine.statusCache = null }
  return { host, drive, chainId: started.chainId, store, change }
}
const settle = async () => { for (let i = 0; i < 5; i += 1) await new Promise(resolve => setImmediate(resolve)) }
const awaiting = (record) => { record.status = 'awaiting_acceptance'; record.review = { summary: 'all good', submittedAt: '2026-12-24T08:00:00Z' } }

/** The webhook watch over the real notifier, its info lines kept. */
async function watched(t, world) {
  const infos = []
  const info = world.host.engine.info.bind(world.host.engine)
  world.host.engine.info = (message) => { infos.push(message); info(message) }
  const { createNotifier } = await import('../../lib/notify.js')
  const notifier = createNotifier({
    config: () => world.host.engine.config, warn: () => {}, info: message => world.host.engine.info(message),
    fetchImpl: async () => ({ ok: true, status: 200, json: async () => ({}) }),
  })
  const { startNotificationWatch } = await import('../../lib/notify-watch.js')
  const stop = startNotificationWatch(world.host.ctx, world.host.engine, mkdtempSync(join(tmpdir(), 'relay-u05-notify-')), { notifier })
  t.after(() => stop())
  const run = async () => { world.host.engine.statusCache = null; stop.run(); await settle() }
  return { infos, run }
}

test('X04 通知发了没有、为什么没发，info 日志里查得到', async (t) => {
  const world = await chainHost(t)
  const { infos, run } = await watched(t, world)
  world.change(awaiting)
  await run()
  assert.ok(infos.some(line => /notify: off/.test(line)), `why nothing went out: ${infos.join(' | ')}`)
  world.host.engine.config.notifyWebhook = 'https://example.invalid/hook'
  await run()
  assert.ok(infos.some(line => /inbox: new review:/.test(line)), 'the item the watch found')
  assert.ok(infos.some(line => /notify webhook delivered: accept/.test(line)), `that it went out: ${infos.join(' | ')}`)
})

test('X05 状态读取抛一次错，下次扫描不重发已通知过的待办', async (t) => {
  const world = await chainHost(t, { notifyWebhook: 'https://example.invalid/hook' })
  const sent = []
  const { startNotificationWatch } = await import('../../lib/notify-watch.js')
  const stop = startNotificationWatch(world.host.ctx, world.host.engine, mkdtempSync(join(tmpdir(), 'relay-u05-notify-')), { notifier: { deliver: async (notice) => { sent.push(notice); return 'sent' } } })
  t.after(() => stop())
  const run = async () => { world.host.engine.statusCache = null; stop.run(); await settle() }
  world.change(awaiting)
  await run()
  assert.equal(sent.length, 1)
  const status = world.host.engine.status
  world.host.engine.status = () => { throw new Error('disk busy') }
  await run()
  world.host.engine.status = status
  await run()
  assert.equal(sent.length, 1, 'the failed read is skipped, not taken as "nothing waits"')
})

test('X06 没配飞书时不扫描链详情、不写 feishu/notified.json', async (t) => {
  const world = await chainHost(t)
  world.change(awaiting)
  let scans = 0
  const status = world.host.engine.status.bind(world.host.engine)
  const home = mkdtempSync(join(tmpdir(), 'relay-u05-feishu-'))
  const { startFeishuWatch } = await import('../../lib/feishu-service.js')
  const service = startFeishuWatch({}, world.host.engine, world.host.remote, home, { loadSdk: async () => { throw new Error('not wanted') } })
  t.after(() => service.dispose())
  world.host.engine.status = () => { scans += 1; return status() }
  await new Promise(resolve => setTimeout(resolve, 2300))
  world.host.engine.onNotice?.(world.chainId, 'blocker', {})
  await new Promise(resolve => setTimeout(resolve, 1500))
  assert.equal(scans, 0, 'no scan without an app id and secret')
  assert.equal(existsSync(join(home, 'feishu', 'notified.json')), false)
})

// ---- U05a ------------------------------------------------------------------------------------------------------------

const auditOf = (host, chainId) => { const got = host.engine.audit(chainId, 500); return Array.isArray(got) ? got : got.records ?? [] }
/** Minutes waiting on a person if the log went on ten minutes after its last record. */
async function waitedMinutes(audit) {
  const { chainMetrics } = await import('../../scripts/relay-metrics.mjs')
  const last = Math.max(...audit.map(record => Date.parse(record.at)))
  return chainMetrics({ audit: [...audit, { at: new Date(last + 10 * 60_000).toISOString(), kind: 'note', actor: 'host' }] }).minutes.waitingOnHuman
}

test('M40 链头 goal 被 block 计入「等人」时间，恢复后停止计时', async (t) => {
  const { host, drive, chainId, store } = await chainHost(t)
  const goals = host.services.goals
  if (goals.get(drive.agent) == null) goals.create(drive.agent, { objective: 'work' })
  const view = goals.get(drive.agent)
  goals.block(drive.agent, { id: view.id, revision: view.revision }, { code: 'needs-input', message: 'the goal waits for the user' }) // H02: round-limit hands off, not a wait
  host.engine.syncGoalBlocker(host.engine.findChain(chainId).chain, store, drive.agent)
  const set = auditOf(host, chainId).filter(record => record.kind === 'blocker.set')
  assert.equal(set.length, 1, 'the goal blocker is in the audit')
  assert.match(set[0].detail.action, /^goal blocked:/)
  assert.ok(await waitedMinutes(auditOf(host, chainId)) >= 10, 'it counts as waiting on a person')
  const blocked = goals.get(drive.agent)
  goals.edit(drive.agent, { id: blocked.id, revision: blocked.revision }, { maxGoalRounds: 64 })
  const raised = goals.get(drive.agent)
  goals.resume(drive.agent, { id: raised.id, revision: raised.revision })
  host.engine.syncGoalBlocker(host.engine.findChain(chainId).chain, store, drive.agent)
  assert.equal(auditOf(host, chainId).filter(record => record.kind === 'blocker.cleared').length, 1, 'the resume ends the wait')
  assert.ok(await waitedMinutes(auditOf(host, chainId)) <= 1, 'the ten minutes after the resume are not waiting (only the minute it was set in counts)')
})

test('M40 P16 目标恢复经 reconcileGoalBlocker：审计里只记一条 blocker.cleared（带 why: goal-resumed）', async (t) => {
  const { host, drive, chainId, store } = await chainHost(t)
  const goals = host.services.goals
  if (goals.get(drive.agent) == null) goals.create(drive.agent, { objective: 'work' })
  const view = goals.get(drive.agent)
  goals.block(drive.agent, { id: view.id, revision: view.revision }, { code: 'needs-input', message: 'the goal waits for the user' }) // H02: round-limit hands off, not a wait
  host.engine.reconcileGoalBlocker(chainId, store)
  assert.match(store.readChain(chainId).blocker?.action ?? '', /^goal blocked:/)
  const blocked = goals.get(drive.agent)
  goals.edit(drive.agent, { id: blocked.id, revision: blocked.revision }, { maxGoalRounds: 64 })
  const raised = goals.get(drive.agent)
  goals.resume(drive.agent, { id: raised.id, revision: raised.revision })
  host.engine.reconcileGoalBlocker(chainId, store)
  const cleared = auditOf(host, chainId).filter(record => record.kind === 'blocker.cleared')
  assert.equal(cleared.length, 1, JSON.stringify(cleared))
  assert.equal(cleared[0].detail.why, 'goal-resumed')
})

test('M40 换棒次数到顶计入「等人」时间', async (t) => {
  const { host, drive, chainId, store, change } = await chainHost(t)
  change((record) => { record.handoffCount = 0; record.maxHandoffs = 0 })
  await assert.rejects(() => host.engine.handoff(store.readChain(chainId), drive.agent, 'manual', store), /handoff/i)
  assert.equal(store.readChain(chainId).pausedBy, 'handoff-limit')
  const set = auditOf(host, chainId).filter(record => record.kind === 'blocker.set')
  assert.equal(set.length, 1, JSON.stringify(auditOf(host, chainId).map(record => record.kind)))
  assert.match(set[0].detail.action, /^raise maxHandoffs above 0/)
  assert.ok(await waitedMinutes(auditOf(host, chainId)) >= 10)
  host.engine.raiseHandoffLimit({ chainId, maxHandoffs: 5 })
  const cleared = auditOf(host, chainId).filter(record => record.kind === 'blocker.cleared')
  assert.equal(cleared.length, 1, JSON.stringify(auditOf(host, chainId).map(record => record.kind)))
  assert.equal(cleared[0].detail.action, set[0].detail.action)
  assert.ok(await waitedMinutes(auditOf(host, chainId)) <= 1, 'the ten minutes after the limit is raised are not waiting')
})

test('L18 relay-metrics.mjs 传完整链号和短号都能出结果', async () => {
  const { loadChain } = await import('../../scripts/relay-metrics.mjs')
  const { mkdirSync, writeFileSync } = await import('node:fs')
  const home = mkdtempSync(join(tmpdir(), 'relay-u05-metrics-'))
  mkdirSync(join(home, 'audit'))
  const id = 'chain-71cd2faf-88b1-4557-a877-f233472dce72'
  writeFileSync(join(home, 'audit', `${id}.jsonl`), `${JSON.stringify({ at: '2026-12-24T08:00:00Z', kind: 'chain.started', actor: 'host' })}\n`)
  assert.equal(loadChain(home, id).chainId, id, 'the full id')
  assert.equal(loadChain(home, '71cd2faf').chainId, id, 'the short id')
  const out = execFileSync(process.execPath, [join(import.meta.dirname, '..', '..', 'scripts', 'relay-metrics.mjs'), id, '--home', home], { encoding: 'utf8' })
  assert.match(out, new RegExp(`chain ${id}`))
})
