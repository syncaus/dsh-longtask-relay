// V01 (review of 1.15.0, H03): the final run runs every command for real; what it carries over from an earlier final run
// is judged by the whole workspace and the scripts the command runs.
import { checkFile, git, gitWorld as baseWorld, tmp, write } from './verify-world.mjs'
import assert from 'node:assert/strict'
import { existsSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'

// checkFile commands only read file text, capped at smoke since M31 (V04b): these cases are about the final run.
const gitWorld = (options = {}) => baseWorld({ ...options, config: { requireHumanAcceptedCoverage: false, ...(options.config ?? {}) } })

const slash = path => path.split('\\').join('/')
/** A command that fails while `flag` (outside the workspace) exists; `tag` keeps two of them apart. */
function flagged(tag) {
  const flag = join(tmp('relay-flag-'), `${tag}.flag`)
  return { flag, command: `node -e "process.exit(require('fs').existsSync('${slash(flag)}')?1:0)" ${tag}` }
}
const pass = (world, ...ids) => world.call('relay_checkpoint', { features: ids.map(id => ({ id, passes: true, evidence: `${id} checked` })) })
const finish = world => world.call('relay_finish', { evidence: 'all done' })
const lastFinal = world => world.audit('verify.final').at(-1)
const noFakeRuns = (world) => {
  const final = lastFinal(world)
  assert.ok(final !== undefined, 'a final run was recorded')
  const fake = final.detail.runs.filter(run => run.reused === true && run.durationMs === 0)
  assert.deepEqual(fake, [], 'no run of the final run is a reused pass that took no time')
}

/** F1's command reads src/f2/b.js (code F2 owns); F2's reads src/f2/c.js. */
function twoFeatures(options = {}) {
  const f1 = checkFile('src/f2/b.js')
  const f2 = checkFile('src/f2/c.js')
  const world = gitWorld({
    files: { 'src/f1/a.js': 'one\n', 'src/f2/b.js': 'ok\n', 'src/f2/c.js': 'ok\n', ...(options.files ?? {}) },
    document: { features: [{ id: 'F1', title: 'one', verify: f1, files: ['src/f1'] }, { id: 'F2', title: 'two', verify: f2, files: ['src/f2'] }] },
  })
  world.approveAll()
  return { world, f1, f2 }
}

async function brokenAfterPass(staged) {
  const { world, f1 } = twoFeatures()
  write(world.root, 'src/f1/a.js', 'two\n')
  if (staged) git(world.root, 'add', 'src/f1/a.js')
  else world.commit('F1')
  const first = await pass(world, 'F1')
  assert.equal(world.feature('F1').passes, true, JSON.stringify(first))
  // F2 breaks what F1 runs on, outside F1's files, and passes itself.
  write(world.root, 'src/f2/b.js', 'bad\n')
  world.commit('F2')
  await pass(world, 'F2')
  assert.equal(world.feature('F2').passes, true)
  world.ran.length = 0
  const result = await finish(world)
  assert.equal(result.code, 'verify_failed', JSON.stringify(result))
  assert.ok(world.ran.includes(f1), `F1's command ran for real: ${JSON.stringify(world.ran)}`)
  assert.equal(world.feature('F1').passes, false, 'F1 is reopened')
  noFakeRuns(world)
}

test('H03-a: F1 passes with its change committed, F2 breaks it outside F1\'s files: the finish fails and reopens F1', () => brokenAfterPass(false))

test('H03-a: the same with F1\'s change staged when it passed', () => brokenAfterPass(true))

test('H03-a: a sibling package outside the workspace breaks F1: the finish fails and reopens F1', async () => {
  const f1 = checkFile('../b/lib.js')
  const world = gitWorld({
    subdir: 'pkg/a',
    files: { 'pkg/a/src/f1/a.js': 'one\n', 'pkg/b/lib.js': 'ok\n' },
    document: { features: [{ id: 'F1', title: 'one', verify: f1, files: ['src/f1'] }] },
  })
  world.approveAll()
  await pass(world, 'F1')
  assert.equal(world.feature('F1').passes, true)
  write(world.root, 'pkg/b/lib.js', 'bad\n')
  world.commit('sibling')
  world.ran.length = 0
  const result = await finish(world)
  assert.equal(result.code, 'verify_failed', JSON.stringify(result))
  assert.ok(world.ran.includes(f1), JSON.stringify(world.ran))
  assert.equal(world.feature('F1').passes, false)
  noFakeRuns(world)
})

test('H03-a: a verifyFull segment equal to a feature command is not skipped on the pass reported at the checkpoint', async () => {
  const f1 = checkFile('src/f2/b.js')
  const full = `${f1} && node -e "process.exit(0)"`
  const world = gitWorld({
    files: { 'src/f1/a.js': 'one\n', 'src/f2/b.js': 'ok\n' },
    document: { verifyFull: full, features: [{ id: 'F1', title: 'one', verify: f1, files: ['src/f1'] }, { id: 'F2', title: 'two', verify: 'verifyFull', files: ['src/f2'] }] },
  })
  world.approveAll()
  await pass(world, 'F1', 'F2')
  assert.equal(world.feature('F1').passes, true)
  write(world.root, 'src/f2/b.js', 'bad\n')
  world.commit('break')
  const result = await finish(world)
  assert.equal(result.code, 'verify_failed', JSON.stringify(result))
  const runs = lastFinal(world).detail.runs
  const fullRun = runs.find(run => run.command === full)
  assert.ok(fullRun === undefined || fullRun.exitCode !== 0, `verifyFull did not pass on F1's checkpoint pass: ${JSON.stringify(fullRun)}`)
  assert.equal(world.feature('F1').passes, false)
  noFakeRuns(world)
})

/** A world whose first finish fails on F2 (a flag outside the workspace), F2 then passing again on the same code. */
async function refusedOnce(world, flag) {
  writeFileSync(flag, 'x')
  const refused = await finish(world)
  assert.equal(refused.code, 'verify_failed', JSON.stringify(refused))
  rmSync(flag)
  await pass(world, 'F2')
  assert.equal(world.feature('F2').passes, true)
  world.ran.length = 0
}

test('H03-b: a second finish on unchanged code still reuses the passes of the last final run', async () => {
  const f1 = checkFile('src/f1/a.js')
  const two = flagged('two')
  const world = gitWorld({ files: { 'src/f1/a.js': 'one\n' }, document: { features: [{ id: 'F1', title: 'one', verify: f1, files: ['src/f1'] }, { id: 'F2', title: 'two', verify: two.command, files: ['src/f2'] }] } })
  world.approveAll()
  await pass(world, 'F1', 'F2')
  await refusedOnce(world, two.flag)
  const finished = await finish(world)
  assert.equal(finished.ok, true, JSON.stringify(finished))
  assert.ok(!world.ran.includes(f1), `F1's pass of the last final run is kept: ${JSON.stringify(world.ran)}`)
})

test('H03-b: a script in .relay/ changed and approved again runs anew at the next final run', async () => {
  const f1 = 'node .relay/check.mjs'
  const two = flagged('two')
  const world = gitWorld({ files: { 'src/f1/a.js': 'one\n' }, document: { features: [{ id: 'F1', title: 'one', verify: f1, files: ['src/f1'] }, { id: 'F2', title: 'two', verify: two.command, files: ['src/f2'] }] } })
  write(world.root, '.relay/check.mjs', '// runs the tests\nprocess.exit(0)\n')
  world.approveAll()
  await pass(world, 'F1', 'F2')
  await refusedOnce(world, two.flag)
  write(world.root, '.relay/check.mjs', '// runs the tests, changed\nprocess.exit(0)\n')
  world.approveAll()
  if (world.feature('F1').passes !== true) await pass(world, 'F1')
  world.ran.length = 0
  const finished = await finish(world)
  assert.ok(world.ran.includes(f1), `the changed script runs: ${JSON.stringify(world.ran)} ${JSON.stringify(finished)}`)
})

test('H03-b: a noCode feature\'s command and the remote gate run at every final run', async () => {
  const two = flagged('two')
  const probe = 'node -e "process.exit(0)" probe'
  const remote = 'node -e "process.exit(0)" remote'
  const world = gitWorld({
    files: { 'src/f1/a.js': 'one\n' },
    document: { remoteGate: remote, features: [{ id: 'F2', title: 'two', verify: two.command, files: ['src/f2'] }, { id: 'F3', title: 'probe', verify: probe, noCode: true }] },
  })
  world.approveAll()
  await pass(world, 'F2', 'F3')
  // An earlier pass of the remote gate on this same code (as a checkpoint run leaves one) is not taken.
  await world.engine.runCommands(world.local.readChain(world.chainId), [remote])
  await refusedOnce(world, two.flag)
  const finished = await finish(world)
  assert.equal(finished.ok, true, JSON.stringify(finished))
  assert.ok(world.ran.includes(probe), `the noCode probe runs again: ${JSON.stringify(world.ran)}`)
  assert.ok(world.ran.includes(remote), `the remote gate runs again: ${JSON.stringify(world.ran)}`)
})

test('H03-b: uncommitted changes in a submodule no feature owns void the pass', async () => {
  const library = tmp('relay-lib-')
  git(library, 'init', '-q', '-b', 'main')
  git(library, 'config', 'core.autocrlf', 'false')
  write(library, 'x.js', 'ok\n')
  git(library, 'add', '-A')
  git(library, 'commit', '-q', '-m', 'lib')
  const f1 = checkFile('vendor/lib/x.js')
  const world = gitWorld({
    files: { 'src/f1/a.js': 'one\n' },
    document: { features: [{ id: 'F1', title: 'one', verify: f1, files: ['src/f1'] }] },
    before: root => git(root, 'submodule', 'add', '-q', slash(library), 'vendor/lib'),
  })
  assert.ok(existsSync(join(world.root, 'vendor/lib/x.js')))
  // verify-4: the submodule already holds uncommitted work when F1 passes; a further change inside it went unseen.
  write(world.root, 'vendor/lib/x.js', 'ok, edited\n')
  world.approveAll()
  await pass(world, 'F1')
  assert.equal(world.feature('F1').passes, true)
  write(world.root, 'vendor/lib/x.js', 'bad\n')
  world.ran.length = 0
  const result = await finish(world)
  assert.equal(result.code, 'verify_failed', JSON.stringify(result))
  assert.ok(world.ran.includes(f1), JSON.stringify(world.ran))
  noFakeRuns(world)
})

test('H03-a: the final run takes no pass from a checkpoint, even on the very code it passed on', async () => {
  const { world, f1, f2 } = twoFeatures()
  await pass(world, 'F1', 'F2')
  world.ran.length = 0
  const finished = await finish(world)
  assert.equal(finished.ok, true, JSON.stringify(finished))
  assert.ok(world.ran.includes(f1) && world.ran.includes(f2), `both commands run for real: ${JSON.stringify(world.ran)}`)
  noFakeRuns(world)
})

test('H03 (P8): F2 changes, in its own files, what F1\'s command reads: the next final run does not carry F1\'s earlier pass over', async () => {
  const f1 = checkFile('src/f2/b.js')
  const f2 = checkFile('src/f2/c.js')
  const full = flagged('full')
  const world = gitWorld({
    files: { 'src/f1/a.js': 'one\n', 'src/f2/b.js': 'ok\n', 'src/f2/c.js': 'ok\n' },
    document: { verifyFull: full.command, features: [{ id: 'F1', title: 'one', verify: f1, files: ['src/f1'] }, { id: 'F2', title: 'two', verify: f2, files: ['src/f2'] }] },
  })
  world.approveAll()
  await pass(world, 'F1', 'F2')
  writeFileSync(full.flag, 'x')
  const refused = await finish(world)
  assert.equal(refused.code, 'verify_failed', JSON.stringify(refused))
  rmSync(full.flag)
  write(world.root, 'src/f2/b.js', 'bad\n')
  world.commit('F2 again')
  world.ran.length = 0
  const result = await finish(world)
  assert.ok(world.ran.includes(f1), `F1's command runs again: ${JSON.stringify(world.ran)}`)
  assert.equal(result.code, 'verify_failed', JSON.stringify(result))
  noFakeRuns(world)
})

test('H03 (P9): a group re-verified after its merge on a cached pass: the finish still has F1 really run', async () => {
  const { world, f1 } = twoFeatures()
  await pass(world, 'F1', 'F2')
  world.ran.length = 0
  world.engine.queueMergeCheck(world.local, world.chainId, { id: 'G1', features: ['F1'] })
  assert.equal((await world.engine.runMergeCheck(world.chainId)).over, true)
  const finished = await finish(world)
  assert.equal(finished.ok, true, JSON.stringify(finished))
  assert.ok(world.ran.includes(f1), `F1 ran for real after its checkpoint pass: ${JSON.stringify(world.ran)}`)
  noFakeRuns(world)
})

test('Y01: a pass the final run carried over is marked so on the feature the acceptance page reads', async () => {
  const f1 = checkFile('src/f1/a.js')
  const two = flagged('two')
  const world = gitWorld({ files: { 'src/f1/a.js': 'one\n' }, document: { features: [{ id: 'F1', title: 'one', verify: f1, files: ['src/f1'] }, { id: 'F2', title: 'two', verify: two.command, files: ['src/f2'] }] } })
  world.approveAll()
  await pass(world, 'F1', 'F2')
  await refusedOnce(world, two.flag)
  const finished = await finish(world)
  assert.equal(finished.ok, true, JSON.stringify(finished))
  assert.ok(!world.ran.includes(f1), 'F1 was carried over')
  const shown = id => world.engine.detail(world.chainId).features.find(feature => feature.id === id).verification
  assert.equal(shown('F1').reused, true, 'F1 says it did not run this time')
  assert.equal(shown('F2').reused, undefined, 'F2 really ran')
})
