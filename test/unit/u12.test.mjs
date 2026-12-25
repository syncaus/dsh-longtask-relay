// claude-longtask-relay #127, items 1 and 2: the check after a group's merge runs beside the chain instead of holding it, survives a
// handoff and a plugin restart, waits for new dependencies, and reopens no feature for what the merge did not break.
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { cluster, commit, engineOn, feature, file, git, group, repository, until } from './group-world.mjs'

/** A verify command that notes each run in runs.log, waits while `hold-<name>` is there, then exits as `exit-<name>` says. */
const SCRIPT = `const fs = require('node:fs')
const name = process.argv[2]
fs.appendFileSync('runs.log', name + '\\n')
const go = () => {
  if (fs.existsSync('.relay/hold-' + name)) return void setTimeout(go, 30)
  let answer = ''
  try { answer = fs.readFileSync('.relay/exit-' + name, 'utf8') } catch {}
  const [code = '0', ...words] = answer.split(' ')
  console.log(words.join(' '))
  process.exit(Number(code))
}
go()
`
const check = name => ({ verify: `node check.cjs ${name}` })
/** The groups G1.. of `groups` (each a list of feature ids), launched, their work committed; every one of their features passes. */
async function launched({ features, groups, prepare = () => {}, work = {} }) {
  const cwd = repository()
  commit(cwd, 'check.cjs', SCRIPT)
  prepare(cwd)
  const w = cluster({ cwd, features, groups: groups.map((ids, at) => group(`group ${at + 1}`, ...ids)) })
  await w.launch()
  for (const [at, ids] of groups.entries()) {
    const { worktree } = w.results()[at]
    for (const id of ids) commit(worktree.path, `${id}.js`, `${id}\n`)
    work[`G${at + 1}`]?.(worktree.path)
    w.pass(...ids)
  }
  // As a frozen list is: a finish asks for it.
  w.engine.fingerprints.set(w.chainId, w.store.readFeatures(w.chainId).features.map(({ id, title }) => ({ id, title })))
  const say = (name, text) => writeFileSync(join(cwd, '.relay', name), text)
  return {
    ...w, cwd, say,
    hold: name => say(`hold-${name}`, ''),
    free: name => rmSync(join(cwd, '.relay', `hold-${name}`)),
    ran: () => { try { return readFileSync(join(cwd, 'runs.log'), 'utf8').trim().split('\n') } catch { return [] } },
    merge: id => w.engine.mergeGroup({ chainId: w.chainId, groupId: id }),
    finish: () => w.engine.finishVerified({ agent: w.agent, chainId: w.chainId, evidence: 'x' }),
    shown: () => w.engine.status().find(item => item.chainId === w.chainId).mergeCheck,
    over: () => until(() => w.chain().mergeCheck === undefined),
    heard: tag => w.told.filter(text => text.includes(`<${tag}>`)),
  }
}

test('2: while the check after a merge runs the chain is free: a worker opens, and a finish says how far it is', async () => {
  const w = await launched({ features: [feature('F1', file('F1.js', check('one'))), feature('F2', file('F2.js', check('two'))), feature('F3', file('F3.js'))], groups: [['F1', 'F2']] })
  w.hold('one')
  const merged = await w.merge('G1')
  assert.deepEqual([merged.merged, merged.verify.pending], [true, true])
  assert.ok(await until(() => w.ran().includes('one')))
  assert.equal(w.engine.busyChains.has(w.chainId), false)
  await w.engine.spawn({ agent: w.agent, features: ['F3'] })
  assert.equal(typeof w.feature('F3').assignedSessionId, 'string')
  const { groups, done, total, command, waiting } = w.shown()
  assert.deepEqual([groups, done, total, command, waiting], [['G1'], 0, 2, 'node check.cjs one', null])
  const refused = await w.finish()
  assert.equal(refused.ok, false)
  assert.match(refused.message, /check after merging G1 is still running: 0 of 2 commands done/)
  await w.engine.settleMergedGroups(w.chain(), w.store)
  assert.ok(existsSync(join(w.results()[0].worktree.path, '.git')), 'its worktree stays until the check is over')
  w.free('one')
  assert.ok(await w.over())
  assert.deepEqual(w.ran(), ['one', 'two'])
  assert.deepEqual([w.feature('F1').passes, w.feature('F2').passes], [true, true])
  w.engine.dispose()
})

test('2: a group merged while another is checked joins the round; one that fails is reopened and told once', async () => {
  const w = await launched({ features: [feature('F1', file('F1.js', check('one'))), feature('F2', file('F2.js', check('two')))], groups: [['F1'], ['F2']] })
  w.hold('one')
  w.say('exit-two', '1 the merge broke it')
  await w.merge('G1')
  assert.ok(await until(() => w.ran().includes('one')))
  const second = w.merge('G2')
  await new Promise(resolve => setTimeout(resolve, 300))
  assert.equal(w.engine.busyChains.has(w.chainId), false, 'a merge that waits for a command to end does not hold the chain')
  w.free('one')
  assert.equal((await second).merged, true)
  assert.ok(await w.over())
  assert.deepEqual([w.feature('F1').passes, w.feature('F2').passes], [true, false])
  assert.equal(w.heard('relay_merge_regressed').length, 1)
  assert.match(w.heard('relay_merge_regressed')[0], /F2: node check\.cjs two exited 1[\s\S]*the merge broke it/)
  assert.equal(w.chain().blocker.kind, 'code')
  assert.equal(w.audit('feature.regressed').length, 1)
  w.engine.dispose()
})

test('review of 1.15.0 (H04): a worker that still owns a feature the merge broke finds the merged workspace on its branch', async () => {
  const w = await launched({ features: [feature('F1', file('F1.js', check('one')))], groups: [['F1']] })
  const { sessionId, worktree } = w.results()[0]
  commit(w.cwd, 'other.js', 'the head\'s own work\n')
  w.say('exit-one', '1 broken')
  await w.merge('G1')
  assert.ok(await w.over())
  assert.equal(w.feature('F1').passes, false)
  assert.equal(git(worktree.path, 'rev-parse', 'HEAD'), git(w.cwd, 'rev-parse', 'HEAD'))
  const heard = [...w.sent.filter(item => item.to === sessionId), ...(w.engine.pendingNotices.get(sessionId) ?? []), ...(w.chain().untold ?? []).filter(item => item.to === sessionId)]
  const text = heard.map(item => item.text).find(item => item.includes('<relay_merge_regressed>'))
  assert.match(text ?? JSON.stringify([w.sent, w.chain().untold, w.warnings, w.chain().sessions]), /host brought your branch up to the merged workspace/)
  assert.doesNotMatch(text, /git merge/, 'its sandbox refuses that')
  w.engine.dispose()
})

test('review of 1.15.0 (H02): a head with everything passed waits for the check, and is looked at when it is over', async () => {
  const w = await launched({ features: [feature('F1', file('F1.js', check('one')))], groups: [['F1']] })
  const waits = () => w.engine.headWaitsFor(w.chain(), w.store)
  w.store.update(w.chainId, (chain) => { chain.status = 'active' })
  assert.equal(waits(), null)
  w.hold('one')
  await w.merge('G1')
  assert.ok(await until(() => w.ran().includes('one')))
  assert.equal(waits(), 'merge-check', 'its goal rounds would run out on saying that it waits')
  const looked = []
  const schedule = w.engine.scheduleEvaluate
  w.engine.scheduleEvaluate = function (id, ...rest) { looked.push(id); return schedule.call(this, id, ...rest) }
  // A failure over uncommitted work waits for the head: that is work of its own.
  writeFileSync(join(w.cwd, 'open.js'), 'x\n')
  w.say('exit-one', '1 broken')
  w.free('one')
  assert.ok(await until(() => w.shown()?.waiting === 'uncommitted'), JSON.stringify(w.shown()))
  assert.equal(waits(), null)
  w.say('exit-one', '0')
  looked.length = 0
  commit(w.cwd, 'open.js', 'x\n')
  w.engine.resumeEvaluations()
  assert.ok(await w.over(), JSON.stringify(w.chain().mergeCheck))
  assert.ok(await until(() => looked.includes(w.headId)))
  w.engine.dispose()
})

test('2: a plugin restart in the middle runs only what had not been judged, and what had failed is not lost', async () => {
  const w = await launched({ features: ['one', 'two', 'three'].map((name, at) => feature(`F${at + 1}`, file(`F${at + 1}.js`, check(name)))), groups: [['F1', 'F2', 'F3']] })
  w.hold('three')
  w.say('exit-one', '1 broken')
  await w.merge('G1')
  assert.ok(await until(() => w.ran().includes('three')))
  assert.equal(w.feature('F1').passes, true, 'reopened once the round is over, with what else failed')
  w.engine.dispose()
  await new Promise(resolve => setTimeout(resolve, 500))
  assert.deepEqual(w.chain().mergeCheck.groups[0].left, ['F3'], 'a command relayd stopped is no verdict')
  w.free('three')
  const next = engineOn(w.home)
  w.wire(next.host)
  const told = []
  next.host.seen({ id: w.headId, cwd: w.cwd })
  next.host.records.get(w.headId).status = 'idle'
  w.listen(w.headId, told, next.host)
  next.engine.resumeEvaluations()
  assert.ok(await w.over(), JSON.stringify(w.chain().mergeCheck))
  assert.deepEqual(w.ran(), ['one', 'two', 'three', 'three'])
  assert.deepEqual(['F1', 'F2', 'F3'].map(id => w.feature(id).passes), [false, true, true])
  assert.ok(told.some(text => text.includes('<relay_merge_regressed>') && text.includes('F1')), told.join('\n'))
  next.engine.dispose()
})

test('2: handed off in the middle, the new head is the one told', async () => {
  const w = await launched({ features: [feature('F1', file('F1.js', check('one')))], groups: [['F1']] })
  w.hold('one')
  w.say('exit-one', '1 broken')
  await w.merge('G1')
  assert.ok(await until(() => w.ran().includes('one')))
  const next = w.host.seen({ id: 'c-next', cwd: w.cwd })
  const told = []
  w.idle(next)
  w.listen(next, told)
  w.store.update(w.chainId, (record) => { record.currentSessionId = next })
  w.free('one')
  assert.ok(await w.over())
  assert.equal(told.filter(text => text.includes('<relay_merge_regressed>')).length, 1)
  assert.equal(w.heard('relay_merge_regressed').length, 0)
  w.engine.dispose()
})

test('2: a verdict on a feature reopened, or given another command, meanwhile is not written', async () => {
  const w = await launched({ features: [feature('F1', file('F1.js', check('one'))), feature('F2', file('F2.js', check('two')))], groups: [['F1', 'F2']] })
  w.hold('one')
  w.hold('two')
  w.say('exit-one', '1 broken')
  await w.merge('G1')
  assert.ok(await until(() => w.ran().includes('one')))
  w.store.patchFeatures(w.chainId, [{ id: 'F1', passes: false }])
  w.free('one')
  assert.ok(await until(() => w.ran().includes('two')))
  const document = w.store.readFeatures(w.chainId)
  w.store.writeFeatures(w.chainId, { ...document, features: document.features.map(item => (item.id === 'F2' ? { ...item, verify: 'node check.cjs new' } : item)) })
  w.free('two')
  assert.ok(await w.over())
  assert.deepEqual(w.ran(), ['one', 'two', 'new'])
  assert.equal(w.feature('F2').verification.command, 'node check.cjs new')
  assert.equal(w.audit('feature.regressed').length, 0)
  assert.equal(w.heard('relay_merge_regressed').length, 0)
  w.engine.dispose()
})

test('2: a failure while the workspace has uncommitted changes is no verdict: it runs again once they are committed', async () => {
  const w = await launched({ features: [feature('F1', file('F1.js', check('one')))], groups: [['F1']] })
  writeFileSync(join(w.cwd, 'a', 'x.js'), 'half done\n')
  w.say('exit-one', '1 half done')
  await w.merge('G1')
  assert.ok(await until(() => w.chain().mergeCheck?.held?.length === 1))
  await w.engine.runMergeCheck(w.chainId)
  assert.deepEqual([w.feature('F1').passes, w.ran().length], [true, 1])
  assert.equal(w.heard('relay_merge_held').length, 1)
  assert.match((await w.finish()).message, /F1.*uncommitted changes \(a\/x\.js\)/)
  git(w.cwd, 'commit', '-q', '-am', 'done')
  w.say('exit-one', '0')
  await w.engine.evaluate(w.agent)
  assert.ok(await w.over())
  assert.deepEqual([w.feature('F1').passes, w.ran().length], [true, 2])
  assert.equal(w.heard('relay_merge_regressed').length, 0)
  w.engine.dispose()
})

test('2: once the check is over an idle head is told to finish', async () => {
  const w = await launched({ features: [feature('F1', file('F1.js', check('one')))], groups: [['F1']] })
  w.hold('one')
  await w.merge('G1')
  const refused = await w.finish()
  assert.deepEqual([refused.ok, refused.blockers.map(item => item.kind)], [false, ['merge-check']])
  assert.equal(w.heard('relay_finish_ready').length, 0)
  w.free('one')
  assert.ok(await w.over())
  assert.ok(await until(() => w.heard('relay_finish_ready').length === 1), w.told.join('\n'))
  w.engine.dispose()
})

test('2: the merges a finish makes are checked in one round, inside it', async () => {
  const w = await launched({ features: [feature('F1', file('F1.js', check('one'))), feature('F2', file('F2.js', check('two')))], groups: [['F1'], ['F2']] })
  w.say('exit-two', '1 broken')
  assert.equal((await w.finish()).ok, false)
  assert.deepEqual([w.feature('F1').passes, w.feature('F2').passes, w.chain().mergeCheck], [true, false, undefined])
  assert.deepEqual(w.ran(), ['one', 'two'])
  w.engine.dispose()
})

/** The mark npm leaves of an install, as of `at`. */
const install = (cwd, at = new Date(Date.now() + 1000)) => {
  mkdirSync(join(cwd, 'node_modules'), { recursive: true })
  writeFileSync(join(cwd, 'node_modules', '.package-lock.json'), '{}')
  utimesSync(join(cwd, 'node_modules', '.package-lock.json'), at, at)
}
/** An npm project whose dependencies were installed a minute ago. */
const npmProject = (cwd) => {
  commit(cwd, '.gitignore', '.relay/\nruns.log\nnode_modules/\n')
  commit(cwd, 'package-lock.json', '{"v":1}\n')
  install(cwd, new Date(Date.now() - 60_000))
}
const newLock = { G1: path => commit(path, 'package-lock.json', '{"v":2}\n') }

test('1: a merge that changes the lock file waits for the install, reopens nothing, and goes on by itself after it', async () => {
  const w = await launched({ features: [feature('F1', file('F1.js', check('one')))], groups: [['F1']], prepare: npmProject, work: newLock })
  w.say('exit-one', "1 Error: Cannot find module 'left-pad'")
  await w.merge('G1')
  await w.engine.runMergeCheck(w.chainId)
  assert.deepEqual([w.ran(), w.feature('F1').passes], [[], true])
  assert.equal(w.heard('relay_dependencies_changed').length, 1)
  assert.match(w.heard('relay_dependencies_changed')[0], /package-lock\.json[\s\S]*by itself/)
  assert.equal(w.shown().waiting, 'dependencies')
  assert.match((await w.finish()).message, /dependencies.*package-lock\.json/)
  w.say('exit-one', '0')
  install(w.cwd)
  await w.engine.evaluate(w.agent)
  assert.ok(await w.over())
  assert.deepEqual([w.ran(), w.feature('F1').passes, w.audit('feature.regressed').length], [['one'], true, 0])
  assert.equal(w.heard('relay_dependencies_changed').length, 1, 'said once')
  w.engine.dispose()
})

test('1: what is still missing after the install is a failure', async () => {
  const w = await launched({ features: [feature('F1', file('F1.js', check('one')))], groups: [['F1']], prepare: npmProject, work: newLock })
  w.say('exit-one', "1 Error: Cannot find module 'left-pad'")
  await w.merge('G1')
  await w.engine.runMergeCheck(w.chainId)
  install(w.cwd)
  await w.engine.runMergeCheck(w.chainId)
  assert.deepEqual([w.chain().mergeCheck, w.feature('F1').passes], [undefined, false])
  w.engine.dispose()
})

test('1: with no install mark to read, a missing package judges nothing; a missing file of the project does', async () => {
  for (const [said, passes] of [["ModuleNotFoundError: No module named 'requests'", true], ["Error: Cannot find module './gone.js'", false], ['expected 2 rows', false]]) {
    const w = await launched({ features: [feature('F1', file('F1.js', check('one')))], groups: [['F1']], work: { G1: path => commit(path, 'poetry.lock', 'v2\n') } })
    w.say('exit-one', `1 ${said}`)
    await w.merge('G1')
    assert.ok(await w.over())
    assert.equal(w.feature('F1').passes, passes, said)
    assert.equal(w.heard('relay_merge_unjudged').length, passes ? 1 : 0)
    w.engine.dispose()
  }
})

test('1: a lock file the merge deleted, or one of a folder nobody installs in, is not waited for', async () => {
  const works = {
    deleted: (path) => { git(path, 'rm', '-q', 'package-lock.json'); git(path, 'commit', '-q', '-m', 'pnpm') },
    fixture: (path) => { mkdirSync(join(path, 'fixture')); commit(path, 'fixture/package-lock.json', '{"v":1}\n') },
  }
  for (const [name, work] of Object.entries(works)) {
    const w = await launched({ features: [feature('F1', file('F1.js', check('one')))], groups: [['F1']], prepare: npmProject, work: { G1: work } })
    await w.merge('G1')
    assert.ok(await w.over(), name)
    assert.deepEqual([w.ran(), w.feature('F1').passes], [['one'], true], name)
    w.engine.dispose()
  }
})

test('1, 2 together: a merge with new dependencies, a worker opened meanwhile, a handoff, a plugin restart; the install lets it go on', async () => {
  const w = await launched({ features: [feature('F1', file('F1.js', check('one'))), feature('F2', file('F2.js', check('two'))), feature('F3', file('F3.js'))], groups: [['F1', 'F2']], prepare: npmProject, work: newLock })
  w.say('exit-two', '1 broken')
  assert.equal((await w.merge('G1')).verify.pending, true)
  assert.ok(await until(() => w.shown().waiting === 'dependencies'))
  await w.engine.spawn({ agent: w.agent, features: ['F3'] })
  const owner = w.feature('F3').assignedSessionId
  assert.equal(typeof owner, 'string')
  const head = w.host.seen({ id: 'c-next', cwd: w.cwd })
  w.store.update(w.chainId, (record) => { record.currentSessionId = head; record.sessions.push({ ...record.sessions[0], sessionId: head, index: record.sessions.length }) })
  w.engine.dispose()
  assert.deepEqual(w.ran(), [])

  const next = engineOn(w.home)
  w.wire(next.host)
  const told = []
  next.host.seen({ id: 'c-next', cwd: w.cwd })
  next.host.records.get(head).status = 'idle'
  next.host.records.get(head).agent.followup = message => told.push(message.content[0].text)
  next.engine.resumeEvaluations()
  assert.ok(await until(() => told.some(text => text.includes('<relay_dependencies_changed>'))), 'the head that is there now is told')
  install(w.cwd)
  Object.assign(next.host.records.get(head), { status: 'idle', outbox: [] }) // its turn, in which it installed them, is over
  await next.engine.evaluate(next.host.ctx.get('agents').get(head))
  assert.ok(await w.over(), JSON.stringify(w.chain().mergeCheck))
  assert.deepEqual(w.ran(), ['one', 'two'])
  assert.deepEqual(['F1', 'F2'].map(id => w.feature(id).passes), [true, false])
  assert.equal(told.filter(text => text.includes('<relay_merge_regressed>')).length, 1)
  assert.equal(w.feature('F3').assignedSessionId, owner, 'the worker opened meanwhile keeps its feature')
  next.engine.dispose()
})
