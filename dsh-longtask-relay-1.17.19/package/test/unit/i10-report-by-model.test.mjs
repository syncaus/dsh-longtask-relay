// DSH #10 Q6: the report over all chains, by the model that worked and the model that reviewed. What slipped through is
// counted only on chains somebody walked through after they finished: on the others nobody looked.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { relayReport, reportText } from '../../scripts/relay-report.mjs'

const at = (clock, kind, detail = {}, actor = 'system') => ({ at: `2026-12-10T${clock}:00.000Z`, kind, actor, detail })
const model = (clock, sessionId, name, provider = 'deepseek') => at(clock, 'session.model', { sessionId, model: name, ...(provider === null ? {} : { provider }) }, 'host')
const passed = (clock, id, by) => at(clock, 'feature.passed', { id }, by)
const verdict = (clock, id, by, said = 'passed') => at(clock, `feature-review.${said}`, { id }, by)
const ran = (clock, by, ...codes) => at(clock, 'verify.ran', { runs: codes.map(exitCode => ({ command: 'npm test', exitCode, head: 'x' })) }, by)
const walk = (clock, findings) => at(clock, 'walk.collected', { checked: 3, ran: 3, notChecked: 0, findings }, 'walker')
const defect = (clock, id, more = {}) => at(clock, 'defect.reported', { id, what: `wrong ${id}`, ...more }, 'pane')
const chain = (chainId, ...audit) => ({ chainId, audit: [at('00:10', 'chain.started', {}, 'head'), ...audit] })

/** F1 by flash, F2 by flash first and by pro after it was sent back; both reviewed by the strong model; then walked. */
const walked = () => chain('chain-walked',
  model('00:10', 'head', 'flash'), model('00:20', 'worker', 'pro'), model('00:30', 'reviewer', 'strong', 'other'),
  ran('01:00', 'head', 1, 0), passed('01:01', 'F1', 'head'), passed('01:02', 'F2', 'head'),
  verdict('01:10', 'F1', 'reviewer'), verdict('01:20', 'F2', 'reviewer', 'failed'), at('01:20', 'feature.reopened', { id: 'F2', by: 'feature-review' }, 'reviewer'),
  ran('02:00', 'worker', 0), passed('02:01', 'F2', 'worker'), verdict('02:10', 'F2', 'reviewer'),
  at('03:00', 'chain.finished'), walk('04:00', 3),
  defect('04:10', 'D1', { feature: 'F2', kind: 'no-entry', walk: 'W1' }), at('04:11', 'walk.dismissed', { id: 'W2', what: 'x' }, 'pane'),
  at('05:00', 'retro.collected', { lessons: 0, skipped: 0, report: true, gates: { D1: '评审' } }, 'retro'))
/** The same work on flash alone, finished, and nobody walked through it; one defect was reported by hand. */
const unwalked = () => chain('chain-unwalked',
  model('00:10', 'head', 'flash'), model('00:30', 'reviewer', 'flash'),
  passed('01:01', 'F1', 'head'), verdict('01:10', 'F1', 'reviewer'), at('03:00', 'chain.finished'), defect('04:10', 'D1', { feature: 'F1' }))

const row = (rows, name) => rows.find(item => item.model === name)
const lineOf = (text, start) => text.split('\n').find(line => line.trim().startsWith(start))

test('a feature counts for the model of the session that made it pass; a send-back and a failed run for who was at work then', () => {
  const { workers } = relayReport({ chains: [walked()] }).byModel
  const pick = ({ features, verdicts, sentBack, verifyRuns, verifyFailed }) => [features, verdicts, sentBack, verifyRuns, verifyFailed]
  assert.deepEqual(workers.map(item => item.model).sort(), ['deepseek/flash', 'deepseek/pro'])
  assert.deepEqual(pick(row(workers, 'deepseek/flash')), [1, 2, 1, 2, 1])
  assert.deepEqual(pick(row(workers, 'deepseek/pro')), [1, 1, 0, 1, 0])
})

test('a session that changed its model: what it did counts for the model it was on at that time', () => {
  const { workers } = relayReport({ chains: [chain('c', model('00:10', 'head', 'flash'), passed('01:00', 'F1', 'head'), model('02:00', 'head', 'pro'), passed('03:00', 'F2', 'head'))] }).byModel
  assert.deepEqual([row(workers, 'deepseek/flash').features, row(workers, 'deepseek/pro').features], [1, 1])
})

test('what slipped through: only the walked chain counts, for the worker\'s model and the reviewer\'s', () => {
  const report = relayReport({ chains: [walked(), unwalked()] })
  const { workers, reviewers, delivered } = report.byModel
  const slipped = item => [item.walkedFeatures, item.slipped]
  assert.deepEqual(slipped(row(workers, 'deepseek/flash')), [1, 0], 'the unwalked chain\'s feature and its defect are in neither figure')
  assert.deepEqual(slipped(row(workers, 'deepseek/pro')), [1, 1])
  assert.deepEqual(slipped(row(reviewers, 'other/strong')), [2, 1])
  assert.deepEqual(slipped(row(reviewers, 'deepseek/flash')), [0, 0])
  assert.deepEqual([row(reviewers, 'other/strong').verdicts, row(reviewers, 'other/strong').sentBack], [3, 1])
  assert.deepEqual(report.chains.map(item => [item.chainId, item.walked]).sort(), [['chain-unwalked', false], ['chain-walked', true]])
  assert.deepEqual([delivered.walked, delivered.notWalked, delivered.leftOut, delivered.undecided], [1, ['chain-unwalked'], 1, 1])
  assert.deepEqual(delivered.byKind, { 'no-entry': 1, none: 1 })
  assert.deepEqual(delivered.byGate, { 评审: 1, none: 1 })
  const text = reportText(report)
  assert.match(text, /unwalked .*\n.*\n.*未走查/)
  assert.match(lineOf(text, 'deepseek/pro'), /每百个功能 100 个缺陷（1 个缺陷，走查过的功能 1 个）/)
  assert.match(lineOf(text, 'deepseek/flash'), /每百个功能 0 个缺陷（0 个缺陷，走查过的功能 1 个）/)
  assert.match(text, /没有入口 1/)
  assert.match(text, /评审 1/)
  assert.match(text, /还有 1 条走查发现没决定/)
  assert.match(text, /不足以下结论/)
})

test('nothing was walked: no rate, not a zero', () => {
  const report = relayReport({ chains: [unwalked()] })
  assert.equal(row(report.byModel.workers, 'deepseek/flash').walkedFeatures, 0)
  const text = reportText(report)
  assert.match(lineOf(text, 'deepseek/flash'), /缺陷 没有数据（没走查过）/)
  assert.doesNotMatch(text, /每百个功能 0 个缺陷/)
})

test('a defect that names no feature counts for a model only when the chain had one', () => {
  const plain = name => chain(name, model('00:10', 'head', 'flash'), model('00:20', 'worker', 'pro'), passed('01:00', 'F1', 'head'), ...(name === 'two' ? [passed('01:10', 'F2', 'worker')] : []), at('03:00', 'chain.finished'), walk('04:00', 1), defect('04:10', 'D1', { kind: 'other', walk: 'W1' }))
  assert.equal(row(relayReport({ chains: [plain('one')] }).byModel.workers, 'deepseek/flash').slipped, 1)
  const two = relayReport({ chains: [plain('two')] })
  assert.deepEqual([two.byModel.workers.map(item => item.slipped), two.byModel.delivered.unattributed], [[0, 0], 1])
  assert.match(reportText(two), /1 个缺陷没写功能/)
})

test('old chains without a model record, and a record without its provider', () => {
  const old = chain('old', passed('01:00', 'F1', 'head'))
  const { workers } = relayReport({ chains: [old, chain('new', model('00:10', 'head', 'flash'), passed('01:00', 'F1', 'head')), chain('bare', model('00:10', 'head', 'flash', null), passed('01:00', 'F1', 'head'))] }).byModel
  assert.deepEqual(workers.map(item => [item.model, item.features]), [['deepseek/flash', 2], [null, 1]])
  assert.match(reportText(relayReport({ chains: [old] })), /没有记下模型/)
})

test('a second walk takes the place of the first: only its own findings can still wait for a decision', () => {
  const twice = walked()
  twice.audit.push(walk('06:00', 2), defect('06:10', 'D2', { feature: 'F1', kind: 'other', walk: 'W1' }))
  const { delivered, workers } = relayReport({ chains: [twice] }).byModel
  assert.deepEqual([delivered.undecided, row(workers, 'deepseek/flash').slipped, row(workers, 'deepseek/pro').slipped], [1, 1, 1])
})

test('without feature reviews the final review stands for them; its send-back, the plugin\'s own run and an unfinished chain', () => {
  const final = (clock, by, outcome) => at(clock, 'review.submitted', { round: 1, outcome }, by)
  const { workers, reviewers, delivered } = relayReport({ chains: [
    chain('c', model('00:10', 'head', 'flash'), model('00:20', 'r1', 'strong'), model('00:20', 'r2', 'pro'), passed('01:00', 'F1', 'head'),
      ran('01:10', 'host', 1),
      at('02:00', 'feature.reopened', { id: 'F1', by: 'review' }, 'r1'), final('02:00', 'r1', 'failed'),
      at('02:10', 'feature.reopened', { id: 'F1' }, 'head'), passed('02:20', 'F1', 'head'), final('02:30', 'r2', 'passed'), at('03:00', 'chain.finished'), walk('04:00', 0), final('04:30', 'r1', 'failed')),
    chain('going', passed('01:00', 'F1', 'head')),
  ] }).byModel
  assert.deepEqual(reviewers.map(item => [item.model, item.features, item.reopened]), [['deepseek/pro', 1, 0], ['deepseek/strong', 0, 1]])
  assert.deepEqual([row(workers, 'deepseek/flash').reopened, workers.map(item => item.verifyRuns)], [1, [0, 0]])
  assert.deepEqual(delivered.notWalked, [], 'a chain still going cannot have been walked yet')
})

test('before and after a version: defects are counted against walked features, by when the feature passed', () => {
  const noted = (day, plugin) => ({ ...at('00:10', 'chain.context', { plugin }), at: `2026-12-${day}T00:10:00.000Z` })
  const old = walked()
  old.audit.splice(1, 0, noted('10', '1.17.15'))
  // Walked after the later version had started: the features were still made before it.
  old.audit = old.audit.map(record => (/^(walk|defect|retro)/.test(record.kind) ? { ...record, at: record.at.replace('12-10', '12-12') } : record))
  const late = unwalked()
  late.audit = late.audit.map(record => ({ ...record, at: record.at.replace('12-10', '12-11') }))
  late.audit.splice(1, 0, noted('11', '1.17.17'))
  const report = relayReport({ chains: [old, late], split: '1.17.17' })
  const { before, after } = report.compared
  assert.deepEqual([before.walkedFeatures, before.slipped, after.walkedFeatures, after.slipped], [2, 1, 0, 0])
  assert.match(reportText(report, '1.17.17'), /验收后发现的缺陷（只算走查过的链）：50%（1\/2） → 没有数据/)
})
