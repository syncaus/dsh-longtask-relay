// DSH #7: the eleven older problems the walks through the panel turned up, and Q7 (the deep review only writes a
// report). Each test is named after its number in plans/2026-12-29-quality-loop.md. Number 9's second half (a to-do opens
// the chain page at its card) needs the whole page and is in u08.test.mjs.
import assert from 'node:assert/strict'
import { readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'
import { test } from 'node:test'
import { chainMetrics } from '../../scripts/relay-metrics.mjs'
import { relayReport, reportText } from '../../scripts/relay-report.mjs'
import { loadClient } from './client-kit.mjs'
import { chainWorld } from './relay-world.mjs'

const root = fileURLToPath(new URL('../../', import.meta.url))
const zh = (names, more = {}) => loadClient(names, { lookup: () => undefined, ...more })

function nodesOf(tree) {
  const out = []
  const walk = (node) => {
    if (Array.isArray(node)) { node.forEach(walk); return }
    if (node === null || typeof node !== 'object') return
    out.push(node)
    walk(node.children)
  }
  walk(tree)
  return out
}
const textOf = node => (typeof node === 'string' || typeof node === 'number' ? String(node) : Array.isArray(node) ? node.map(textOf).join('') : node && typeof node === 'object' ? textOf(node.children) : '')
const byClass = (tree, name) => nodesOf(tree).filter(node => String(node.props?.className ?? '').split(/\s+/).includes(name))

/** The acceptance page of one finished chain. */
function acceptance({ chain: more = {}, detail: extra = {} } = {}) {
  const client = zh(['rpAcceptanceTab', 'RpProblemsCard'])
  const chain = { chainId: 'A', status: 'done', title: 'demo', featuresTotal: 2, featuresDone: 2, sessionsDetail: [], waitingOn: [], review: null, ...more }
  const detail = { chain, features: [{ id: 'F001', title: 'save', passes: true, coverage: 'full' }, { id: 'F002', title: 'load', passes: true, coverage: 'full' }], commands: [], sessions: [], problems: [], defects: [], ...extra }
  const drawers = []
  const ctx = {
    act: async () => ({ ok: true }), busy: false, busyFor: () => false, chainsById: new Map([['A', chain]]), details: { A: detail }, finishEvidence: '', modal: null,
    openSession: () => undefined, openTab: () => undefined, setDrawer: value => drawers.push(value), setFinishEvidence: () => undefined, setModal: () => undefined, statusOf: () => ({ pill: 'done', label: 'x' }),
  }
  return { client, ctx, chain, detail, drawers, tree: client.rpAcceptanceTab(ctx, chain, detail) }
}

test('1: a chain nobody confirmed shows no green tick at "confirmed by a person"; one a person confirmed does', () => {
  const alone = byClass(acceptance({ chain: { review: { outcome: 'passed' } } }).tree, 'rp-gate-4')[0]
  assert.match(textOf(alone), /没有经过人工确认/)
  assert.equal(byClass(alone, 'rp-gate-ico')[0].props.className, 'rp-gate-ico rp-todo')
  assert.equal(byClass(alone, 'rp-done-strip').length, 0, 'nor the green strip')
  assert.match(textOf(alone), /链头会话已停止/, 'what the strip said is still said')
  const signed = byClass(acceptance({ chain: { review: { outcome: 'passed', acceptedBy: 'human' } } }).tree, 'rp-gate-4')[0]
  assert.equal(byClass(signed, 'rp-gate-ico')[0].props.className, 'rp-gate-ico rp-done')
  assert.equal(byClass(signed, 'rp-done-strip').length, 1)
  // Nor does the line under the title, on the chain page and in the list, call it accepted.
  const { rpChainStatus } = zh(['rpChainStatus'])
  const sentence = review => rpChainStatus({ chainId: 'A', status: 'done', finishedAt: '2026-12-30T07:11:56.000Z', waitingOn: [], review }, null, []).sentence
  assert.match(sentence({ outcome: 'passed' }), /完成，没有经过人工确认$/)
  assert.match(sentence({ outcome: 'passed', acceptedBy: 'human' }), /验收通过$/)
})

test('2: the counts beside the problems say what they count', () => {
  const { client, ctx, chain, detail } = acceptance({ detail: { defects: [{ id: 'D1', what: 'a' }, { id: 'D2', what: 'b' }] } })
  const count = (nextChain, nextDetail) => textOf(byClass(client.RpProblemsCard({ ctx, chain: nextChain, detail: nextDetail }), 'rp-doc-path')[0])
  assert.equal(count(chain, detail), '问题 0 · 缺陷 2')
  assert.equal(count({ ...chain, status: 'active' }, { ...detail, defects: [], problems: [{ id: 'P1', what: 'c', status: 'open' }] }), '问题 1')
})

test('3: the queued start message of a chain begins with a line for the person above whose composer it is shown', async (t) => {
  const w = await chainWorld({})
  t.after(() => w.host.dispose())
  if (!w.drive.turnActive) w.drive.step()
  const first = w.host.stored.get('s1').events.filter(event => event.type === 'user/message').map(event => event.data.message.content[0].text).find(text => text.includes('<relay_start>'))
  assert.match(first, /^长任务链已开始：[^\n]{40,}\n<relay_start>\n/, 'one line, long enough to fill the row')
  assert.match(first.split('\n')[0], /用户不用处理/)
})

test('4: the chain page and the overview count a chain\'s sessions alike; the follow-ups after its finish are said apart', async (t) => {
  const w = await chainWorld({})
  t.after(() => w.host.dispose())
  w.store.update(w.chainId, (record) => {
    record.status = 'done'
    record.sessions.push({ ...record.sessions[0], sessionId: 'reviewer', role: 'reviewer', index: 1, retiredAt: new Date().toISOString() })
    record.aftercare = { outcome: 'done', sessionId: 'retro' }
    record.aftercareWalk = { outcome: 'done', sessionId: 'walk' }
  })
  const chain = w.engine.status().find(entry => entry.chainId === w.chainId)
  const detail = w.engine.detail(w.chainId)
  assert.equal(detail.sessions.length, 4, 'the detail lists the follow-ups with the chain\'s own')
  const client = zh(['rpOverviewPage', 'RpRecordSessionsPage', 'rpChainPage'])
  const ctx = {
    chains: [chain], details: { [w.chainId]: detail }, inbox: [], decisions: [], deleted: [], chainsById: new Map([[w.chainId, chain]]), itemsOfChain: () => [], statusOf: () => ({ pill: 'done', label: 'x', sentence: '' }),
    openChain: () => undefined, setView: () => undefined, busyFor: () => false, attention: [], capacity: null, machine: null, balance: null, recordsSub: 'sessions', tab: 'records',
  }
  assert.match(textOf(client.rpOverviewPage(ctx)), /共 2 个会话/)
  // The card of a chain still running counts its retired session too.
  assert.match(textOf(client.rpOverviewPage({ ...ctx, chains: [{ ...chain, status: 'active' }], details: {} })), /会话 2(?!\d)/)
  assert.match(textOf(byClass(client.RpRecordSessionsPage({ ctx, chain, detail }), 'rp-doc-path')[0]), /^共 2 个会话 · 结束后跟进 2 个 · /)
  assert.match(textOf(byClass(client.rpChainPage(ctx, chain, detail), 'rp-ws-sub')[0]), /共 2 个会话 · 结束后跟进 2 个 · /)
})

test('5 / Q7: the deep review is told to change nothing, and says on its button what it reviews', () => {
  const prompt = readFileSync(join(root, 'prompts', 'aftercare-deep-review.md'), 'utf8')
  assert.match(prompt, /只审查、只写报告：不改任何源码、测试、文档或配置，不提交，不 push/)
  assert.doesNotMatch(prompt, /直接落地|git add|commit message|先写或改能复现问题的测试/)
  const { t: say, ALL_STRINGS, ALL_STRINGS_EN } = zh(['t', 'ALL_STRINGS', 'ALL_STRINGS_EN'])
  assert.equal(say('rpAftercareDeepRun'), '深度审查插件源码')
  assert.match(say('rpAftercareDeepStartHint'), /不是这条链做出来的东西[^]*只写报告/)
  for (const strings of [ALL_STRINGS, ALL_STRINGS_EN]) {
    for (const [key, text] of Object.entries(strings)) if (typeof text === 'string') assert.doesNotMatch(text, /直接优化性能|优化性能|direct performance fixes|optimize performance/, key)
  }
})

test('5 / Q7: the built-in deep review works outside the plugin\'s source, so the Host\'s file policy guards it', async (t) => {
  const start = async (config) => {
    const w = await chainWorld({ config: { aftercareEnabled: true, ...config } })
    t.after(() => w.host.dispose())
    w.store.update(w.chainId, (record) => { record.status = 'done' })
    assert.equal(w.host.remote.triggerAftercare(w.chainId, 'deep').queued, true)
    for (let round = 0; round < 500 && w.chain().aftercareDeep?.outcome !== 'running'; round += 1) await new Promise(resolve => setTimeout(resolve, 20))
    assert.equal(w.chain().aftercareDeep?.outcome, 'running')
    const { cwd } = w.host.stored.get(w.chain().aftercareDeep.sessionId).header
    return { cwd: realpathSync.native(cwd), home: realpathSync.native(w.host.engine.aftercare.home) }
  }
  const builtin = await start({})
  assert.equal(builtin.cwd, join(builtin.home, 'reports'))
  // A prompt of one's own may still ask for changes: it works in the plugin's directory as before.
  const own = join(builtin.home, 'own.md')
  writeFileSync(own, '我自己的审查：可以直接改\n')
  assert.equal(relative(realpathSync.native(root), (await start({ aftercareDeepPromptFile: own })).cwd), '')
})

test('6: timing the whole verification is no failure; running past its limit is', () => {
  const { auditTone: tone, auditDetail, rpAuditKind } = zh(['auditTone', 'auditDetail', 'get rpAuditKind() { return rpAuditKind }'])
  const auditTone = ({ kind, detail }) => tone(kind, detail)
  const record = more => ({ kind: 'verify.full-timed', detail: { command: 'npm test', exitCode: 0, timedOut: false, durationMs: 83_400, timeoutSeconds: 600, ...more } })
  assert.equal(rpAuditKind('verify.full-timed'), '整体验证耗时')
  assert.equal(auditTone(record()), '')
  assert.equal(auditDetail(record()), 'npm test exit 0 83 秒（上限 600 秒）')
  assert.equal(auditTone(record({ timedOut: true, exitCode: null })), 'is-error')
  assert.match(auditDetail(record({ timedOut: true, exitCode: null })), /跑到上限 600 秒还没完，被停下/)
  assert.equal(auditTone({ kind: 'chain.finish-held', detail: {} }), 'is-error', 'the other tones stay')
  assert.equal(auditTone({ kind: 'session.permission-denied', detail: {} }), 'is-warn')
})

test('7: the audit says in the reader\'s language why a finish was asked for, how much a review read, and what it found', () => {
  const names = ['auditDetail', 'ALL_STRINGS_EN']
  const { auditDetail, ALL_STRINGS_EN } = zh(names)
  const en = loadClient(names, { lookup: key => ALL_STRINGS_EN[key] })
  const engine = ['engine.js', 'engine-merge-check.js', 'engine-review.js', 'engine-sources.js', 'engine-verify.js'].map(name => readFileSync(join(root, 'lib', name), 'utf8')).join('\n')
  const reasons = [...engine.matchAll(/this\.nudgeFinish\([^,]+, (?:approve \? )?(['`][^\n]*)/g)]
    .flatMap(match => [...match[1].matchAll(/'([^']+)'|`([^`]+)`/g)].map(quoted => quoted[1] ?? quoted[2].replace(/\$\{[^}]+\}/, 'F007')))
    .filter(reason => !['its feature review', 'the check after the merge', 'nothing'].includes(reason))
  assert.ok(reasons.length >= 10, `every reason the engine writes is found in its source: ${reasons.join(' | ')}`)
  for (const why of reasons) {
    const record = { kind: 'chain.finish-nudged', detail: { why } }
    assert.match(auditDetail(record), /^[^a-z]*[\u4e00-\u9fff][^a-z]*$/, why)
    assert.match(en.auditDetail(record), /^[A-Z][\x20-\x7e]+$/, why)
  }
  assert.match(auditDetail({ kind: 'chain.finish-nudged', detail: { why: 'accepted the partial coverage of F007' } }), /F007/)
  assert.equal(auditDetail({ kind: 'chain.finish-nudged', detail: { why: 'something a later version says' } }), 'something a later version says')
  const scope = readScope => auditDetail({ kind: 'feature-review.scope', detail: { id: 'F001', readScope } })
  assert.deepEqual(['full', 'partial', 'none', 'unknown'].map(scope), ['F001 看了全部相关代码', 'F001 只看了一部分代码', 'F001 没有看工作区的代码', 'F001 评审没说看了多少代码'])
  const submitted = (outcome, counts) => auditDetail({ kind: 'review.submitted', detail: { round: 1, outcome, counts } })
  assert.equal(submitted('passed', { match: 1, mismatch: 0 }), '第 1 轮 通过 一致 1')
  assert.equal(submitted('failed', { match: 1, mismatch: 2, missing: 1 }), '第 1 轮 不通过 一致 1 · 不一致 2 · 缺失 1')
  assert.equal(submitted('uncovered', { match: 1, uncovered: 3 }), '第 1 轮 有未覆盖的需求 一致 1 · 未覆盖需求 3')
  // Every count the engine writes, taken from where it writes them.
  const written = /const counts = \{\n\s+match: verdicts[^]*?\n {4}\}/.exec(readFileSync(join(root, 'lib', 'engine-review.js'), 'utf8').replaceAll('\r', ''))[0]
  const keys = [...written.matchAll(/(\w+): \w+\.(?:filter|length)/g)].map(match => match[1])
  assert.deepEqual(keys, ['match', 'mismatch', 'missing', 'carried', 'parts', 'uncovered', 'questionable'])
  for (const key of keys) {
    assert.doesNotMatch(submitted('passed', { [key]: 2 }), /[a-z]/, key)
    assert.match(en.auditDetail({ kind: 'review.submitted', detail: { round: 1, outcome: 'passed', counts: { [key]: 2 } } }), /Passed [A-Z][a-z ]+ 2$/, key)
  }
})

test('8: the acceptance page names the features reviews sent back, and opens them', () => {
  const features = [
    { id: 'F001', title: 'save', passes: true, coverage: 'full', attempts: { reviews: 1, verifies: 0, replans: 0, sentBack: 2, hold: null } },
    { id: 'F002', title: 'load', passes: true, coverage: 'full', attempts: { reviews: 0, verifies: 0, replans: 1, sentBack: 0, hold: null } },
    { id: 'F003', title: 'print', passes: true, coverage: 'full', attempts: { reviews: 0, verifies: 1, replans: 0, sentBack: 0, hold: null } },
    { id: 'F004', title: 'mail', passes: true, coverage: 'full', attempts: null },
  ]
  const { tree, drawers } = acceptance({ detail: { features } })
  const rows = byClass(tree, 'rp-risk-item')
  assert.deepEqual(rows.map(row => textOf(byClass(row, 'rp-r-main')[0])), ['F001 save — 评审退回 2 次', 'F002 load — 重新规划 1 次'])
  nodesOf(rows[0]).find(node => node.type === 'button').props.onClick()
  assert.equal(JSON.stringify(drawers), JSON.stringify([{ chainId: 'A', featureId: 'F001' }]))
  assert.match(textOf(byClass(acceptance().tree, 'rp-risk-card')[0]), /没有/, 'nothing to say otherwise')
})

test('8: a feature sent back, replanned and sent back again counts every send-back', async (t) => {
  const w = await chainWorld({})
  t.after(() => w.host.dispose())
  const id = w.engine.detail(w.chainId).features[0].id
  const attempts = () => w.engine.detail(w.chainId).features.find(item => item.id === id).attempts
  // A record from before this count: it goes on from what the old one says.
  w.store.update(w.chainId, (record) => { record.attempts = { [id]: { reviews: 1, verifies: 0, replans: 0 } } })
  assert.equal(attempts().sentBack, 1)
  for (let round = 0; round < 2; round += 1) w.engine.countFailure(w.chainId, w.store, id, 'reviews', 'nothing is saved')
  assert.equal(attempts().hold, 'replan')
  w.engine.recordReplans(w.chain(), w.store, 's1', [{ id, cause: 'the list was unclear', change: 'say what is saved' }])
  assert.deepEqual([attempts().reviews, attempts().sentBack, attempts().replans], [0, 3, 1])
  w.engine.countFailure(w.chainId, w.store, id, 'reviews', 'still nothing')
  assert.deepEqual([attempts().reviews, attempts().sentBack], [1, 4])
})

test('9: the strip above the composer says how a finished chain ended', () => {
  const strip = (more) => {
    const chain = { chainId: 'A', title: 'demo', status: 'done', featuresDone: 3, featuresTotal: 3, handoffCount: 0, maxHandoffs: 32, review: null, ...more }
    // The strip reads the session's view from its hook state.
    const react = {
      createElement: (type, props, ...children) => ({ type, props, children }), Fragment: 'Fragment', useCallback: fn => fn, useEffect: () => undefined, useMemo: fn => fn(), useRef: initial => ({ current: initial }),
      useState: (initial) => { const value = typeof initial === 'function' ? initial() : initial; return [value !== null && typeof value === 'object' && 'view' in value ? { ...value, view: { chain, sessions: [] } } : value, () => undefined] },
    }
    return textOf(zh(['RelayStatusDock'], { react }).RelayStatusDock({ sessionId: 's1' }))
  }
  assert.match(strip({ review: { acceptedBy: 'human' } }), /做完了：3 个功能全部通过，你已确认验收/)
  assert.match(strip({}), /做完了：3 个功能全部通过，没有经过人工确认/)
  assert.doesNotMatch(strip({ status: 'active' }), /做完了/)
})

const at = (minute, second = 0) => new Date(Date.UTC(2026, 11, 1, 8, minute, second)).toISOString()

test('10: the parts of a chain\'s time add up to the whole', () => {
  // 2 h 48 min 50 s: 2.8 hours, and counted in whole minutes with both ends 2.9 (the walk's own chain).
  const alone = [{ at: at(0, 5), kind: 'chain.started' }, { at: at(168, 55), kind: 'chain.finished' }]
  const waited = [
    { at: at(0, 50), kind: 'chain.started' }, { at: at(30, 40), kind: 'chain.awaiting-acceptance' }, { at: at(93, 10), kind: 'chain.finished' },
  ]
  const whole = [{ at: at(0, 59), kind: 'chain.awaiting-acceptance' }, { at: at(10, 1), kind: 'chain.finished' }]
  const { chains } = relayReport({ chains: [{ chainId: 'chain-a', audit: alone }, { chainId: 'chain-b', audit: waited }, { chainId: 'chain-c', audit: whole }] })
  const of = id => chains.find(row => row.chainId === id)
  assert.deepEqual([of('chain-a').hours, of('chain-a').waitingHours, of('chain-a').activeOrIdleHours], [2.8, 0, 2.8])
  assert.deepEqual([of('chain-b').hours, of('chain-b').waitingHours, of('chain-b').activeOrIdleHours], [1.5, 1, 0.5])
  assert.deepEqual([of('chain-c').hours, of('chain-c').waitingHours, of('chain-c').activeOrIdleHours], [0.2, 0.2, 0], 'never more than the whole')
  assert.deepEqual(chainMetrics({ audit: alone }).minutes, { total: 169, waitingOnHuman: 0, activeOrIdle: 169 })
  // A pause from 10 to 40, and inside it a delivery that waits for its confirmation from 20 to 60: 50 minutes, not 70.
  const overlapping = [
    { at: at(0), kind: 'chain.started' }, { at: at(10), kind: 'chain.paused' }, { at: at(20), kind: 'chain.awaiting-acceptance' },
    { at: at(40), kind: 'chain.resumed' }, { at: at(60), kind: 'chain.finished' },
  ]
  assert.deepEqual(chainMetrics({ audit: overlapping }).minutes, { total: 60, waitingOnHuman: 50, activeOrIdle: 10 })
})

test('11: a chain that never waited for a person has no median wait', () => {
  const report = audit => reportText(relayReport({ chains: [{ chainId: 'chain-a', audit }] }))
  assert.match(report([{ at: at(0), kind: 'chain.started' }, { at: at(60), kind: 'chain.finished' }]), /等人 0 次(?!，中位)/)
  assert.match(report([{ at: at(0), kind: 'chain.started' }, { at: at(10), kind: 'chain.awaiting-acceptance' }, { at: at(30), kind: 'chain.finished' }]), /等人 1 次，中位 20 分钟/)
})
