// C02a (review of 1.15.0, M23, M24, M25): a group opening a stopped host left half done is taken over, not refused or
// left with nobody; a group released into a full disk keeps waiting and opens by itself once there is room; a group
// whose session commits while the plugin looks is not taken for merged.
import { git, gitWorld, tmp, write } from './verify-world.mjs'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { existsSync, mkdirSync, symlinkSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { chainWorld, settle, texts } from './relay-world.mjs'
import { loadClient } from './client-kit.mjs'

const { gitCounts } = await import(new URL('../../lib/git.js', import.meta.url).href)
const { cleanupGroupWorktree, createGroupWorktree, removeFolder, unlinkOutsideLinks } = await import(new URL('../../lib/worktree.js', import.meta.url).href)

const GROUP = { title: 'group one', features: ['F1'], isolation: 'worktree', reason: 'own files' }

/**
 * A cluster chain over a real repository: F0 is the dependency, F1 the worktree group's feature. Sessions are minted
 * `session-w1`, `session-w2`, ...; `hold.prompt` makes the brief never arrive (a host stopping mid-spawn).
 * The disk gate is set small, so the cases do not depend on this machine's free space.
 */
function clusterGit({ status = 'active', config = {} } = {}) {
  const trees = tmp('relay-c02-trees-')
  const world = gitWorld({
    files: { 'check.mjs': 'process.exit(0)\n', 'src/a.js': 'a\n' },
    document: { features: [
      { id: 'F0', title: 'F0', verify: 'node check.mjs', files: ['src/F0'] },
      { id: 'F1', title: 'F1', verify: 'node check.mjs', files: ['src/F1'], dependsOn: ['F0'] },
    ] },
    config: { requireCommandApproval: false, requireHumanAcceptedCoverage: false, worktreeRoot: trees, worktreeReserveGiB: 0, worktreeBudgetGiB: 0.1, ...config },
  })
  const agents = new Map([['session-old', world.head]])
  const hold = { prompt: false, fail: false }
  const calls = []
  let created = 0
  world.services.agents = { get: id => agents.get(id) }
  world.services.sessionController = {
    async create(request) {
      created += 1
      const id = `session-w${created}`
      agents.set(id, { id, session: { id, header: { cwd: request.cwd }, events: [] }, status: 'idle', inbox: { nextTurn: [], nextStep: [] }, followup() {}, inject() {}, steer() {} })
      calls.push({ kind: 'create', id, cwd: request.cwd })
      return { sessionId: id }
    },
    async prompt(request) {
      calls.push({ kind: 'prompt', id: request.sessionId })
      if (hold.fail) throw new Error('the brief was refused')
      if (hold.prompt) await new Promise(() => {})
      return { accepted: true }
    },
  }
  // L12: DSH has no session delete; a session a failed opening made leaves the list through the workspace archive.
  world.services.workspaceRegistry = { async archiveSession(id, options) { calls.push({ kind: 'archive', id, stopActivity: options?.stopActivity === true }) } }
  world.local.update(world.chainId, (record) => {
    record.mode = 'cluster'
    record.status = status
    record.launchPlan = { groups: [{ id: 'G1', ...GROUP }] }
  })
  world.engine.remember(world.local.readChain(world.chainId), world.local)
  const chain = () => world.local.readChain(world.chainId)
  const result = () => chain().launchPlan?.results?.find(item => item.id === 'G1') ?? chain().launchPlan?.partial?.find(item => item.id === 'G1')
  const worktrees = () => git(world.root, 'worktree', 'list', '--porcelain').split(/\r?\n/).filter(line => line.startsWith('worktree ')).length
  const workers = () => chain().sessions.filter(session => session.role === 'worker').map(session => session.sessionId)
  /** The host stops: what this process held in memory goes; the files stay. */
  const restart = () => {
    delete world.engine.spawnWorker
    world.engine.busyChains.delete(world.chainId)
    hold.prompt = false
  }
  const waitFor = async (test, what, ms = 20000) => {
    const until = Date.now() + ms
    while (Date.now() < until) {
      if (test()) return
      await new Promise(done => setTimeout(done, 25))
    }
    assert.fail(`timed out waiting for ${what}`)
  }
  return { world, agents, trees, hold, calls, chain, result, worktrees, workers, restart, waitFor }
}

/** A launched group waiting for F0, which passes now. */
function releasable(c) {
  c.world.local.update(c.world.chainId, (record) => {
    record.launchPlan = { groups: [{ id: 'G1', ...GROUP }], results: [{ id: 'G1', launched: false, waiting: true, waitsFor: ['F0'], reason: 'waits for F0 to pass' }] }
  })
  c.world.local.patchFeatures(c.world.chainId, [{ id: 'F0', passes: true }])
}

test('M24 / P31: a group released into a full disk waits with the reason written, and opens by itself once there is room', async () => {
  const c = clusterGit({ config: { worktreeReserveGiB: 1_000_000 } })
  releasable(c)
  c.world.engine.featureReviewRetryMs = 100
  await c.world.engine.launchWaitingGroups(c.world.chainId)
  const waiting = c.result()
  assert.equal(waiting.waiting, true)
  assert.equal(waiting.waitsForSpace, true, 'the wait for space is written to the chain, where the retry looks')
  assert.match(waiting.reason, /磁盘空间不足/)
  assert.match(waiting.reason, /等待自动重试/)
  assert.match(c.world.audit('cluster.group-waiting').at(-1).detail.error, /磁盘空间不足/)
  assert.equal(c.calls.filter(call => call.kind === 'create').length, 0, 'no session is opened for a group with no room')
  c.world.engine.config.worktreeReserveGiB = 0
  await c.waitFor(() => c.result()?.launched === true, 'the group to open by itself')
  assert.equal(c.chain().launchPlan.results[0].sessionId, 'session-w1')
  c.world.engine.clearChainTimers(c.chain())
})

test('M23: a host that stopped after git made the worktree and before the session opened leaves it to the next, which opens the group in it', async () => {
  const c = clusterGit()
  releasable(c)
  let stopped = false
  c.world.engine.spawnWorker = () => { stopped = true; return new Promise(() => {}) }
  void c.world.engine.launchWaitingGroups(c.world.chainId)
  await c.waitFor(() => stopped, 'the host to stop before the session opens')
  const { path, branch } = c.world.audit('cluster.worktree-created').at(-1).detail
  assert.equal(c.result().waiting, true, 'still waiting while it opens')
  c.restart()
  await c.world.engine.launchWaitingGroups(c.world.chainId)
  const opened = c.result()
  assert.equal(opened.launched, true, JSON.stringify(opened))
  assert.equal(opened.opening, undefined)
  assert.deepEqual([opened.worktree.path, opened.worktree.branch], [path, branch], 'the same folder and branch')
  assert.equal(c.worktrees(), 2, 'the workspace and one group worktree, nothing left over')
  assert.equal(c.world.feature('F1').assignedSessionId, opened.sessionId)
  assert.deepEqual(c.workers(), [opened.sessionId])
  assert.equal(c.world.audit('cluster.group-resumed').at(-1).detail.took, 'worktree')
  c.world.engine.clearChainTimers(c.chain())
})

test('M23: a launch cut off after the worker got its brief keeps that worker when it goes again; no second session or worktree', async () => {
  const c = clusterGit({ status: 'planning' })
  c.world.local.patchFeatures(c.world.chainId, [{ id: 'F0', passes: true }])
  const real = Object.getPrototypeOf(c.world.engine).spawnWorker
  c.world.engine.spawnWorker = async function (...args) {
    await real.apply(this, args)
    return new Promise(() => {})
  }
  void c.world.engine.launchCluster({ chainId: c.world.chainId }).catch(() => {})
  await c.waitFor(() => c.world.audit('delegation.created').length > 0, 'the brief')
  assert.equal(c.chain().status, 'planning', 'the launch did not finish')
  c.restart()
  const launched = await c.world.engine.launchCluster({ chainId: c.world.chainId })
  assert.equal(launched.status, 'active')
  const opened = c.result()
  assert.equal(opened.launched, true, JSON.stringify(opened))
  assert.equal(opened.sessionId, 'session-w1', 'the briefed worker keeps the group')
  assert.equal(c.calls.filter(call => call.kind === 'create').length, 1, 'no second session')
  assert.equal(c.calls.filter(call => call.kind === 'archive').length, 0)
  assert.equal(c.worktrees(), 2)
  assert.equal(c.world.feature('F1').assignedSessionId, 'session-w1')
  assert.deepEqual(c.workers(), ['session-w1'])
  assert.equal(c.world.audit('cluster.group-resumed').at(-1).detail.took, 'session')
  assert.equal(c.chain().lastError, null)
  c.world.engine.clearChainTimers(c.chain())
})

for (const status of ['planning', 'active']) {
  test(`#3: a launch cut off right after the brief (chain ${status}), whose session DSH never saved, opens a new session in the same worktree`, async () => {
    const c = clusterGit({ status })
    if (status === 'active') releasable(c)
    else c.world.local.patchFeatures(c.world.chainId, [{ id: 'F0', passes: true }])
    const launch = () => status === 'active' ? c.world.engine.launchWaitingGroups(c.world.chainId) : c.world.engine.launchCluster({ chainId: c.world.chainId })
    const real = Object.getPrototypeOf(c.world.engine).spawnWorker
    c.world.engine.spawnWorker = async function (...args) {
      await real.apply(this, args)
      return new Promise(() => {})
    }
    void launch().catch(() => {})
    await c.waitFor(() => c.world.audit('delegation.created').length > 0, 'the brief')
    const { path } = c.world.audit('cluster.worktree-created').at(-1).detail
    loseWorker(c)
    // The restart's own look at the chain's sessions leaves it to the launch.
    assert.equal((await c.world.engine.reviveSession(c.world.chainId, 'session-w1')).lost, true)
    await launch()
    const opened = c.result()
    assert.equal(opened.launched, true, JSON.stringify(opened))
    assert.deepEqual([opened.sessionId, opened.worktree.path], ['session-w2', path])
    assert.equal(c.world.feature('F1').assignedSessionId, 'session-w2')
    assert.deepEqual(c.workers(), ['session-w2'], 'the lost session is no worker of the chain')
    assert.equal(c.calls.filter(call => call.kind === 'archive').length, 0, 'there is nothing to close')
    assert.equal(c.world.audit('blocker.set').length, 0)
    assert.deepEqual([c.chain().delegationQueue, c.world.audit('worker.lost').length], [undefined, 0], 'the launch alone takes it over')
    assert.equal(c.worktrees(), 2)
    c.world.engine.clearChainTimers(c.chain())
  })
}

/** DSH restarted and never saved the worker's session. */
function loseWorker(c, id = 'session-w1') {
  c.restart()
  c.agents.delete(id)
  c.world.services.sessionController.resolveAgent = async wanted => (c.agents.has(wanted) ? { agent: c.agents.get(wanted) } : { error: Object.assign(new Error(`session "${wanted}" not found`), { code: 'session/not-found' }) })
}

test('#3: a cut-off launch that goes again looks for the workers it had opened; the group of a lost one gets a new one', async () => {
  const c = clusterGit({ status: 'planning' })
  const document = c.world.local.readFeatures(c.world.chainId)
  c.world.local.writeFeatures(c.world.chainId, { ...document, features: document.features.map(feature => ({ ...feature, dependsOn: [] })) })
  await c.world.engine.launchCluster({ chainId: c.world.chainId })
  const { path } = c.result().worktree
  // The launch was cut off after this group's result was written.
  c.world.local.update(c.world.chainId, (record) => {
    record.status = 'planning'
    record.launchPlan = { groups: record.launchPlan.groups, partial: record.launchPlan.results }
  })
  loseWorker(c)
  // As a start takes it, while it is planning; a chain nobody holds would be resumed, workers and all, a second later.
  assert.equal(c.world.engine.claims.claim(c.world.chainId), true)
  await c.world.engine.launchCluster({ chainId: c.world.chainId })
  await c.waitFor(() => c.world.feature('F1').assignedSessionId === 'session-w2', 'a new worker')
  await c.waitFor(() => c.result().sessionId === 'session-w2', 'the group to name it')
  assert.equal(c.result().worktree.path, path)
  assert.deepEqual(c.workers(), ['session-w2'])
  assert.equal(c.world.audit('blocker.set').length, 0)
  c.world.engine.clearChainTimers(c.chain())
})

test('#3: the lost worker of a shared group whose release was cut off gives its features to the group alone', async () => {
  const c = clusterGit()
  releasable(c)
  c.world.local.update(c.world.chainId, (record) => { record.launchPlan.groups[0].isolation = 'shared' })
  const real = Object.getPrototypeOf(c.world.engine).spawnWorker
  c.world.engine.spawnWorker = async function (...args) {
    await real.apply(this, args)
    return new Promise(() => {})
  }
  void c.world.engine.launchWaitingGroups(c.world.chainId)
  await c.waitFor(() => c.world.audit('delegation.created').length > 0, 'the brief')
  loseWorker(c)
  assert.equal((await c.world.engine.reviveSession(c.world.chainId, 'session-w1')).lost, true)
  assert.equal(c.chain().delegationQueue, undefined, 'not in line beside the group')
  await c.world.engine.launchWaitingGroups(c.world.chainId)
  assert.deepEqual([c.result().launched, c.result().sessionId], [true, 'session-w2'], JSON.stringify(c.result()))
  assert.equal(c.world.feature('F1').assignedSessionId, 'session-w2')
  assert.deepEqual(c.workers(), ['session-w2'])
  c.world.engine.clearChainTimers(c.chain())
})

test('M23: a launch cut off while the worker waited for its brief closes that session, releases its features and opens a new one in the same worktree', async () => {
  const c = clusterGit({ status: 'planning' })
  c.world.local.patchFeatures(c.world.chainId, [{ id: 'F0', passes: true }])
  c.hold.prompt = true
  void c.world.engine.launchCluster({ chainId: c.world.chainId }).catch(() => {})
  await c.waitFor(() => c.calls.some(call => call.kind === 'prompt'), 'the brief to be sent')
  assert.equal(c.world.feature('F1').assignedSessionId, 'session-w1')
  const { path } = c.world.audit('cluster.worktree-created').at(-1).detail
  c.restart()
  await c.world.engine.launchCluster({ chainId: c.world.chainId })
  const opened = c.result()
  assert.equal(opened.launched, true, JSON.stringify(opened))
  assert.equal(opened.sessionId, 'session-w2')
  assert.equal(opened.worktree.path, path)
  assert.deepEqual(c.calls.filter(call => call.kind === 'archive').map(call => call.id), ['session-w1'], 'the unbriefed session is closed')
  assert.equal(c.world.feature('F1').assignedSessionId, 'session-w2')
  assert.deepEqual(c.workers(), ['session-w2'], 'the closed session is no worker of the chain')
  assert.equal(c.worktrees(), 2)
  const resumed = c.world.audit('cluster.group-resumed').at(-1).detail
  assert.deepEqual([resumed.took, resumed.closed], ['worktree', 'session-w1'])
  c.world.engine.clearChainTimers(c.chain())
})

test('M23: what an unfinished git worktree add left (a folder without a checkout, the new branch) is removed and the group opens afresh', async () => {
  const c = clusterGit()
  releasable(c)
  const path = join(c.trees, 'half-made').split('\\').join('/')
  mkdirSync(path, { recursive: true })
  write(path, 'partial.txt', 'half a checkout\n')
  const base = git(c.world.root, 'rev-parse', 'HEAD').trim()
  git(c.world.root, 'branch', 'relay/half-made')
  c.world.local.update(c.world.chainId, (record) => {
    record.launchPlan.results[0] = { ...record.launchPlan.results[0], opening: { path, branch: 'relay/half-made', base, at: new Date().toISOString() } }
  })
  await c.world.engine.launchWaitingGroups(c.world.chainId)
  const opened = c.result()
  assert.equal(opened.launched, true, JSON.stringify(opened))
  assert.equal(existsSync(path), false, 'the half-made folder is gone')
  assert.equal(git(c.world.root, 'branch', '--list', 'relay/half-made').trim(), '', 'and its branch')
  assert.notEqual(opened.worktree.path, path)
  assert.equal(c.worktrees(), 2)
  c.world.engine.clearChainTimers(c.chain())
})

test('M25: a group whose session commits while the plugin looks is not recorded as merged; once really merged, it is', async () => {
  const c = clusterGit()
  const path = join(c.trees, 'g1').split('\\').join('/')
  const branch = 'relay/g1'
  const base = git(c.world.root, 'rev-parse', 'HEAD').trim()
  git(c.world.root, 'worktree', 'add', '-q', '-b', branch, path)
  c.world.local.update(c.world.chainId, (record) => {
    record.launchPlan = { groups: [{ id: 'G1', ...GROUP }], results: [{ id: 'G1', launched: true, sessionId: 'worker-G1', worktree: { path, branch, sessionCwd: path, base } }] }
  })
  c.world.local.patchFeatures(c.world.chainId, [{ id: 'F0', passes: true }, { id: 'F1', passes: true }])
  write(path, 'src/F1/one.js', 'one\n')
  const commit = () => {
    for (let attempt = 0; attempt < 100; attempt += 1) {
      try {
        git(path, 'add', '-A')
        git(path, 'commit', '-q', '-m', 'F1')
        return
      } catch {
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20)
      }
    }
    assert.fail('could not commit in the worktree')
  }
  // The session commits right after the plugin's second git started: in 1.15.0 between "is the branch in HEAD" (a
  // branch with no commit is) and "is the worktree clean" (it is, after the commit).
  const start = gitCounts.async
  const looking = c.world.engine.adoptMergedBranches(c.chain(), c.world.local, { recheck: false })
  while (gitCounts.async < start + 2) await new Promise(done => setImmediate(done))
  commit()
  assert.equal(await looking, 0, 'not taken for merged')
  assert.equal(c.result().merge, undefined)
  assert.equal(c.world.audit('cluster.merged').length, 0)
  git(c.world.root, 'merge', '-q', '--no-ff', '-m', 'merge G1', branch)
  assert.equal(await c.world.engine.adoptMergedBranches(c.chain(), c.world.local, { recheck: false }), 1, 'merged by hand: adopted')
  assert.equal(c.result().merge.status, 'merged')
  c.world.engine.clearChainTimers(c.chain())
})

// ---- C02b (review of 1.15.0, M17, L12, X09) ----

/** Run a session's turns until it is idle. */
async function drainSession(world, id) {
  const drive = world.host.drive(id)
  for (let at = 0; at < 10 && drive.agent.status !== 'idle'; at += 1) {
    drive.step({ text: 'done' })
    await drive.endTurn()
    await settle()
  }
}

/**
 * A chain with one worker (F002), its goal paused by a round driver that does what DSH's goal-round-driver does: a goal
 * paused while its session runs a turn it did not start itself is cancelled as a user cancel.
 */
async function workerWorld() {
  const world = await chainWorld()
  await drainSession(world, 's1')
  const spawned = await world.host.callTool('s1', 'relay_spawn', { features: ['F002'] })
  assert.notEqual(spawned.ok, false, JSON.stringify(spawned))
  await settle(3)
  const worker = world.chain().sessions.find(entry => entry.parentSessionId === 's1')?.sessionId
  assert.equal(typeof worker, 'string', 'a worker was opened')
  const goals = world.host.services.goals
  const pause = goals.pause
  goals.pause = function (agent, ref) {
    const view = pause.call(this, agent, ref)
    const agents = world.host.services.agents
    if (agent.status === 'running' && agents.currentInitiator?.() !== agent) agent.cancel({ kind: 'user' }, { keepInbox: true })
    return view
  }
  return { world, worker, entry: () => world.chain().sessions.find(item => item.sessionId === worker) }
}

test('M17: the plugin\'s own pause of a running worker is no person\'s interrupt; after the resume the worker gets its wrap-up', async (t) => {
  const { world, worker, entry } = await workerWorld()
  t.after(() => world.host.dispose())
  const drive = world.host.drive(worker)
  if (drive.agent.status !== 'running') world.host.say(worker, 'work on F002')
  drive.step({ text: 'working on F002', toolResult: 'ran a tool' })
  assert.equal(drive.agent.status, 'running', 'the worker is in a turn when the chain is paused')
  world.host.remote.setPaused(world.chainId, true)
  await settle(3)
  assert.equal(world.host.services.goals.get(drive.agent).phase, 'paused', 'the worker\'s goal was paused by the plugin')
  assert.equal(drive.agent.status, 'idle', 'the round driver cancelled its turn')
  assert.equal(entry().userInterruptedAt ?? null, null, 'not recorded as a person stopping it')
  world.host.remote.setPaused(world.chainId, false)
  await settle(3)
  await drainSession(world, worker)
  assert.equal(entry().userInterruptedAt ?? null, null)
  world.pressure.set(worker, 0.65)
  world.engine.statsFor(worker).lastEvaluatedAt = 0
  await world.engine.evaluate(drive.agent)
  await settle(3)
  const inbox = [...drive.agent.inbox.nextTurn, ...drive.agent.inbox.nextStep]
  assert.ok(inbox.some(message => /<relay_worker_wrapup>/.test(texts([message]))), `the worker's inbox: ${texts(inbox).slice(0, 300)}`)
})

test('M17: resuming the chain clears the cancelled-turn marker of the workers too', async (t) => {
  const { world, worker, entry } = await workerWorld()
  t.after(() => world.host.dispose())
  await drainSession(world, worker)
  world.host.remote.setPaused(world.chainId, true)
  await settle(3)
  world.engine.noteUserInterrupt(worker)
  assert.equal(typeof entry().userInterruptedAt, 'string', 'a person stopped the worker while the chain was paused')
  world.host.remote.setPaused(world.chainId, false)
  await settle(3)
  assert.equal(entry().userInterruptedAt ?? null, null, 'the resume clears it')
  assert.equal(world.engine.isUserInterrupted(world.chain(), worker), false)
})

test('L12: a group whose session could not be briefed takes that session out of the list (archived, its work stopped)', async () => {
  const c = clusterGit({ status: 'planning' })
  c.world.local.patchFeatures(c.world.chainId, [{ id: 'F0', passes: true }])
  c.hold.fail = true
  await c.world.engine.launchCluster({ chainId: c.world.chainId }).catch(() => {})
  await c.waitFor(() => c.calls.some(call => call.kind === 'archive'), 'the opened session to be archived')
  assert.deepEqual(c.calls.filter(call => call.kind === 'archive'), [{ kind: 'archive', id: 'session-w1', stopActivity: true }])
  assert.equal(c.chain().sessions.some(session => session.sessionId === 'session-w1'), false, 'the chain keeps no such session')
  assert.equal(c.world.feature('F1').assignedSessionId ?? null, null, 'its features are free again')
  c.world.engine.clearChainTimers(c.chain())
})

test('L12: links out of a worktree are removed without holding the event loop while a large folder is walked', async () => {
  const root = tmp('relay-c02-links-')
  const outside = tmp('relay-c02-outside-')
  write(outside, 'keep.txt', 'not the worktree\'s\n')
  for (let at = 0; at < 200; at += 1) write(root, `deep/d${at}/f.txt`, 'x\n')
  const link = join(root, 'deep', 'd199', 'out')
  symlinkSync(outside, link, 'junction')
  const running = unlinkOutsideLinks(root)
  assert.equal(typeof running?.then, 'function', 'it runs asynchronously')
  let done = false
  let turns = 0
  void running.then(() => { done = true })
  while (!done) {
    await new Promise(next => setImmediate(next))
    turns += 1
  }
  assert.ok(turns > 10, `the event loop turned ${turns} times during the walk`)
  const result = await running
  assert.equal(result.clear, true)
  assert.deepEqual(result.links, [join('deep', 'd199', 'out')])
  assert.equal(existsSync(link), false, 'the link is gone')
  assert.equal(existsSync(join(outside, 'keep.txt')), true, 'what it pointed to stays')
})

test('X09: a group waiting for a session place or a commit says so in the panel\'s language', () => {
  const { WaitingGroupsCard } = loadClient(['WaitingGroupsCard'], { lookup: () => undefined })
  const text = (node) => {
    if (node === null || node === undefined || node === false) return ''
    if (typeof node === 'string' || typeof node === 'number') return String(node)
    if (Array.isArray(node)) return node.map(text).join('')
    return text(node.children ?? [])
  }
  const card = result => text(WaitingGroupsCard({
    chain: { chainId: 'chain-x' },
    detail: { launchPlan: { groups: [{ id: 'G1', title: 'group one', features: ['F1'], isolation: 'worktree' }], results: [result] }, features: [{ id: 'F1', title: 'F1' }] },
    onAct: () => undefined,
    busy: false,
  }))
  const slot = card({ id: 'G1', launched: false, waiting: true, waitsFor: [], waitsForSlot: true, reason: 'waits for a background session place: 2 of 2 in use' })
  assert.match(slot, /后台会话名额/)
  assert.doesNotMatch(slot, /waits for a background/)
  const clean = card({ id: 'G1', launched: false, waiting: true, waitsFor: [], waitsForClean: true, files: ['src/a.js'], reason: 'waits for the workspace to be committed: src/a.js' })
  assert.match(clean, /提交或暂存（src\/a\.js）/)
  assert.doesNotMatch(clean, /waits for the workspace/)
  const verify = card({ id: 'G1', launched: false, waiting: true, waitsFor: [], waitsForClean: true, duringVerify: true, files: ['src/a.js'], reason: 'waits for a verify run of the plugin to finish, which changed src/a.js' })
  assert.match(verify, /验证命令跑完/)
  assert.match(card({ id: 'G1', launched: false, waiting: true, waitsFor: ['F0'], reason: 'waits for F0 to pass' }), /等 F0/)
})

test('Y04: a merged worktree whose folder a process still holds counts as removed, its folder left to delete later', { skip: process.platform !== 'win32' && 'only Windows keeps a folder a process stands in' }, async () => {
  const cwd = tmp('relay-c02-held-')
  git(cwd, 'init', '-q', '-b', 'main')
  write(cwd, 'src/a.js', '1\n')
  git(cwd, 'add', '-A')
  git(cwd, 'commit', '-q', '-m', 'init')
  const tree = await createGroupWorktree({ cwd, chainId: 'chain-y04', groupId: 'G1', ignore: join(cwd, '.relay') })
  const holder = spawn(process.execPath, ['-e', 'console.log(1); setInterval(() => {}, 1000)'], { cwd: tree.path, stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true })
  await once(holder.stdout, 'data')
  try {
    const cleaned = await cleanupGroupWorktree({ cwd, path: tree.path, branch: tree.branch })
    assert.equal(cleaned.leftover, tree.path, 'the held folder is what is left to delete')
    assert.equal(existsSync(join(tree.path, 'src')), false, 'git emptied it')
    assert.equal(git(cwd, 'branch', '--list', tree.branch), '', 'the merged branch is gone at once')
  } finally {
    holder.kill()
    await once(holder, 'exit')
  }
  assert.equal(await removeFolder(tree.path), true, 'and once the process is gone the folder goes')
})

test('Y04: a worktree git refuses to remove (locked) is kept whole', async () => {
  const cwd = tmp('relay-c02-locked-')
  git(cwd, 'init', '-q', '-b', 'main')
  write(cwd, 'src/a.js', '1\n')
  git(cwd, 'add', '-A')
  git(cwd, 'commit', '-q', '-m', 'init')
  const tree = await createGroupWorktree({ cwd, chainId: 'chain-y04b', groupId: 'G1', ignore: join(cwd, '.relay') })
  git(cwd, 'worktree', 'lock', tree.path)
  await assert.rejects(cleanupGroupWorktree({ cwd, path: tree.path, branch: tree.branch, rename: () => { throw new Error('held') } }), /git worktree remove failed/)
  assert.equal(existsSync(join(tree.path, 'src/a.js')), true)
  git(cwd, 'worktree', 'unlock', tree.path)
})
