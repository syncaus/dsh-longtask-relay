// F01: final passes, copies and the verify result cache share one complete content fingerprint (ignored file metadata
// included, ignored run outputs and the truth directory left out), and final passes belong to the execution environment
// (verifySandbox, the resolved shell, the values verifyPassEnv lets through).
import { gitWorld as baseWorld, tmp, write } from './verify-world.mjs'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'

const lib = name => import(new URL(`../../lib/${name}`, import.meta.url).href)
const { completeContentFingerprint, completeContentFingerprintAsync, completeContentMapAsync, contentFingerprint, ignoredFingerprintOf, isRunOutput } = await lib('verify.js')
const { MachineGate } = await lib('machine.js')
const { RelayEngine } = await lib('engine.js')

const slash = path => path.split('\\').join('/')
const flags = new Map()
function flagged(tag) {
  if (!flags.has(tag)) flags.set(tag, join(tmp('relay-f01-flag-'), `${tag}.flag`))
  const file = flags.get(tag)
  return { file, command: `node -e "process.exit(require('fs').existsSync('${slash(file)}')?1:0)" ${tag}` }
}

/** A fresh engine over the same host, store and home: what a plugin reload gives (a new RelayEngine, nothing in memory). */
function reloadEngine(world, configOverrides = {}) {
  const home = tmp('relay-f01-reload-')
  const services = world.services
  const ctx = { logger: { warn: () => {} }, get: name => services[name] }
  const config = { ...world.engine.config, ...configOverrides }
  const engine = new RelayEngine(ctx, config, { chainIndex: world.engine.chainIndex, trashIndex: world.engine.trashIndex, fingerprints: world.engine.fingerprints, seals: world.engine.seals })
  // The reloaded plugin is the same relayd: it holds the claims of the one it replaced.
  engine.claims = world.engine.claims
  engine.attach(world.local)
  engine.members.set('session-old', { chainId: world.chainId, truthDir: world.local.truthDir })
  engine.remember(world.local.readChain(world.chainId), world.local)
  const ran = []
  const real = engine.runCommand
  engine.runCommand = (command, options) => { ran.push(command); return real.call(engine, command, options) }
  return { engine, ran }
}

test('F01: the complete content fingerprint sees ignored inputs, leaves out ignored run outputs and the truth directory, sync equals async', async () => {
  const world = baseWorld({
    files: { '.gitignore': '.relay/\n.env\nignored.txt\ngen/\nscreens/\n' },
    config: { requireHumanAcceptedCoverage: false },
  })
  const truth = world.local.truthDir
  write(world.root, '.env', 'A=1\n')
  write(world.root, 'ignored.txt', 'one\n')
  write(world.root, 'gen/out.js', 'built 1\n')
  // DSH #6 S2: a tracked run output is read by tests (a snapshot, an icon) and counts; an ignored one does not.
  mkdirSync(join(world.root, 'shots'), { recursive: true })
  write(world.root, 'shots/shot.png', 'png-one')
  world.commit('shots')
  assert.equal(isRunOutput('shots/shot.png'), true)
  assert.equal(isRunOutput('.env'), false)
  const sync = () => completeContentFingerprint(world.cwd, truth)
  const both = async () => {
    const value = sync()
    assert.equal(typeof value, 'string')
    assert.equal(await completeContentFingerprintAsync(world.cwd, truth), value, 'sync and async agree')
    return value
  }
  const first = await both()
  writeFileSync(join(world.root, '.env'), 'A=2\n')
  const envChanged = await both()
  assert.notEqual(envChanged, first, 'an ignored .env input counts')
  writeFileSync(join(world.root, 'gen/out.js'), 'built 2\n')
  assert.notEqual(await both(), envChanged, 'ignored generated code counts')
  const tracked = await both()
  writeFileSync(join(world.root, 'shots/shot.png'), 'png-two')
  const beforeOutputs = await both()
  assert.notEqual(beforeOutputs, tracked, 'a tracked run output counts')
  write(world.root, 'screens/ignored.png', 'png-ignored')
  assert.equal(await both(), beforeOutputs, 'an ignored run output does not move the complete fingerprint')
  // The truth directory is left out.
  write(world.root, '.relay/written-by-the-chain.txt', 'a record\n')
  assert.equal(await both(), beforeOutputs, 'the truth directory is left out')
  // The ignored part alone moves only when an ignored input moves.
  const ignoredBefore = ignoredFingerprintOf(await completeContentMapAsync(world.cwd, truth))
  write(world.root, 'src/new.js', '1\n')
  assert.equal(ignoredFingerprintOf(await completeContentMapAsync(world.cwd, truth)), ignoredBefore, 'tracked code is not an ignored input')
  writeFileSync(join(world.root, '.env'), 'A=3\n')
  assert.notEqual(ignoredFingerprintOf(await completeContentMapAsync(world.cwd, truth)), ignoredBefore, 'an ignored change moves the ignored part')
  assert.notEqual(await both(), beforeOutputs)
  // The tracked/untracked content fingerprint stays as it was: it never included ignored files.
  assert.notEqual(contentFingerprint(world.cwd, truth), null)
})

test('F01: the verify result cache is keyed by the complete content fingerprint and the execution environment', async () => {
  const command = 'node -e "process.exit(0)" F01CACHE'
  const world = baseWorld({
    files: { 'src/a.js': 'ok\n', '.gitignore': '.relay/\n.env\n' },
    document: { features: [{ id: 'F1', title: 'one', verify: command, files: ['src'] }] },
    config: { requireHumanAcceptedCoverage: false, requireCommandApproval: false, verifyPassEnv: ['RELAY_F01_PASS_TOKEN'] },
  })
  const before = process.env.RELAY_F01_PASS_TOKEN
  process.env.RELAY_F01_PASS_TOKEN = 'one'
  try {
    write(world.root, '.env', 'A=1\n')
    // The trial run a checkpoint schedules, over and dropped from the cache: what is measured runs for real.
    await world.engine.verifyIdle(world.chainId)
    world.engine.verifyResultCache.clear()
    world.ran.length = 0
    const chain = world.local.readChain(world.chainId)
    const runsOf = () => world.ran.filter(item => item === command).length
    const once = async (label) => {
      const beforeRan = runsOf()
      const result = (await world.engine.runCommands(chain, [command], world.cwd)).get(command)
      const ran = runsOf() - beforeRan
      assert.equal(result.exitCode, 0, `${label}: ${JSON.stringify(result)}`)
      return { ran, result }
    }
    const first = await once('first run')
    assert.equal(first.ran, 1)
    assert.equal(first.result.reused, undefined)
    const cached = await once('same code and environment')
    assert.equal(cached.ran, 0, 'a pass on the same complete content and environment is reused')
    assert.equal(cached.result.reused, true)
    // Only an ignored input changes: the complete fingerprint moves, so the cached pass is not reused.
    writeFileSync(join(world.root, '.env'), 'A=2\n')
    const ignoredChanged = await once('ignored input changed')
    assert.equal(ignoredChanged.ran, 1, 'an ignored input invalidates the cached pass')
    assert.equal(ignoredChanged.result.reused, undefined)
    // The same code with the environment changed: a verifyPassEnv value counts.
    const again = await once('cached under the second ignored input')
    assert.equal(again.ran, 0)
    process.env.RELAY_F01_PASS_TOKEN = 'two'
    const envChanged = await once('verifyPassEnv value changed')
    assert.equal(envChanged.ran, 1, 'a changed verifyPassEnv value invalidates the cached pass')
    assert.equal(envChanged.result.reused, undefined)
  } finally {
    if (before === undefined) delete process.env.RELAY_F01_PASS_TOKEN
    else process.env.RELAY_F01_PASS_TOKEN = before
  }
})

/** A finish world whose verifyFull fails while `flag` exists: F1 passes and is kept as a final pass, the chain stays active. */
function finalWorld(tag, config = {}) {
  const full = flagged(tag)
  const keep = `node -e "process.exit(0)" F01KEEP${tag}`
  const world = baseWorld({
    files: { '.gitignore': '.relay/\n.env\n', 'src/a.js': 'one\n' },
    document: { verifyFull: full.command, features: [{ id: 'F1', title: 'one', verify: keep, files: ['src'] }] },
    config: { requireHumanAcceptedCoverage: false, requireCommandApproval: false, finishCopies: 1, verifyPassEnv: ['RELAY_F01_TOKEN'], ...config },
  })
  world.engine.fingerprints.set(world.chainId, [{ id: 'F1', title: 'one' }])
  world.local.patchFeatures(world.chainId, [{ id: 'F1', passes: true, evidence: 'ran', coverage: 'full' }])
  writeFileSync(full.file, 'x')
  return { world, flag: full.file, keep, full: full.command, ran: () => world.ran.filter(item => item === keep).length }
}

const finish = (world, engine = world.engine) => engine.finishVerified({ agent: world.head, chainId: world.chainId, evidence: 'all done' })

test('F01: finalPasses keep to the complete fingerprint and the execution environment: ignored input and verifyPassEnv changes rerun', async () => {
  const before = process.env.RELAY_F01_TOKEN
  process.env.RELAY_F01_TOKEN = 'one'
  try {
    const { world, keep, ran } = finalWorld('env')
    write(world.root, '.env', 'A=1\n')
    const first = await finish(world)
    assert.equal(first.code, 'verify_failed', JSON.stringify(first))
    const kept = world.local.readChain(world.chainId).finalPasses
    assert.ok(kept !== undefined, 'the passed feature command is kept')
    assert.equal(kept.fingerprint, await completeContentFingerprintAsync(world.cwd, world.local.truthDir), 'kept under the complete content fingerprint')
    assert.equal(typeof kept.ignoredPrint, 'string')
    assert.equal(typeof kept.environment, 'string')
    // A second finish on the same code and environment reuses F1's pass.
    const ranBefore = ran()
    const second = await finish(world)
    assert.equal(second.code, 'verify_failed', JSON.stringify(second))
    assert.equal(ran(), ranBefore, 'F1 is reused on unchanged complete content and environment')
    // Only the ignored .env changes: the pass is no longer reused and F1 runs again.
    writeFileSync(join(world.root, '.env'), 'A=2\n')
    const third = await finish(world)
    assert.equal(third.code, 'verify_failed', JSON.stringify(third))
    assert.equal(ran(), ranBefore + 1, 'a changed ignored input reruns F1')
    assert.equal(world.local.readChain(world.chainId).finalPasses.fingerprint, await completeContentFingerprintAsync(world.cwd, world.local.truthDir))
    // The value behind verifyPassEnv changes: the environment digest moves and F1 runs again.
    const ranBeforeEnv = ran()
    process.env.RELAY_F01_TOKEN = 'two'
    const fourth = await finish(world)
    assert.equal(fourth.code, 'verify_failed', JSON.stringify(fourth))
    assert.equal(ran(), ranBeforeEnv + 1, 'a changed verifyPassEnv value reruns F1')
    // A plugin reload reads the stored passes: in the same environment they are reused...
    const reloaded = reloadEngine(world)
    try {
      const reuse = await finish(world, reloaded.engine)
      assert.equal(reuse.code, 'verify_failed', JSON.stringify(reuse))
      assert.ok(!reloaded.ran.includes(keep), 'after a reload the same environment reuses the stored pass')
      // ...and with another verifyPassEnv value it runs again under the new environment.
      const changed = reloadEngine(world, { verifyPassEnv: ['RELAY_F01_TOKEN', 'RELAY_F01_OTHER'] })
      const beforeOther = process.env.RELAY_F01_OTHER
      process.env.RELAY_F01_OTHER = 'extra'
      try {
        const again = await finish(world, changed.engine)
        assert.equal(again.code, 'verify_failed', JSON.stringify(again))
        assert.ok(changed.ran.includes(keep), 'after a reload with a changed verifyPassEnv the pass is not reused and F1 reruns')
      } finally {
        if (beforeOther === undefined) delete process.env.RELAY_F01_OTHER
        else process.env.RELAY_F01_OTHER = beforeOther
        changed.engine.dispose()
      }
    } finally {
      reloaded.engine.dispose()
    }
  } finally {
    if (before === undefined) delete process.env.RELAY_F01_TOKEN
    else process.env.RELAY_F01_TOKEN = before
  }
})

test('F01: changing verifySandbox (also across a plugin reload) does not reuse finalPasses from the old environment', async () => {
  const { world, keep, full, ran } = finalWorld('sandbox', { verifySandbox: false })
  const first = await finish(world)
  assert.equal(first.code, 'verify_failed', JSON.stringify(first))
  assert.equal(ran(), 1)
  const environmentBefore = world.local.readChain(world.chainId).finalPasses.environment
  assert.equal(typeof environmentBefore, 'string')
  // Turn verifySandbox on, with a host shell that runs the commands under the sandbox policy.
  const executed = []
  world.services.sandboxPolicy = { resolve: () => ({ mode: 'workspace-write', workspaceRoot: world.cwd }) }
  world.services.shell = {
    program: { dialect: 'pwsh' },
    resolve: request => ({ ...request }),
    async execute(spec) {
      executed.push(spec.command)
      // The verifyFull command tests for the flag file, which exists; the kept command just exits 0.
      const failed = spec.command.includes('relay-f01-flag-')
      return { kill() {}, result: async () => ({ exitCode: failed ? 1 : 0, signal: null, timedOut: false, aborted: false, stdout: { text: '', truncated: false }, stderr: { text: '', truncated: false } }) }
    },
  }
  world.engine.config = { ...world.engine.config, verifySandbox: true }
  const before = ran()
  const second = await finish(world)
  assert.equal(second.code, 'verify_failed', JSON.stringify(second))
  assert.equal(ran(), before + 1, 'F1 runs again under verifySandbox')
  assert.ok(executed.some(command => command.includes('F01KEEPsandbox')), 'F1 ran through the sandboxed host shell')
  const environmentAfter = world.local.readChain(world.chainId).finalPasses.environment
  assert.notEqual(environmentAfter, environmentBefore, 'the sandbox is part of the environment digest')
  // A plugin reloaded with verifySandbox off again must not reuse the sandboxed pass.
  const reloaded = reloadEngine(world, { verifySandbox: false })
  try {
    const third = await finish(world, reloaded.engine)
    assert.equal(third.code, 'verify_failed', JSON.stringify(third))
    assert.ok(reloaded.ran.includes(keep), 'the sandboxed pass is not reused in an unsandboxed environment')
  } finally {
    reloaded.engine.dispose()
  }
})

test('F01 / #6 M12: a copy whose command rewrites an ignored generated file is still a copy of the code: its pass counts and copies stay in use', async () => {
  const shared = tmp('relay-f01-copies-')
  const world = baseWorld({
    files: { '.gitignore': '.relay/\ngen/\n', 'check.mjs': '' },
    document: { features: [{ id: 'hold', title: 'hold', verify: 'node check.mjs hold' }, { id: 'mutate', title: 'mutate', verify: 'node check.mjs mutate' }] },
    config: { requireHumanAcceptedCoverage: false, requireCommandApproval: false, finishMinFreeGiB: 0, worktreeReserveGiB: 0, finishCopies: 2 },
    before: (root) => {
      writeFileSync(join(root, 'check.mjs'), [
        "import { existsSync, mkdirSync, realpathSync, writeFileSync } from 'node:fs'",
        `const shared = ${JSON.stringify(shared.replaceAll('\\', '/'))}`,
        `const root = ${JSON.stringify(root.replaceAll('\\', '/'))}`,
        "const copy = realpathSync('.') !== realpathSync(root)",
        'const name = process.argv[2]',
        "writeFileSync(`${shared}/${name}-${copy ? 'copy' : 'workspace'}`, '')",
        // Wide margin for the copy worker to prepare under a loaded full-unit run; normally it starts in seconds.
        "if (name === 'hold' && !copy) { const until = Date.now() + 180000; while (Date.now() < until && !existsSync(`${shared}/mutate-copy`)) await new Promise(resolve => setTimeout(resolve, 50)); await new Promise(resolve => setTimeout(resolve, 1500)) }",
        "if (name === 'mutate' && copy) { mkdirSync('gen', { recursive: true }); writeFileSync('gen/out.js', 'generated by the copy') }",
        'process.exit(0)',
      ].join('\n'))
    },
  })
  world.engine.gate = new MachineGate({ machine: { cores: 4, memoryGb: 16 }, freeGb: () => 16, times: () => ({ total: 100, idle: 100 }), everyMs: 2 ** 30 })
  world.engine.copiesPath = join(tmp('relay-f01-copies-note-'), 'check-copies.json')
  const names = ['hold', 'mutate']
  world.engine.fingerprints.set(world.chainId, names.map(id => ({ id, title: id })))
  world.local.patchFeatures(world.chainId, names.map(id => ({ id, passes: true, evidence: 'ran', coverage: 'full' })))
  const result = await world.engine.finishVerified({ agent: world.head, chainId: world.chainId, evidence: 'all done' })
  assert.equal(result.ok, true, JSON.stringify(result))
  const copies = world.audit('verify.copies').at(-1)?.detail
  assert.ok(copies !== undefined, 'the final run used a copy')
  assert.equal(copies.directories, 2)
  assert.equal(copies.unfit, undefined, JSON.stringify(copies))
  assert.equal(world.engine.copiesUnfit.has(world.chainId), false, 'the chain goes on using copies')
  assert.equal(existsSync(join(shared, 'mutate-copy')), true, 'the command ran in the copy')
  assert.equal(existsSync(join(shared, 'mutate-workspace')), false, 'and not again in the workspace')
  const mutate = world.audit('verify.final').at(-1)?.detail.runs.find(run => run.command === 'node check.mjs mutate')
  assert.equal(mutate.inCopy, true)
  assert.equal(mutate.exitCode, 0)
})
