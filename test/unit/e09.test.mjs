// E09a (M02, gate-13): a human waives verifyFull while the final run goes on; the remoteGate still runs once, and failing
// it holds the chain short of acceptance. A waiver given once the gate was seen failing covers it (GitHub #106).
// E09a (M06, gate-17): the user stops a relay_checkpoint whose verify command runs long: the command's process tree ends
// within 5 seconds, the feature is not recorded as passing, no failure is counted, and the result says 被停止，未判定.
// relay_finish stopped stops waiting at once; the final run goes on and reports by message.
// E09b (M07, gate-25): the first freeze stops half way (relay.json or the seal not written); the next checkpoint freezes
// the list in full, resetting a pass written by hand meanwhile, and a pass written by hand after that is caught.
// E09b (M08, gate-26): PROGRESS.md cannot take a checkpoint's note: the pass is still recorded, audited and reviewed,
// and the result says the note was not written.
// E09b (P35, #124 3.5): the Host stops (the plugin unloads) while a merged group's verify runs again: the killed command
// reopens nothing and counts as no regression, and the next plugin runs the check again.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { chainWorld, feature, settle } from './relay-world.mjs'
import { tmpdir } from '../tmp.mjs'

async function until(check, what, ms = 30000) {
  for (const at = Date.now(); Date.now() - at < ms;) {
    if (check()) return
    await new Promise(resolve => setTimeout(resolve, 20))
  }
  assert.fail(`timed out waiting for ${what}`)
}

const audit = (world, kind) => world.store.readAudit(world.chainId, 1000).filter(record => record.kind === kind)
const commit = (cwd, files, message) => {
  const git = (...args) => execFileSync('git', ['-c', 'commit.gpgsign=false', ...args], { cwd, stdio: 'pipe' })
  git('add', ...files)
  git('commit', '-q', '-m', message)
}
const alive = (pid) => {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

/** A chain whose list (with `root` commands) is frozen by s1, its trial run settled and s1 idle. */
async function frozenWorld({ root = {}, features = [feature('F001')], files = {}, config = {} } = {}) {
  const world = await chainWorld({ frozen: false, idle: false, config: { cooldownMs: 0, ...config } })
  for (const [name, text] of Object.entries(files)) writeFileSync(join(world.cwd, name), text)
  if (Object.keys(files).length > 0) commit(world.cwd, Object.keys(files), 'scripts')
  const doc = JSON.parse(readFileSync(join(world.dir, 'features.json'), 'utf8'))
  writeFileSync(join(world.dir, 'features.json'), JSON.stringify({ ...doc, verifyFull: 'node check.js', ...root, features }, null, 2))
  writeFileSync(join(world.dir, 'PLAN.md'), '# Plan\n\nDo the features one by one.\n')
  const frozen = await world.host.callTool('s1', 'relay_checkpoint', { note: 'freeze the list' })
  assert.notEqual(frozen.ok, false, JSON.stringify(frozen))
  await world.drive.endTurn()
  await until(() => world.chain().greenBeforeWork != null, 'the trial run')
  await settle(3)
  return world
}

const pass = async (world, id) => {
  const result = await world.host.callTool('s1', 'relay_checkpoint', { features: [{ id, passes: true, evidence: `ran its verify for ${id}: exit 0`, coverage: 'full' }] })
  assert.notEqual(result.ok, false, JSON.stringify(result))
}

test('M02: verifyFull waived during the final run: the remoteGate still runs once, and failing it keeps the chain out of acceptance', async () => {
  const marker = join(tmpdir(), `relay-e09-remote-${process.pid}-${Date.now()}.txt`)
  const world = await frozenWorld({
    root: { verifyFull: 'node full.js', remoteGate: 'node remote.js' },
    files: {
      'full.js': 'process.exit(1)\n',
      'remote.js': `require('fs').appendFileSync(${JSON.stringify(marker)}, 'ran\\n'); process.exit(1)\n`,
    },
  })
  await pass(world, 'F001')
  // The human waives verifyFull in the panel once it has failed in this final run, before the run ends.
  const run = world.engine.runCommand
  let waived = false
  world.engine.runCommand = async (command, options) => {
    const record = await run(command, options)
    if (command === 'node full.js' && !waived) {
      waived = true
      world.engine.waiveVerifyFull({ chainId: world.chainId, reason: 'the suite is broken on this machine' })
    }
    return record
  }
  const first = await world.engine.finishVerified({ agent: world.drive.agent, chainId: world.chainId, evidence: 'all pass' })
  assert.equal(waived, true, 'the waiver came during the final run')
  const runs = () => (existsSync(marker) ? readFileSync(marker, 'utf8').split('\n').filter(Boolean).length : 0)
  assert.equal(runs(), 1, 'the remoteGate ran once in that final run')
  assert.equal(first.ok, false, JSON.stringify(first))
  assert.ok(first.blockers?.some(blocker => blocker.kind === 'remoteGate'), `the failing remoteGate holds the finish: ${JSON.stringify(first.blockers)}`)
  assert.ok(!['awaiting_acceptance', 'done', 'reviewing'].includes(world.chain().status), `the chain is not at the acceptance: ${world.chain().status}`)
  assert.equal(world.chain().remoteFailed, 'node remote.js', 'the failed gate is on the record')
  // A waiver the human gives now, having seen the gate fail, covers it for one finish.
  world.engine.runCommand = run
  world.engine.waiveVerifyFull({ chainId: world.chainId, reason: 'CI is down; the gate failed for that' })
  const second = await world.engine.finishVerified({ agent: world.drive.agent, chainId: world.chainId, evidence: 'all pass' })
  assert.equal(second.ok, true, JSON.stringify(second))
  assert.equal(runs(), 2, 'the remoteGate ran again')
  assert.equal(audit(world, 'verify.remote-waived').length, 1, 'the waived gate is audited')
})

test('M06: stopping a checkpoint whose verify runs long ends its process tree within 5 s, records no pass and counts no failure', async () => {
  const pidFile = join(tmpdir(), `relay-e09-pids-${process.pid}-${Date.now()}.json`)
  const world = await frozenWorld({ features: [feature('F001', { verify: 'node slow.js' })], files: { 'slow.js': 'process.exit(0)\n' } })
  // The command turns slow after the trial run: a parent that waits 20 s and a child of its own that does too.
  writeFileSync(join(world.cwd, 'slow.js'), [
    "const { spawn } = require('child_process')",
    "const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 20000)'], { stdio: 'ignore' })",
    `require('fs').writeFileSync(${JSON.stringify(pidFile)}, JSON.stringify([process.pid, child.pid]))`,
    'setTimeout(() => {}, 20000)',
    '',
  ].join('\n'))
  commit(world.cwd, ['slow.js'], 'slow verify')
  const stop = new AbortController()
  const call = world.host.callTool('s1', 'relay_checkpoint', { features: [{ id: 'F001', passes: true, evidence: 'ran node slow.js', coverage: 'full' }] }, { signal: stop.signal })
  await until(() => existsSync(pidFile), 'the verify command to start')
  const pids = JSON.parse(readFileSync(pidFile, 'utf8'))
  assert.ok(pids.every(alive), 'both processes run')
  const stoppedAt = Date.now()
  stop.abort()
  const result = await call
  assert.ok(Date.now() - stoppedAt < 5000, `the call returns within 5 s of the stop (${Date.now() - stoppedAt} ms)`)
  await until(() => !pids.some(alive), 'the process tree to end', 5000 - (Date.now() - stoppedAt))
  assert.equal(result.ok, false, JSON.stringify(result))
  assert.equal(result.code, 'verify_stopped')
  assert.match(result.message, /被停止，未判定/)
  const document = world.store.readFeatures(world.chainId)
  assert.notEqual(document.features.find(item => item.id === 'F001').passes, true, 'F001 is not recorded as passing')
  assert.equal(world.engine.attemptsOf(world.chain(), 'F001').verifies ?? 0, 0, 'no failed verify is counted')
  assert.equal(audit(world, 'verify.stopped').length, 1, 'the audit says the run was stopped')
  assert.match(audit(world, 'verify.stopped')[0].detail.result, /被停止，未判定/)
  assert.match(readFileSync(join(world.dir, 'PROGRESS.md'), 'utf8'), /F001: verify 被停止，未判定/, 'PROGRESS.md says it, as DSH shows the model only "tool call aborted"')
  assert.equal(audit(world, 'feature.passed').length, 0, 'no pass is audited')
})

test('M06: a checkpoint stopped while its verify waits behind other verify work returns at once, and the command never runs', async () => {
  const marker = join(tmpdir(), `relay-e09-queued-${process.pid}-${Date.now()}.txt`)
  const world = await frozenWorld({ features: [feature('F001', { verify: 'node mark.js' })], files: { 'mark.js': 'process.exit(0)\n' } })
  writeFileSync(join(world.cwd, 'mark.js'), `require('fs').appendFileSync(${JSON.stringify(marker)}, 'ran\\n')\n`)
  commit(world.cwd, ['mark.js'], 'mark verify')
  // Other verify work of the chain holds the queue (a worker's run, say).
  let release
  const holding = world.engine.runSerialized(world.chainId, () => new Promise((resolve) => { release = resolve }))
  const stop = new AbortController()
  const call = world.host.callTool('s1', 'relay_checkpoint', { features: [{ id: 'F001', passes: true, evidence: 'ran node mark.js', coverage: 'full' }] }, { signal: stop.signal })
  await settle(5)
  const stoppedAt = Date.now()
  stop.abort()
  const result = await call
  assert.ok(Date.now() - stoppedAt < 1000, `the call does not wait for the queue (${Date.now() - stoppedAt} ms)`)
  assert.equal(result.code, 'verify_stopped', JSON.stringify(result))
  release()
  await holding
  await new Promise(resolve => setTimeout(resolve, 500))
  assert.equal(existsSync(marker), false, 'the queued command did not run once its turn came')
  assert.notEqual(world.store.readFeatures(world.chainId).features[0].passes, true)
})

test('M06: stopping relay_finish ends the wait at once; the final run goes on and reports by message', async () => {
  const world = await frozenWorld()
  let settleFinish
  world.engine.finishVerified = () => new Promise((resolve) => { settleFinish = resolve })
  const stop = new AbortController()
  const call = world.engine.finishForSession({ agent: world.drive.agent, chainId: world.chainId, evidence: 'all pass', signal: stop.signal })
  await settle(3)
  const stoppedAt = Date.now()
  stop.abort()
  const reply = await call
  assert.ok(Date.now() - stoppedAt < 2000, `the call returns at once after the stop (${Date.now() - stoppedAt} ms)`)
  assert.equal(reply.status, 'finishing', JSON.stringify(reply))
  settleFinish({ ok: false, code: 'verify_failed', message: 'later' })
})

/** A chain started by s1 with its list written and not frozen yet. */
async function unfrozenWorld() {
  const world = await chainWorld({ frozen: false, idle: false, config: { cooldownMs: 0 } })
  const doc = JSON.parse(readFileSync(join(world.dir, 'features.json'), 'utf8'))
  writeFileSync(join(world.dir, 'features.json'), JSON.stringify({ ...doc, verifyFull: 'node check.js', features: [feature('F001'), feature('F002')] }, null, 2))
  writeFileSync(join(world.dir, 'PLAN.md'), '# Plan\n\nDo the features one by one.\n')
  return world
}

const writePassByHand = (world, id) => {
  const file = join(world.dir, 'features.json')
  const doc = JSON.parse(readFileSync(file, 'utf8'))
  writeFileSync(file, JSON.stringify({ ...doc, features: doc.features.map(item => (item.id === id ? { ...item, passes: true, evidence: 'trust me' } : item)) }, null, 2))
}

for (const step of ['relay.json', 'the seal']) {
  test(`M07: a first freeze that fails at ${step} is done in full at the next checkpoint, and a pass written by hand after it is caught`, async () => {
    const world = await unfrozenWorld()
    let failed = false
    if (step === 'relay.json') {
      const update = world.store.update.bind(world.store)
      world.store.update = (chainId, mutate) => update(chainId, (record) => {
        const before = record.status
        mutate(record)
        if (!failed && before === 'initializing' && record.status === 'active') {
          failed = true
          throw new Error('EBUSY: relay.json is held for a moment')
        }
      })
    } else {
      const arm = world.engine.guard.arm.bind(world.engine.guard)
      world.engine.guard.arm = (...args) => {
        if (!failed) {
          failed = true
          throw new Error('ENOSPC: the seal file was not written')
        }
        return arm(...args)
      }
    }
    await world.host.callTool('s1', 'relay_checkpoint', { note: 'freeze the list' }).catch(() => undefined)
    assert.equal(failed, true, `the first freeze failed at ${step}`)
    assert.equal(world.engine.guard.armed(world.chainId), false, 'the list is not sealed after the failed freeze')
    // Meanwhile a pass is written into the unsealed file by hand.
    writePassByHand(world, 'F001')
    const next = await world.host.callTool('s1', 'relay_checkpoint', { note: 'go on' })
    assert.notEqual(next.ok, false, JSON.stringify(next))
    assert.equal(world.engine.guard.armed(world.chainId), true, 'the next checkpoint sealed the list')
    assert.equal(world.chain().status, 'active')
    assert.equal(audit(world, 'features.frozen').length, 1, 'the freeze is audited once it is done')
    assert.notEqual(world.store.readFeatures(world.chainId).features.find(item => item.id === 'F001').passes, true, 'the pass written by hand before the freeze was reset')
    // A pass written by hand now is caught.
    writePassByHand(world, 'F002')
    const after = await world.host.callTool('s1', 'relay_checkpoint', { note: 'after the hand edit' })
    assert.notEqual(world.engine.guard.tamperOf(world.chainId), null, `the hand-written pass is caught: ${JSON.stringify(after)}`)
  })
}

test('M08: PROGRESS.md failing to take the note still records the pass, its audit and its review, and the result says so', async () => {
  const world = await frozenWorld()
  const reviewed = []
  world.engine.config.featureReview = true
  world.engine.config.independentReview = true
  world.engine.queueFeatureReview = async (chainId, id) => { reviewed.push(id) }
  const append = world.store.appendProgress.bind(world.store)
  let refused = 0
  world.store.appendProgress = (chainId, lines) => {
    if (lines.includes('F001 done')) {
      refused += 1
      throw new Error('EBUSY: PROGRESS.md is held by an editor')
    }
    return append(chainId, lines)
  }
  const result = await world.host.callTool('s1', 'relay_checkpoint', { note: 'F001 done', features: [{ id: 'F001', passes: true, evidence: 'ran node check.js: exit 0', coverage: 'full' }] })
  assert.equal(refused, 1, 'the note was tried')
  assert.notEqual(result.ok, false, JSON.stringify(result))
  assert.match(String(result.progressNotWritten), /not added to PROGRESS\.md[\s\S]*EBUSY/, `the result says the note was not written: ${JSON.stringify(result)}`)
  assert.equal(world.store.readFeatures(world.chainId).features.find(item => item.id === 'F001').passes, true, 'F001 passes')
  assert.equal(audit(world, 'feature.passed').length, 1, 'the pass is audited')
  assert.deepEqual(reviewed, ['F001'], 'its feature review is queued')
})

test('P35: the Host stopping while a merged group is checked again reopens nothing, and the next plugin runs the check again', async () => {
  const pidFile = join(tmpdir(), `relay-e09-merge-${process.pid}-${Date.now()}.json`)
  const before = await frozenWorld({ features: [feature('F001', { verify: 'node slow.js' })], files: { 'slow.js': 'process.exit(0)\n' } })
  await pass(before, 'F001')
  writeFileSync(join(before.cwd, 'slow.js'), [
    "const { spawn } = require('child_process')",
    "const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 20000)'], { stdio: 'ignore' })",
    `require('fs').writeFileSync(${JSON.stringify(pidFile)}, JSON.stringify([process.pid, child.pid]))`,
    'setTimeout(() => process.exit(0), 20000)',
    '',
  ].join('\n'))
  commit(before.cwd, ['slow.js'], 'slow verify')
  const group = { id: 'G1', title: 'group one', features: ['F001'], isolation: 'worktree' }
  before.store.update(before.chainId, (record) => {
    record.launchPlan = { groups: [group], results: [{ id: 'G1', launched: true, merge: { status: 'merged', commit: 'abc1234', at: new Date().toISOString() } }] }
  })
  const check = before.engine.reverifyGroup(before.chain(), before.store, group)
  await until(() => existsSync(pidFile), 'the check after the merge to start')
  const pids = JSON.parse(readFileSync(pidFile, 'utf8'))
  // The Host stops: the plugin unloads and its verify commands go with it; it starts again over the same data.
  const host = before.host.restart()
  const outcome = await check
  await until(() => !pids.some(alive), 'the killed commands to end', 5000)
  assert.equal(outcome.stopped, true, JSON.stringify(outcome))
  const { store } = host.engine.findChain(before.chainId)
  const world = { ...before, host, engine: host.engine, store, chain: () => store.readChain(before.chainId) }
  assert.equal(store.readFeatures(world.chainId).features[0].passes, true, 'F001 is not reopened by the killed command')
  assert.equal(audit(world, 'feature.regressed').length, 0, 'no regression is recorded')
  assert.equal(world.chain().blocker ?? null, null, 'no blocker is raised')
  assert.equal(audit(world, 'verify.ran').filter(record => record.detail?.after === 'merge').length, 0, 'the killed check is no verdict')
  assert.notEqual(world.chain().launchPlan.results[0].merge.reverifyPending ?? null, null, 'the check is noted to run again')
  // The next plugin runs it again (the head going idle looks after the groups).
  writeFileSync(join(world.cwd, 'slow.js'), 'process.exit(0)\n')
  commit(world.cwd, ['slow.js'], 'fast verify')
  await world.engine.lookAfterGroups(world.chain(), store)
  assert.equal(audit(world, 'cluster.reverify-resumed').length, 1, 'the check is taken up again')
  const ran = audit(world, 'verify.ran').filter(record => record.detail?.after === 'merge')
  assert.equal(ran.length, 1, 'the check after the merge ran again')
  assert.equal(ran[0].detail.runs[0].exitCode, 0)
  assert.equal(world.chain().launchPlan.results[0].merge.reverifyPending ?? null, null, 'the note is cleared once it judged')
  assert.equal(store.readFeatures(world.chainId).features[0].passes, true)
  host.dispose()
})
