// R05: three review findings ported from Claude 0.2.147 (#110 A5, A6, B1): M50 origin gaps handed to the head,
// M51 which words in an objective name a design document, M52 section paths in the section check.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import { createHost } from '../host.mjs'
import { tmpdir } from '../tmp.mjs'
import * as plugin from '../../index.js'
import { namedDocuments } from '../../lib/engine-origin.js'
import { sectionGaps } from '../../lib/sources.js'

const workspace = () => {
  const cwd = mkdtempSync(join(tmpdir(), 'relay-r05-'))
  execFileSync('git', ['init', '-q'], { cwd })
  return cwd
}
const put = (cwd, files) => {
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(cwd, path)), { recursive: true })
    writeFileSync(join(cwd, path), text)
  }
}

async function chainHost(objective = 'ship the thing') {
  const host = createHost({ plugin, config: { pluginVerify: false, independentReview: false, requireHumanFinish: false, requireAcceptance: false } })
  const cwd = workspace()
  const drive = host.open({ id: 's1', cwd })
  host.say('s1', 'start a chain')
  drive.step()
  const started = await host.callTool('s1', 'relay_start', { objective })
  assert.equal(started.ok, true, JSON.stringify(started))
  return { host, drive, cwd, chainId: started.chainId }
}

/** A chain in `status` with one origin gap waiting for a human. */
async function chainWithGap(status) {
  const world = await chainHost()
  const { host, chainId } = world
  assert.equal(host.engine.noteOriginGaps(chainId, [{ path: 'docs/prd.md', section: '退款', requirement: 'refund flow' }], 'review'), 1)
  const { store } = host.engine.findChain(chainId)
  store.update(chainId, (record) => { record.status = status })
  return { ...world, store }
}

const progress = (host, chainId) => readFileSync(host.engine.findChain(chainId).store.paths(chainId).progress, 'utf8')

// ---- M50 ---------------------------------------------------------------------------------------------------------

for (const status of ['reviewing', 'done', 'failed']) {
  test(`M50 handing origin gaps to the head of a chain that is ${status} is refused and explained`, async (t) => {
    const { host, chainId, store } = await chainWithGap(status)
    t.after(() => host.dispose())
    assert.throws(() => host.engine.decideOriginGaps({ chainId, hand: true }), error => error.message.includes(status === 'reviewing' ? 'under review' : `is ${status}`))
    assert.equal(store.readChain(chainId).originGaps.status, 'pending', 'the to-do stays')
    assert.equal(store.readChain(chainId).status, status)
  })
}

test('M50 leaving the gaps out stays possible on a chain under review', async (t) => {
  const { host, chainId, store } = await chainWithGap('reviewing')
  t.after(() => host.dispose())
  assert.equal(host.engine.decideOriginGaps({ chainId, hand: false, reason: 'out of scope' }).status, 'dismissed')
  assert.equal(store.readChain(chainId).originGaps.status, 'dismissed')
})

test('M50 handing origin gaps of a delivered chain to the head sends the chain back to work and writes them as Next', async (t) => {
  const { host, drive, chainId, store } = await chainWithGap('awaiting_acceptance')
  t.after(() => host.dispose())
  const decided = host.engine.decideOriginGaps({ chainId, hand: true })
  assert.equal(decided.status, 'handed')
  assert.equal(store.readChain(chainId).status, 'active', 'the delivery was sent back')
  const text = progress(host, chainId)
  assert.match(text, /Next: a human handed these requirements/)
  assert.match(text, /refund flow/)
  host.engine.flushNotices?.('s1')
  const seen = drive.step({ text: 'working' }).map(item => item.content.map(part => part.text).join('')).join('\n')
  assert.match(seen, /refund flow/, 'the head was told what to add')
})

test('M50 handing origin gaps of a chain still at work writes them as Next', async (t) => {
  const { host, chainId } = await chainWithGap('active')
  t.after(() => host.dispose())
  host.engine.decideOriginGaps({ chainId, hand: true })
  assert.match(progress(host, chainId), /Next: a human handed these requirements/)
})

// ---- M51 ---------------------------------------------------------------------------------------------------------

test('M51 source folders and plain data files named in an objective are not design documents', () => {
  const cwd = workspace()
  put(cwd, { 'src/a.js': 'x', 'lib/b.js': 'x', 'data/sample.txt': 'x', 'src/pay/c.js': 'x', 'docs/only/README.md': '# r', 'docs/PRD.md': '# prd' })
  assert.deepEqual(namedDocuments(cwd, '把 src/ 里的回调改成 async'), [])
  assert.deepEqual(namedDocuments(cwd, 'move the helpers of lib/ into src/pay/'), [])
  assert.deepEqual(namedDocuments(cwd, 'read data/sample.txt and report'), [])
  assert.deepEqual(namedDocuments(cwd, 'see docs/only/ for context'), [], 'a folder holding only a README is no design folder')
  assert.deepEqual(namedDocuments(cwd, '按 docs/ 实现'), ['docs/'], 'a folder that holds a design document is')
})

test('M51 a document path written right against Chinese text is found', () => {
  const cwd = workspace()
  put(cwd, { 'docs/a.md': '# a', 'docs/PRD.md': '# p', 'docs/登录.md': '# l' })
  assert.deepEqual(namedDocuments(cwd, '中文docs/a.md后面'), ['docs/a.md'])
  assert.deepEqual(namedDocuments(cwd, '按docs/PRD.md实现支付模块'), ['docs/PRD.md'])
  assert.deepEqual(namedDocuments(cwd, '请实现docs/登录.md里的登录流程'), ['docs/登录.md'])
})

test('M51 a design document is not excluded for a word in its file name', () => {
  const cwd = workspace()
  put(cwd, { 'docs/task-queue-design.md': '# t', 'docs/progress-bar-spec.md': '# p', 'docs/issues-export-spec.md': '# i', 'README.md': '# r', 'CLAUDE.md': '# c' })
  assert.deepEqual(
    namedDocuments(cwd, '见 docs/task-queue-design.md、docs/progress-bar-spec.md、docs/issues-export-spec.md、README.md、CLAUDE.md'),
    ['docs/task-queue-design.md', 'docs/progress-bar-spec.md', 'docs/issues-export-spec.md'],
  )
})

test('M51 baseline_absent tells the human to delete the chain before starting it again with a baseline', async (t) => {
  const { host, cwd, chainId } = await chainHost()
  t.after(() => host.dispose())
  put(cwd, { 'docs/PRD.md': '# prd' })
  const { chain, store } = host.engine.findChain(chainId)
  const held = host.engine.noBaselineHold({ ...chain, objective: '按docs/PRD.md实现' }, store)
  assert.equal(held.code, 'baseline_absent')
  assert.match(held.message, /docs\/PRD\.md/)
  assert.match(held.message, /delete(s)? this chain/)
})

// ---- M52 ---------------------------------------------------------------------------------------------------------

const PRD = '# 支付\n## 接口\n## 验收标准\n# 退款\n## 接口\n# 对账\n## 接口\n'
const baseline = items => ({ origins: [{ path: 'docs/prd.md' }], items: items.map(section => ({ section })) })

test('M52 a heading repeated in every chapter and named once covers the first one only', () => {
  const cwd = workspace()
  put(cwd, { 'docs/prd.md': PRD })
  const { gaps } = sectionGaps(cwd, baseline(['支付', '接口', '验收标准']))
  assert.deepEqual(gaps.map(gap => gap.section), ['退款', '对账'])
  const loose = sectionGaps(cwd, baseline(['支付 > 验收标准', '支付 > 接口']))
  assert.deepEqual(loose.gaps.map(gap => gap.section), ['退款', '对账'])
})

test('M52 a section written with its parent heading names that one heading', () => {
  const cwd = workspace()
  put(cwd, { 'docs/prd.md': PRD })
  const all = sectionGaps(cwd, baseline(['支付 > 接口', '支付 > 验收标准', '退款 > 接口', '对账 > 接口']))
  assert.deepEqual(all.gaps, [])
  const one = sectionGaps(cwd, baseline(['支付 > 接口', '验收标准', '退款 > 接口']))
  assert.deepEqual(one.gaps.map(gap => gap.section), ['对账'], 'only the chapter without an item is open')
})

test('M52 an uncovered repeated heading is reported with the headings above it', () => {
  const cwd = workspace()
  put(cwd, { 'docs/prd.md': PRD })
  const { gaps } = sectionGaps(cwd, baseline(['支付', '退款', '对账']))
  assert.deepEqual(gaps.map(gap => gap.section), ['支付 > 接口', '验收标准', '退款 > 接口', '对账 > 接口'])
})

// ---- M50 (R05a): handed gaps hold the finish until the baseline took them in ---------------------------------------

test('M50 after handing origin gaps of a delivered chain to the head, relay_finish waits until the baseline changed and was confirmed', async (t) => {
  const host = createHost({ plugin, config: { pluginVerify: false, independentReview: false, requireHumanFinish: false, requireAcceptance: false, cooldownMs: 0 } })
  t.after(() => host.dispose())
  const cwd = workspace()
  const set = items => JSON.stringify({ set: 's', origin: { path: 'docs/prd.md' }, items })
  put(cwd, { 'docs/prd.md': '# 支付\n# 退款\n', '.relay/sets/s.json': set([{ id: 'A1', title: 'pay', text: 'pay', bar: 'pays', section: '支付' }]) })
  const drive = host.open({ id: 's1', cwd })
  host.say('s1', 'start a chain')
  drive.step()
  const started = await host.callTool('s1', 'relay_start', { objective: 'ship docs/prd.md', sources: '.relay/sets/s.json' })
  assert.equal(started.ok, true, JSON.stringify(started))
  const { chainId } = started
  const { store } = host.engine.findChain(chainId)
  host.engine.confirmSources({ chainId })
  const evidence = 'node --test: 3/3 pass, exit 0'
  const feature = (id, sources) => ({ id, title: id, acceptance: ['works'], sources })
  store.writeFeatures(chainId, { version: 1, objective: 'ship docs/prd.md', features: [feature('F1', ['A1'])] })
  const frozen = await host.callTool('s1', 'relay_checkpoint', { note: 'list ready' })
  assert.equal(frozen.ok, true, JSON.stringify(frozen))
  const passed = await host.callTool('s1', 'relay_checkpoint', { features: [{ id: 'F1', passes: true, evidence }] })
  assert.equal(passed.ok, true, JSON.stringify(passed))
  // Delivered, then the review finds 退款 missing and the human hands it to the head: the chain goes back to work.
  store.update(chainId, (record) => { record.status = 'awaiting_acceptance' })
  assert.equal(host.engine.noteOriginGaps(chainId, [{ path: 'docs/prd.md', section: '退款', requirement: 'refund flow' }], 'review'), 1)
  assert.equal(host.engine.decideOriginGaps({ chainId, hand: true }).status, 'handed')
  assert.equal(store.readChain(chainId).status, 'active')
  const refused = await host.callTool('s1', 'relay_finish', { evidence })
  assert.equal(refused.ok, false, 'finishing before the baseline took the gap in is refused')
  assert.match(JSON.stringify(refused), /baseline .* has not changed/)
  // The head adds the item, maps it, a human confirms the changed baseline: now it finishes.
  put(cwd, { '.relay/sets/s.json': set([{ id: 'A1', title: 'pay', text: 'pay', bar: 'pays', section: '支付' }, { id: 'A2', title: 'refund', text: 'refund flow', bar: 'refunds', section: '退款' }]) })
  const added = await host.callTool('s1', 'relay_checkpoint', { addFeatures: [feature('F2', ['A2'])], reason: 'handed origin gap 退款' })
  assert.equal(added.ok, true, JSON.stringify(added))
  host.engine.confirmSources({ chainId })
  const both = await host.callTool('s1', 'relay_checkpoint', { features: [{ id: 'F2', passes: true, evidence }] })
  assert.equal(both.ok, true, JSON.stringify(both))
  const finished = await host.callTool('s1', 'relay_finish', { evidence })
  assert.equal(finished.ok, true, JSON.stringify(finished))
})
