// C01 (review of 1.15.0, H04): worktree groups go through. A command approved once stays approved while groups open
// and merge with their copy of its script unchanged; the check after a merge does not throw when nothing is approved,
// says what waits for approval, and hashes the workspace without synchronous git; a merge that went through is not
// reported as failed.
import { git, gitWorld, tmp, write } from './verify-world.mjs'
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { test } from 'node:test'

const { gitCounts } = await import(new URL('../../lib/git.js', import.meta.url).href)

const SCRIPT = 'test/check.mjs'
const COMMAND = `node ${SCRIPT}`
const IDS = ['F1', 'F2', 'F3']

/** Three features, one per worktree group, all judged by the one command over one script. */
function threeGroups({ approve = true } = {}) {
  const world = gitWorld({
    files: { [SCRIPT]: 'process.exit(0)\n', 'src/a.js': 'a\n' },
    document: { features: IDS.map(id => ({ id, title: id, verify: COMMAND, files: [`src/${id}`] })) },
    config: { requireCommandApproval: true, requireHumanAcceptedCoverage: false },
  })
  world.local.update(world.chainId, (record) => { record.baseCommit = git(world.root, 'rev-parse', 'HEAD').trim() })
  if (approve) world.approveAll()
  const trees = tmp('relay-c01-trees-')
  const groups = IDS.map((id, at) => ({ id: `G${at + 1}`, title: id, features: [id], isolation: 'worktree' }))
  const results = groups.map((group) => {
    const path = join(trees, group.id).split('\\').join('/')
    const branch = `relay/${group.id}`
    git(world.root, 'worktree', 'add', '-q', '-b', branch, path)
    return { id: group.id, launched: true, sessionId: `worker-${group.id}`, worktree: { path, branch, sessionCwd: path, base: world.local.readChain(world.chainId).baseCommit } }
  })
  const open = () => world.local.update(world.chainId, (record) => {
    record.mode = 'cluster'
    record.launchPlan = { groups, results }
  })
  const entry = () => world.engine.commandsOf(world.chainId, world.local.readFeatures(world.chainId)).commands.find(item => item.command === COMMAND)
  return { world, groups, results, open, entry }
}

test('H04 2 approval: three groups sharing an unchanged command are approved once, from opening to every merge', async () => {
  const { world, results, open, entry } = threeGroups()
  await world.engine.verifyIdle(world.chainId)
  assert.equal(entry().approved, true, 'approved once, before the groups open')
  open()
  assert.equal(entry().directories.length, 4, 'the workspace and three worktrees')
  assert.deepEqual([entry().approved, entry().scriptChanged], [true, false], 'opening the groups takes no approval back')
  for (const result of results) {
    world.local.update(world.chainId, (record) => {
      record.launchPlan.results = record.launchPlan.results.map(item => (item.id === result.id ? { ...item, merge: { status: 'merged', commit: 'x' } } : item))
    })
    assert.deepEqual([entry().approved, entry().scriptChanged], [true, false], `merging ${result.id} takes no approval back`)
  }
  world.engine.clearChainTimers(world.local.readChain(world.chainId))
})

test('H04 2 approval: a script whose content really changed in one worktree asks again, and is approved by its path and content', async () => {
  const { world, results, open, entry } = threeGroups()
  await world.engine.verifyIdle(world.chainId)
  open()
  write(results[1].worktree.path, SCRIPT, 'process.exit(0) // changed\n')
  assert.equal(entry().approved, false, 'a changed copy asks again')
  assert.deepEqual(entry().changedScripts, [SCRIPT], 'named by its path relative to where it runs')
  assert.equal(world.approveAll().includes(COMMAND), true)
  assert.equal(entry().approved, true)
  write(results[0].worktree.path, SCRIPT, 'process.exit(0) // changed\n')
  assert.equal(entry().approved, true, 'a copy with content already approved asks nothing')
  write(results[2].worktree.path, SCRIPT, 'process.exit(0) // other\n')
  assert.equal(entry().approved, false, 'a third content asks again')
  world.engine.clearChainTimers(world.local.readChain(world.chainId))
})

test('H04 2 reverify: the check after a merge with no command approved does not throw and says it waits for approval', async () => {
  const { world, groups } = threeGroups({ approve: false })
  const chain = world.local.readChain(world.chainId)
  const verify = await world.engine.reverifyGroup(chain, world.local, groups[0])
  assert.equal(verify.ok, true)
  assert.deepEqual(verify.awaitingApproval, ['F1'])
  assert.match(verify.message, /wait for a human's approval/)
  world.engine.clearChainTimers(world.local.readChain(world.chainId))
})

test('H04 2 merge: a group merged while its command waits for approval is reported merged, not failed', async () => {
  const { world, results, open } = threeGroups({ approve: false })
  open()
  write(results[0].worktree.path, 'src/F1/a.js', 'one\n')
  git(results[0].worktree.path, 'add', '-A')
  git(results[0].worktree.path, 'commit', '-q', '-m', 'F1')
  world.local.patchFeatures(world.chainId, [{ id: 'F1', passes: true }])
  const merged = await world.engine.mergeGroup({ chainId: world.chainId, groupId: 'G1', upkeep: false })
  assert.equal(merged.merged, true)
  assert.equal(merged.verify.ok, true)
  assert.deepEqual(merged.verify.awaitingApproval, ['F1'])
  assert.equal(git(world.root, 'show', 'HEAD:src/F1/a.js'), 'one\n')
  world.engine.clearChainTimers(world.local.readChain(world.chainId))
})

test('P19 reverify: the check after a merge starts no synchronous git', async () => {
  const { world, groups } = threeGroups()
  await world.engine.verifyIdle(world.chainId)
  world.engine.verifyResultCache?.clear()
  const chain = world.local.readChain(world.chainId)
  const before = gitCounts.sync
  const verify = await world.engine.reverifyGroup(chain, world.local, groups[0])
  assert.equal(verify.ok, true)
  assert.equal(verify.awaitingApproval, undefined)
  assert.equal(world.audit('verify.ran').at(-1).detail.after, 'merge', 'the command really ran')
  assert.equal(gitCounts.sync - before, 0)
  world.engine.clearChainTimers(world.local.readChain(world.chainId))
})

test('H04 1 host commit: a worktree group feature passed through relay_checkpoint is committed to the group branch by the host, and the group merges', async () => {
  const { world, results, open } = threeGroups()
  await world.engine.verifyIdle(world.chainId)
  open()
  const tree = results[0].worktree
  write(tree.path, 'src/F1/a.js', 'one\n')
  write(tree.path, '.env', 'SECRET=1\n')
  const passed = await world.call('relay_checkpoint', { features: [{ id: 'F1', passes: true, evidence: 'node test/check.mjs exit 0' }] })
  assert.equal(passed.ok, true, JSON.stringify(passed))
  assert.equal(passed.groupCommits?.length, 1, JSON.stringify(passed))
  assert.deepEqual([passed.groupCommits[0].group, passed.groupCommits[0].files, passed.groupCommits[0].left], ['G1', ['src/F1/a.js'], ['.env']])
  assert.equal(git(world.root, 'show', `${tree.branch}:src/F1/a.js`), 'one\n', 'on the group branch')
  assert.equal(git(world.root, 'rev-parse', tree.branch).trim(), passed.groupCommits[0].commit)
  assert.equal(git(tree.path, 'status', '--porcelain'), '?? .env\n', 'only the secret is left')
  assert.equal(world.audit('cluster.work-committed').at(-1).detail.id, 'G1')
  git(tree.path, 'clean', '-fdq')
  const merged = await world.engine.mergeGroup({ chainId: world.chainId, groupId: 'G1', upkeep: false })
  assert.equal(merged.merged, true)
  assert.equal(git(world.root, 'show', 'HEAD:src/F1/a.js'), 'one\n', 'in the workspace after the merge')
  world.engine.clearChainTimers(world.local.readChain(world.chainId))
})

test('H04 1 host commit: a group whose worktree is clean (its worker could commit) gets no commit', async () => {
  const { world, open } = threeGroups()
  await world.engine.verifyIdle(world.chainId)
  open()
  const passed = await world.call('relay_checkpoint', { features: [{ id: 'F2', passes: true, evidence: 'node test/check.mjs exit 0' }] })
  assert.equal(passed.ok, true, JSON.stringify(passed))
  assert.equal(passed.groupCommits, undefined)
  assert.equal(world.audit('cluster.work-committed').length, 0)
  world.engine.clearChainTimers(world.local.readChain(world.chainId))
})
