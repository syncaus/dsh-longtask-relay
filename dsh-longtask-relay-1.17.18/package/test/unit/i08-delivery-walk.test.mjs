// DSH #8 Q2 / Q3: from the panel's 「交付走查」 to a registered defect, over the fake host: the session is told its result
// file and runs on the review model; its findings wait as drafts until a person decides each; a walk without a usable
// result says so and may run again; a retrospective needs no prompt file and runs again after a new defect.
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import { waitingItems } from '../../lib/inbox.js'
import { readWalk } from '../../lib/delivery-walk.js'
import { relayReport } from '../../scripts/relay-report.mjs'
import { tmpdir } from '../tmp.mjs'
import { chainWorld, settle } from './relay-world.mjs'

async function until(holds, what, ms = 30000) {
  for (const at = Date.now(); Date.now() - at < ms;) {
    if (holds()) return
    await new Promise(resolve => setTimeout(resolve, 20))
  }
  assert.fail(`timed out waiting for ${what}`)
}

const finding = (what, more = {}) => ({ what, kind: 'no-effect', steps: 'open the page, press save', evidence: 'nothing happens', confidence: 'ran', ...more })
const result = (more = {}) => ({ version: 1, summary: 'two journeys', checked: [{ journey: 'a user saves', how: 'ran', result: 'lost' }], notChecked: [{ journey: 'export', why: 'no time' }], findings: [finding('saving loses the note', { feature: 'F001' }), finding('no way to export', { kind: 'no-entry', feature: 'F999' })], ...more })

async function doneWorld(t, config = {}, services = {}) {
  const w = await chainWorld({ config: { aftercareEnabled: true, ...config }, services })
  t.after(() => w.host.dispose())
  await until(() => w.chain().greenBeforeWork != null, 'the trial verify run')
  w.store.update(w.chainId, (record) => { record.status = 'done' })
  const { remote, engine } = w.host
  const prompts = sessionId => w.host.stored.get(sessionId).events.filter(event => event.type === 'user/message').map(event => JSON.stringify(event.data)).join('\n')
  const start = async (level, field) => {
    const before = w.chain()[field]?.sessionId
    assert.equal(remote.triggerAftercare(w.chainId, level).queued, true)
    await until(() => w.chain()[field]?.outcome === 'running' && w.chain()[field].sessionId !== before, `the ${level} session`)
    const { sessionId } = w.chain()[field]
    const drive = w.host.drive(sessionId)
    if (!drive.turnActive) drive.step()
    return { sessionId, drive }
  }
  const walk = async (content) => {
    const { sessionId, drive } = await start('walk', 'aftercareWalk')
    const file = engine.aftercare.state.active.resultFile
    if (content !== undefined) {
      mkdirSync(dirname(file), { recursive: true })
      writeFileSync(file, typeof content === 'string' ? content : JSON.stringify(content))
    }
    await drive.endTurn()
    await settle(3)
    await until(() => w.chain().aftercareWalk.outcome !== 'running', 'the end of the walk')
    return { sessionId, file }
  }
  const todos = () => waitingItems(engine.status(), { detail: chainId => engine.detail(chainId), headGone: () => false, resumeOf: () => null, canSay: () => true })
  const audit = kind => w.store.readAudit(w.chainId, 1000).filter(record => record.kind === kind)
  return { ...w, remote, engine, prompts, start, walk, todos, audit }
}

test('a walk from the panel: told its file, in the chain\'s workspace, on the review model; its findings are drafts, then defects', async (t) => {
  const llm = { resolveCallConfig: async choice => choice }
  const w = await doneWorld(t, { reviewModel: 'other/strong', aftercareCwd: tmpdir() }, { llm })
  const { sessionId, file } = await w.walk(result())
  assert.ok(w.prompts(sessionId).includes(JSON.stringify(file).slice(1, -1)) || w.prompts(sessionId).includes(JSON.stringify(JSON.stringify(file)).slice(3, -3)), 'the prompt names the result file')
  assert.match(w.prompts(sessionId), /交付走查/)
  assert.equal(w.host.stored.get(sessionId).header.cwd, w.cwd, 'whatever directory the other tiers are given')
  assert.deepEqual(w.host.stored.get(sessionId).events.filter(event => event.type === 'model/selection').map(event => event.data), [{ provider: 'other', model: 'strong' }])
  assert.equal(w.chain().aftercareWalk.outcome, 'done')
  const { walk } = w.engine.detail(w.chainId)
  assert.deepEqual(walk.findings.map(item => [item.id, item.feature, item.kind, item.decision]), [['W1', 'F001', 'no-effect', undefined], ['W2', undefined, 'no-entry', undefined]], 'a feature the chain does not have is dropped')
  assert.deepEqual(w.audit('walk.collected').map(record => record.detail), [{ checked: 1, ran: 1, notChecked: 1, findings: 2 }])
  assert.deepEqual(w.audit('defect.reported'), [], 'a draft is no defect')
  assert.match(w.todos().find(item => item.kind === 'walk').text, /还有 2 条/)

  assert.equal(w.remote.decideWalkFinding(w.chainId, 'W1', true, walk.at).defect, 'D1')
  assert.deepEqual(w.audit('defect.reported').map(record => record.detail), [{ id: 'D1', what: 'saving loses the note', feature: 'F001', kind: 'no-effect', walk: 'W1' }])
  assert.throws(() => w.remote.decideWalkFinding(w.chainId, 'W1', false, walk.at), /已经登记为 D1/)
  w.remote.decideWalkFinding(w.chainId, 'W2', false, walk.at)
  assert.equal(w.todos().some(item => item.kind === 'walk'), false)
  assert.throws(() => w.remote.decideWalkFinding(w.chainId, 'W9', true, walk.at), /没有 W9/)
  assert.throws(() => w.remote.decideWalkFinding(w.chainId, 'W1', true, 'another walk'), /已经更新/)
  const report = relayReport({ chains: [{ chainId: w.chainId, audit: w.store.readAudit(w.chainId, 1000) }] })
  assert.equal(report.chains[0].defects, 1, 'the report over all chains counts the registered one alone')
  assert.throws(() => w.remote.triggerAftercare(w.chainId, 'walk'), /不用重复触发/)
})

test('a walk that leaves no file, or not the agreed one: nothing on the chain, a to-do, and it may run again', async (t) => {
  const w = await doneWorld(t)
  const { file } = await w.walk()
  assert.equal(w.chain().aftercareWalk.outcome, 'no-result')
  assert.equal(w.chain().walk, undefined)
  assert.match(w.todos().find(item => item.kind === 'aftercare').text, /没有写结果文件/)
  const again = await w.walk(result({ findings: [] }))
  assert.notEqual(again.file, file, 'each run has its own file')
  assert.equal(w.chain().aftercareWalk.outcome, 'done')
  assert.deepEqual(w.chain().walk.findings, [])
  assert.equal(w.todos().some(item => ['aftercare', 'walk'].includes(item.kind)), false)
})

test('a walk that runs past its time is still taken up when it ends', async (t) => {
  const w = await doneWorld(t)
  const { drive } = await w.start('walk', 'aftercareWalk')
  const { active } = w.engine.aftercare.state
  w.engine.aftercare.fireOverdue(active)
  assert.equal(w.chain().aftercareWalk.outcome, 'timeout')
  mkdirSync(dirname(active.resultFile), { recursive: true })
  writeFileSync(active.resultFile, JSON.stringify(result()))
  await drive.endTurn()
  await settle(3)
  await until(() => w.chain().aftercareWalk.outcome === 'done', 'the late result')
  assert.equal(w.chain().walk.findings.length, 2)
})

test('a model error in the middle of a walk: what it wrote is kept, said to be partial, and it may run again', async (t) => {
  const w = await doneWorld(t)
  const { drive } = await w.start('walk', 'aftercareWalk')
  const file = w.engine.aftercare.state.active.resultFile
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, JSON.stringify(result()))
  await drive.endTurn({ reason: { kind: 'error', error: { code: 'rate_limited', message: 'secret words of the provider' } } })
  await until(() => w.chain().aftercareWalk.outcome !== 'running', 'the end of the walk')
  assert.equal(w.chain().aftercareWalk.outcome, 'cut')
  assert.equal(w.chain().aftercareWalk.reason, '模型报错（rate_limited）')
  assert.equal(w.chain().walk.findings.length, 2)
  assert.match(w.todos().find(item => item.kind === 'aftercare').text, /只收到停下之前写好的部分/)
  await w.walk(result({ findings: [] }))
  assert.equal(w.chain().aftercareWalk.outcome, 'done')
  assert.equal(w.chain().walk.findings.length, 0, 'the whole walk stands in for the partial one')
})

test('a walk past its time whose session is closed: its result is still taken up', async (t) => {
  const w = await doneWorld(t)
  const { sessionId } = await w.start('walk', 'aftercareWalk')
  const { active } = w.engine.aftercare.state
  w.engine.aftercare.fireOverdue(active)
  w.engine.aftercare.sessionDisposed(sessionId)
  assert.equal(w.chain().aftercareWalk.outcome, 'no-result')
  assert.match(w.chain().aftercareWalk.reason, /会话被关闭，会话结束了，但没有写结果文件/)
  assert.equal(w.remote.triggerAftercare(w.chainId, 'walk').queued, true)
})

test('code changed while the walk ran: said beside its findings', async (t) => {
  const w = await doneWorld(t)
  const { drive } = await w.start('walk', 'aftercareWalk')
  const { active } = w.engine.aftercare.state
  assert.equal(typeof active.codeBefore, 'string')
  writeFileSync(join(w.cwd, 'check.js'), 'process.exit(0) // changed\n')
  mkdirSync(dirname(active.resultFile), { recursive: true })
  writeFileSync(active.resultFile, JSON.stringify(result()))
  await drive.endTurn()
  await until(() => w.chain().walk?.codeMoved === true, 'the change to be noted')
})

test('the review model missing: the walk runs on the default one and the chain says so', async (t) => {
  const llm = { resolveCallConfig: async () => { throw new Error('no adapter') } }
  const w = await doneWorld(t, { reviewModel: 'other/strong' }, { llm })
  const { sessionId } = await w.walk(result())
  assert.equal(w.host.stored.get(sessionId).events.some(event => event.type === 'model/selection'), false)
  assert.equal(w.chain().aftercareWalk.modelFallback, 'other/strong')
})

test('each follow-up may write where its prompt sends its report, and nowhere else; given again after a reload', async (t) => {
  const grants = []
  const w = await doneWorld(t, {}, { sandboxPolicy: { registerWritableRoot: (session, dir) => { grants.push([session.id, dir]) } } })
  const walk = await w.start('walk', 'aftercareWalk')
  const home = realpathSync.native(w.engine.aftercare.home)
  assert.deepEqual(grants, [[walk.sessionId, join(home, 'reports')]])
  await w.engine.aftercare.resume()
  assert.equal(grants.length, 2, 'the grant went with the plugin instance')
  assert.deepEqual(grants[1], grants[0])
  await walk.drive.endTurn()
  await until(() => w.chain().aftercareWalk.outcome !== 'running', 'the end of the walk')
  const normal = await w.start('normal', 'aftercare')
  assert.deepEqual(grants[2], [normal.sessionId, home], 'the retrospective also keeps its state.json there')
})

test('the result file: what is refused, and what is only cut', () => {
  const dir = mkdtempSync(join(tmpdir(), 'relay-walk-'))
  const read = (content) => {
    const file = join(dir, 'walk.json')
    writeFileSync(file, typeof content === 'string' ? content : JSON.stringify(content))
    return readWalk(file)
  }
  assert.match(readWalk(join(dir, 'none.json')).issue, /没有写结果文件/)
  assert.match(read('{ half').issue, /读不了/)
  assert.match(read([]).issue, /version/)
  assert.match(read(result({ findings: undefined })).issue, /findings/)
  assert.match(read(result({ checked: [], findings: [] })).issue, /一条旅程都没走/)
  assert.match(read(result({ findings: [finding('a'), finding('')] })).issue, /第 2 条/)
  assert.match(read(result({ findings: [finding('a', { kind: 'style' })] })).issue, /第 1 条/)
  assert.match(read(result({ findings: Array.from({ length: 101 }, () => finding('a')) })).issue, /101 条/)
  assert.match(read(`${JSON.stringify(result())}${' '.repeat(600 * 1024)}`).issue, /KB/)
  const { walk } = read(`\uFEFF${JSON.stringify(result({ findings: [finding('长'.repeat(1500), { confidence: 'sure' })] }))}`)
  assert.equal(walk.findings[0].what.length, 1000)
  assert.equal(walk.findings[0].confidence, 'read', 'anything but ran counts as read')
})

test('Q3: a retrospective without a prompt file uses the built-in one, and runs again once a defect was registered after it', async (t) => {
  const w = await doneWorld(t)
  const { sessionId, drive } = await w.start('normal', 'aftercare')
  assert.match(w.prompts(sessionId), /漏在哪一关/)
  await drive.endTurn()
  await until(() => w.chain().aftercare.outcome === 'done', 'its end')
  assert.throws(() => w.remote.triggerAftercare(w.chainId, 'normal'), /不用重复触发/)
  await new Promise(resolve => setTimeout(resolve, 5))
  w.remote.reportProblem(w.chainId, 'F001 the note is lost')
  const listed = w.engine.status().find(chain => chain.chainId === w.chainId)
  assert.ok(listed.lastDefectAt > listed.aftercare.startedAt, 'the panel can tell')
  const again = await w.start('normal', 'aftercare')
  assert.notEqual(again.sessionId, sessionId)
  assert.throws(() => w.remote.triggerAftercare(w.chainId, 'normal'), /不用重复触发/, 'once per new defect')
})

test('Q3: a prompt file of one\'s own still goes first', async (t) => {
  const file = join(mkdtempSync(join(tmpdir(), 'relay-own-prompt-')), 'own.md')
  writeFileSync(file, '我自己的复盘\n')
  const w = await doneWorld(t, { aftercarePromptFile: file })
  const { sessionId } = await w.start('normal', 'aftercare')
  assert.match(w.prompts(sessionId), /我自己的复盘/)
  assert.doesNotMatch(w.prompts(sessionId), /漏在哪一关/)
})

test('the built-in prompts name no path of anyone\'s computer', () => {
  for (const name of ['aftercare-review.md', 'aftercare-deep-review.md', 'delivery-walk.md']) {
    const file = new URL(`../../prompts/${name}`, import.meta.url)
    assert.ok(existsSync(file), name)
    assert.doesNotMatch(readFileSync(file, 'utf8'), /[A-Z]:\\|\/Users\/|\/home\//, name)
  }
})
