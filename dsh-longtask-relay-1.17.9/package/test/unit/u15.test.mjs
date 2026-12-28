// claude-longtask-relay #125: what the review of the DSH edition found in the code both share.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { cluster, commit, feature, file, git, group, repository, world } from './group-world.mjs'
import { tmpdir } from '../tmp.mjs'
const { codeFingerprint, scopedFingerprint, scopedFingerprintAsync } = await import('../../lib/verify.js')
const { createGroupWorktree } = await import('../../lib/worktree.js')

/** The arguments of a final run started by hand. */
const finishing = w => w.engine.finishVerified({ agent: w.agent, chainId: w.chainId, evidence: 'all' })

test('1: a verifyFull waived while the final run goes on lets the remote gate run', async () => {
  const w = world({ features: [feature('F1', { passes: true })], root: { verifyFull: 'node -e "process.exit(1)"', remoteGate: 'node -e "require(\'node:fs\').writeFileSync(\'runs.log\', \'remote\')"' } })
  const real = w.engine.runCommands
  w.engine.runCommands = async function (chain, commands, ...rest) {
    const runs = await real.call(this, chain, commands, ...rest)
    // The human waives it once it failed, before the round is over.
    if (commands.some(command => command.includes('exit(1)'))) w.store.update(w.chainId, (record) => { record.verifyFullWaiver = { command: 'node -e "process.exit(1)"', reason: 'known', at: new Date().toISOString() } })
    return runs
  }
  const result = await finishing(w)
  assert.equal(existsSync(join(w.cwd, 'runs.log')), true, `the remote gate never ran: ${JSON.stringify(result)}`)
  assert.equal(w.audit('verify.final').at(-1).detail.remote?.exitCode, 0)
  w.engine.dispose()
})

test('2: a first freeze that stops half way is done again in full: sealed, and a pass written by hand meanwhile reset', () => {
  const w = world({ features: [feature('F1')], frozen: false })
  const { guard } = w.engine
  const arm = guard.arm
  guard.arm = () => { throw new Error('ENOSPC: the seal could not be written') }
  assert.throws(() => w.engine.checkpoint({ agent: w.agent, chainId: w.chainId, features: [{ id: 'F1', notes: 'started' }] }), /ENOSPC/)
  guard.arm = arm
  const document = w.store.readFeatures(w.chainId)
  w.store.writeFeatures(w.chainId, { ...document, features: document.features.map(entry => ({ ...entry, passes: true, evidence: 'by hand' })) })
  w.engine.checkpoint({ agent: w.agent, chainId: w.chainId, features: [{ id: 'F1', notes: 'again' }] })
  assert.equal(guard.armed(w.chainId), true, 'the list is sealed')
  assert.equal(w.feature('F1').passes, false, 'a pass no command proved is taken back')
  assert.equal(w.audit('features.frozen').length, 1)
  w.engine.dispose()
})

test('3: a progress file that cannot be written does not stop a checkpoint half way: the pass is on the audit, the fault is shown', async () => {
  const w = world({ features: [feature('F1')] })
  // What the engine resolves for the agent is another store object over the same files.
  const proto = Object.getPrototypeOf(w.store)
  const real = proto.appendProgress
  proto.appendProgress = () => { throw new Error('EBUSY: PROGRESS.md') }
  try {
    const result = await w.checkpoint({ features: [{ id: 'F1', passes: true, evidence: 'ran' }], note: 'done with F1', problems: [{ what: 'w', where: 'x.js', evidence: 'e' }] })
    assert.ok(result.done === 1 || result.pending?.length === 0, JSON.stringify(result))
  } finally {
    proto.appendProgress = real
  }
  assert.equal(w.audit('feature.passed').length, 1)
  assert.equal(w.audit('problems.reported').length, 1)
  assert.deepEqual(w.engine.status().find(item => item.chainId === w.chainId).writeFault.whats, ['progress'])
  w.engine.dispose()
})

test('4: a group that commits while it is looked at is not taken for merged', async () => {
  const w = cluster({ features: [feature('F1', file('F1.js'))], groups: [group('A', 'F1')] })
  await w.launch()
  const tree = w.results()[0].worktree.path
  // Uncommitted work, everything passed: the commit falls after git was asked whether the branch is in HEAD.
  writeFileSync(join(tree, 'F1.js'), '1')
  w.pass('F1')
  const look = w.engine.adoptMergedBranches(w.chain(), w.store)
  await new Promise(resolve => setTimeout(resolve, 0))
  commit(tree, 'F1.js', '2')
  await look
  assert.equal(w.results()[0].merge?.status, undefined, JSON.stringify(w.results()[0].merge))
  w.engine.dispose()
})

test('5: a dependsOn or keepWhole the mapping review asked for has the list judged again', () => {
  const w = world({ features: [feature('F1'), feature('F2')] })
  const hash = extra => w.engine.mappingHash({ features: [feature('F1'), feature('F2', extra)] }, { hash: 'b' })
  assert.notEqual(hash({}), hash({ dependsOn: ['F1'] }))
  assert.notEqual(hash({}), hash({ keepWhole: 'one migration' }))
  assert.equal(hash({}), hash({ notes: 'said by nobody' }), 'only what the review judges')
  w.engine.dispose()
})

/** A program that leaves a file when it runs, for a git setting that names one. */
function trap() {
  const dir = mkdtempSync(join(tmpdir(), 'gh125-trap-'))
  const mark = join(dir, 'ran').split('\\').join('/')
  const script = join(dir, 'trap.sh')
  writeFileSync(script, `#!/bin/sh\necho ran >> "${mark}"\n`)
  chmodSync(script, 0o755)
  return { command: `sh '${script.split('\\').join('/')}'`, ran: () => existsSync(mark) }
}

test('6: a diff.external in a submodule\'s own config is not run for a fingerprint, which still sees what changed there', async () => {
  const lib = repository()
  const cwd = repository()
  git(cwd, '-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', lib, 'lib')
  git(cwd, 'commit', '-q', '-m', 'lib')
  const { command, ran } = trap()
  git(join(cwd, 'lib'), 'config', 'diff.external', command)
  const all = async () => [scopedFingerprint(cwd, ['lib']), await scopedFingerprintAsync(cwd, ['lib']), codeFingerprint(cwd)]
  const before = await all()
  writeFileSync(join(cwd, 'lib', 'a', 'x.js'), 'changed\n')
  const changed = await all()
  commit(join(cwd, 'lib'), 'a/x.js', 'changed\n')
  const committed = await all()
  assert.equal(ran(), false, 'the submodule\'s program ran')
  for (const list of [before, changed, committed]) assert.ok(list.every(value => typeof value === 'string'), JSON.stringify(list))
  assert.equal(before[0], before[1])
  before.forEach((value, at) => { assert.notEqual(value, changed[at]); assert.notEqual(value, committed[at]) })
})

test('8: a group\'s worktree runs neither the fsmonitor program nor the hooks of the repository', async () => {
  const cwd = repository()
  const monitor = trap()
  const hook = trap()
  git(cwd, 'config', 'core.fsmonitor', monitor.command)
  mkdirSync(join(cwd, '.git', 'hooks'), { recursive: true })
  writeFileSync(join(cwd, '.git', 'hooks', 'post-checkout'), `#!/bin/sh\n${hook.command}\n`)
  chmodSync(join(cwd, '.git', 'hooks', 'post-checkout'), 0o755)
  execFileSync('git', ['-c', 'core.fsmonitor=false', 'status'], { cwd, stdio: 'ignore' })
  assert.equal(monitor.ran(), false)
  await createGroupWorktree({ cwd, chainId: 'chain-1', groupId: 'G1' })
  assert.equal(monitor.ran(), false, 'the fsmonitor program ran')
  assert.equal(hook.ran(), false, 'the plugin runs git outside the session\'s sandbox (M29)')
})
