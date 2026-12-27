// F-07 (review F10): the check after a merge keeps each item's group; a held item of one group survives another group
// being reopened; a pass on a dirty workspace records its content fingerprint and is run again once clean instead of
// being counted at the old HEAD; unapproved commands are persisted in mergeCheck.skipped, listed by the finish gate,
// and put back in their group for a real run once approved.
import assert from 'node:assert/strict'
import { readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { cluster, commit, feature, file, git, group, repository, until } from './group-world.mjs'
import { contentMapAsync, fingerprintOf } from '../../lib/verify.js'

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

/** The u12 world: worktree groups launched, their work committed, every feature passing, ready for a merge check. */
async function launched({ features, groups, config = {}, work = {} }) {
  const cwd = repository()
  commit(cwd, 'check.cjs', SCRIPT)
  const w = cluster({ cwd, features, groups: groups.map((ids, at) => group(`group ${at + 1}`, ...ids)), config })
  await w.launch()
  for (const [at, ids] of groups.entries()) {
    const { worktree } = w.results()[at]
    for (const id of ids) commit(worktree.path, `${id}.js`, `${id}\n`)
    work[`G${at + 1}`]?.(worktree.path)
    w.pass(...ids)
  }
  w.engine.fingerprints.set(w.chainId, w.store.readFeatures(w.chainId).features.map(({ id, title }) => ({ id, title })))
  const say = (name, text) => writeFileSync(join(cwd, '.relay', name), text)
  return {
    ...w, cwd, say,
    hold: name => say(`hold-${name}`, ''),
    free: name => rmSync(join(cwd, '.relay', `hold-${name}`)),
    ran: () => { try { return readFileSync(join(cwd, 'runs.log'), 'utf8').trim().split('\n') } catch { return [] } },
    merge: id => w.engine.mergeGroup({ chainId: w.chainId, groupId: id }),
    finish: () => w.engine.finishVerified({ agent: w.agent, chainId: w.chainId, evidence: 'x' }),
    over: () => until(() => w.chain().mergeCheck === undefined),
    settled: () => until(() => !w.engine.mergeChecks.has(w.chainId)),
    heard: tag => w.told.filter(text => text.includes(`<${tag}>`)),
  }
}

test('F10: a held feature of G2 goes back into G2 on retry and survives G1 being reopened, then really runs again', async () => {
  const w = await launched({
    features: [feature('F1', file('F1.js', check('one'))), feature('F2', file('F2.js', check('two')))],
    groups: [['F1'], ['F2']],
  })
  try {
    w.hold('one')
    w.hold('two')
    w.say('exit-two', '1 broken')
    await w.merge('G1')
    assert.ok(await until(() => w.ran().includes('one')))
    // G2's merge waits its turn behind the running check command, then joins the same round.
    const second = w.merge('G2')
    w.free('one')
    assert.equal((await second).merged, true)
    assert.ok(await until(() => w.ran().includes('two')), 'the second group command is running')
    // Make the workspace dirty while F2's failing command runs: its failure is no verdict and is held.
    writeFileSync(join(w.cwd, 'open.js'), 'half done\n')
    w.free('two')
    assert.ok(await until(() => w.chain().mergeCheck?.held?.length === 1), JSON.stringify(w.chain().mergeCheck))
    const held = w.chain().mergeCheck.held[0]
    assert.deepEqual([held.id, held.groupId, held.exitCode], ['F2', 'G2', 1])
    assert.ok(held.files.includes('open.js'))
    assert.deepEqual(w.chain().mergeCheck.groups.map(item => item.id), ['G1', 'G2'])
    assert.deepEqual(w.chain().mergeCheck.groups.map(item => item.left), [[], []])
    assert.equal(w.feature('F2').passes, true, 'a held feature stays passed for now')
    assert.ok(await w.settled(), 'the round waiting for the commit is over')

    // Commit the uncommitted work: the retry puts F2 back in G2's own list, marked retried with its group.
    commit(w.cwd, 'open.js', 'half done\n')
    w.hold('two')
    w.say('exit-two', '0')
    const round = w.engine.runMergeCheck(w.chainId)
    assert.ok(await until(() => w.ran().filter(name => name === 'two').length >= 2), 'F2 actually runs again')
    assert.ok(await until(() => w.chain().mergeCheck?.retried?.some(item => item.id === 'F2') === true), JSON.stringify(w.chain().mergeCheck))
    let state = w.chain().mergeCheck
    assert.deepEqual(state.retried.find(item => item.id === 'F2'), { id: 'F2', groupId: 'G2' }, 'the retried feature carries its group')
    assert.deepEqual(state.groups.map(item => [item.id, item.left]), [['G1', []], ['G2', ['F2']]], 'retry put F2 back in G2, not in the first group')

    // G1 is reopened (its worker went on, say) while F2's retry is still running: only G1's group and items are dropped.
    w.store.update(w.chainId, (record) => { delete record.launchPlan.results.find(item => item.id === 'G1').merge })
    await w.engine.planMergeCheck(w.chain(), w.store)
    state = w.chain().mergeCheck
    assert.deepEqual(state.groups.map(item => item.id), ['G2'], 'the reopened G1 left the check, G2 stayed')
    assert.deepEqual(state.groups[0].left, ['F2'], 'G2\'s feature is still marked to be checked again')
    assert.ok(state.retried.some(item => item.id === 'F2' && item.groupId === 'G2'))
    assert.equal(w.feature('F2').passes, true)

    w.free('two')
    await round
    assert.ok(await w.over(), JSON.stringify(w.chain().mergeCheck))
    // G1's branch is already in HEAD, so looking after the groups may adopt it and check it again; what matters is
    // that F2 really ran a second time after the retry and was not dropped when G1 left the check.
    assert.deepEqual(w.ran().filter(name => name === 'two'), ['two', 'two'], 'F2 was re-run after the retry, nothing was dropped silently')
    assert.equal(w.feature('F2').passes, true)
    assert.equal(w.audit('feature.regressed').length, 0)
    assert.equal(w.feature('F2').verification?.exitCode, 0)
  } finally {
    w.engine.dispose()
  }
})

test('F10: a command that exits 0 on a dirty workspace records its content fingerprint and is re-run once clean, never carried as a clean pass', async () => {
  const w = await launched({ features: [feature('F1', file('F1.js', check('one')))], groups: [['F1']] })
  try {
    writeFileSync(join(w.cwd, 'open.js'), 'draft 1\n')
    await w.merge('G1')
    assert.ok(await until(() => w.chain().mergeCheck?.held?.length === 1), JSON.stringify(w.chain().mergeCheck))
    const held = w.chain().mergeCheck.held[0]
    const expected = fingerprintOf(await contentMapAsync(w.cwd, w.store.truthDir))
    assert.deepEqual([held.id, held.groupId, held.exitCode, held.passedDirty], ['F1', 'G1', 0, true])
    assert.equal(held.fingerprint, expected, 'the content fingerprint of the dirty pass is recorded')
    assert.equal(w.feature('F1').verification ?? null, null, 'the dirty pass is not written as a verification at HEAD')
    assert.equal(w.feature('F1').passes, true)
    const refused = await w.finish()
    assert.equal(refused.ok, false)
    assert.match(refused.message, /uncommitted changes/)
    assert.match(refused.message, /open\.js/)

    // The workspace becomes clean with different content: the command runs again and fails there, reopening F1.
    writeFileSync(join(w.cwd, 'open.js'), 'final 2\n')
    commit(w.cwd, 'open.js', 'final 2\n')
    w.say('exit-one', '1 broke on the clean workspace')
    await w.engine.runMergeCheck(w.chainId)
    assert.ok(await w.over(), JSON.stringify(w.chain().mergeCheck))
    assert.deepEqual(w.ran(), ['one', 'one'], 'the dirty pass was not carried over: it ran again once clean')
    assert.equal(w.feature('F1').passes, false, 'the failure on the different clean content reopens the feature')
    assert.equal(w.feature('F1').verification.exitCode, 1)
    assert.equal(w.audit('feature.regressed').length, 1)
    assert.equal(w.heard('relay_merge_regressed').length, 1)
  } finally {
    w.engine.dispose()
  }
})

test('F10: a dirty pass re-run on clean content that still passes records the clean HEAD', async () => {
  const w = await launched({ features: [feature('F1', file('F1.js', check('one')))], groups: [['F1']] })
  try {
    writeFileSync(join(w.cwd, 'open.js'), 'draft\n')
    await w.merge('G1')
    assert.ok(await until(() => w.chain().mergeCheck?.held?.length === 1))
    assert.ok(await w.settled(), 'the round waiting for the commit is over')
    writeFileSync(join(w.cwd, 'open.js'), 'committed\n')
    commit(w.cwd, 'open.js', 'committed\n')
    const head = git(w.cwd, 'rev-parse', 'HEAD').trim()
    await w.engine.runMergeCheck(w.chainId)
    assert.ok(await w.over(), JSON.stringify(w.chain().mergeCheck))
    assert.deepEqual(w.ran(), ['one', 'one'])
    assert.equal(w.feature('F1').passes, true)
    assert.equal(w.feature('F1').verification.exitCode, 0)
    assert.equal(w.feature('F1').verification.head, head, 'the pass belongs to the clean HEAD now')
  } finally {
    w.engine.dispose()
  }
})

test('F10: unapproved commands are persisted in mergeCheck.skipped, listed by the finish gate, and re-queued and run after approval', async () => {
  const w = await launched({ features: [feature('F1', file('F1.js', check('one')))], groups: [['F1']], config: { requireCommandApproval: true } })
  try {
    await w.merge('G1')
    assert.ok(await until(() => w.chain().mergeCheck?.skipped?.length === 1), JSON.stringify(w.chain().mergeCheck))
    let state = w.chain().mergeCheck
    assert.deepEqual(state.skipped, [{ id: 'F1', command: 'node check.cjs one', groupId: 'G1' }], 'the skipped feature and its group are persisted')
    assert.deepEqual(state.groups.map(item => [item.id, item.left]), [['G1', []]], 'nothing waits in left while approval is missing')
    assert.deepEqual(w.ran(), [], 'an unapproved command does not run')
    assert.equal(w.feature('F1').passes, true)
    assert.equal(w.engine.status().find(item => item.chainId === w.chainId).mergeCheck.waiting, 'approval')

    // The finish gate names what waits for approval instead of silently dropping it.
    const refused = await w.finish()
    assert.equal(refused.ok, false)
    const blocker = refused.blockers.find(item => item.kind === 'merge-check')
    assert.ok(blocker, JSON.stringify(refused))
    assert.match(blocker.message, /F1/)
    assert.match(blocker.message, /not approved|approve/i)
    assert.match(blocker.message, /node check\.cjs one/)

    // The human approves it: the check puts F1 back in its group and runs it by itself, no manual re-queue.
    await w.engine.approveCommands({ chainId: w.chainId, commands: ['node check.cjs one'] })
    assert.ok(await w.over(), JSON.stringify(w.chain().mergeCheck))
    assert.deepEqual(w.ran(), ['one'], 'the approved command really ran for the skipped feature')
    assert.equal(w.feature('F1').passes, true)
    assert.equal(w.feature('F1').verification.exitCode, 0)
    assert.equal(w.audit('verify.ran').filter(record => record.detail?.after === 'merge').length, 1)
  } finally {
    w.engine.dispose()
  }
})
