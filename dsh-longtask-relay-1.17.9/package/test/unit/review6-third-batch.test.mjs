// DSH #6 L1 / L5 / L7 / L8 / L9 / L17 / B4: git's words are read in English; an idle look re-reads the chain after its
// git work; a finished group nobody merges by itself is a to-do; a successor without its brief is no head; confirmed
// exclusions reach the head; the end of old chains is looked up a few at a time; the person's own untracked files hold
// no worktree group back.
import { cluster, commit, feature, file, group, repository, world } from './group-world.mjs'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { createHost } from '../host.mjs'
import { tmpdir } from '../tmp.mjs'
import * as plugin from '../../index.js'
import { waitingItems } from '../../lib/inbox.js'
import { askPush } from '../../lib/push-state.js'
import { chainWorld, settle } from './relay-world.mjs'

test('#6 L1 git 用别的语言说话时，「没有上游」照样认得出来', async () => {
  const asked = []
  // A git whose messages follow the environment, as one with translations installed.
  const start = (args, options, done) => {
    const english = options.env?.LC_ALL === 'C'
    asked.push(options.env)
    if (args.includes('@{upstream}')) done(Object.assign(new Error('git'), { code: 128 }), '', english ? "fatal: no upstream configured for branch 'main'" : '致命错误：分支 main 没有设置上游')
    else done(null, 'main\n', '')
    return { kill() {} }
  }
  assert.deepEqual(await askPush('x', { start }), { branch: 'main', upstream: null, ahead: 0, behind: 0 })
  // Windows may name it Path; a copy of the environment is no longer blind to case.
  const pathOf = env => Object.entries(env ?? {}).find(([name]) => name.toUpperCase() === 'PATH')?.[1]
  assert.equal(asked.every(env => pathOf(env) !== undefined && pathOf(env) === process.env.PATH), true, 'the rest of the environment is kept')
})

test('#6 L5 空闲判断等 git 期间：第二次判断不重复发提示；人点了暂停就不再收尾或交接', async (t) => {
  const w = await chainWorld()
  t.after(() => w.host.dispose())
  const { engine, store, chainId } = w
  for (const at = Date.now(); Date.now() - at < 30000 && w.chain().greenBeforeWork == null;) await new Promise(resolve => setTimeout(resolve, 50))
  for (let at = 0; at < 10 && w.drive.agent.status !== 'idle'; at += 1) {
    w.drive.step({ text: 'done' })
    await w.drive.endTurn()
    await settle(3)
  }
  let answer
  let asked = 0
  engine.nudgeFinish = () => { asked += 1; return new Promise((resolve) => { answer = resolve }) }
  let decided = 0
  engine.decideHandoff = async () => { decided += 1 }
  const look = () => { engine.statsFor('s1').lastEvaluatedAt = 0; return engine.evaluate(w.drive.agent) }
  const until = async (holds) => { for (let i = 0; i < 200 && !holds(); i += 1) await new Promise(resolve => setTimeout(resolve, 10)); assert.ok(holds()) }
  const first = look()
  await until(() => asked === 1)
  void engine.nudgeIdleFinish(store.readChain(chainId), store, w.drive.agent)
  await settle(3)
  assert.equal(asked, 1, 'judged once at a time')
  store.update(chainId, (record) => { record.status = 'paused'; record.pausedBy = 'human' })
  answer(true)
  await first
  assert.equal(decided, 0, 'nothing is decided for a chain paused meanwhile')
})

test('#6 L7 关掉自动合并：做完的工作树组进待办（飞书和面板同一条），合并后消失；开着时不进', async () => {
  const items = (w) => {
    const chains = w.engine.status()
    return waitingItems(chains, { detail: id => w.engine.detail(id), headGone: () => false, resumeOf: () => null, canSay: () => true, config: w.engine.config }).filter(item => item.kind === 'merge')
  }
  for (const autoMergeOnFinish of [false, true]) {
    const w = cluster({ features: [feature('F1', file('a/x.js')), feature('F2', file('b/x.js'))], groups: [group('one', 'F1'), group('two', 'F2')], config: { autoMergeOnFinish } })
    try {
      await w.launch()
      assert.deepEqual(items(w), [])
      const tree = w.results().find(result => result.id === 'G1').worktree
      commit(tree.path, 'a/x.js', 'one\n')
      w.pass('F1')
      w.engine.statusCache = null
      if (autoMergeOnFinish) { assert.deepEqual(items(w), []); continue }
      assert.equal(items(w).length, 1)
      assert.match(items(w)[0].text, /G1（F1）全部通过，等你合并/)
      await w.engine.mergeGroup({ chainId: w.chainId, groupId: 'G1' })
      w.engine.statusCache = null
      assert.deepEqual(items(w), [])
    } finally {
      w.engine.dispose()
    }
  }
})

test('#6 L8 交接中途崩溃：没收到交接说明的后继不算链头，会话列表里也不留它', async () => {
  const w = world({ features: [feature('F1', file('F1.js'))] })
  try {
    let seen
    w.host.controller.create = async request => ({ sessionId: w.host.seen({ id: 'successor', cwd: request.cwd }) })
    // The process dies here: what is on disk now is what the next start finds.
    w.host.controller.prompt = async () => { seen = structuredClone(w.chain()); throw new Error('gone') }
    await assert.rejects(w.engine.handoff(w.chain(), w.agent, 'checkpoint', w.store))
    assert.equal(seen.pendingHandoff?.sessionId, 'successor')
    assert.ok(seen.sessions.some(session => session.sessionId === 'successor'))
    w.store.writeChain(seen)
    w.engine.members.set('successor', { chainId: w.chainId })
    w.engine.reconcilePendingHandoff(w.chain(), w.store)
    const after = w.chain()
    assert.equal(after.currentSessionId, w.headId)
    assert.equal(after.pendingHandoff, null)
    assert.equal(after.sessions.some(session => session.sessionId === 'successor'), false)
    assert.equal(w.engine.members.has('successor'), false)
    assert.equal(w.audit('handoff.abandoned').length, 1)

    // One that went through leaves no mark on the new head.
    w.host.controller.create = async request => ({ sessionId: w.host.seen({ id: 'next', cwd: request.cwd }) })
    w.host.controller.prompt = async () => {}
    await w.engine.handoff(w.chain(), w.agent, 'checkpoint', w.store)
    assert.equal(w.chain().currentSessionId, 'next')
    assert.equal(w.chain().sessions.find(session => session.sessionId === 'next').provisional, undefined)
  } finally {
    w.engine.dispose()
  }
})

test('#6 L9 开链时基线已确认，人后来确认排除清单：没有映射评审时链头也收到通知', async (t) => {
  const host = createHost({ plugin, config: { pluginVerify: false, independentReview: false, requireHumanFinish: false, requireAcceptance: false, cooldownMs: 0 } })
  t.after(() => host.dispose())
  const cwd = mkdtempSync(join(tmpdir(), 'relay-6-l9-'))
  execFileSync('git', ['init', '-q'], { cwd })
  mkdirSync(join(cwd, '.relay', 'sets'), { recursive: true })
  mkdirSync(join(cwd, 'docs'))
  writeFileSync(join(cwd, 'docs', 'prd.md'), '# 支付\n# 退款\n')
  writeFileSync(join(cwd, '.relay', 'sets', 's.json'), JSON.stringify({ set: 's', origin: { path: 'docs/prd.md' }, items: [
    { id: 'A1', title: 'pay', text: 'pay', bar: 'pays', section: '支付' }, { id: 'A2', title: 'refund', text: 'refund', bar: 'refunds', section: '退款' }] }))
  const drive = host.open({ id: 's1', cwd })
  host.say('s1', 'start a chain')
  drive.step()
  const { chainId } = await host.callTool('s1', 'relay_start', { objective: 'ship docs/prd.md', sources: '.relay/sets/s.json' })
  const { engine } = host
  const { store } = engine.findChain(chainId)
  store.writeFeatures(chainId, { version: 1, objective: 'ship docs/prd.md', features: [{ id: 'F1', title: 'pay', acceptance: ['pays'], sources: ['A1'] }] })
  if ((store.readChain(chainId).sources.confirmed ?? null) === null) engine.confirmSources({ chainId })
  store.excludeSources(chainId, [{ id: 'A2', reason: 'not now' }])
  const told = []
  engine.notifyAgent = (_agent, text) => { told.push(text); return true }
  engine.confirmSources({ chainId })
  assert.equal(told.filter(text => text.includes('<relay_sources_confirmed>')).length, 1, told.join('\n'))
  assert.match(told.join('\n'), /A2[^]*Checkpoint the list again now/)
})

test('#6 L17 很多没有完成时间的旧链：一次只查几条日志，其余下次再查，每条只查一次', async () => {
  const w = world({ features: [feature('F1')] })
  try {
    let reads = 0
    const store = { readAudit: (id) => { reads += 1; return [{ kind: 'chain.finished', at: `2026-01-01T00:00:00.${id}Z` }] } }
    const chains = Array.from({ length: 12 }, (_, at) => ({ chainId: String(100 + at), status: 'done', updatedAt: 'updated' }))
    const look = () => chains.map(chain => w.engine.finishedAtOf(chain, store))
    const first = look()
    assert.ok(reads <= 5, `${reads} logs read at once`)
    assert.equal(first.at(-1), 'updated')
    for (let i = 0; i < 4; i += 1) { await new Promise(resolve => setTimeout(resolve, 5)); look() }
    assert.deepEqual(look(), chains.map(chain => `2026-01-01T00:00:00.${chain.chainId}Z`))
    assert.equal(reads, 12)
  } finally {
    w.engine.dispose()
  }
})

test('#6 B4 开链前就有的未跟踪文件不挡工作树组；开链后改过的、新出现的照样挡', async () => {
  const cwd = repository()
  writeFileSync(join(cwd, 'my-notes.json'), '{}\n')
  mkdirSync(join(cwd, '.idea'))
  writeFileSync(join(cwd, '.idea', 'x.iml'), 'x\n')
  writeFileSync(join(cwd, 'draft.md'), 'draft\n')
  const w = cluster({ features: [feature('F1')], groups: [group('one', 'F1')], cwd })
  try {
    const { chain, groups } = { chain: w.chain(), groups: [{ id: 'G1', features: ['F1'], isolation: 'worktree' }] }
    const issue = () => w.engine.worktreeLaunchIssue(chain, w.store, groups)
    assert.equal(await issue(), undefined)
    writeFileSync(join(cwd, 'my-notes.json'), '{"changed":true}\n')
    assert.deepEqual((await issue())?.files, ['my-notes.json'])
    writeFileSync(join(cwd, 'my-notes.json'), '{}\n')
    writeFileSync(join(cwd, 'fresh.js'), 'x\n')
    assert.deepEqual((await issue())?.files, ['fresh.js'])
    execFileSync('git', ['add', 'fresh.js'], { cwd })
    execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', 'fresh'], { cwd })
    await w.launch()
    assert.equal(w.results()[0].launched, true)
  } finally {
    w.engine.dispose()
  }
})

test('#6 B4 工作区是仓库里的一个子目录时，开链前就在仓库别处的未跟踪文件也不挡', async () => {
  const top = repository()
  writeFileSync(join(top, 'notes.js'), 'mine\n')
  writeFileSync(join(top, 'a', 'own.js'), 'mine\n')
  const w = cluster({ features: [feature('F1')], groups: [group('one', 'F1')], cwd: join(top, 'a') })
  try {
    const issue = () => w.engine.worktreeLaunchIssue(w.chain(), w.store, [{ id: 'G1', features: ['F1'], isolation: 'worktree' }])
    assert.equal(await issue(), undefined)
    writeFileSync(join(top, 'later.js'), 'x\n')
    assert.deepEqual((await issue())?.files, ['later.js'])
  } finally { w.engine.dispose() }
})
