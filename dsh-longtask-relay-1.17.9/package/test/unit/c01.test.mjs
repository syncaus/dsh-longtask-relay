// C01 (review of 1.15.0, H04): worktree groups go through. A command approved once stays approved while groups open
// and merge with their copy of its script unchanged; the check after a merge does not throw when nothing is approved,
// says what waits for approval, and hashes the workspace without synchronous git; a merge that went through is not
// reported as failed.
import { git, gitWorld, tmp, write } from './verify-world.mjs'
import assert from 'node:assert/strict'
import { readFileSync, realpathSync, rmSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { test } from 'node:test'

const { gitCounts } = await import(new URL('../../lib/git.js', import.meta.url).href)
const { renderDelegationPrompt, renderFeatureReviewDisputeNotice, renderFeatureReviewOutcomeNotice, renderReclaimNotice, renderReplanReclaimNotice, renderWorkerWrapupPrompt } = await import(new URL('../../lib/prompts.js', import.meta.url).href)

const SCRIPT = 'test/check.mjs'
const COMMAND = `node ${SCRIPT}`
const IDS = ['F1', 'F2', 'F3']

/** Three features, one per worktree group, all judged by the one command over one script. */
function threeGroups({ approve = true, extra = [], files = {} } = {}) {
  const world = gitWorld({
    files: { [SCRIPT]: 'process.exit(0)\n', 'src/a.js': 'a\n', ...files },
    document: { features: [...IDS.map(id => ({ id, title: id, verify: COMMAND, files: [`src/${id}`] })), ...extra] },
    config: { requireCommandApproval: true, requireHumanAcceptedCoverage: false },
  })
  world.local.update(world.chainId, (record) => { record.baseCommit = git(world.root, 'rev-parse', 'HEAD').trim() })
  if (approve) world.approveAll()
  // As the plugin records them (worktreeTarget): the real path, not a short name of the temporary directory (CI's RUNNER~1).
  const trees = realpathSync.native(tmp('relay-c01-trees-'))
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
  world.local.patchFeatures(world.chainId, [{ id: 'F1', passes: true }])
  world.engine.queueMergeCheck(world.local, world.chainId, groups[0])
  const outcome = await world.engine.runMergeCheck(world.chainId)
  assert.deepEqual([outcome.over, outcome.skipped, outcome.failed], [true, ['F1'], []])
  assert.equal(world.audit('verify.ran').length, 0, 'nothing ran unapproved')
  assert.equal(world.feature('F1').passes, true)
  world.engine.clearChainTimers(world.local.readChain(world.chainId))
})

test('H04 2 merge: a group merged while its command waits for approval is reported merged, not failed', async () => {
  const { world, results, open, entry } = threeGroups({ approve: false })
  open()
  write(results[0].worktree.path, 'src/F1/a.js', 'one\n')
  git(results[0].worktree.path, 'add', '-A')
  git(results[0].worktree.path, 'commit', '-q', '-m', 'F1')
  world.local.patchFeatures(world.chainId, [{ id: 'F1', passes: true }])
  const merged = await world.engine.mergeGroup({ chainId: world.chainId, groupId: 'G1', upkeep: false })
  assert.equal(merged.merged, true)
  assert.equal(merged.verify.pending, true)
  assert.deepEqual((await world.engine.runMergeCheck(world.chainId)).failed, [])
  assert.equal(world.feature('F1').passes, true)
  assert.equal(entry().approved, false, 'the human sees it waits')
  assert.equal(git(world.root, 'show', 'HEAD:src/F1/a.js'), 'one\n')
  world.engine.clearChainTimers(world.local.readChain(world.chainId))
})

test('P19 reverify: the check after a merge starts no synchronous git', async () => {
  const { world, groups } = threeGroups()
  await world.engine.verifyIdle(world.chainId)
  world.engine.verifyResultCache?.clear()
  world.local.patchFeatures(world.chainId, [{ id: 'F1', passes: true }])
  const before = gitCounts.sync
  world.engine.queueMergeCheck(world.local, world.chainId, groups[0])
  const outcome = await world.engine.runMergeCheck(world.chainId)
  assert.deepEqual([outcome.over, outcome.skipped, outcome.failed], [true, [], []])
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

/** A host goal the head runs under: paused and resumed by the plugin, each call logged. */
function headGoal(world) {
  const log = []
  const view = { id: 'goal-1', revision: 1, phase: 'active', activation: 'armed', roundsStarted: 1, maxGoalRounds: 50 }
  world.services.goals = {
    get: agent => (agent.id === 'session-old' ? { ...view } : undefined),
    pause: () => { view.phase = 'paused'; view.revision += 1; log.push('pause') },
    resume: () => { view.phase = 'active'; view.revision += 1; log.push('resume') },
  }
  return { log, view }
}

const waitUntil = async (predicate, ms = 30000) => {
  const until = Date.now() + ms
  while (!predicate() && Date.now() < until) await new Promise(resolve => setTimeout(resolve, 100))
  return predicate()
}

test('H04 3 journey merge: the last feature a journey depends on passing merges its groups at once, with the head busy in its goal; the goal is paused around the merge and the head is told it can go on', async () => {
  const journey = { id: 'J1', title: 'J1 walks F1 and F2', journey: 'a new user', verify: COMMAND, dependsOn: ['F1', 'F2'] }
  const { world, results, open } = threeGroups({ extra: [journey] })
  await world.engine.verifyIdle(world.chainId)
  open()
  const goal = headGoal(world)
  // The head is in a goal round, as it is on the host a few milliseconds after every idle: no idle evaluation runs here.
  world.head.status = 'running'
  for (const [at, id] of [[0, 'F1'], [1, 'F2']]) write(results[at].worktree.path, `src/${id}/a.js`, `${id}\n`)
  const first = await world.call('relay_checkpoint', { features: [{ id: 'F1', passes: true, evidence: 'node test/check.mjs exit 0' }] })
  assert.equal(first.ok, true, JSON.stringify(first))
  await new Promise(resolve => setTimeout(resolve, 500))
  assert.equal(world.audit('cluster.merged').length, 0, 'F2 still open: nothing merged')
  assert.deepEqual(goal.log, [])
  const last = await world.call('relay_checkpoint', { features: [{ id: 'F2', passes: true, evidence: 'node test/check.mjs exit 0' }] })
  assert.equal(last.ok, true, JSON.stringify(last))
  assert.equal(await waitUntil(() => world.audit('cluster.merged').length === 2 && goal.log.includes('resume')), true, `merged on the pass: ${JSON.stringify(world.audit().map(record => record.kind))}`)
  assert.deepEqual(world.audit('cluster.merged').map(record => record.detail.id).sort(), ['G1', 'G2'], 'G3, which no journey needs, waits for the finish')
  for (const id of ['F1', 'F2']) assert.equal(git(world.root, 'show', `HEAD:src/${id}/a.js`), `${id}\n`, `${id}'s work is in the workspace`)
  const kinds = world.audit().map(record => record.kind === 'goal.paused' ? `paused:${record.detail.why}` : record.kind).filter(kind => /^(paused:|goal\.resumed|cluster\.merged)/.test(kind))
  assert.deepEqual(kinds, ['paused:merge', 'cluster.merged', 'cluster.merged', 'goal.resumed'], 'the goal is paused before the merges and resumed after')
  assert.deepEqual(goal.log, ['pause', 'resume'])
  const held = (world.engine.pendingNotices.get('session-old') ?? []).map(item => item.text).join('\n')
  assert.match(held, /<relay_groups_merged>[\s\S]*G1, G2 merged[\s\S]*You can work these now[\s\S]*J1/, 'the busy head gets the notice at its next step')
  assert.equal(world.calls.some(call => /relay_groups_not_merged/.test(call.text ?? '')), false, 'not reported as not merged')
  world.head.status = 'idle'
  assert.equal(world.engine.flushNotices('session-old'), true)
  assert.match(world.calls.at(-1).text, /<relay_groups_merged>/)
  world.engine.clearChainTimers(world.local.readChain(world.chainId))
})

/** A delegated worker of the world's chain, working in the worktree of `result`. */
function workerOf(world, result) {
  const id = result.sessionId
  world.local.update(world.chainId, (record) => {
    record.sessions.push({ sessionId: id, role: 'worker', parentSessionId: 'session-old', index: record.sessions.length, joinedAt: new Date().toISOString() })
  })
  world.engine.members.set(id, { chainId: world.chainId, truthDir: world.local.truthDir })
  return { id, session: { id, header: { cwd: result.worktree.path }, events: [] }, status: 'idle', inbox: { nextTurn: [], nextStep: [] }, followup() {}, inject() {}, steer() {} }
}

test('H04 4 ledgers: a worktree worker hands in its traps, decisions and progress through relay_checkpoint, and they land in the main workspace\'s truth directory', async () => {
  const { world, results, open } = threeGroups()
  open()
  const worker = workerOf(world, results[0])
  const paths = world.local.paths(world.chainId)
  const handed = await world.call('relay_checkpoint', {
    note: 'F1: half done, next run node test/check.mjs',
    traps: ['git add in the worktree fails with index.lock: Permission denied\nthe host commits instead'],
    decisions: ['F1 keeps one file — the source asks for one — wrong if a second module appears'],
  }, worker)
  assert.equal(handed.ok, true, JSON.stringify(handed))
  const traps = readFileSync(paths.traps, 'utf8')
  assert.match(traps, /\[\S+ worker-G1\] git add in the worktree fails with index\.lock: Permission denied\n  the host commits instead/)
  assert.match(readFileSync(paths.decisions, 'utf8'), /\[\S+ worker-G1\] F1 keeps one file — the source asks for one/)
  assert.match(readFileSync(paths.progress, 'utf8'), /F1: half done, next run node test\/check\.mjs/)
  assert.equal(resolve(paths.traps).startsWith(resolve(world.root)), true, 'in the main workspace, not the worktree')
  const refused = await world.call('relay_checkpoint', { traps: 'one trap' }, worker)
  assert.equal(refused.code, 'invalid_arguments')
  world.engine.clearChainTimers(world.local.readChain(world.chainId))
})

test('H04 4 prompt: a worktree worker\'s brief sends its progress, traps and decisions through relay_checkpoint and no longer tells it to write the main workspace\'s files or commit', () => {
  const truthDir = '/ws/.relay/chain-x'
  const prompt = renderDelegationPrompt({
    chain: { chainId: 'chain-x', objective: 'o' },
    truthDir,
    parentSessionId: 'session-old',
    features: [{ id: 'F1', title: 'F1', verify: COMMAND }],
    note: '',
    cluster: true,
    worktree: { path: '/ws-G1', branch: 'relay/chain-x/G1', sessionCwd: '/ws-G1' },
  })
  const rules = prompt.slice(prompt.indexOf('Rules for this session:'))
  assert.match(rules, /relay_checkpoint note/)
  assert.match(rules, /relay_checkpoint traps/)
  assert.match(rules, /relay_checkpoint decisions/)
  assert.doesNotMatch(rules, /Update \S*PROGRESS\.md/, 'not told to write PROGRESS.md')
  assert.doesNotMatch(rules, /Record every trap that cost you real time in/, 'not told to write traps.md')
  assert.doesNotMatch(prompt, /Commit your work there/, 'not told to commit what the host commits')
  assert.match(prompt, /the host commits your worktree's changes to the group branch/)
  for (const text of [
    renderWorkerWrapupPrompt({ truthDir, features: [{ id: 'F1' }] }),
    renderReclaimNotice({ chainId: 'chain-x', features: ['F1'] }),
    renderReplanReclaimNotice({ chainId: 'chain-x', featureId: 'F1', reviews: 3, verifies: 0, cause: 'x' }),
  ]) {
    assert.match(text, /relay_checkpoint note/)
    assert.doesNotMatch(text, /(Append|write)[^.]*(traps\.md|PROGRESS\.md)/, text)
  }
})

test('P50 ledgers: a head checkpoint with only continuity, traps and decisions still writes traps.md and decisions.md', async () => {
  const { world } = threeGroups()
  const paths = world.local.paths(world.chainId)
  const handed = await world.call('relay_checkpoint', {
    continuity: { revision: 0, next: 'run the merge check' },
    traps: ['P50 trap: git show needs MSYS_NO_PATHCONV=1'],
    decisions: ['P50 decision: keep one ledger entry per call'],
  })
  assert.equal(handed.ok, true, JSON.stringify(handed))
  assert.match(readFileSync(paths.traps, 'utf8'), /P50 trap: git show needs MSYS_NO_PATHCONV=1/)
  assert.match(readFileSync(paths.decisions, 'utf8'), /P50 decision: keep one ledger entry per call/)
  assert.equal(world.local.readChain(world.chainId).continuity?.next, 'run the merge check', 'the continuity is still recorded')
  world.engine.clearChainTimers(world.local.readChain(world.chainId))
})

test('P51 notices: the feature review notices send disagreement through relay_checkpoint, not by writing decisions.md or PROGRESS.md', () => {
  const failed = renderFeatureReviewOutcomeNotice({ chainId: 'chain-x', featureId: 'F1', verdict: 'mismatch', findings: 'f', count: 1, max: 3 })
  const disputed = renderFeatureReviewDisputeNotice({ chainId: 'chain-x', featureId: 'F1', verdict: 'mismatch', findings: 'f' })
  for (const notice of [failed, disputed]) {
    assert.doesNotMatch(notice, /decisions\.md|PROGRESS\.md/)
    assert.match(notice, /relay_checkpoint/)
  }
  assert.match(failed, /relay_checkpoint \(decisions/)
  assert.match(disputed, /note of a relay_checkpoint/)
})

test('P52 host commit: tracked files under dist/ and coverage/ that changed or went away are committed; untracked build output, secrets and the like stay', async () => {
  const { world, results, open } = threeGroups({ files: { 'dist/app.js': 'built 1\n', 'coverage/old.txt': 'old\n' } })
  await world.engine.verifyIdle(world.chainId)
  open()
  const tree = results[0].worktree
  write(tree.path, 'src/F1/a.js', 'one\n')
  write(tree.path, 'dist/app.js', 'built 2\n')
  rmSync(join(tree.path, 'coverage/old.txt'))
  write(tree.path, 'dist/new.js', 'fresh build\n')
  write(tree.path, '.env', 'SECRET=1\n')
  const passed = await world.call('relay_checkpoint', { features: [{ id: 'F1', passes: true, evidence: 'node test/check.mjs exit 0' }] })
  assert.equal(passed.ok, true, JSON.stringify(passed))
  const [commit] = passed.groupCommits ?? []
  assert.deepEqual([commit?.files, commit?.left], [['coverage/old.txt', 'dist/app.js', 'src/F1/a.js'], ['.env', 'dist/new.js']], JSON.stringify(passed.groupCommits))
  assert.equal(git(world.root, 'show', `${tree.branch}:dist/app.js`), 'built 2\n', 'the tracked build file is on the group branch')
  assert.equal(git(world.root, 'ls-tree', '--name-only', tree.branch, 'coverage/'), '', 'the deletion is committed')
  assert.equal(git(tree.path, 'status', '--porcelain', '--untracked-files=no'), '', 'nothing tracked is left dirty')
  git(tree.path, 'clean', '-fdq')
  const merged = await world.engine.mergeGroup({ chainId: world.chainId, groupId: 'G1', upkeep: false })
  assert.equal(merged.merged, true, JSON.stringify(merged))
  assert.equal(git(world.root, 'show', 'HEAD:dist/app.js'), 'built 2\n')
  world.engine.clearChainTimers(world.local.readChain(world.chainId))
})
