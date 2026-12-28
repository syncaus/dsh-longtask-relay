// M01 (claude-longtask-relay #129): verify commands, the sessions' own heavy work and the background sessions go by what
// this computer has room for; a final run may go on in copies of the workspace.
import { git, gitWorld, tmp, write } from './verify-world.mjs'
import { loadClient } from './client-kit.mjs'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, readFileSync, realpathSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'

const lib = name => import(new URL(`../../lib/${name}`, import.meta.url).href)
const { AloneCommands, MachineGate, parseVmStat, runOnMachine, sessionLimit } = await lib('machine.js')
const { LOCK_WATCH, RelayLocks } = await lib('locks.js')
const { ChainClaims, holderLive } = await lib('owner.js')
const { directoriesFor } = await lib('engine-copies.js')
const { contentFingerprint } = await lib('verify.js')
const { createCheckCopy, removeCheckCopy, resetCheckCopy } = await lib('worktree.js')
const { RelayRemote } = await lib('remote.js')

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
const settle = () => new Promise(resolve => setImmediate(resolve))
const until = async (what, said) => {
  for (let i = 0; i < 1500; i += 1) {
    if (await what()) return
    await sleep(20)
  }
  assert.fail(`never: ${said}`)
}

/** A gate on a computer whose memory and CPU load the test sets; the timer never fires, `look` is one second passing. */
function computer({ cores, memoryGb, free = memoryGb, busy = 0 }) {
  const state = { free, busy, total: 0, idle: 0 }
  const gate = new MachineGate({
    machine: { cores, memoryGb },
    freeGb: () => state.free,
    times: () => { state.total += 100; state.idle += 100 * (1 - state.busy); return { total: state.total, idle: state.idle } },
    everyMs: 2 ** 30,
  })
  const look = (seconds) => { for (let i = 0; i < seconds; i += 1) { gate.samples = [...gate.samples, gate.times()].slice(-6); gate.pump() } }
  return { gate, state, look }
}
const ask = (gate, count) => { for (let i = 0; i < count; i += 1) void gate.enter({ command: `c${i}`, project: `p${i}` }) }
const passed = { exitCode: 0 }
const failed = { exitCode: 1, outputTail: 'EADDRINUSE' }

// The gate ----------------------------------------------------------------------------------------------------------
test('the same ten commands: one at a time on 2 cores, two on 4 busy cores, all of them on 32 idle ones', () => {
  const run = (spec) => { const { gate, look } = computer(spec); ask(gate, 10); look(60); const { size } = gate.running; gate.close(); return size }
  assert.equal(run({ cores: 2, memoryGb: 4, busy: 1 }), 1)
  assert.equal(run({ cores: 4, memoryGb: 15.5, busy: 0.95 }), 2)
  assert.equal(run({ cores: 32, memoryGb: 128, busy: 0.1 }), 10)
})

test('short of memory nothing starts beside a running command, and one always runs', () => {
  const { gate, state, look } = computer({ cores: 16, memoryGb: 32, free: 1 })
  ask(gate, 3)
  look(20)
  assert.deepEqual([gate.running.size, gate.waiting[0].why], [1, 'memory'])
  state.free = 20
  look(20)
  assert.equal(gate.running.size, 3)
  gate.close()
})

test('alone in its project: other projects go on beside it, its own does not', async () => {
  const { gate } = computer({ cores: 32, memoryGb: 128 })
  const alone = await gate.enter({ command: 'a', project: 'p', alone: 'project' })
  let own = false
  void gate.enter({ command: 'b', project: 'p' }).then(() => { own = true })
  const other = await gate.enter({ command: 'c', project: 'q' })
  await settle()
  assert.equal(own, false)
  assert.equal(other.beside, 'machine')
  alone.leave()
  await settle()
  assert.equal(own, true)
  gate.close()
})

test('one that fails beside others runs again alone and that run counts; next time it runs alone at once', async () => {
  const { gate } = computer({ cores: 32, memoryGb: 128 })
  const alone = new AloneCommands()
  const beside = await gate.enter({ command: 'other', project: 'p' })
  const seen = []
  const run = () => { seen.push(gate.running.size); return Promise.resolve(seen.length === 1 ? failed : passed) }
  const going = runOnMachine({ gate, alone, project: 'p', command: 'x', run })
  await until(() => gate.waiting.length === 1, 'the second run waits')
  assert.deepEqual(seen, [2])
  beside.leave()
  assert.deepEqual(await going, { exitCode: 0, besideOthers: { exitCode: 1 } })
  assert.deepEqual(seen, [2, 1])
  assert.equal(alone.scopeOf('p', 'x'), 'project')
  gate.close()
})

test('a full disk, a stop by the user and a failure alone are not run again', async () => {
  const { gate } = computer({ cores: 32, memoryGb: 128 })
  const alone = new AloneCommands()
  await gate.enter({ command: 'other', project: 'p' })
  const count = async (record, more = {}) => { let runs = 0; await runOnMachine({ gate, alone, project: 'p', command: 'x', run: async () => { runs += 1; return record }, ...more }); return runs }
  assert.equal(await count(failed, { final: () => true }), 1)
  assert.equal(await count({ exitCode: null, stopped: true }), 1)
  assert.equal(await count({ exitCode: 1, stopped: true }), 1)
  assert.equal(await count(failed, { once: true }), 1)
  gate.close()
})

test('one whose approval went while it waited to run alone is not run, and that is what counts', async () => {
  const { gate } = computer({ cores: 32, memoryGb: 128 })
  const beside = await gate.enter({ command: 'other', project: 'p' })
  const notRun = { exitCode: null, outputTail: '[relay] not run: a script changed' }
  let runs = 0
  const going = runOnMachine({ gate, alone: new AloneCommands(), project: 'p', command: 'x', run: async () => { runs += 1; return runs === 1 ? failed : notRun } })
  await until(() => gate.waiting.length === 1, 'the second run waits')
  beside.leave()
  assert.equal((await going).exitCode, null)
  gate.close()
})

test('the user\'s stop takes a waiting command out of the line, and the runner says it was stopped', async () => {
  const { gate } = computer({ cores: 2, memoryGb: 8 })
  await gate.enter({ command: 'other', project: 'p' })
  const stop = new AbortController()
  let ran = 0
  const going = runOnMachine({ gate, alone: new AloneCommands(), project: 'p', command: 'x', signal: stop.signal, run: async () => { ran += 1; return { exitCode: null, stopped: stop.signal.aborted } } })
  await settle()
  assert.deepEqual([gate.waiting.length, ran], [1, 0])
  stop.abort()
  assert.deepEqual(await going, { exitCode: null, stopped: true })
  assert.deepEqual([gate.waiting.length, ran], [0, 1])
  gate.close()
})

test('the commands that run alone outlive a restart, for a week', () => {
  const path = join(tmp('machine-alone-'), 'alone.json')
  let now = Date.parse('2026-12-26T10:00:00Z')
  new AloneCommands({ path, now: () => now }).add('p', 'x', 'machine')
  const again = new AloneCommands({ path, now: () => now })
  assert.equal(again.scopeOf('p', 'x'), 'machine')
  now += 8 * 24 * 3_600_000
  assert.equal(again.scopeOf('p', 'x'), null)
})

test('the session cap goes by the computer unless one is set, and free memory on macOS counts the pages it can hand out at once', () => {
  const of = (cores, memoryGb) => sessionLimit(0, { cores, memoryGb })
  assert.deepEqual([of(2, 4), of(4, 15.5), of(8, 16), of(32, 128)], [2, 4, 6, 8])
  assert.equal(sessionLimit(3, { cores: 32, memoryGb: 128 }), 3)
  assert.equal(parseVmStat('Mach Virtual Memory Statistics: (page size of 16384 bytes)\nPages free: 65536.\nPages active: 1.\nPages inactive: 65536.\nPages speculative: 65536.\n'), 3)
})

// The engine --------------------------------------------------------------------------------------------------------
test('a command that waited for room is asked again whether it may run', async () => {
  const world = gitWorld({ files: { 'check.mjs': 'process.exit(0)\n' }, document: { features: [{ id: 'F1', title: 'a', verify: 'node check.mjs' }] } })
  // Approving starts the trial before work, which would wait beside this one, or leave a pass this one takes.
  world.engine.baselineVerify = async () => {}
  world.approveAll()
  world.engine.gate = computer({ cores: 2, memoryGb: 8 }).gate
  const other = await world.engine.gate.enter({ command: 'other', project: 'q' })
  const going = world.engine.runCommands(world.local.readChain(world.chainId), ['node check.mjs'])
  await until(() => world.engine.gate.waiting.length === 1, 'it waits')
  assert.equal(world.engine.commandsRunning.size, 0, 'waiting for room is not running')
  write(world.root, 'check.mjs', 'process.exit(0) // changed\n')
  await sleep(1100)
  other.leave()
  const run = (await going).get('node check.mjs')
  assert.equal(run.exitCode, null)
  assert.match(run.outputTail, /not run: a script it runs changed after it was approved/)
})

test('the remote gate takes no room', async () => {
  const world = gitWorld({ document: { features: [{ id: 'F1', title: 'a', verify: 'node -e 0' }] }, config: { requireCommandApproval: false } })
  world.engine.gate.enter = async () => { throw new Error('asked for room') }
  const chain = world.local.readChain(world.chainId)
  assert.equal((await world.engine.runCommands(chain, ['node -e 0'], world.cwd, undefined, undefined, { waitsOnly: true })).get('node -e 0').exitCode, 0)
  await assert.rejects(world.engine.runCommands(chain, ['node -e 0'], world.cwd, undefined, undefined, { fresh: true }), /asked for room/)
})

test('what waits for room when the plugin is unloaded is no answer: not to a plan check, not to a checkpoint', async () => {
  const world = gitWorld({ document: { features: [{ id: 'F1', title: 'a', verify: 'node -e 0' }] }, config: { requireCommandApproval: false } })
  world.engine.gate = computer({ cores: 4, memoryGb: 16 }).gate
  ask(world.engine.gate, 2)
  world.engine.defaultsUnchanged = () => true
  world.engine.planChecksDue = () => ({ key: 'k', commands: ['node -e 1'] })
  const check = world.engine.runPlanChecks(world.chainId)
  await until(() => world.engine.gate.waiting.length === 1, 'the check waits')
  const report = world.engine.verifyFeatures({ agent: world.head, chainId: world.chainId, ids: ['F1'] })
  world.engine.dispose()
  await check
  assert.equal(world.local.readChain(world.chainId).planCheck, undefined)
  assert.equal((await report).code, 'host_stopping')
  assert.equal(world.audit('verify.ran').length, 0)
})

test('the background session cap: 0 goes by the computer, a number is taken as it is', () => {
  const world = gitWorld({})
  const refusalWith = (set, running) => {
    world.engine.config = { ...world.engine.config, maxConcurrentSessions: set }
    world.engine.sessionReservations = running
    return world.engine.capacityRefusal()
  }
  world.engine.gate = computer({ cores: 4, memoryGb: 16 }).gate
  assert.equal(refusalWith(0, 3), null)
  assert.match(refusalWith(0, 4), /超过上限 4（maxConcurrentSessions）/)
  assert.equal(refusalWith(6, 5), null)
})

// relay_lock heavy, over the file several DSH processes share ---------------------------------------------------------
function lockFile(t) {
  const home = tmp('relay-m01-locks-')
  const path = join(home, 'locks.json')
  const clock = { at: Date.parse('2026-12-26T10:00:00Z') }
  const told = []
  /** One DSH: its own gate on the same computer, its own sessions. */
  const dsh = (spec, ...sessions) => {
    const world = computer(spec)
    const claims = new ChainClaims(join(home, 'owners'))
    const locks = new RelayLocks({
      path, now: () => clock.at, gate: world.gate, freeBytes: () => world.state.free * 2 ** 30, owner: () => ({ pid: process.pid, instance: claims.instance }), ownerLive: holderLive,
      alive: id => sessions.includes(id), grant: id => told.push(id), short: id => told.push(`short ${id}`),
    })
    clearInterval(locks.watch)
    t.after(() => { locks.dispose(); claims.releaseAll(); world.gate.close() })
    const request = (sessionId, rest) => ({ sessionId, chainId: 'c', name: 'heavy', scope: 'machine', ...rest })
    /** The watch, for so many seconds. */
    const watch = async (seconds) => { for (let i = 0; i < seconds; i += 2) { clock.at += 2000; locks.look(); await locks.queue } }
    return { ...world, claims, locks, sessions, watch, take: (id, rest) => locks.acquire(request(id, rest)), drop: id => locks.release(request(id)) }
  }
  return { path, clock, told, dsh }
}
const holders = locks => locks.status('c').filter(lock => lock.holder !== null).map(lock => lock.holder).sort()

test('heavy: two DSH processes count each other\'s holders; who waits is told once by its own DSH when there is room', async (t) => {
  const { told, dsh } = lockFile(t)
  const spec = { cores: 4, memoryGb: 16, busy: 0.9 }
  const a = dsh(spec, 'a1', 'a2')
  const b = dsh(spec, 'b1', 'b2')
  assert.equal((await a.take('a1')).held, true)
  assert.equal((await b.take('b1')).held, true, 'two at once on 4 cores')
  const third = await b.take('b2')
  assert.deepEqual([third.held, third.position, third.holder], [false, 1, 'a1'])
  await a.watch(20)
  await b.watch(20)
  assert.deepEqual(told, [], 'the CPU is busy')
  assert.equal(a.gate.heavySessions, 2)
  a.state.busy = 0.1
  // The DSH of the first sees the room and gives the place; the waiter's own tells it.
  await a.watch(20)
  assert.deepEqual(holders(a.locks), ['a1', 'b1', 'b2'])
  await b.watch(2)
  assert.deepEqual(told, ['b2'])
  assert.equal((await b.take('b2')).renewed, true)
  assert.equal((await b.drop('b2')).released, true)
  assert.deepEqual(holders(a.locks), ['a1', 'b1'])
})

test('heavy: the CPU seen before the last holder started says nothing of it', async (t) => {
  const { dsh } = lockFile(t)
  const a = dsh({ cores: 4, memoryGb: 16, busy: 0.1 }, 'a1', 'a2', 'a3', 'a4')
  for (const id of ['a1', 'a2', 'a3', 'a4']) await a.take(id)
  await a.watch(6)
  assert.deepEqual(holders(a.locks), ['a1', 'a2'])
  await a.watch(2)
  assert.deepEqual(holders(a.locks), ['a1', 'a2', 'a3'])
  await a.watch(4)
  assert.deepEqual(holders(a.locks), ['a1', 'a2', 'a3'])
  await a.watch(2)
  assert.deepEqual(holders(a.locks), ['a1', 'a2', 'a3', 'a4'])
})

test('heavy: a holder that is gone gives its place back; a waiter that is gone is passed over; one short of memory is told', async (t) => {
  const { told, dsh } = lockFile(t)
  const a = dsh({ cores: 2, memoryGb: 8, busy: 1 }, 'a1', 'a2', 'a3', 'a4')
  assert.equal((await a.take('a1')).held, true)
  for (const id of ['a2', 'a3']) assert.equal((await a.take(id)).held, false)
  assert.equal((await a.take('a4', { minFreeMemoryGb: 6 })).held, false)
  a.sessions.splice(0, 2)
  await a.watch(2)
  assert.deepEqual([holders(a.locks), told], [['a3'], ['a3']])
  a.state.free = 5
  await a.drop('a3')
  assert.deepEqual([a.locks.status('c'), told], [[], ['a3', 'short a4']])
})

test('heavy: a file of a version with one holder keeps that holder and its line', async (t) => {
  const { path, clock, told, dsh } = lockFile(t)
  const a = dsh({ cores: 4, memoryGb: 16 }, 'a1', 'a2')
  const owner = { pid: process.pid, instance: a.claims.instance }
  writeFileSync(path, JSON.stringify({ version: 1, mail: [], locks: [{ key: 'machine:heavy', name: 'heavy', scope: 'machine', chainId: null, holder: 'a1', holderOwner: owner, takenAt: clock.at, leaseMs: 600_000, expiresAt: clock.at + 600_000, waiters: [{ sessionId: 'a2', owner, leaseMs: 600_000, since: clock.at }] }] }))
  assert.deepEqual(holders(a.locks), ['a1'])
  await a.watch(2)
  assert.deepEqual([holders(a.locks), told], [['a1', 'a2'], ['a2']])
})

test('a lock of another name has one holder on any computer', async (t) => {
  const { dsh } = lockFile(t)
  const a = dsh({ cores: 32, memoryGb: 128 }, 'a1', 'a2')
  assert.equal((await a.take('a1', { name: 'port-3000' })).held, true)
  assert.equal((await a.take('a2', { name: 'port-3000' })).held, false)
  assert.equal((await a.take('a2')).held, true)
})

test('the watch really runs: a waiter gets its place without anybody asking', async (t) => {
  const was = LOCK_WATCH.ms
  LOCK_WATCH.ms = 20
  const told = []
  const { gate, state } = computer({ cores: 2, memoryGb: 8, free: 1 })
  const locks = new RelayLocks({ gate, path: join(tmp('relay-m01-watch-'), 'locks.json'), grant: id => told.push(id) })
  LOCK_WATCH.ms = was
  t.after(() => { locks.dispose(); gate.close() })
  const request = sessionId => ({ sessionId, chainId: 'c', name: 'heavy', scope: 'machine' })
  await locks.acquire(request('one'))
  assert.equal((await locks.acquire(request('two'))).held, false)
  gate.base = 2
  state.free = 8
  await until(() => told.length > 0, 'told')
  assert.deepEqual(told, ['two'])
})

// A final run in copies -----------------------------------------------------------------------------------------------
test('a final run uses copies only on a computer with room, for a run that takes long enough', () => {
  const of = (cores, memoryGb, more = {}) => directoriesFor({ setting: 0, machine: { cores, memoryGb }, freeGiB: 100, commands: 30, expectedMs: 3_600_000, ...more })
  assert.deepEqual([of(2, 4), of(4, 15.5), of(8, 16), of(16, 32), of(32, 128)], [1, 1, 2, 4, 4])
  assert.equal(of(32, 128, { expectedMs: 60_000 }), 1)
  assert.deepEqual([of(32, 128, { freeGiB: -3 }), of(32, 128, { freeGiB: 4 }), of(32, 128, { freeGiB: 6 })], [1, 1, 2])
  assert.equal(of(2, 4, { setting: 3 }), 3)
})

/** A chain whose commands say where they ran; `hold` goes on in the workspace until the copy has run the others. */
async function finalRun(finishCopies, names = ['hold', 'env', 'env2', 'bad', 'good'], { config = {}, prepare = () => {} } = {}) {
  const shared = tmp('copies-ran-')
  const verify = name => name.split('+').map(part => `node check.mjs ${part}`).join(' && ')
  const world = gitWorld({
    files: { '.gitignore': '.relay/\nmade.txt\n', 'code.js': 'broken', 'check.mjs': '' },
    document: { features: names.map(id => ({ id, title: id, verify: verify(id) })) },
    config: { requireHumanAcceptedCoverage: false, requireCommandApproval: false, finishMinFreeGiB: 0, worktreeReserveGiB: 0, finishCopies, ...config },
    before: (root) => {
      writeFileSync(join(root, 'made.txt'), 'A=1\n')
      writeFileSync(join(root, 'check.mjs'), [
        "import { existsSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'",
        `const shared = ${JSON.stringify(shared.replaceAll('\\', '/'))}`,
        `const copy = realpathSync('.') !== realpathSync(${JSON.stringify(root.replaceAll('\\', '/'))})`,
        'const name = process.argv[2]',
        "writeFileSync(`${shared}/${name}-${copy ? 'copy' : 'workspace'}`, '')",
        'const until = Date.now() + 40_000',
        `while (${finishCopies !== 1 && config.verifySandbox !== true} && Date.now() < until && name === 'hold' && !copy && !existsSync(\`\${shared}/${names.at(-1)}-copy\`)) await new Promise(resolve => setTimeout(resolve, 50))`,
        "if (name === 'late' && copy) { await new Promise(resolve => setTimeout(resolve, 3000)); process.exit(1) }",
        "if (name === 'fix') writeFileSync('code.js', 'fixed')",
        "if (name === 'needsfix') process.exit(readFileSync('code.js', 'utf8') === 'fixed' ? 0 : 1)",
        "if (name === 'gen' && copy) writeFileSync('code.js', 'fixed')",
        "process.exit(name === 'bad' || (name.startsWith('env') && !existsSync('made.txt')) ? 1 : 0)",
      ].join('\n'))
    },
  })
  world.engine.gate = computer({ cores: 4, memoryGb: 16 }).gate
  world.engine.copiesPath = join(tmp('copies-note-'), 'check-copies.json')
  world.engine.fingerprints.set(world.chainId, names.map(id => ({ id, title: id })))
  world.local.patchFeatures(world.chainId, names.map(id => ({ id, passes: true, evidence: 'ran', coverage: 'full' })))
  prepare(world)
  const result = await world.engine.finishVerified({ agent: world.head, chainId: world.chainId, evidence: 'all verified' })
  const final = world.audit('verify.final').at(-1)
  return { world, shared, result, runs: final?.detail.runs ?? [], copies: world.audit('verify.copies').at(-1)?.detail, passing: names.map(id => world.feature(id).passes) }
}
const worktrees = cwd => git(cwd, 'worktree', 'list').trim().split('\n').length

test('copies change where commands run, not what the final run finds', async () => {
  const [alone, copied] = await Promise.all([finalRun(1), finalRun(2)])
  assert.deepEqual(copied.passing, [true, true, true, false, true], JSON.stringify([copied.result, copied.runs]))
  assert.deepEqual(copied.passing, alone.passing)
  assert.equal(copied.result.code, alone.result.code)
  const by = Object.fromEntries(copied.runs.map(run => [run.command.split(' ').at(-1), run]))
  assert.equal(by.good.inCopy, true)
  assert.deepEqual([by.env.exitCode, by.env.inCopy, by.env.failedInCopy?.exitCode], [0, undefined, 1], 'what a copy lacks is no failure')
  assert.deepEqual([by.bad.exitCode, by.bad.failedInCopy?.exitCode], [1, 1])
  assert.deepEqual(['good-workspace', 'env-workspace', 'bad-workspace', 'hold-copy'].map(name => existsSync(join(copied.shared, name))), [false, true, true, false])
  assert.equal(copied.copies.directories, 2)
  assert.match(copied.copies.unfit, /^2 commands failed there and passed in the workspace, last: node check\.mjs env2$/)
  assert.equal(alone.copies, undefined)
  await until(() => worktrees(copied.world.cwd) === 1, 'the copy is gone')
  assert.deepEqual(copied.world.engine.notedCopies(), [])
})

test('under the head\'s sandbox the final run stays in the workspace', async () => {
  const { copies } = await finalRun(2, ['hold', 'good'], { config: { verifySandbox: true } })
  assert.equal(copies, undefined)
})

test('a command approved for the workspace runs in a copy of it', async () => {
  const ok = await finalRun(2, ['hold', 'good'], { config: { requireCommandApproval: true }, prepare: world => world.approveAll() })
  assert.equal(ok.result.ok, true, JSON.stringify(ok.result))
  assert.equal(ok.runs.find(run => run.command.endsWith('good')).inCopy, true)
})

test('what fails in a copy after the workspace ran out of commands still runs in the workspace', async () => {
  const late = await finalRun(2, ['hold', 'late'])
  assert.deepEqual(late.passing, [true, true], JSON.stringify(late.result))
  assert.equal(late.runs.find(run => run.command.endsWith('late')).failedInCopy.exitCode, 1)
  assert.equal(late.world.engine.copiesUnfit.size, 0, 'one alone may be a flaky test')
})

test('a command that changes the code of a copy lends its change to no other, nor do its parts count for the next there', async () => {
  const [fix, gen] = await Promise.all([finalRun(2, ['hold', 'fix', 'needsfix', 'good']), finalRun(2, ['hold', 'gen+needsfix', 'needsfix', 'good'])])
  assert.notEqual(fix.result.ok, true, JSON.stringify(fix.result))
  const by = Object.fromEntries(fix.runs.map(run => [run.command.split(' ').at(-1), run]))
  assert.equal(by.needsfix.failedInCopy.exitCode, 1, 'the copy was put back before it')
  assert.equal(by.fix.inCopy, undefined, 'its pass is judged in the workspace')
  assert.equal(readFileSync(join(fix.world.cwd, 'code.js'), 'utf8'), 'fixed')
  assert.deepEqual(gen.passing, [true, false, false, true], JSON.stringify(gen.runs))
})

test('a copy installs dependencies only where commands need no approval, or a human set how many copies', async () => {
  const world = gitWorld({ files: { '.gitignore': '.relay/\nnode_modules/\n', 'package.json': '{}', 'package-lock.json': '{}' } })
  mkdirSync(join(world.cwd, 'node_modules'))
  const gate = { chain: world.local.readChain(world.chainId), store: world.local, document: { features: ['a', 'b'].map(id => ({ id, verify: id, verification: { durationMs: 3_600_000 } })) } }
  world.engine.gate = computer({ cores: 8, memoryGb: 32 }).gate
  const run = async (config) => {
    world.engine.config = { ...world.engine.config, finishMinFreeGiB: 0, worktreeReserveGiB: 0, ...config }
    world.engine.copiesUnfit.clear()
    const installed = []
    let tried = false
    world.engine.copySpace = async () => 100
    const drop = world.engine.dropCopy
    world.engine.dropCopy = async function (...args) { tried = true; return drop.apply(this, args) }
    world.engine.runCommand = async (command) => { installed.push(command); return { command, exitCode: 1 } }
    world.engine.runCommands = async (_, [command]) => {
      await until(() => tried, 'the copy was given up')
      return new Map([[command, { command, exitCode: 0 }]])
    }
    await world.engine.runFinalCommands(gate, ['a', 'b'], { progress: () => {}, reuse: {}, fingerprint: contentFingerprint(world.cwd, world.local.truthDir), clean: true })
    world.engine.dropCopy = drop
    return [installed, world.audit('verify.copies').at(-1).detail.unfit]
  }
  const [none, why] = await run({ requireCommandApproval: true, finishCopies: 0 })
  assert.deepEqual(none, [])
  assert.match(why, /needs "npm ci", which no human approved; finishCopies set to 2 or more/)
  assert.deepEqual((await run({ requireCommandApproval: true, finishCopies: 2 }))[0], ['npm ci'])
  assert.deepEqual((await run({ requireCommandApproval: false, finishCopies: 0 }))[0], ['npm ci'])
})

test('a copy goes where the settings put worktrees, with the directories they link in; its removal leaves those', async () => {
  const world = gitWorld({ files: { '.gitignore': '.relay/\nbig/\n' } })
  write(world.cwd, 'big/one.txt', 'x')
  const place = tmp('relay-m01-place-')
  const { path } = await createCheckCopy({ cwd: world.cwd, chainId: world.chainId, number: 1, worktreeRoot: place, symlinkDirectories: ['big'], install: async () => ({ exitCode: 0 }) })
  assert.equal(realpathSync.native(join(path, '..')).toLowerCase(), realpathSync.native(place).toLowerCase())
  assert.equal(readFileSync(join(path, 'big/one.txt'), 'utf8'), 'x')
  await world.engine.dropCopy(world.cwd, path)
  assert.deepEqual([existsSync(path), existsSync(join(world.cwd, 'big/one.txt'))], [false, true])
})

test('the copies a plugin that is gone left are removed by the next one, also one whose removal was cut off; those of a live DSH stay', async (t) => {
  const world = gitWorld({})
  const paths = []
  for (const number of [1, 2, 3]) paths.push((await createCheckCopy({ cwd: world.cwd, chainId: world.chainId, number, install: async () => ({ exitCode: 0 }) })).path)
  renameSync(paths[1], `${paths[1]}.removing-1`)
  const other = tmp('not-a-copy-')
  const live = new ChainClaims(join(tmp('relay-m01-owners-'), 'owners'))
  t.after(() => live.releaseAll())
  const owner = { pid: process.pid, instance: 'gone' }
  world.engine.copiesPath = join(tmp('copies-note-'), 'check-copies.json')
  await world.engine.noteCopies(() => [
    ...[paths[0], paths[1], other].map(path => ({ cwd: world.cwd, path, owner })),
    { cwd: world.cwd, path: paths[2], owner: { pid: process.pid, instance: live.instance } },
  ])
  world.engine.sweepCopies()
  await world.engine.copiesSwept
  assert.deepEqual([...paths, `${paths[1]}.removing-1`, other].map(path => existsSync(path)), [false, false, true, false, true])
  assert.deepEqual(world.engine.notedCopies().map(item => item.path), [paths[2]])
})

test('the pane says what this computer carries, what a verify command waits for, and in how many directories a final run goes on', () => {
  const machine = { cores: 4, memoryGb: 15.5, sessionLimit: 4, sessionLimitAuto: true, running: [{}, {}], waiting: [{ waitsFor: 'cpu' }] }
  const names = ['rpMachineText', 'rpMachineWaitText', 'rpDirectories', 'rpSettingsPage', 'ALL_STRINGS_EN']
  const zh = loadClient(names, { lookup: () => undefined })
  assert.equal(zh.rpMachineText(machine), '本机 4 核 · 15.5 GB 内存 · 后台会话上限 4（自动） · 验证命令在跑 2 条、在等 1 条')
  assert.match(zh.rpMachineText({ ...machine, sessionLimit: 6, sessionLimitAuto: undefined }), /上限 6 ·/)
  assert.equal(zh.rpMachineWaitText(machine), '整机在跑 2 条验证命令，1 条在等：CPU 有余量')
  assert.equal(zh.rpMachineWaitText({ ...machine, waiting: [] }), null)
  assert.deepEqual([zh.rpDirectories({ directories: 3 }), zh.rpDirectories({ directories: 1 }), zh.rpDirectories(null)], [' · 3 个目录同时跑', '', ''])
  assert.match(JSON.stringify(zh.rpSettingsPage({ machine })), /本机 4 核/)
  assert.doesNotMatch(JSON.stringify(zh.rpSettingsPage({})), /本机/, 'a host that does not say shows no line')
  const strings = zh.ALL_STRINGS_EN
  const en = loadClient(names, { lookup: key => strings[key] })
  assert.equal(en.rpMachineWaitText(machine), 'Verify commands on this computer: 2 running, 1 waiting for free CPU')
})

test('the panel is given this computer beside the chains', () => {
  const world = gitWorld({})
  const { machine } = new RelayRemote(world.engine).listChains()
  assert.deepEqual([machine.cores, machine.sessionLimit, machine.running, machine.waiting], [world.engine.gate.machine.cores, world.engine.machineView().sessionLimit, [], []])
})

// What the reviews of the ports found ----------------------------------------------------------------------------------
const ME = ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid']
const sh = git

test('a copy whose .git a command deleted is given up: the repository around it is left alone', async () => {
  const outer = tmp('copy-outer-')
  sh(outer, 'init', '-q')
  writeFileSync(join(outer, 'mine.txt'), 'committed')
  sh(outer, 'add', 'mine.txt')
  sh(outer, ...ME, 'commit', '-q', '-m', 'mine')
  writeFileSync(join(outer, 'mine.txt'), 'not committed')
  writeFileSync(join(outer, 'new.txt'), 'untracked')
  mkdirSync(join(outer, 'copy'))
  assert.equal(await resetCheckCopy(join(outer, 'copy')), false)
  assert.deepEqual([readFileSync(join(outer, 'mine.txt'), 'utf8'), existsSync(join(outer, 'new.txt'))], ['not committed', true])
})

test('no copy without the submodules or the local settings the workspace has; .worktreeinclude brings the settings', async () => {
  const w = gitWorld({ config: { requireCommandApproval: false } })
  const make = () => createCheckCopy({ cwd: w.cwd, chainId: w.chainId, number: 7, install: async () => ({ exitCode: 0 }) })
  writeFileSync(join(w.cwd, '.gitignore'), '.relay/\n.env*\n*.local.json\nsecret/\nnode_modules/\n')
  for (const folder of ['.tool', 'app', 'secret', 'node_modules/a']) mkdirSync(join(w.cwd, folder), { recursive: true })
  for (const file of ['.tool/x.local.json', 'app/.env.test', 'secret/.env', 'node_modules/a/.env']) writeFileSync(join(w.cwd, file), 'x')
  for (const file of ['.tool/kept', 'app/code.js']) writeFileSync(join(w.cwd, file), '')
  sh(w.cwd, 'add', '.gitignore', '.tool/kept', 'app/code.js')
  sh(w.cwd, ...ME, 'commit', '-q', '-m', 'app')
  await assert.rejects(make(), /^Error: it lacks app\/\.env\.test, secret\/\.env, which git ignores; name them in \.worktreeinclude to use copies$/)
  assert.equal(sh(w.cwd, 'worktree', 'list').trim().split('\n').length, 1, 'nothing of it stays')
  writeFileSync(join(w.cwd, '.worktreeinclude'), 'app/.env.test\nsecret/.env\n')
  const { path } = await make()
  assert.equal(existsSync(join(path, 'app/.env.test')), true)
  await removeCheckCopy({ cwd: w.cwd, path })
  sh(w.cwd, 'update-index', '--add', '--cacheinfo', `160000,${sh(w.cwd, 'rev-parse', 'HEAD').trim()},sub`)
  await assert.rejects(make(), /has submodules/)
})

test('making and removing a copy runs no hook of the project, and forgets no other worktree', async () => {
  const w = gitWorld({ config: { requireCommandApproval: false } })
  mkdirSync(join(w.cwd, 'hooks'))
  const mark = join(tmp('copy-hook-'), 'ran').replaceAll('\\', '/')
  writeFileSync(join(w.cwd, 'hooks/post-checkout'), `#!/bin/sh\necho ran > '${mark}'\n`, { mode: 0o755 })
  sh(w.cwd, 'config', 'core.hooksPath', join(w.cwd, 'hooks').replaceAll('\\', '/'))
  const away = join(tmp('copy-away-'), 'tree')
  sh(w.cwd, '-c', 'core.hooksPath=/dev/null', 'worktree', 'add', '-q', '--detach', away, 'HEAD')
  renameSync(away, `${away}-unplugged`)
  const { path } = await createCheckCopy({ cwd: w.cwd, chainId: w.chainId, number: 8, install: async () => ({ exitCode: 0 }) })
  assert.equal(existsSync(mark), false)
  await removeCheckCopy({ cwd: w.cwd, path })
  await removeCheckCopy({ cwd: w.cwd, path })
  assert.equal(existsSync(path), false)
  assert.equal(sh(w.cwd, 'worktree', 'list').trim().split('\n').length, 2, 'the one on a drive that is away stays known')
})

test('a copy that holds another script than the workspace leaves its command to the workspace', async () => {
  const w = gitWorld({ config: { requireCommandApproval: false } })
  mkdirSync(join(w.cwd, '.relay'), { recursive: true })
  const script = join(w.cwd, '.relay/check.mjs')
  writeFileSync(script, 'process.exit(0)')
  sh(w.cwd, 'add', '-f', '.relay/check.mjs')
  sh(w.cwd, ...ME, 'commit', '-q', '-m', 'check')
  writeFileSync(script, 'process.exit(1) // stricter, not committed')
  const { chain, store } = w.engine.findChain(w.chainId)
  w.engine.config = { ...w.engine.config, finishCopies: 2, finishMinFreeGiB: 0, worktreeReserveGiB: 0 }
  w.engine.gate = computer({ cores: 4, memoryGb: 16 }).gate
  let first
  const run = w.engine.runCommands
  w.engine.runCommands = async function held(...args) {
    if (args[1][0] === 'node -e 1') await new Promise((resolve) => { first = resolve; setTimeout(resolve, 60_000).unref() })
    if (args[1][0] === 'node -e 2') first()
    return run.apply(this, args)
  }
  const { contentFingerprint } = await import('../../lib/verify.js')
  const ran = await w.engine.runFinalCommands({ chain, store, document: { features: [] } }, ['node -e 1', 'node .relay/check.mjs', 'node -e 2'], { progress: () => {}, reuse: { fingerprint: () => contentFingerprint(w.cwd, store.truthDir), onDone: () => {} }, fingerprint: contentFingerprint(w.cwd, store.truthDir), clean: true })
  const of = command => [ran.get(command).exitCode, ran.get(command).inCopy === true]
  assert.deepEqual([of('node -e 2'), of('node .relay/check.mjs')], [[0, true], [1, false]])
})

test('a command that was not run is no verdict, and none that passed alone', async () => {
  const { preconditionFailed } = await import('../../lib/verify.js')
  const refused = { exitCode: null, timedOut: false, outputTail: '[relay] not run: a script it runs changed after it was approved (check.mjs); a human approves it again' }
  assert.deepEqual([refused, { ...refused, outputTail: '[relay] not run: the command has a line break' }, { ...refused, exitCode: 1 }, { ...refused, stoppedEarly: true }].map(run => preconditionFailed(run)), [true, false, false, false])
  const gate = computer({ cores: 4, memoryGb: 16 }).gate
  const other = await gate.enter({ command: 'other', project: 'q' })
  const added = []
  const answers = [{ exitCode: 1 }, refused]
  const going = runOnMachine({ gate, alone: { scopeOf: () => null, add: (...args) => added.push(args) }, project: 'p', command: 'x', run: async () => answers.shift() })
  await new Promise(resolve => setImmediate(resolve))
  other.leave()
  assert.equal((await going).exitCode, null)
  assert.deepEqual(added, [])
})

test('a verifyFull that was not run as its approval no longer held is said so: no failure to change or waive', () => {
  const w = gitWorld({ document: { features: [{ id: 'F1', title: 'a', verify: 'node -e 1' }] }, config: { requireCommandApproval: false } })
  w.engine.fingerprints.set(w.chainId, [{ id: 'F1', title: 'a' }])
  w.engine.findChain(w.chainId).store.patchFeatures(w.chainId, [{ id: 'F1', passes: true, evidence: 'ran', coverage: 'full' }])
  const refused = { command: 'node full.mjs', exitCode: null, timedOut: false, outputTail: '[relay] not run: a script it runs changed after it was approved (full.mjs); a human approves it again' }
  const result = w.engine.finish({ agent: w.head, chainId: w.chainId, evidence: 'x', finalRun: { runs: new Map([['node -e 1', { command: 'node -e 1', exitCode: 0 }]]), full: refused, flaky: [] } })
  assert.deepEqual(result.blockers?.map(blocker => blocker.kind), ['precondition'], JSON.stringify(result))
  assert.match(result.blockers[0].message, /^verifyFull was not run and judged nothing \(a script it runs changed/)
})

test('a script changed in the workspace while a copy ran it is not taken as passed by a later final run', async () => {
  const { scriptsDigest } = await lib('verify.js')
  let before
  let ran
  const { world, runs } = await finalRun(2, ['hold', 'good'], { prepare: (made) => {
    before = scriptsDigest('node check.mjs good', made.cwd)
    const run = made.engine.runCommands
    made.engine.runCommands = async function late(...args) {
      const done = await run.apply(this, args)
      if (args[1][0].endsWith('good')) writeFileSync(join(made.cwd, 'check.mjs'), 'process.exit(1)')
      return done
    }
    const all = made.engine.runFinalCommands
    made.engine.runFinalCommands = async function kept(...args) { return (ran = await all.apply(this, args)) }
  } })
  assert.equal(runs.find(run => run.command.endsWith('good')).inCopy, true)
  assert.notEqual(scriptsDigest('node check.mjs good', world.cwd), before)
  assert.equal(ran.get('node check.mjs good').scripts, before)
})
