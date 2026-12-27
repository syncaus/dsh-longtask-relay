// U04: Feishu and webhook actions and retries. Each case is named after the source item it proves (M32–M35, M39, M41,
// L13, L17 of .relay/sets/review-1.15.0.md).
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { createHost } from '../host.mjs'
import { tmpdir } from '../tmp.mjs'
import * as plugin from '../../index.js'
import { HELD_MS, inboxScan } from '../../lib/inbox.js'
import { actOnCard } from '../../lib/feishu-actions.js'
import { loadClient } from './client-kit.mjs'

const BASE = { pluginVerify: false, independentReview: false, requireHumanFinish: false, requireAcceptance: false }

/** A host with the plugin and a chain started by s1. */
async function chainHost(t, config = {}) {
  const host = createHost({ plugin, config: { ...BASE, ...config } })
  t.after(() => host.dispose())
  const cwd = mkdtempSync(join(tmpdir(), 'relay-u04-ws-'))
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
const scan = (host, chainId) => {
  inboxScan(host.engine, { now: Date.now() - HELD_MS - 1 })
  return inboxScan(host.engine).filter(item => item.chainId === chainId)
}
const ofKind = (items, kind) => items.filter(item => item.kind === kind)

// ---- U04a -----------------------------------------------------------------------------------------------------------

test('M32 飞书「全部接受」只接受卡上列出的功能', async (t) => {
  const { host, chainId } = await chainHost(t)
  const calls = []
  host.remote.acceptCoverageMany = (id, featureIds) => { calls.push([id, featureIds]); return { chainId: id, accepted: featureIds?.length ?? 9 } }
  const item = { key: 'coverage:x', kind: 'coverage', chainId, text: '', action: { type: 'accept-coverage', features: ['F1', 'F2'] } }
  const said = await actOnCard(host.remote, item, 'accept-coverage')
  assert.deepEqual(calls, [[chainId, ['F1', 'F2']]], 'only the listed ids go to the engine (an empty list would accept every partial one)')
  assert.match(said, /2 个/)
})

test('M32 卡上列出的功能已删除：说明没动它，不报错', async (t) => {
  const { host, chainId } = await chainHost(t)
  host.remote.acceptCoverageMany = id => ({ chainId: id, accepted: 1 })
  const item = { key: 'coverage:x', kind: 'coverage', chainId, text: '', action: { type: 'accept-coverage', features: ['F1', 'F9'] } }
  assert.match(await actOnCard(host.remote, item, 'accept-coverage'), /其余 1 个已被删除/)
  await assert.rejects(actOnCard(host.remote, { ...item, action: { type: 'accept-coverage' } }, 'accept-coverage'), /没有列出/)
})

test('L13 飞书「全部批准」遇到已删功能：说明原因，不抛 ReferenceError', async (t) => {
  const { host, chainId, change } = await chainHost(t)
  change((record) => { record.verifyProposals = { F9: { command: 'node check.js', at: new Date().toISOString() } } })
  const item = { key: 'verify-proposal:x', kind: 'verify-proposal', chainId, text: '', action: { type: 'verify-proposals', items: [{ id: 'F9', command: 'node check.js', label: 'F9' }] } }
  await assert.rejects(actOnCard(host.remote, item, 'approve-all'), (error) => {
    assert.notEqual(error.name, 'ReferenceError', error.stack)
    assert.match(error.message, /no feature F9/)
    return true
  })
})

test('M33 goal 报 blocked 的链头阻塞给「恢复目标并继续」，不给必失败的「清除阻塞」', async (t) => {
  const { host, chainId, change } = await chainHost(t)
  change((record) => { record.status = 'paused'; record.pausedBy = 'blocker'; record.blocker = { kind: 'external', who: 'human', action: 'goal blocked: round-limit', since: new Date().toISOString() } })
  const [item] = ofKind(scan(host, chainId), 'blocker')
  assert.ok(item)
  assert.equal(item.action.type, 'resume-goal')
  const listed = host.remote.listChains().inbox.find(entry => entry.key === item.key)
  assert.deepEqual(listed.buttons.map(button => button.act), ['resume-goal'])
})

test('M34 换棒次数到顶只出一条「调高上限」', async (t) => {
  const { host, chainId, change } = await chainHost(t)
  change((record) => {
    Object.assign(record, { status: 'paused', pausedBy: 'handoff-limit', maxHandoffs: 3, handoffCount: 3, lastError: 'handoff limit reached' })
    record.blocker = { kind: 'external', who: 'human', action: 'raise maxHandoffs above 3, then resume the chain', since: new Date().toISOString() }
  })
  const items = scan(host, chainId)
  assert.deepEqual(items.map(item => item.kind), ['handoff-limit'])
  assert.equal(items[0].action.type, 'raise-handoff-limit')
})

test('M35 评审没开起来的通知写明怎么修，按钮按得动：真重开时待办消失', async (t) => {
  const { host, chainId, change } = await chainHost(t, { independentReview: true })
  change((record) => { record.reviewFault = { what: 'the mapping review', reason: 'no session place', at: new Date().toISOString(), count: 1 } })
  const { attentionItems } = await import('../../lib/notify-watch.js')
  const [notice] = attentionItems(host.engine).filter(entry => entry.kind === 'review-fault')
  assert.ok(notice)
  assert.match(notice.text, /排除原因.*按「重开评审」/)
  assert.doesNotMatch(notice.text, /重新审查/)
  const [item] = ofKind(scan(host, chainId), 'review-fault')
  host.engine.maybeStartMappingReview = (id) => { host.engine.mappingRuns.add(id); return { status: 'running' } }
  await host.remote.inboxAct(item.key, 'retry-review')
  assert.equal(ofKind(scan(host, chainId), 'review-fault').length, 0)
})

test('M35 P3 没能真重开时不回「已重开」，说明原因，待办留着', async (t) => {
  const { host, chainId, change } = await chainHost(t, { independentReview: true, featureReview: true })
  // The mapping review of a chain without a baseline: nothing to reopen.
  change((record) => { record.reviewFault = { what: 'the mapping review', reason: 'no session place', at: new Date().toISOString(), count: 1 } })
  let [item] = ofKind(scan(host, chainId), 'review-fault')
  await assert.rejects(host.remote.inboxAct(item.key, 'retry-review'), /没有来源基线/)
  assert.equal(ofKind(scan(host, chainId), 'review-fault').length, 1, 'the to-do stays')
  // A feature review of a feature no longer listed.
  change((record) => { record.status = 'active'; record.reviewFault = { what: 'the review of F9', reason: 'no session place', at: new Date().toISOString(), count: 1 } })
  ;[item] = ofKind(scan(host, chainId), 'review-fault')
  let queued = false
  host.engine.queueFeatureReview = () => { queued = true }
  await assert.rejects(host.remote.inboxAct(item.key, 'retry-review'), /F9 已不在清单里/)
  assert.equal(queued, false)
  assert.equal(ofKind(scan(host, chainId), 'review-fault').length, 1)
})

// ---- U04b -----------------------------------------------------------------------------------------------------------

const settle = async () => { for (let i = 0; i < 10; i += 1) await new Promise(resolve => setImmediate(resolve)) }

/** The notification watch over the real notifier, posting to a webhook that answers as `answer` says. */
async function webhookWorld(t, answer) {
  const world = await chainHost(t)
  world.host.engine.config.notifyWebhook = 'https://example.invalid/hook'
  const posts = []
  const clock = { at: Date.parse('2026-12-24T08:00:00Z') }
  const { createNotifier } = await import('../../lib/notify.js')
  const notifier = createNotifier({
    config: () => world.host.engine.config, warn: () => {}, now: () => clock.at,
    fetchImpl: async (url, init) => { const body = JSON.parse(init.body); posts.push(body); return answer(body) },
  })
  const { startNotificationWatch } = await import('../../lib/notify-watch.js')
  const stop = startNotificationWatch(world.host.ctx, world.host.engine, mkdtempSync(join(tmpdir(), 'relay-u04-notify-')), { now: () => clock.at, notifier })
  t.after(() => stop())
  const run = async () => { world.host.engine.statusCache = null; stop.run(); await settle() }
  return { ...world, posts, clock, run }
}
const OK = { ok: true, status: 200, json: async () => ({}) }
const DOWN = { ok: false, status: 502, json: async () => ({}) }

test('M39 Webhook 失败后按退避重试，不是每次扫描都重发；发出去之后同一件事不再发', async (t) => {
  let up = false
  const { posts, clock, run, change } = await webhookWorld(t, () => (up ? OK : DOWN))
  change((record) => { record.status = 'awaiting_acceptance'; record.review = { summary: 'all good', submittedAt: '2026-12-24T08:00:00Z' } })
  await run()
  const accepts = () => posts.filter(post => post.kind === 'accept').length
  assert.equal(accepts(), 1)
  const start = clock.at
  for (const ms of [5_000, 10_000, 14_000]) { clock.at = start + ms; await run() }
  assert.equal(accepts(), 1, 'scans inside the first 15 s send nothing')
  clock.at = start + 15_000
  await run()
  assert.equal(accepts(), 2)
  clock.at = start + 30_000
  await run()
  assert.equal(accepts(), 2, 'the second wait is 30 s')
  up = true
  clock.at = start + 45_000
  await run()
  assert.equal(accepts(), 3, 'tried again and got through')
  for (const ms of [60_000, 15 * 60_000, 31 * 60_000, 3 * 60 * 60_000]) { clock.at = start + ms; await run() }
  assert.equal(accepts(), 3, 'the same thing is not sent again once it went out')
})

test('M39 写盘失败按故障首次时间计 key：连续失败只通知一次，恢复后再坏才再通知', async (t) => {
  const { host, chainId, posts, run } = await webhookWorld(t, () => OK)
  const faults = () => posts.filter(post => post.kind === 'write-fault').length
  host.engine.noteWriteFault(chainId, 'PROGRESS.md', new Error('ENOSPC: no space left on device'))
  await run()
  assert.equal(faults(), 1)
  for (let i = 0; i < 4; i += 1) {
    host.engine.noteWriteFault(chainId, i % 2 === 0 ? 'HANDOFF.md' : 'PROGRESS.md', new Error('ENOSPC: no space left on device'))
    await run()
  }
  assert.equal(faults(), 1, 'more failures of the same fault are not more notices')
  host.engine.dismissWriteFault({ chainId })
  await run()
  await new Promise(resolve => setTimeout(resolve, 5))
  host.engine.noteWriteFault(chainId, 'PROGRESS.md', new Error('ENOSPC: no space left on device'))
  await run()
  assert.equal(faults(), 2, 'a new fault after it was cleared is told')
})

test('M41 通知命令里直接写 %RELAY_NOTICE_TEXT%：保存时给警告，设置仍保存', async (t) => {
  const saved = []
  const configEditor = { entries: () => [{ options: { id: 'longtask-relay' } }], edit: async (_entry, fn) => { saved.push(fn({}, {})) } }
  const host = createHost({ plugin, config: { ...BASE }, services: { configEditor } })
  t.after(() => host.dispose())
  const { config, revision } = host.remote.getConfig()
  const answer = await host.remote.saveConfig({ ...config, notifyCommand: 'msg * "%RELAY_NOTICE_TEXT%"' }, revision)
  assert.equal(saved.length, 1, 'the setting is saved')
  assert.ok(Array.isArray(answer.warnings) && answer.warnings.length === 1, JSON.stringify(answer))
  assert.match(answer.warnings[0], /%RELAY_NOTICE_TEXT%/)
  assert.match(answer.warnings[0], /脚本里读/)
  const clean = await host.remote.saveConfig({ ...host.remote.getConfig().config, notifyCommand: 'node notify.mjs' }, host.remote.getConfig().revision)
  assert.deepEqual(clean.warnings ?? [], [])
})

test('M41 Windows 上命令行直接引用 %RELAY_NOTICE_*% 时不执行，正文不会被当命令；在脚本里读环境变量的照常执行', async () => {
  const { createNotifier } = await import('../../lib/notify.js')
  const spawned = []
  const warnings = []
  const settings = { notifyCommand: 'msg * %RELAY_NOTICE_TEXT%' }
  const spawnImpl = (command, options) => {
    spawned.push({ command, env: options.env })
    const handlers = {}
    const child = { pid: 1, on: (name, fn) => { handlers[name] = fn; return child } }
    setImmediate(() => handlers.exit?.(0))
    return child
  }
  const notifier = createNotifier({ config: () => settings, warn: text => warnings.push(text), spawnImpl, platform: 'win32' })
  const notice = { key: 'k1', kind: 'blocker', chainId: 'chain-x', title: 't', text: 'x & echo hi> injected.txt' }
  assert.equal(await notifier.deliver(notice), 'failed')
  assert.equal(spawned.length, 0, 'cmd would expand the text into the command line: not run')
  assert.match(warnings.join('\n'), /RELAY_NOTICE_TEXT.*脚本里读/)
  settings.notifyCommand = 'node notify.mjs'
  assert.equal(await notifier.deliver({ ...notice, key: 'k2' }), 'sent')
  assert.equal(spawned.length, 1)
  assert.equal(spawned[0].env.RELAY_NOTICE_TEXT, notice.text, 'the text goes in the environment')
})

test('M41 README 与设置页提示：在脚本里读环境变量，不在命令行里引用', () => {
  const readme = readFileSync(new URL('../../README.md', import.meta.url), 'utf8')
  const row = readme.split('\n').find(line => line.startsWith('| `notifyCommand`'))
  assert.match(row, /脚本里读/)
  assert.match(row, /不要.*%RELAY_NOTICE_TEXT%/)
  const source = readFileSync(new URL('../../client.js', import.meta.url), 'utf8')
  const at = source.indexOf("{ key: 'notifyCommand'")
  const hint = source.slice(at, source.indexOf('} },', at))
  assert.match(hint, /脚本里读/)
})

test('L17 设置页「发送测试卡片」：Remote feishuTest 经飞书侧挂调到 sendTest，回成功或失败原因', async (t) => {
  const { host } = await chainHost(t)
  const { METHODS } = await import('../../lib/remote.js')
  assert.ok(METHODS.includes('feishuTest'))
  const missing = await host.remote.feishuTest()
  assert.equal(missing.ok, false)
  assert.match(missing.message, /飞书侧挂/)
  // The sidecar as the Host mounts it: it hands its sendTest to the relay service.
  const sidecar = await import('../../feishu/index.js')
  const disposers = []
  const sideCtx = { get: name => (name === 'relay' ? host.remote : undefined), effect: (fn) => { disposers.push(fn()) }, on: () => () => {} }
  sidecar.apply(sideCtx)
  t.after(() => { for (const dispose of disposers) dispose?.() })
  host.engine.config.feishuAppId = ''
  const answer = await host.remote.feishuTest()
  assert.equal(answer.ok, false, 'the sidecar sendTest refuses without appId/secret')
  assert.equal(answer.message, '先在设置里填 feishuAppId 和 feishuAppSecret', 'the reason comes from the sidecar sendTest')
  assert.equal(typeof answer.state, 'object', 'F30: the answer carries the connection state, as F15B documents')
  assert.ok(answer.state !== null && answer.state.connection !== undefined, 'state says how the connection stands')
  for (const dispose of disposers.splice(0)) dispose?.()
  assert.match((await host.remote.feishuTest()).message, /飞书侧挂/, 'gone with the sidecar')
})

test('L17 设置页有「发送测试卡片」按钮，按了调 relay/feishuTest 并显示结果', async () => {
  const calls = []
  const { RpFeishuTest } = loadClient(['RpFeishuTest'], { rpc: (endpoint) => { calls.push(endpoint); return Promise.resolve({ ok: true, value: { ok: false, message: '飞书应用还没连上' } }) } })
  const tree = RpFeishuTest({})
  const find = (node, test) => (node === null || typeof node !== 'object' ? null : test(node) ? node : (node.children ?? []).flat(Infinity).map(child => find(child, test)).find(Boolean) ?? null)
  const button = find(tree, node => node.type === 'button')
  assert.ok(button, 'a button')
  assert.equal(JSON.stringify(button.children).includes('rpFeishuTest'), true)
  await button.props.onClick()
  assert.deepEqual(calls, ['relay/feishuTest'])
})

test('L13 panel-20 RelayError 是宿主认得的 RemoteError：网关不再归成 gateway/internal，面板只显示原因', async () => {
  const { RelayError } = await import('../../lib/chain-store.js')
  const error = new RelayError('invalid', '命令、用途或脚本已变化，请刷新后重新确认。')
  // The Gateway's test (dsh-typert-protocol remoteErrorOf): the structural marker and a string code.
  assert.equal(error.isDSHRemoteError, true)
  assert.equal(typeof error.code, 'string')
  assert.equal(error.code, 'invalid', 'the engine still reads its own code')
  const { call: rpCall } = loadClient(['call'], { rpc: () => Promise.resolve({ ok: false, error: { code: error.code, message: error.message, details: error.details } }) })
  await assert.rejects(rpCall('relay/approveCommands', {}), (failure) => {
    assert.equal(failure.message, '命令、用途或脚本已变化，请刷新后重新确认。')
    return true
  })
  const { call: hostCall } = loadClient(['call'], { rpc: () => Promise.resolve({ ok: false, error: { code: 'remote-access/denied', message: 'denied', details: {} } }) })
  await assert.rejects(hostCall('relay/x', {}), /remote-access\/denied: denied/, 'a Host failure keeps its code')
})

test('P13 换棒次数到顶时链状态行显示「已到交接上限」，不是通用阻塞句', () => {
  const { rpChainStatus } = loadClient(['rpChainStatus'])
  const chain = { chainId: 'chain-p', title: 'p', status: 'paused', pausedBy: 'handoff-limit', handoffCount: 3, maxHandoffs: 3, cwd: 'D:/w', sessionsDetail: [], waitingOn: [], lastError: 'handoff limit reached',
    blocker: { kind: 'external', who: 'human', action: 'raise maxHandoffs above 3, then resume the chain' } }
  const state = rpChainStatus(chain, null, [])
  assert.equal(state.label, 'rpPausedLimit')
  assert.doesNotMatch(state.sentence, /raise maxHandoffs/)
})
