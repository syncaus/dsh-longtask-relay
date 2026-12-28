// F03: cancellation of verify runs is reliable: a stopped report judges nothing (not from a cached pass, not from the
// shared-parts shortcut), and a run under verifySandbox whose abort or backstop arrives while shell.execute is still
// starting is terminated as soon as it resolves, leaving no running entry and no timer behind.
import { gitWorld as baseWorld, tmp, write } from './verify-world.mjs'
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'

const lib = name => import(new URL(`../../lib/${name}`, import.meta.url).href)
const { runVerifyCommand, stopVerifyRuns, gateSegments } = await lib('verify.js')

const tick = (ms = 0) => new Promise(resolve => (ms > 0 ? setTimeout(resolve, ms) : setImmediate(resolve)))
async function until(check, what, ms = 15000) {
  for (const at = Date.now(); Date.now() - at < ms;) {
    if (check()) return
    await tick(10)
  }
  assert.fail(`timed out waiting for ${what}`)
}

test('F03: runCommands checks the signal at the start of every command and returns stopped records, never a pass', async () => {
  const marker = join(tmp('relay-f03-loop-'), 'ran.txt')
  const met = `node -e "require('fs').appendFileSync('${marker.replaceAll('\\', '/')}', 'ran\\n')" F03LOOP`
  const world = baseWorld({ files: { '.gitignore': '.relay/\n' }, config: { requireHumanAcceptedCoverage: false, requireCommandApproval: false } })
  const chain = world.local.readChain(world.chainId)
  // Sanity: the command really runs without a stop (the marker is written once).
  const ok = await world.engine.runCommand(met, { cwd: world.cwd, timeoutMs: 30000 })
  assert.equal(ok.exitCode, 0, ok.outputTail)
  assert.equal(existsSync(marker), true)
  // A signal aborted before the call: every command is a stopped record with no verdict, and nothing ran again.
  // The check sits at the top of every loop turn: no progress callback, no approval lookup, no fingerprint work.
  const abort = new AbortController()
  abort.abort()
  let fingerprinted = 0
  const realFingerprint = world.engine.verifyCommandFingerprint
  world.engine.verifyCommandFingerprint = async (...args) => {
    fingerprinted += 1
    return realFingerprint.call(world.engine, ...args)
  }
  const announced = []
  let stopped
  try {
    stopped = await world.engine.runCommands(chain, [met, 'node -e "process.exit(0)" F03LOOP2'], world.cwd, step => announced.push(step.command), undefined, { signal: abort.signal })
  } finally {
    world.engine.verifyCommandFingerprint = realFingerprint
  }
  assert.equal(stopped.size, 2)
  assert.equal(announced.length, 0, 'a stopped call announces no command as started')
  assert.equal(fingerprinted, 0, 'a stopped call computes no fingerprint')
  for (const command of [met, 'node -e "process.exit(0)" F03LOOP2']) {
    const run = stopped.get(command)
    assert.equal(run.stopped, true, JSON.stringify(run))
    assert.equal(run.exitCode, null, 'a stopped run is no verdict, not a pass')
    assert.equal(run.command, command)
  }
  assert.equal(existsSync(marker), true)
  assert.equal((await import('node:fs')).readFileSync(marker, 'utf8').split('\n').filter(Boolean).length, 1, 'the aborted call ran nothing')
  // The control run without a stop still passes.
  const control = await world.engine.runCommands(chain, ['node -e "process.exit(0)" F03LOOP2'], world.cwd)
  assert.equal(control.get('node -e "process.exit(0)" F03LOOP2').exitCode, 0, JSON.stringify(control.get('node -e "process.exit(0)" F03LOOP2')))
})

test('F03: a result-cache hit and the all-parts-passed shortcut return stopped/exitCode null when the signal aborts first', async () => {
  const command = 'node -e "process.exit(0)" F03CACHE'
  const world = baseWorld({
    files: { '.gitignore': '.relay/\n', 'src/a.js': 'ok\n' },
    document: { features: [{ id: 'F1', title: 'one', verify: command, files: ['src'] }] },
    config: { requireHumanAcceptedCoverage: false, requireCommandApproval: false },
  })
  const chain = world.local.readChain(world.chainId)
  world.engine.verifyResultCache.clear()
  // A real passing run caches its result under the complete fingerprint of this worktree.
  const first = (await world.engine.runCommands(chain, [command], world.cwd)).get(command)
  assert.equal(first.exitCode, 0, first.outputTail)
  assert.equal(world.engine.verifyResultCache.size, 1)
  const cachedKey = [...world.engine.verifyResultCache.keys()][0]

  // Abort while the cache key's fingerprint is being computed: the cached pass exists for this content, yet the stopped
  // report must take none of it.
  const stopCache = new AbortController()
  const realFingerprint = world.engine.verifyCommandFingerprint
  world.engine.verifyCommandFingerprint = async (...args) => {
    const value = await realFingerprint.call(world.engine, ...args)
    stopCache.abort()
    return value
  }
  let cached
  try {
    cached = (await world.engine.runCommands(chain, [command], world.cwd, undefined, undefined, { signal: stopCache.signal })).get(command)
  } finally {
    world.engine.verifyCommandFingerprint = realFingerprint
  }
  assert.equal(cached.stopped, true, JSON.stringify(cached))
  assert.equal(cached.exitCode, null, 'a cached pass is not a pass for a stopped report')
  assert.equal(cached.reused, undefined, 'the cached run was not reused')
  assert.ok(world.engine.verifyResultCache.has(cachedKey), 'the cached pass itself stays')
  // Without the stop the cached pass is still reused.
  const reused = (await world.engine.runCommands(chain, [command], world.cwd)).get(command)
  assert.equal(reused.exitCode, 0)
  assert.equal(reused.reused, true)

  // The shared-parts shortcut: every part already passed on this code.
  const joined = 'node -e "process.exit(0)" F03PART1 && node -e "process.exit(0)" F03PART2'
  const parts = gateSegments(joined)
  assert.notEqual(parts, null, 'the command is made of two separable parts')
  const contentFp = 'same-content-fingerprint'
  const stopParts = new AbortController()
  const reuse = {
    passed: new Set(parts),
    at: contentFp,
    fingerprint: async () => {
      stopParts.abort()
      return contentFp
    },
  }
  const shortcut = (await world.engine.runCommands(chain, [joined], world.cwd, undefined, reuse, { signal: stopParts.signal, fresh: true })).get(joined)
  assert.equal(shortcut.stopped, true, JSON.stringify(shortcut))
  assert.equal(shortcut.exitCode, null, 'all parts passed is not a pass for a stopped report')
  assert.equal(shortcut.reusedParts, undefined, 'the shortcut was not taken')
  assert.ok(parts.every(part => reuse.passed.has(part)))
})

test('F03: verifyFeatures returns verify_stopped for a stopped report and records no feature as passing', async () => {
  const command = 'node -e "process.exit(0)" F03FEATURE'
  const world = baseWorld({
    files: { '.gitignore': '.relay/\n', 'src/a.js': 'ok\n' },
    document: { features: [{ id: 'F1', title: 'one', verify: command, files: ['src'] }] },
    config: { requireHumanAcceptedCoverage: false, requireCommandApproval: false },
  })
  const chain = world.local.readChain(world.chainId)
  // First report passes and fills the result cache.
  world.engine.verifyResultCache.clear()
  const passed = await world.engine.verifyFeatures({ agent: world.head, chainId: world.chainId, ids: ['F1'] })
  assert.equal(passed.ok, true, JSON.stringify(passed))
  assert.equal(passed.verified?.get('F1')?.exitCode, 0)
  assert.equal(world.engine.verifyResultCache.size, 1, 'the passing run is cached')

  // Second report: the signal aborts while the cached pass's fingerprint is computed.
  const stop = new AbortController()
  const realFingerprint = world.engine.verifyCommandFingerprint
  world.engine.verifyCommandFingerprint = async (...args) => {
    const value = await realFingerprint.call(world.engine, ...args)
    stop.abort()
    return value
  }
  let stopped
  try {
    stopped = await world.engine.verifyFeatures({ agent: world.head, chainId: world.chainId, ids: ['F1'], signal: stop.signal })
  } finally {
    world.engine.verifyCommandFingerprint = realFingerprint
  }
  assert.equal(stopped.ok, false, JSON.stringify(stopped))
  assert.equal(stopped.code, 'verify_stopped', JSON.stringify(stopped))
  assert.equal(stopped.verified, undefined, 'no verified map is returned for a stopped report')
  assert.equal(world.local.readFeatures(world.chainId).features.find(item => item.id === 'F1').passes, false, 'F1 is not recorded as passing')
  assert.equal(world.engine.verifyResultCache.size, 1, 'the stopped report cached nothing')
  assert.equal(world.audit('verify.stopped').length, 1, 'the stop is audited')
  assert.equal(world.audit('verify.ran').length, 1, 'no verify.ran record was added for the stopped report')

  // A report aborted before its turn (loop start) is stopped the same way and records no pass either.
  const before = new AbortController()
  before.abort()
  const early = await world.engine.verifyFeatures({ agent: world.head, chainId: world.chainId, ids: ['F1'], signal: before.signal })
  assert.equal(early.ok, false, JSON.stringify(early))
  assert.equal(early.code, 'verify_stopped', JSON.stringify(early))
  assert.equal(early.verified, undefined)
  assert.equal(world.local.readFeatures(world.chainId).features.find(item => item.id === 'F1').passes, false)
  assert.equal(world.engine.verifyResultCache.size, 1)
  assert.equal(world.audit('verify.stopped').length, 2)
  assert.equal(world.audit('verify.ran').length, 1)
})

test('F03: verifySandbox abort while shell.execute is still starting terminates the execution once it resolves and leaves no running entry', async () => {
  const dir = tmp('relay-f03-sandbox-')
  const stop = new AbortController()
  let resolveExecute
  let executeStarted = false
  let resolveResult
  const result = new Promise(resolve => { resolveResult = resolve })
  const execution = {
    kills: 0,
    kill() { this.kills += 1 },
    result: () => result,
  }
  const sandbox = {
    policy: { additionalWritableRoots: [] },
    shell: {
      program: { dialect: 'pwsh' },
      resolve: spec => spec,
      execute: () => {
        executeStarted = true
        return new Promise(resolve => { resolveExecute = () => resolve(execution) })
      },
    },
  }
  const pending = runVerifyCommand('echo F03SANDBOX', { cwd: dir, timeoutMs: 30_000, sandbox, signal: stop.signal })
  await until(() => executeStarted, 'sandbox.shell.execute to be called')
  stop.abort()
  await tick()
  assert.equal(execution.kills, 0, 'the execution does not exist yet, so the abort cannot reach it yet')
  resolveExecute()
  await until(() => execution.kills === 1, 'the execution to be terminated once it resolves')
  // No leaked running entry: while its result is still pending, stopVerifyRuns must not find it among the running ones.
  stopVerifyRuns()
  assert.equal(execution.kills, 1, 'the aborted execution was never left among the running ones')
  resolveResult({ exitCode: null, signal: null, timedOut: false, aborted: true, stdout: { text: '' }, stderr: { text: '' } })
  const run = await pending
  assert.equal(execution.kills, 1, 'the execution is terminated as soon as it resolves')
  assert.equal(run.stopped, true, JSON.stringify(run))
  assert.equal(run.exitCode, null, 'a stopped sandboxed run is no verdict')
  assert.match(run.outputTail, /被停止，未判定/)
  // No leaked time limit timer: wait past a short limit; nothing may kill it again.
  await tick(120)
  assert.equal(execution.kills, 1)
})

test('F03: a backstop that fires before shell.execute resolves terminates the late execution and leaves no running entry or timer', async (t) => {
  const dir = tmp('relay-f03-backstop-')
  let executeStarted = false
  let resolveExecute
  let resultResolve
  let markStarted
  const started = new Promise(resolve => { markStarted = resolve })
  const result = new Promise(resolve => { resultResolve = resolve })
  const execution = {
    kills: 0,
    kill() { this.kills += 1 },
    result: () => result,
  }
  const sandbox = {
    policy: { additionalWritableRoots: [] },
    shell: {
      program: { dialect: 'pwsh' },
      resolve: spec => spec,
      execute: () => {
        executeStarted = true
        markStarted()
        return new Promise(resolve => { resolveExecute = () => resolve(execution) })
      },
    },
  }
  t.mock.timers.enable({ apis: ['setTimeout'] })
  try {
    const timeoutMs = 50
    const pending = runVerifyCommand('echo F03BACKSTOP', { cwd: dir, timeoutMs, sandbox })
    await started
    assert.equal(executeStarted, true)
    // The backstop (timeoutMs + 10 s) fires while shell.execute has not resolved yet.
    t.mock.timers.tick(timeoutMs + 10_000)
    const run = await pending
    assert.equal(run.exitCode, null, JSON.stringify(run))
    assert.match(run.outputTail, /no exit reported/)
    // The execution resolves late: it is terminated at once, never noted as running, and starts no timer.
    resolveExecute()
    await tick()
    await tick()
    assert.equal(execution.kills, 1, 'the late execution was terminated')
    stopVerifyRuns()
    assert.equal(execution.kills, 1, 'it was never left among the running ones')
    t.mock.timers.tick(120_000)
    assert.equal(execution.kills, 1, 'no timer (time limit or backstop) remains to touch it')
    resultResolve({ exitCode: 0, signal: null, timedOut: false, aborted: false, stdout: { text: '' }, stderr: { text: '' } })
    await tick()
    assert.equal(execution.kills, 1)
  } finally {
    t.mock.timers.reset()
  }
})

test('M1: a stop arriving while HEAD is being looked up never spawns the verify command', async () => {
  const dir = tmp('relay-f03-head-')
  const stop = new AbortController()
  let spawned = 0
  let executed = 0
  const result = await runVerifyCommand('echo SHOULD_NOT_RUN', {
    cwd: dir,
    timeoutMs: 30_000,
    signal: stop.signal,
    gitHead: async () => { stop.abort(); return null },
    subprocess: { spawn: () => { spawned += 1; throw new Error('must not start after abort') } },
    shellArgv: null,
    pwsh: 'C:/not-used/pwsh.exe',
  })
  assert.equal(spawned, 0, 'nothing was spawned after the abort during HEAD lookup')
  assert.equal(executed, 0)
  assert.equal(result.stopped, true)
  assert.equal(result.exitCode, null)
  assert.match(result.outputTail, /not started/)

  // The sandboxed path also checks the stop before calling the host shell.
  let sandboxCalls = 0
  const stopSandbox = new AbortController()
  const sandbox = {
    shell: { program: { dialect: 'bash' }, resolve: input => input, execute: async () => { sandboxCalls += 1; throw new Error('must not execute') } },
    policy: {},
  }
  const sandResult = await runVerifyCommand('echo SHOULD_NOT_RUN', {
    cwd: dir,
    timeoutMs: 30_000,
    signal: stopSandbox.signal,
    gitHead: async () => { stopSandbox.abort(); return null },
    sandbox,
  })
  assert.equal(sandboxCalls, 0, 'shell.execute is not called after the abort during HEAD lookup')
  assert.equal(sandResult.stopped, true)
  assert.equal(sandResult.exitCode, null)
})
