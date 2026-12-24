// U04: Feishu and webhook actions and retries. Each case is named after the source item it proves (M32–M35, M39, M41,
// L13, L17 of .relay/sets/review-1.15.0.md).
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { createHost } from '../host.mjs'
import { tmpdir } from '../tmp.mjs'
import * as plugin from '../../index.js'
import { HELD_MS, inboxScan } from '../../lib/inbox.js'
import { actOnCard } from '../../lib/feishu-actions.js'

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
