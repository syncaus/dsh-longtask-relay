// V06 (review of 1.15.0, H15): two DSH processes on the same data (the desktop app and `dsh web`) do not both drive a
// chain. V06a: one claim file per chain; the other process only reads the chain, and takes it over once the holder
// exits or crashes.
import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { createHost } from '../host.mjs'
import { tmpdir } from '../tmp.mjs'
import * as plugin from '../../index.js'
import { RelayEngine } from '../../lib/engine.js'
import { CLAIM_WATCH, ChainClaims } from '../../lib/owner.js'

const CONFIG = { pluginVerify: false, independentReview: false, requireHumanFinish: false, requireAcceptance: false }
const workspace = () => {
  const cwd = mkdtempSync(join(tmpdir(), 'relay-v06-ws-'))
  execFileSync('git', ['init', '-q'], { cwd })
  return cwd
}
const claimFile = (home, chainId) => join(home, 'longtask-relay', 'owners', `${chainId}.json`)

/** Host A with a chain started by its session s1. */
async function firstHost() {
  const host = createHost({ plugin, config: CONFIG })
  const drive = host.open({ id: 's1', cwd: workspace() })
  host.say('s1', 'start a chain')
  drive.step()
  const started = await host.callTool('s1', 'relay_start', { objective: 'ship the thing' })
  assert.equal(started.ok, true, JSON.stringify(started))
  return { host, chainId: started.chainId }
}

/** A second host process on the same DSH home and session data. */
const secondHost = first => createHost({ plugin, config: CONFIG, home: first.home, store: first.stored })

/** Count the final runs each relayd starts, by engine. */
function watchFinishes(t) {
  const original = RelayEngine.prototype.continueFinish
  const calls = []
  RelayEngine.prototype.continueFinish = function (chainId) {
    calls.push({ engine: this, chainId })
    return original.call(this, chainId)
  }
  t.after(() => { RelayEngine.prototype.continueFinish = original })
  return calls
}

/** Put the chain where a final run follows the review: what a restarted DSH picks up. */
function finishPending(host, chainId) {
  const { store } = host.engine.findChain(chainId)
  store.update(chainId, (record) => {
    record.status = 'reviewing'
    record.review = { ...(record.review ?? {}), outcome: 'passed', sessionId: null }
  })
}

test('H15: the claim file names the pid and the relayd, and only one relayd holds it', async (t) => {
  const { host, chainId } = await firstHost()
  t.after(() => host.dispose())
  const record = JSON.parse(readFileSync(claimFile(host.home, chainId), 'utf8'))
  assert.equal(record.pid, process.pid)
  assert.equal(record.instance, host.engine.claims.instance)

  const dir = mkdtempSync(join(tmpdir(), 'relay-v06-owners-'))
  const one = new ChainClaims(dir)
  const two = new ChainClaims(dir)
  t.after(() => { one.releaseAll(); two.releaseAll() })
  assert.equal(one.claim('chain-x'), true)
  assert.equal(two.claim('chain-x'), false, 'a live relayd keeps its claim')
  assert.equal(two.holderElsewhere('chain-x').instance, one.instance)
  assert.equal(one.claim('chain-x'), true, 'the holder keeps it')
})

test('H15: a DSH started second does not run again the final run the first one is doing, nor evaluates its chain', async (t) => {
  const calls = watchFinishes(t)
  const first = await firstHost()
  t.after(() => first.host.dispose())
  finishPending(first.host, first.chainId)

  const second = secondHost(first.host)
  t.after(() => second.dispose())
  assert.deepEqual(calls.filter(call => call.engine === second.engine), [], 'the second DSH started no final run')
  assert.equal(second.engine.claims.holds(first.chainId), false)

  // Its timers skip the chain too: an evaluation of the head loaded there stops at the claim.
  const drive = second.open({ id: 's1' })
  let judged = 0
  const original = second.engine.isUserInterrupted
  second.engine.isUserInterrupted = function (...args) { judged += 1; return original.apply(this, args) }
  await second.engine.evaluate(drive.agent)
  assert.equal(judged, 0, 'the second DSH did not evaluate the chain')
  second.engine.scheduleGroupSlotRetry(first.chainId)
  assert.equal(await second.engine.maybeAutoLaunch(first.chainId), false)
})

test('H15: the panel of the other DSH shows the chain and says, on an action, that it is driven in another DSH', async (t) => {
  const first = await firstHost()
  t.after(() => first.host.dispose())
  const second = secondHost(first.host)
  t.after(() => second.dispose())

  const detail = second.remote.chainDetail(first.chainId)
  assert.equal(detail.chainId ?? detail.chain?.chainId ?? first.chainId, first.chainId)
  assert.deepEqual(detail.drivenElsewhere, { pid: process.pid })
  assert.throws(() => second.remote.setPaused(first.chainId, true), (error) => {
    assert.equal(error.code, 'chain_elsewhere')
    assert.match(error.message, /another DSH on this computer \(pid \d+\)/)
    return true
  })
  await assert.rejects(second.remote.finishChain(first.chainId, 'done'), { code: 'chain_elsewhere' })
  assert.equal(first.host.engine.findChain(first.chainId).chain.status === 'paused', false, 'nothing changed')

  // A session of the chain loaded there may read the chain, not change it.
  const drive = second.open({ id: 's1' })
  assert.ok(drive)
  const refused = await second.callTool('s1', 'relay_checkpoint', { note: 'from the other DSH' })
  assert.equal(refused.code, 'chain_elsewhere', JSON.stringify(refused))
  const status = await second.callTool('s1', 'relay_status', {})
  assert.notEqual(status.code, 'chain_elsewhere')

  // The holder itself acts as before.
  assert.doesNotThrow(() => first.host.remote.chainDetail(first.chainId))
  assert.equal(first.host.remote.chainDetail(first.chainId).drivenElsewhere, null)
})

test('H15: once the holder exits, the other DSH takes the chain over and picks up the final run', async (t) => {
  const calls = watchFinishes(t)
  const first = await firstHost()
  finishPending(first.host, first.chainId)
  const second = secondHost(first.host)
  t.after(() => second.dispose())
  assert.equal(second.engine.claims.holds(first.chainId), false)

  first.host.dispose()
  assert.equal(existsSync(claimFile(first.host.home, first.chainId)), false, 'the claim is given up')
  second.engine.adoptOrphanedChains()
  assert.equal(second.engine.claims.holds(first.chainId), true)
  assert.ok(calls.some(call => call.engine === second.engine && call.chainId === first.chainId), 'the final run goes on in the second DSH')
  assert.ok(CLAIM_WATCH.ms <= 60_000, 'looked for at least once a minute')
})

test('H15: a holder process that crashed is taken over by the watch, within the minute', async (t) => {
  const first = await firstHost()
  t.after(() => first.host.dispose())
  const path = claimFile(first.host.home, first.chainId)
  // Another process holds the chain: a live child process stands for the other DSH.
  const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], { stdio: 'ignore' })
  t.after(() => { try { child.kill() } catch { /* gone */ } })
  first.host.engine.claims.releaseAll()
  writeFileSync(path, JSON.stringify({ pid: child.pid, instance: 'other-dsh', since: new Date().toISOString() }))

  const saved = CLAIM_WATCH.ms
  CLAIM_WATCH.ms = 100
  t.after(() => { CLAIM_WATCH.ms = saved })
  const second = secondHost(first.host)
  t.after(() => second.dispose())
  await new Promise(resolve => setTimeout(resolve, 400))
  assert.equal(second.engine.claims.holds(first.chainId), false, 'a live holder keeps the chain')
  assert.throws(() => second.remote.setPaused(first.chainId, true), new RegExp(`pid ${child.pid}`))

  child.kill('SIGKILL')
  await new Promise(resolve => child.once('exit', resolve))
  const deadline = Date.now() + 5000
  while (!second.engine.claims.holds(first.chainId) && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 50))
  assert.equal(second.engine.claims.holds(first.chainId), true, 'the watch took the chain over')
  assert.equal(JSON.parse(readFileSync(path, 'utf8')).instance, second.engine.claims.instance)
  assert.doesNotThrow(() => second.remote.setPaused(first.chainId, true))
})

test('H15: a relayd that stopped without giving up its claims (a crash in this process) is taken over too', async (t) => {
  const first = await firstHost()
  t.after(() => first.host.dispose())
  const second = secondHost(first.host)
  t.after(() => second.dispose())
  assert.equal(second.engine.claims.claim(first.chainId), false)
  first.host.engine.claims.crash()
  assert.equal(existsSync(claimFile(first.host.home, first.chainId)), true, 'the file stays behind')
  second.engine.adoptOrphanedChains()
  assert.equal(second.engine.claims.holds(first.chainId), true)
})
