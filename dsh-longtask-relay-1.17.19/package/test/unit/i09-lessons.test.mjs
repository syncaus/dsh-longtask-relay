// DSH #9 Q5: from a retrospective to the next chain, over the fake host: its lessons are drafts a person decides one by
// one; an adopted one goes into the workspace's .relay/defaults.json, and the next chain's sessions and reviewers get it.
import assert from 'node:assert/strict'
import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import { waitingItems } from '../../lib/inbox.js'
import { readRetro } from '../../lib/lessons.js'
import { defaultsApproved, readProjectDefaults } from '../../lib/project-defaults.js'
import { renderFeatureReviewPrompt } from '../../lib/prompts.js'
import { relayReport } from '../../scripts/relay-report.mjs'
import { chainWorld, feature, settle } from './relay-world.mjs'

async function until(holds, what, ms = 30000) {
  for (const at = Date.now(); Date.now() - at < ms;) {
    if (holds()) return
    await new Promise(resolve => setTimeout(resolve, 20))
  }
  assert.fail(`timed out waiting for ${what}`)
}

const RULE = '每个新页面都要能从菜单进入，评审时写出入口在哪个文件'
const lesson = (text, more = {}) => ({ text, defects: ['D1'], put: 'requirement', ...more })

async function doneWorld(t) {
  const w = await chainWorld({ config: { aftercareEnabled: true } })
  t.after(() => w.host.dispose())
  await until(() => w.chain().greenBeforeWork != null, 'the trial verify run')
  w.store.update(w.chainId, (record) => { record.status = 'done' })
  const { remote, engine } = w.host
  const defect = what => remote.reportProblem(w.chainId, what)
  /** One retrospective whose session writes `lessons` (undefined: no result file) and a report. */
  const retro = async (lessons, more = {}) => {
    const before = w.chain().aftercare?.sessionId
    assert.equal(remote.triggerAftercare(w.chainId, 'normal').queued, true)
    await until(() => w.chain().aftercare?.outcome === 'running' && w.chain().aftercare.sessionId !== before, 'the retrospective')
    const { sessionId } = w.chain().aftercare
    const drive = w.host.drive(sessionId)
    if (!drive.turnActive) drive.step()
    const file = engine.aftercare.state.active.resultFile
    const report = join(dirname(file), `${w.chainId}.md`)
    if (lessons !== undefined) {
      mkdirSync(dirname(file), { recursive: true })
      writeFileSync(report, '# 复盘\n')
      writeFileSync(file, JSON.stringify({ version: 1, summary: '缺陷漏在验收条目这一关', report, lessons, ...more }))
    }
    await drive.endTurn()
    await settle(3)
    await until(() => w.chain().aftercare.outcome !== 'running', 'the end of the retrospective')
    return { sessionId, file, report }
  }
  const shown = () => engine.detail(w.chainId).retro
  const decide = (id, adopt, more = {}) => remote.decideLesson(w.chainId, id, adopt, more.at ?? shown().at, more.seen ?? shown().defaults?.seen)
  const todos = () => waitingItems(engine.status(), { detail: chainId => engine.detail(chainId), headGone: () => false, resumeOf: () => null, canSay: () => true })
  const audit = kind => w.store.readAudit(w.chainId, 1000).filter(record => record.kind === kind)
  const path = join(w.cwd, '.relay', 'defaults.json')
  const onDisk = () => (existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) : null)
  /** The next chain of the workspace, started as its session does. */
  const nextChain = async () => {
    const drive = w.host.open({ id: 's2', cwd: w.cwd })
    w.host.say('s2', 'start a chain')
    drive.step()
    const started = await w.host.callTool('s2', 'relay_start', { objective: 'the next thing' })
    assert.equal(started.ok, true, JSON.stringify(started))
    return w.store.readChain(started.chainId)
  }
  return { ...w, remote, engine, defect, retro, shown, decide, todos, audit, path, onDisk, nextChain }
}

test('an adopted lesson is in the project\'s defaults, and the next chain and its reviewers have it without another approval', async (t) => {
  const w = await doneWorld(t)
  w.defect('F001 页面没有入口')
  const { sessionId, file, report } = await w.retro([lesson(RULE), lesson('以后都用 TypeScript', { defects: [] }), lesson('评审提示词加一条', { put: 'plugin' })])
  const said = w.host.stored.get(sessionId).events.filter(event => event.type === 'user/message').map(event => JSON.stringify(event.data)).join('\n')
  assert.ok(said.includes(JSON.stringify(file).slice(1, -1)), 'the prompt names the result file')
  const shown = w.shown()
  assert.equal(shown.summary, '缺陷漏在验收条目这一关')
  assert.equal(shown.report, report)
  assert.deepEqual(shown.lessons.map(item => [item.id, item.put, item.decision]), [['L1', 'requirement', undefined], ['L2', 'requirement', undefined], ['L3', 'plugin', undefined]])
  assert.deepEqual([w.onDisk(), shown.defaults.seen], [null, ''], 'nothing is written before a person decides')
  assert.match(w.todos().find(item => item.kind === 'lessons').text, /还有 2 条/)

  assert.deepEqual([w.decide('L1', true).adopted, w.decide('L2', false).adopted], [true, false])
  assert.deepEqual(w.onDisk(), { standingRulings: RULE })
  assert.equal(w.todos().some(item => item.kind === 'lessons'), false, 'one for the plugin waits for nobody')
  assert.equal(w.shown().defaults.standingRulings, RULE, 'what the file holds stays readable after the last decision')
  assert.throws(() => w.decide('L1', false, { seen: '' }), /已经采用/)
  assert.throws(() => w.decide('L3', true, { seen: '' }), /给插件的建议/)
  assert.throws(() => w.decide('L9', true, { seen: '' }), /没有 L9/)
  assert.deepEqual([w.audit('lesson.adopted').length, w.audit('lesson.dismissed').length], [1, 1])

  const next = await w.nextChain()
  assert.equal(next.projectDefaults.status, 'approved')
  assert.equal(next.standingRulings.text, RULE)
  assert.ok(renderFeatureReviewPrompt({ chain: next, truthDir: '/t', feature: feature('F001'), baseCommit: null }).includes(RULE))
})

test('no lesson adopted: the next chain has none', async (t) => {
  const w = await doneWorld(t)
  w.defect('没有入口')
  await w.retro([lesson(RULE)])
  const next = await w.nextChain()
  assert.deepEqual([next.projectDefaults, next.standingRulings], [undefined, undefined])
})

test('the file changed after it was shown, or cannot be used: nothing is written, the lesson stays open', async (t) => {
  const w = await doneWorld(t)
  w.defect('没有入口')
  await w.retro([lesson(RULE)])
  const { seen } = w.shown().defaults
  const other = '{ "standingRulings": "另一个人写的" }\n'
  writeFileSync(w.path, other)
  assert.throws(() => w.decide('L1', true, { seen }), /被改过/)
  assert.equal(readFileSync(w.path, 'utf8'), other)
  writeFileSync(w.path, '{ broken')
  assert.throws(() => w.decide('L1', true), /先修好它/)
  assert.equal(readFileSync(w.path, 'utf8'), '{ broken')
  assert.equal(w.shown().lessons[0].decision, undefined)
  assert.throws(() => w.decide('L1', true, { at: 'another' }), /已经更新/)
  assert.deepEqual(readdirSync(dirname(w.path)).filter(name => name.endsWith('.tmp')), [])
})

test('what is in the file stays; adopting a line does not approve content nobody approved', async (t) => {
  const w = await doneWorld(t)
  w.defect('没有入口')
  await w.retro([lesson(RULE), lesson('node check.js', { put: 'plan-check' })])
  writeFileSync(w.path, JSON.stringify({ verifyTimeoutSeconds: 600, standingRulings: '不许动 README' }))
  assert.equal(w.decide('L1', true).approved, false)
  w.decide('L2', true)
  assert.deepEqual(w.onDisk(), { verifyTimeoutSeconds: 600, standingRulings: `不许动 README\n${RULE}`, planChecks: ['node check.js'] })
  assert.equal(defaultsApproved(w.engine.homeDir(), w.cwd, readProjectDefaults(w.cwd).hash), false)
  assert.equal((await w.nextChain()).projectDefaults.status, 'pending', 'the next chain asks a person, as it would have before')
})

test('no room for one more, or a check that makes the file unusable: refused, the file as it was', async (t) => {
  const w = await doneWorld(t)
  w.defect('没有入口')
  await w.retro([lesson(RULE), lesson('node check.js', { put: 'plan-check' })])
  const full = JSON.stringify({ standingRulings: '字'.repeat(3990), planChecks: Array.from({ length: 10 }, (_, at) => `node check.js ${at}`) })
  writeFileSync(w.path, full)
  assert.throws(() => w.decide('L1', true), /超过 4000 字/)
  assert.throws(() => w.decide('L2', true), /最多 10 条/)
  assert.equal(readFileSync(w.path, 'utf8'), full)
})

test('the file cannot be replaced (another program holds it): the lesson stays open and nothing is left beside it', { skip: process.platform !== 'win32' }, async (t) => {
  const w = await doneWorld(t)
  w.defect('没有入口')
  await w.retro([lesson(RULE)])
  writeFileSync(w.path, JSON.stringify({ standingRulings: 'older' }))
  chmodSync(w.path, 0o444)
  t.after(() => chmodSync(w.path, 0o666))
  assert.throws(() => w.decide('L1', true), /cannot write/)
  assert.deepEqual(readdirSync(dirname(w.path)).filter(name => name.includes('.tmp')), [])
  assert.equal(w.shown().lessons[0].decision, undefined)
})

test('cut off after the file was written: the next press records the decision and writes nothing twice', async (t) => {
  const w = await doneWorld(t)
  w.defect('没有入口')
  await w.retro([lesson(RULE)])
  const { seen } = w.shown().defaults
  w.decide('L1', true)
  w.store.update(w.chainId, (record) => { delete record.retro.lessons[0].decision })
  assert.deepEqual([w.decide('L1', true, { seen }).approved, w.onDisk()], [true, { standingRulings: RULE }])
})

test('a second retrospective keeps what was decided and does not propose from the same defects again', async (t) => {
  const w = await doneWorld(t)
  w.defect('没有入口')
  await w.retro([lesson(RULE), lesson('还没决定的旧教训', { defects: [] })])
  w.decide('L1', true)
  w.defect('导出是空的')
  await w.retro([lesson('同一个缺陷换个说法'), lesson('导出要有内容', { defects: ['D2'] })])
  assert.deepEqual(w.shown().lessons.map(item => [item.id, item.text, item.decision?.adopted]), [['L1', RULE, true], ['L2', '导出要有内容', undefined]])
})

test('the gate each defect got past is handed on for the report; one it does not name, or of no such defect, is left out', async (t) => {
  const w = await doneWorld(t)
  w.defect('没有入口')
  w.defect('导出是空的')
  await w.retro([], { gates: [{ defect: 'D1', gate: '评审' }, { defect: 'D2', gate: '别的关' }, { defect: 'D9', gate: '规划' }, null] })
  assert.deepEqual(w.audit('retro.collected').map(record => record.detail), [{ lessons: 0, skipped: 0, report: true, gates: { D1: '评审' } }])
  assert.deepEqual(relayReport({ chains: [{ chainId: w.chainId, audit: w.store.readAudit(w.chainId, 1000) }] }).byModel.delivered.byGate, { 评审: 1, none: 1 })
})

test('a retrospective without the result file is over all the same and says so; a report elsewhere is not shown', async (t) => {
  const w = await doneWorld(t)
  await w.retro(undefined)
  assert.equal(w.chain().aftercare.outcome, 'done')
  assert.match(w.chain().aftercare.resultIssue, /没有写结果文件/)
  assert.deepEqual([w.shown(), w.todos().some(item => item.kind === 'aftercare')], [null, false])
  const file = join(w.cwd, 'retro.json')
  writeFileSync(join(w.cwd, 'here.md'), 'x')
  const read = (more) => { writeFileSync(file, JSON.stringify({ version: 1, summary: 's', lessons: [], ...more })); return readRetro(file) }
  assert.equal(read({ report: join(w.cwd, 'here.md') }).retro.report, join(w.cwd, 'here.md'))
  for (const report of [undefined, 5, join(w.cwd, 'gone.md'), join(dirname(w.cwd), 'x.md'), w.cwd]) assert.equal(read({ report }).retro.report, null, String(report))
  const odd = read({ lessons: [lesson('长'.repeat(501)), lesson(' '), lesson('x', { put: 'elsewhere' }), null, lesson('两行\n  并成一行')] }).retro
  assert.deepEqual([odd.skipped, odd.lessons.map(item => item.text)], [4, ['两行 并成一行']])
  assert.match(read({ summary: '' }).issue, /summary/)
  assert.match(read({ lessons: undefined }).issue, /lessons/)
})
