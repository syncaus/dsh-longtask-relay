// V02 (review of 1.15.0, H16): the git around verify runs does not hold the host. One report of 12 features and the
// finish of 12 features start no more synchronous git than those of one feature, the event loop is never held for
// long, the workspace is hashed once per call (again only after a command really ran), and ignored files count by
// path, size and time while a change to one is still seen.
import { git, gitWorld as baseWorld, tmp, write } from './verify-world.mjs'
import assert from 'node:assert/strict'
import { rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { monitorEventLoopDelay } from 'node:perf_hooks'
import { createRequire, syncBuiltinESMExports } from 'node:module'
import { EventEmitter } from 'node:events'
import { test } from 'node:test'

const { gitCounts } = await import(new URL('../../lib/git.js', import.meta.url).href)
const { completeContentFingerprint, completeContentFingerprintAsync } = await import(new URL('../../lib/verify.js', import.meta.url).href)

/** The pass bar of H16: the longest the host's event loop may be held at once. */
const STALL_LIMIT_MS = 500

// These cases are about the runs, not about coverage a human accepts.
const gitWorld = (options = {}) => baseWorld({ ...options, config: { requireHumanAcceptedCoverage: false, ...(options.config ?? {}) } })

/**
 * `count` features, each with its own command over its own file; F0's command fails while `flag` (outside the
 * workspace, so the workspace stays as it was) exists. The trial runs the approval starts are over and their passes
 * dropped from the result cache: what is measured runs for real.
 */
async function features(count) {
  const flag = join(tmp('relay-flag-'), 'f0.flag').split('\\').join('/')
  const files = {}
  const list = []
  for (let at = 0; at < count; at += 1) {
    files[`src/f${at}/a.js`] = 'ok\n'
    // Not a text-only check (M31 caps those and leaves them out of uncoveredChanges): the command looks for a file.
    list.push({ id: `F${at}`, title: `feature ${at}`, verify: at === 0 ? `node -e "process.exit(require('fs').existsSync('${flag}')?1:0)" F0` : `node -e "process.exit(require('fs').existsSync('src/f${at}/a.js')?0:1)" F${at}`, files: [`src/f${at}`] })
  }
  const world = gitWorld({ files, document: { features: list } })
  // As a chain the host starts records it: what each pass's changes are compared with (uncoveredChanges).
  world.local.update(world.chainId, (record) => { record.baseCommit = git(world.root, 'rev-parse', 'HEAD').trim() })
  world.approveAll()
  await world.engine.verifyIdle(world.chainId)
  world.engine.verifyResultCache?.clear()
  world.ran.length = 0
  return { world, ids: list.map(feature => feature.id), flag }
}

/** What `step` cost: synchronous and asynchronous git processes started, the longest event loop delay, its result. */
async function measure(step) {
  const delay = monitorEventLoopDelay({ resolution: 10 })
  const before = { ...gitCounts }
  delay.enable()
  const result = await step()
  delay.disable()
  return { sync: gitCounts.sync - before.sync, async: gitCounts.async - before.async, stallMs: Math.round(delay.max / 1e6), result }
}

/** The longest delay of a step; over the limit, that of a second run counts: a busy computer holds one, the plugin both (#3). */
const stallOf = async (cost, again) => (cost.stallMs <= STALL_LIMIT_MS ? cost.stallMs : Math.min(cost.stallMs, (await again()).stallMs))

const passAll = (world, ids) => world.call('relay_checkpoint', { features: ids.map(id => ({ id, passes: true, evidence: `${id} checked` })) })
const finish = world => world.call('relay_finish', { evidence: 'all done' })

test('H16: a report of 12 features starts no more synchronous git than twice a report of 1, and never holds the host 500 ms', async () => {
  const one = await features(1)
  const many = await features(12)
  const small = await measure(() => passAll(one.world, one.ids))
  const large = await measure(() => passAll(many.world, many.ids))
  assert.equal(small.result.ok, true, JSON.stringify(small.result))
  assert.equal(large.result.ok, true, JSON.stringify(large.result))
  assert.ok(many.ids.every(id => many.world.feature(id).passes === true), 'every feature passed')
  assert.equal(many.world.ran.length, 12, 'every command ran for real')
  assert.ok(large.sync <= 2 * small.sync, `synchronous git: ${large.sync} for 12 features, ${small.sync} for 1`)
  const held = await stallOf(large, async () => { const next = await features(12); return measure(() => passAll(next.world, next.ids)) })
  assert.ok(held <= STALL_LIMIT_MS, `the event loop was held ${held} ms at once, in both runs`)
})

test('H16: the finish of 12 features, run for real and with passes carried over, starts no more synchronous git than twice that of 1 and never holds the host 500 ms', async () => {
  const costsOf = async (count) => {
    const { world, ids, flag } = await features(count)
    assert.equal((await passAll(world, ids)).ok, true)
    // A final run that runs every command and fails on F0, then (F0 fixed and passed again) one that carries the rest over.
    writeFileSync(flag, 'x')
    world.ran.length = 0
    const real = await measure(() => finish(world))
    assert.equal(real.result.code, 'verify_failed', JSON.stringify(real.result))
    assert.ok(ids.every(id => world.ran.includes(world.feature(id).verify)), `the first final run ran every command: ${JSON.stringify(world.ran)}`)
    rmSync(flag)
    assert.equal((await passAll(world, ['F0'])).ok, true)
    world.ran.length = 0
    const carried = await measure(() => finish(world))
    assert.equal(carried.result.ok, true, JSON.stringify(carried.result))
    if (count === 12) assert.ok(!world.ran.includes(world.feature('F5').verify), `the passes of the last final run were carried over: ${JSON.stringify(world.ran)}`)
    return { real, carried }
  }
  const costs = { 1: await costsOf(1), 12: await costsOf(12) }
  let second
  for (const kind of ['real', 'carried']) {
    assert.ok(costs[12][kind].sync <= 2 * costs[1][kind].sync, `${kind} finish, synchronous git: ${costs[12][kind].sync} for 12 features, ${costs[1][kind].sync} for 1`)
    const held = await stallOf(costs[12][kind], async () => (second ??= await costsOf(12))[kind])
    assert.ok(held <= STALL_LIMIT_MS, `${kind} finish: the event loop was held ${held} ms at once, in both runs`)
  }
})

test('H16: a report still names the changed code a pass\'s command leaves out, from one diff computed without holding the host', async () => {
  const { world, ids } = await features(3)
  // F1 also owns lib/f1 and commits a file there its command does not name; F2 changes nothing.
  const document = world.local.readFeatures(world.chainId)
  world.local.writeFeatures(world.chainId, { ...document, features: document.features.map(item => (item.id === 'F1' ? { ...item, files: ['src/f1', 'lib/f1'] } : item)) })
  write(world.root, 'lib/f1/c.js', 'more\n')
  world.commit('F1 adds c.js')
  const result = await measure(() => passAll(world, ids))
  assert.equal(result.result.ok, true, JSON.stringify(result.result))
  assert.deepEqual(result.result.verifyMissesChanges, [{ id: 'F1', files: ['lib/f1/c.js'] }])
  assert.deepEqual(world.audit('verify.uncovered').map(record => record.detail), [{ id: 'F1', files: ['lib/f1/c.js'] }])
  assert.equal(result.sync, 0, 'no synchronous git')
})

test('H16: one run of many commands hashes the workspace once, and again only after a command really ran', async () => {
  const { world } = await features(12)
  const commands = world.local.readFeatures(world.chainId).features.map(feature => feature.verify)
  // What one hash of the workspace costs here, in git processes.
  const once = await measure(() => completeContentFingerprintAsync(world.cwd, world.local.truthDir))
  assert.equal(typeof once.result, 'string')
  assert.equal(once.sync, 0, 'the workspace is hashed without synchronous git')
  const chain = world.local.readChain(world.chainId)
  // Every command runs for real: one hash before the first, one after each (the next one's before), one git for its commit.
  const real = await measure(() => world.engine.runCommands(chain, commands, world.cwd))
  assert.equal(world.ran.length, 12)
  assert.equal(real.async, once.async * 13 + 12, `git for 12 real runs: ${real.async}, one hash: ${once.async}`)
  // Nothing changed: every command takes its pass from the result cache, and the workspace is hashed once.
  world.ran.length = 0
  const cached = await measure(() => world.engine.runCommands(chain, commands, world.cwd))
  assert.equal(world.ran.length, 0, 'every pass came from the result cache')
  assert.ok([...cached.result.values()].every(run => run.reused === true))
  assert.equal(cached.async, once.async, `git for 12 cached passes: ${cached.async}, one hash: ${once.async}`)
  assert.equal(real.sync + cached.sync, 0, 'no synchronous git')
})

test('H16: in a workspace opened through a link, what the chain writes to its own directory leaves the fingerprint alone', async () => {
  const { world } = await features(1)
  const cwd = join(tmp('relay-link-'), 'ws')
  symlinkSync(world.root, cwd, process.platform === 'win32' ? 'junction' : 'dir')
  const truth = join(cwd, '.relay')
  const both = async () => [completeContentFingerprint(cwd, truth), await completeContentFingerprintAsync(cwd, truth)]
  const before = await both()
  assert.equal(typeof before[0], 'string')
  write(world.root, '.relay/written-by-the-chain.txt', 'a record\n')
  assert.deepEqual(await both(), before, 'the truth directory is not part of the code')
  write(world.root, 'src/new.js', '1\n')
  assert.notEqual((await both())[1], before[1], 'a change to the code still is')
})

test('H16: an ignored file counts by path, size and time; a change to its content is still seen', async () => {
  const { world } = await features(1)
  const cwd = world.cwd
  const truth = world.local.truthDir
  writeFileSync(join(cwd, '.gitignore'), '.relay/\nignored.env\ndist/\n')
  world.commit('ignore')
  writeFileSync(join(cwd, 'ignored.env'), 'A=1\n')
  write(cwd, 'dist/out.js', 'v1\n')
  const both = async () => {
    const sync = completeContentFingerprint(cwd, truth)
    assert.equal(await completeContentFingerprintAsync(cwd, truth), sync, 'the synchronous and asynchronous fingerprints agree')
    return sync
  }
  const first = await both()
  assert.equal(typeof first, 'string')
  writeFileSync(join(cwd, 'ignored.env'), 'A=2\n')
  assert.notEqual(await both(), first, 'a same-size change to an ignored file changes the fingerprint')
  // An old file is judged by size and time, not read: its time alone changes the fingerprint, its content left alone.
  const old = new Date(Date.now() - 3600_000)
  utimesSync(join(cwd, 'dist/out.js'), old, old)
  const aged = await both()
  assert.equal(await both(), aged, 'the fingerprint holds while nothing changes')
  const older = new Date(Date.now() - 7200_000)
  utimesSync(join(cwd, 'dist/out.js'), older, older)
  assert.notEqual(await both(), aged, 'an old ignored file counts by its time')
  // Changed content, written anew: seen (a new size, a new time).
  writeFileSync(join(cwd, 'dist/out.js'), 'v22\n')
  utimesSync(join(cwd, 'dist/out.js'), old, old)
  assert.notEqual(await both(), aged, 'a content change to an old ignored file is seen')
  rmSync(join(cwd, 'dist'), { recursive: true })
  assert.notEqual(await both(), aged, 'a removed ignored file is seen')
})

test('P23: the final run shows its progress from its start, before the asynchronous git of its start ends', async () => {
  const { world, ids } = await features(1)
  assert.equal((await passAll(world, ids)).ok, true)
  // Every git the plugin starts asynchronously waits 400 ms first: the fingerprint, HEAD and diff of the final run's start.
  const childProcess = createRequire(import.meta.url)('node:child_process')
  const realExecFile = childProcess.execFile
  childProcess.execFile = (file, ...rest) => {
    if (file !== 'git') return realExecFile(file, ...rest)
    const child = new EventEmitter()
    child.stdin = { end: (input) => { child.input = input } }
    setTimeout(() => {
      const real = realExecFile(file, ...rest)
      if (child.input !== undefined) real.stdin.end(child.input)
    }, 400)
    return child
  }
  syncBuiltinESMExports()
  try {
    world.engine.config.finishReplyMs = 30
    const early = await finish(world)
    assert.equal(early.status, 'finishing', JSON.stringify(early))
    const command = world.feature('F0').verify
    assert.deepEqual(world.engine.finishProgress.get(world.chainId), { done: 0, total: 1, command }, 'the progress is there before the git of the start ends')
    world.engine.statusCache = null
    assert.deepEqual(world.engine.status().find(row => row.chainId === world.chainId).finishProgress, { done: 0, total: 1, command })
    assert.match(early.message, /0 of 1 commands done/)
  } finally {
    childProcess.execFile = realExecFile
    syncBuiltinESMExports()
  }
  for (let end = Date.now() + 30_000; Date.now() < end && world.engine.finishingChains.size > 0;) await new Promise(resolve => setTimeout(resolve, 20))
  assert.equal(world.engine.finishProgress.size, 0)
})
